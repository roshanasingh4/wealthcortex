// The executions import: broker fills against sent blocks become deals that are allocated and posted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { loginAs, makePrice, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { csvOf, removeBatch, rowsOf, uploadBatch } from '../imports/testkit.js';
import { fundedAccount } from './factories.js';
import { createOrders, verifyOrders } from './service.js';

let alpha; let other; let dealer; let ops; let checker;
const tx = (fn) => withTx(fn);
const param = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
const problems = (rows) => rows.filter((r) => r.status === 'error').map((r) => [r.row_no, r.errors.filter((e) => !e.warning).map((e) => `${e.path}: ${e.message}`).join('; ')]);

/** Orders for the given accounts and quantities, verified, blocked and (unless `send` is false) sent. */
async function sentBlock(security, side, legs, { send = true } = {}) {
  const orders = await tx((t) => createOrders(t, legs.map(([account, quantity]) => ({ account_id: account.id, security_id: security.id, side, quantity })), null));
  await tx((t) => verifyOrders(t, orders.map((o) => o.id), null));
  const [block] = (await dealer.post('/api/orders/blocks', { order_ids: orders.map((o) => o.id) })).body.blocks;
  if (send) await dealer.post(`/api/orders/blocks/${block.id}/send`);
  return { block, orders };
}

beforeAll(async () => {
  await resetDb();
  await param('order_stale_price_days', '0');
  const base = await seedBasics();
  alpha = base.equity;
  await makePrice(alpha.id, '2025-01-01', '100');
  other = await makeSecurity({ name: 'Other Holdings' });
  await makePrice(other.id, '2025-01-01', '50');
  dealer = await loginAs('dealer');
  ops = await loginAs('operations');
  checker = await loginAs('checker');
});
afterAll(() => param('order_stale_price_days', '7'));

describe('executions import', () => {
  it('turns fills into deals, allocated pro-rata and posted, and checks each row against its block', async () => {
    const a = await fundedAccount(100000);
    const b = await fundedAccount(100000);
    const { block, orders } = await sentBlock(alpha, 'buy', [[a, 60], [b, 40]]);
    const { block: unsent } = await sentBlock(other, 'buy', [[a, 10]], { send: false });
    const up = await uploadBatch(ops, 'executions', csvOf([
      ['Block', 'Buy/Sell', 'Security', 'Trade date', 'Executed qty', 'Avg price', 'Brokerage', 'Trade id'],
      [block.id, 'BUY', alpha.code, '2025-04-01', '30', '101', '10', 'T-1'],
      [block.id, '', '', '2025-04-02', '50', '102', '', 'T-2'],
      [block.id, 'SELL', '', '2025-04-02', '5', '102', '', 'T-3'],
      ['999999', '', '', '2025-04-02', '5', '102', '', 'T-4'],
      [unsent.id, '', other.code, '2025-04-02', '5', '50', '', 'T-5'],
      [block.id, '', 'OTHERCODE', '2025-04-02', '5', '102', '', 'T-6'],
      [block.id, '', '', '2025-04-03', '30', '102', '', 'T-7'],
    ]));
    expect(up.status).toBe(201);
    expect(up.body.mapping).toMatchObject({ Block: 'block_id', 'Executed qty': 'quantity', 'Avg price': 'price', 'Trade id': 'deal_ref' });
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([
      [4, `side: Block ${block.id} is a buy`],
      [5, 'block_id: There is no block 999999'],
      [6, `block_id: Block ${unsent.id} has not been sent to the broker yet`],
      [7, `security_code: Block ${block.id} is for ${alpha.code}`],
      // 30 + 50 + 30 is more than the 100 ordered
      [8, `quantity: Fills on block ${block.id} come to 110, more than the 100 still open on it`],
    ]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    expect((await ops.post(`/api/imports/batches/${up.body.id}/post`)).body).toMatchObject({ status: 'posted', posted_rows: 2, error_rows: 5 });

    // Deal 1 (30): 60 : 40 -> 18 and 12, brokerage 10 split 6 and 4. Deal 2 (50) on what is left, 42 : 28 -> 30 and 20.
    // Average price (30 x 101 + 50 x 102) / 80 = 101.625.
    const after = (await dealer.get(`/api/orders/blocks/${block.id}`)).body;
    expect(after).toMatchObject({ status: 'part_filled', filled_quantity: '80.000000' });
    expect(after.deals.map((d) => [d.deal_ref, d.status, d.quantity])).toEqual([['T-1', 'posted', '30.000000'], ['T-2', 'posted', '50.000000']]);
    // A: (18 x 101 + 30 x 102) / 48 = 101.625; B: (12 x 101 + 20 x 102) / 32 = 101.625.
    const filled = (await query('select id, filled_quantity, avg_price from trade_order where id = any($1) order by id', [orders.map((o) => o.id)])).rows;
    expect(filled.map((o) => [o.filled_quantity, Number(o.avg_price)])).toEqual([['48.000000', 101.625], ['32.000000', 101.625]]);
    const txns = (await query("select account_id, quantity, price, brokerage from txn where source = 'order' and account_id = any($1) and status = 'posted' order by trade_date, account_id", [[a.id, b.id]])).rows;
    expect(txns).toEqual([
      { account_id: a.id, quantity: '18.000000', price: '101.000000', brokerage: '6.0000' },
      { account_id: b.id, quantity: '12.000000', price: '101.000000', brokerage: '4.0000' },
      { account_id: a.id, quantity: '30.000000', price: '102.000000', brokerage: '0.0000' },
      { account_id: b.id, quantity: '20.000000', price: '102.000000', brokerage: '0.0000' },
    ]);

    // The same fill again is flagged and skipped, not dealt twice.
    const again = await uploadBatch(ops, 'executions', csvOf([['Block', 'Trade date', 'Quantity', 'Price', 'Reference'], [block.id, '2025-04-01', '10', '101', 't-1']]));
    const [row] = await rowsOf(ops, again.body.id);
    expect(row.errors).toMatchObject([{ path: 'deal_ref', warning: true }]);

    // Deleting the batch cancels both deals: transactions reversed, fills taken back, the block open for dealing again.
    const removed = await removeBatch(ops, checker, up.body.id);
    expect(removed.status).toBe(200);
    const undone = (await dealer.get(`/api/orders/blocks/${block.id}`)).body;
    expect(undone).toMatchObject({ status: 'sent', filled_quantity: '0.000000' });
    expect(undone.deals.map((d) => d.status)).toEqual(['cancelled', 'cancelled']);
    expect((await query("select count(*)::int as n from txn where source = 'order' and account_id = any($1) and status = 'posted' and reverses_txn_id is null and id not in (select reverses_txn_id from txn where reverses_txn_id is not null)", [[a.id, b.id]])).rows[0].n).toBe(0);
  });

  it('asks for a reason when a fill is on the costly side of the limit', async () => {
    const a = await fundedAccount(100000);
    const orders = await tx((t) => createOrders(t, [{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 10, order_type: 'limit', limit_price: '100' }], null));
    await tx((t) => verifyOrders(t, orders.map((o) => o.id), null));
    const [block] = (await dealer.post('/api/orders/blocks', { order_ids: orders.map((o) => o.id) })).body.blocks;
    await dealer.post(`/api/orders/blocks/${block.id}/send`);
    const up = await uploadBatch(ops, 'executions', csvOf([
      ['Block', 'Trade date', 'Quantity', 'Price', 'Limit reason'],
      [block.id, '2025-04-01', '4', '100.5', ''],
      [block.id, '2025-04-01', '6', '100.5', 'Agreed with the fund manager'],
    ]));
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([[2, "outside_limit_reason: The price of 100.5 is above the block's limit of 100. Give the reason it was accepted"]]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve']]) await who.post(`/api/imports/batches/${up.body.id}/${step}`);
    const posted = (await ops.post(`/api/imports/batches/${up.body.id}/post`)).body;
    expect(posted).toMatchObject({ posted_rows: 1, error_rows: 1 });
    expect((await dealer.get(`/api/orders/blocks/${block.id}`)).body.deals.map((d) => [d.quantity, d.outside_limit_reason])).toEqual([['6.000000', 'Agreed with the fund manager']]);
  });
});
