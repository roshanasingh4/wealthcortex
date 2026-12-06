import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { api, loginAs, makeBroker, makeExchange, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { D } from '../../lib/money.js';
import { makeRule } from '../constraints/factories.js';
import { holdingsAsOf } from '../valuation/service.js';
import { buy, fundedAccount, pricedSecurity } from './factories.js';
import { generatePlanOrders } from './plans.js';
import { cancelOrders, createOrders, recheckOrders, verifyOrders } from './service.js';

const db = { query };
let alpha; let admin; let dealer; let manager; let compliance;
const tx = (fn) => withTx(fn);
const make = (orders, options) => tx((t) => createOrders(t, orders, null, options));
const errorsOf = (o) => o.check_result.errors.map((e) => e.message);
const warningsOf = (o) => o.check_result.warnings.map((e) => e.message);
const quantities = async (accounts, security) => {
  const rows = await holdingsAsOf(db, accounts.map((a) => a.id), '2025-12-31');
  return accounts.map((a) => rows.find((r) => r.account_id === a.id && r.security_id === security.id)?.quantity ?? '0.000000');
};

// Alpha Industries is priced at 100. Estimated charges are 0.25% of order value.
afterAll(() => query("update parameter set value = '7' where key = 'order_stale_price_days'"));

beforeAll(async () => {
  await resetDb();
  // These tests check orders today against prices dated 2025; the stale-price warning has its own test.
  await query("update parameter set value = '0' where key = 'order_stale_price_days'");
  const base = await seedBasics();
  alpha = base.equity;
  await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 100, 'manual')", [alpha.id]);
  admin = await api();
  dealer = await loginAs('dealer');
  manager = await loginAs('fund_manager');
  compliance = await loginAs('compliance');
});

describe('pre-trade checks: cash', () => {
  it('counts estimated charges and other open buy orders, and treats pending sale proceeds as a warning', async () => {
    const a = await fundedAccount(100000);
    await buy(a, alpha, 100, 100); // cash 90,000
    const [first] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 800 }]);
    expect(first).toMatchObject({ status: 'draft', est_price: '100.000000', est_value: '80000.0000', has_errors: false, batch_id: null, basis: 'quantity' });
    expect(first.check_result).toMatchObject({ est_charges: '200.0000', errors: [], warnings: [] });

    // 100 more needs 10,000 + 25; the first order has committed 80,200 of the 90,000
    const [second] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 100 }]);
    expect(second.check_result.errors).toMatchObject([{ code: 'insufficient_cash' }]);
    expect(errorsOf(second)).toEqual(['This buy needs 10,025.00 including estimated charges; 9,800.00 is available after other open buy orders']);
    expect(second.check_result.errors[0].overridable).toBeUndefined();
    expect((await tx((t) => verifyOrders(t, [second.id], null))).failed).toMatchObject([{ id: second.id }]);

    await tx((t) => cancelOrders(t, [first.id], 'Entered twice', null));
    const [rechecked] = await tx((t) => recheckOrders(t, [second.id], null));
    expect(rechecked.check_result.errors).toEqual([]);

    // A batch is checked sells first: buy 800 needs 80,200; 79,975 is free after the 100-share order, and the sale brings 4,987.50
    const batch = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 800 }, { account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 50 }]);
    expect(batch.map((o) => o.side)).toEqual(['buy', 'sell']);
    expect(batch[0].batch_id).not.toBeNull();
    expect(batch[1].batch_id).toBe(batch[0].batch_id);
    expect(errorsOf(batch[0])).toEqual([]);
    // The buy also repeats an open buy of the account and faces the sale in the same batch; both are pointed out.
    expect(batch[0].check_result.warnings).toMatchObject([{ code: 'cash_depends_on_sells' }, { code: 'duplicate_order' }, { code: 'opposite_order' }]);
    expect(warningsOf(batch[0])[0]).toBe('Cash covers this buy only once open sell orders are executed: 80,200.00 is needed and 79,975.00 is available now');
    expect(warningsOf(batch[0])[2]).toBe(`This account also has an open sell order in Alpha Industries (order ${batch[1].id}); the two would trade against each other`);
    // even with the sale, another 100 does not fit: 90,000 - 10,025 - 80,200 = -225, plus 4,987.50 expected = 4,762.50 < 10,025
    const [third] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 100 }]);
    expect(errorsOf(third)).toEqual(['This buy needs 10,025.00 including estimated charges; -225.00 is available after other open buy orders, and 4,987.50 more is expected from open sell orders']);
  });

  it('cannot value an order without a price unless it carries a limit price', async () => {
    const a = await fundedAccount(10000);
    const unpriced = await makeSecurity({ name: 'Unlisted Co' });
    const [market, limit] = await make([
      { account_id: a.id, security_id: unpriced.id, side: 'buy', quantity: 10 },
      { account_id: a.id, security_id: unpriced.id, side: 'buy', quantity: 10, order_type: 'limit', limit_price: '50' },
    ]);
    expect(market.check_result.errors).toMatchObject([{ code: 'no_price' }]);
    expect(limit).toMatchObject({ est_value: '500.0000', has_errors: false });
  });
});

describe('pre-trade checks: saleable quantity', () => {
  it('nets open sell orders and frozen quantity off the holding', async () => {
    const a = await fundedAccount(100000);
    await buy(a, alpha, 100, 100);
    const [first] = await make([{ account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 60 }]);
    expect(first.has_errors).toBe(false);
    const [second] = await make([{ account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 50 }]);
    expect(second.check_result.errors).toMatchObject([{ code: 'insufficient_quantity', message: 'Only 40 Alpha Industries can be sold: 100 held, 60 in open sell orders' }]);

    const freeze = await makeRule({ kind: 'freeze_quantity', scope_kind: 'account', scope_id: a.id, target_kind: 'security', target_id: alpha.id, limit_value: '30', limit_unit: 'count' });
    // the refused draft for 50 reserves nothing: 100 held - 60 in the first order - 30 frozen = 10
    const [third] = await make([{ account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 20 }]);
    expect(errorsOf(third)).toEqual(['Only 10 Alpha Industries can be sold: 100 held, 60 in open sell orders, 30 frozen']);
    await tx((t) => cancelOrders(t, [second.id, third.id], 'Too many', null));
    const [fourth] = await make([{ account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 10 }]);
    expect(fourth.check_result.errors).toEqual([]); // 100 held - 60 open - 30 frozen = 10
    const [fifth] = await make([{ account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 1 }]);
    expect(errorsOf(fifth)).toEqual(['Only 0 Alpha Industries can be sold: 100 held, 70 in open sell orders, 30 frozen']);
    await query('delete from constraint_rule where id = $1', [freeze.id]);
  });
});

describe('pre-trade checks: constraints and override', () => {
  it('stores constraint errors as overridable, and only compliance can let the order through', async () => {
    const limit = await makeRule({ kind: 'max_security_pct', limit_value: '50' });
    const size = await makeRule({ kind: 'max_order_value', limit_value: '40000', limit_unit: 'amount', severity: 'warning' });
    const a = await fundedAccount(100000);
    await buy(a, alpha, 100, 100); // 10% of 1,00,000
    const created = await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 450, reason: 'CLIENT', note: 'Top up' });
    expect(created.status).toBe(201);
    const order = created.body;
    expect(order).toMatchObject({ status: 'draft', has_errors: true, error_count: 1, warning_count: 1, reason_code: 'CLIENT', source: 'manual', created_by: manager.user.id });
    expect(order.check_result.errors).toMatchObject([{ code: 'constraint', overridable: true, rule_id: limit.id, actual: '55.000000', limit: '50.000000', message: 'Alpha Industries would be 55% of the portfolio; the limit is 50%' }]);
    expect(warningsOf(order)).toEqual(['This order is worth 45,000; the limit per order is 40,000']);

    const refused = await manager.post('/api/orders/verify', { ids: [order.id] });
    expect(refused.body).toMatchObject({ verified: [], failed: [{ id: order.id, message: 'Alpha Industries would be 55% of the portfolio; the limit is 50%' }] });
    expect((await dealer.post(`/api/orders/${order.id}/override`, { reason: 'ok' })).status).toBe(403);
    expect((await compliance.post(`/api/orders/${order.id}/override`, {})).status).toBe(400);
    const overridden = await compliance.post(`/api/orders/${order.id}/override`, { reason: 'Client mandate allows 60% until June' });
    expect(overridden.status).toBe(200);
    expect(overridden.body).toMatchObject({ has_errors: false, override_by: compliance.user.id, override_reason: 'Client mandate allows 60% until June' });
    expect(overridden.body.check_result.overridden).toMatchObject({ reason: 'Client mandate allows 60% until June' });
    const exception = (await query("select * from constraint_breach where context = 'pre_trade' and account_id = $1", [a.id])).rows;
    expect(exception).toMatchObject([{ rule_id: limit.id, status: 'approved', actual: '55.000000', approved_by: compliance.user.id, note: `Order ${order.id}: Client mandate allows 60% until June` }]);

    const verified = await manager.post('/api/orders/verify', { ids: [order.id] });
    expect(verified.body.failed).toEqual([]);
    expect(verified.body.verified).toMatchObject([{ id: order.id, status: 'verified', verified_by: manager.user.id }]);
    expect(verified.body.verified[0].check_result.overridden).toBeTruthy();

    // A cash error next to the constraint error cannot be overridden: 950 x 100 needs 95,237.50 with 90,000 - 45,112.50 free
    const big = await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 950 });
    expect(big.body.check_result.errors.map((e) => e.code).sort()).toEqual(['constraint', 'insufficient_cash']);
    expect((await compliance.post(`/api/orders/${big.body.id}/override`, { reason: 'x' })).status).toBe(422);
    await query('delete from constraint_rule where id = any($1)', [[limit.id, size.id]]);
  });
});

describe('order routes', () => {
  it('validates the shape before anything is saved', async () => {
    const a = await fundedAccount(1000);
    const post = (body) => manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', ...body });
    const paths = async (body) => (await post(body)).body.error.details.map((d) => d.path);
    expect((await post({ quantity: '1.5' })).status).toBe(400);
    expect(await paths({ quantity: '1.5' })).toEqual(['quantity']);
    expect(await paths({ amount: '500' })).toEqual(['amount']);
    expect(await paths({ quantity: 1, amount: 5 })).toEqual(['quantity', 'amount']);
    expect(await paths({})).toEqual(['quantity']);
    expect(await paths({ quantity: 1, order_type: 'limit' })).toEqual(['limit_price']);
    expect(await paths({ quantity: 1, side: 'hold' })).toEqual(['side']);
    expect(await paths({ quantity: 1, reason: 'NOPE' })).toEqual(['reason_id']);
    const batch = await manager.post('/api/orders', { orders: [{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 1 }, { account_id: a.id, security_id: 999999, side: 'buy', quantity: 1 }] });
    expect(batch.status).toBe(400);
    expect(batch.body.error).toMatchObject({ message: 'Row 2: Choose a security', details: [{ path: 'orders.1.security_id' }] });
    expect((await query('select count(*)::int as n from trade_order where account_id = $1', [a.id])).rows[0].n).toBe(0);
    expect((await (await loginAs('viewer')).post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 1 })).status).toBe(403);
    expect((await manager.get('/api/orders/reasons')).body.map((r) => r.code)).toEqual(['REBALANCE', 'CLIENT', 'MODEL_CHANGE', 'CASH_RAISE', 'DEPLOY', 'REDEEM', 'OTHER']);
  });

  it('previews the checks, updates a draft, lists with counts and cancels with a reason', async () => {
    const a = await fundedAccount(10000);
    const preview = await manager.post('/api/orders/check', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 200 });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ est_value: '20000.0000', check_result: { errors: [{ code: 'insufficient_cash' }] } });
    const order = (await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 200 })).body;
    expect(order.has_errors).toBe(true);

    const changed = await manager.put(`/api/orders/${order.id}`, { quantity: 50, note: 'Smaller' });
    expect(changed.body).toMatchObject({ quantity: '50.000000', est_value: '5000.0000', has_errors: false, note: 'Smaller', status: 'draft' });
    expect((await manager.get(`/api/orders/${order.id}`)).body.id).toBe(order.id);

    const list = await manager.get('/api/orders', { scope_kind: 'account', scope_id: a.id, status: 'draft' });
    expect(list.body).toMatchObject({ total: 1, counts: { draft: 1 } });
    expect(list.body.rows[0]).toMatchObject({ account_code: a.code, security_name: 'Alpha Industries' });

    expect((await manager.post('/api/orders/verify', { ids: [order.id] })).body.verified).toHaveLength(1);
    expect((await manager.put(`/api/orders/${order.id}`, { quantity: 10 })).status).toBe(422);
    expect((await manager.post('/api/orders/cancel', { ids: [order.id] })).status).toBe(400);
    const cancelled = await manager.post('/api/orders/cancel', { ids: [order.id], reason: 'Client changed their mind' });
    expect(cancelled.body.orders).toMatchObject([{ status: 'cancelled', cancel_reason: 'Client changed their mind' }]);
    expect((await manager.post('/api/orders/cancel', { ids: [order.id], reason: 'again' })).status).toBe(422);
    expect((await manager.get('/api/orders', { scope_kind: 'account', scope_id: a.id })).body.counts).toEqual({ cancelled: 1 });
  });
});

describe('blocks, deals and allocation', () => {
  let d1; let d2; let d3; let orders; let block; let limitBlock; let broker; let exchange; let deal1; let deal2;

  it('groups verified orders into blocks by security, side, order type and limit', async () => {
    d1 = await fundedAccount(100000, { name: 'Dealing One' });
    d2 = await fundedAccount(50000, { name: 'Dealing Two' });
    d3 = await fundedAccount(20000, { name: 'Dealing Three' });
    broker = await makeBroker({ name: 'Northfield Broking' });
    exchange = await makeExchange({ name: 'Sample Exchange' });
    const created = await dealer.post('/api/orders', { orders: [
      { account_id: d1.id, security_id: alpha.id, side: 'buy', quantity: 100, reason: 'MODEL_CHANGE' },
      { account_id: d2.id, security_id: alpha.id, side: 'buy', quantity: 50 },
      { account_id: d3.id, security_id: alpha.id, side: 'buy', quantity: 50 },
      { account_id: d1.id, security_id: alpha.id, side: 'buy', quantity: 10, order_type: 'limit', limit_price: 99 },
    ] });
    expect(created.status).toBe(201);
    orders = created.body.orders;
    expect(orders.every((o) => !o.has_errors && o.batch_id === created.body.batch_id)).toBe(true);
    const ids = orders.map((o) => o.id);

    expect((await dealer.post('/api/orders/blocks', { order_ids: ids, broker_id: broker.id })).status).toBe(422); // not verified yet
    expect((await manager.post('/api/orders/verify', { ids })).body.verified).toHaveLength(4);
    expect((await manager.post('/api/orders/blocks', { order_ids: ids })).status).toBe(403);
    const blocked = await dealer.post('/api/orders/blocks', { order_ids: ids, broker_id: broker.id, exchange_id: exchange.id });
    expect(blocked.status).toBe(201);
    expect(blocked.body.blocks).toHaveLength(2);
    [block, limitBlock] = blocked.body.blocks;
    expect(block).toMatchObject({ side: 'buy', order_type: 'market', basis: 'quantity', total_quantity: '200.000000', open_quantity: '200.000000', status: 'open', order_count: 3, broker_name: 'Northfield Broking' });
    expect(block.orders.map((o) => [o.id, o.status])).toEqual(ids.slice(0, 3).map((id) => [id, 'blocked']));
    expect(limitBlock).toMatchObject({ order_type: 'limit', limit_price: '99.000000', total_quantity: '10.000000', order_count: 1 });
  });

  it('sends the block and produces the broker file', async () => {
    const early = await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 10, price: 100 });
    expect(early.status).toBe(422);
    expect(early.body.error.message).toBe('Send the block to the broker before entering a deal');
    const sent = await dealer.post(`/api/orders/blocks/${block.id}/send`);
    expect(sent.body).toMatchObject({ status: 'sent', sent_by: dealer.user.id });
    expect(sent.body.orders.every((o) => o.status === 'sent')).toBe(true);
    expect((await dealer.post(`/api/orders/blocks/${block.id}/send`)).status).toBe(422);
    const csv = await dealer.get(`/api/orders/blocks/${block.id}/export.csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.trim().split('\n')).toEqual([
      'block_id,broker_code,exchange_code,security_code,isin,security_name,side,order_type,limit_price,quantity,amount,accounts',
      `${block.id},${broker.code},${exchange.code},${alpha.code},,Alpha Industries,BUY,MARKET,,200,,3`,
    ]);
    expect((await dealer.get('/api/orders/blocks', { status: 'sent' })).body.rows.map((b) => b.id)).toEqual([block.id]);
  });

  it('allocates a partial deal pro-rata in whole units with totals equal to the deal', async () => {
    const tooBig = await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 201, price: 102 });
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.error.message).toBe('The deal is for 201 but only 200 of the block is open');
    expect((await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 10.5, price: 102 })).status).toBe(400);
    const entered = await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', settle_date: '2025-04-02', quantity: 101, price: 102, brokerage: '10.01', taxes: '3.33', other_charges: '1', deal_ref: 'NB-7781' });
    expect(entered.status).toBe(201);
    deal1 = entered.body;
    expect(deal1).toMatchObject({ status: 'entered', quantity: '101.000000', price: '102.000000' });
    expect((await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 10, price: 102 })).status).toBe(422); // one unposted deal at a time

    const preview = await dealer.get(`/api/orders/deals/${deal1.id}/allocation`);
    // 101 of 200 over 100 / 50 / 50: 50.5, 25.25, 25.25 -> 50, 25, 25 and the odd unit to the largest order
    expect(preview.body.allocations.map((a) => [a.account_code, a.quantity, a.brokerage, a.taxes, a.other_charges])).toEqual([
      [d1.code, '51.000000', '5.0546', '1.6814', '0.5050'], [d2.code, '25.000000', '2.4777', '0.8243', '0.2475'], [d3.code, '25.000000', '2.4777', '0.8243', '0.2475'],
    ]);
    expect(preview.body.totals).toEqual({ quantity: '101.000000', gross_amount: '10302.0000', brokerage: '10.0100', taxes: '3.3300', other_charges: '1.0000', accrued_interest: '0.0000' });
    expect((await query('select count(*)::int as n from deal_allocation where deal_id = $1', [deal1.id])).rows[0].n).toBe(0); // a preview saves nothing
    const saved = await dealer.post(`/api/orders/deals/${deal1.id}/allocate`);
    expect(saved.body.deal.status).toBe('allocated');
    expect(saved.body.allocations).toHaveLength(3);
  });

  it('posts one transaction per allocation and updates fills', async () => {
    expect((await manager.post(`/api/orders/deals/${deal1.id}/post`)).status).toBe(403);
    const posted = await dealer.post(`/api/orders/deals/${deal1.id}/post`);
    expect(posted.status).toBe(200);
    expect(posted.body.deal).toMatchObject({ status: 'posted', posted_by: dealer.user.id });
    expect(posted.body.block).toMatchObject({ status: 'part_filled', filled_quantity: '101.000000', open_quantity: '99.000000' });
    expect(posted.body.block.orders.map((o) => [o.status, o.filled_quantity, o.avg_price])).toEqual([
      ['part_filled', '51.000000', '102.000000'], ['part_filled', '25.000000', '102.000000'], ['part_filled', '25.000000', '102.000000'],
    ]);
    const txns = (await query(`select t.*, tt.code as type from txn t join txn_type tt on tt.id = t.txn_type_id where t.source = 'order' and t.account_id = any($1) order by t.id`, [[d1.id, d2.id, d3.id]])).rows;
    expect(txns.map((t) => [t.account_id, t.type, t.quantity, t.price, t.trade_date, t.settle_date, t.status, t.broker_id])).toEqual([
      [d1.id, 'BUY', '51.000000', '102.000000', '2025-04-01', '2025-04-02', 'posted', broker.id],
      [d2.id, 'BUY', '25.000000', '102.000000', '2025-04-01', '2025-04-02', 'posted', broker.id],
      [d3.id, 'BUY', '25.000000', '102.000000', '2025-04-01', '2025-04-02', 'posted', broker.id],
    ]);
    // 51 x 102 + 5.0546 + 1.6814 + 0.5050 = 5,209.2410; in all 101 x 102 + 14.34 = 10,316.34
    expect(txns[0].net_amount).toBe('-5209.2410');
    expect(txns.reduce((s, t) => s.plus(D(t.net_amount)), D(0)).toFixed(4)).toBe('-10316.3400');
    const linked = posted.body.allocations.map((a) => a.txn_id);
    expect(linked).toEqual(txns.map((t) => t.id));
    expect(txns[0].source_ref).toBe(`deal_allocation:${posted.body.allocations[0].id}`);
    expect(await quantities([d1, d2, d3], alpha)).toEqual(['51.000000', '25.000000', '25.000000']);
    expect((await dealer.post(`/api/orders/deals/${deal1.id}/post`)).status).toBe(422);
  });

  it('fills the rest with a second deal at another price and averages the price per order', async () => {
    expect((await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-02', quantity: 100, price: 104 })).status).toBe(422);
    deal2 = (await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-02', quantity: 99, price: 104, brokerage: '9.90' })).body;
    const posted = await dealer.post(`/api/orders/deals/${deal2.id}/post`); // allocates on the way
    expect(posted.body.allocations.map((a) => a.quantity)).toEqual(['49.000000', '25.000000', '25.000000']);
    expect(posted.body.block).toMatchObject({ status: 'filled', filled_quantity: '200.000000', open_quantity: '0.000000' });
    // order 1: (51 x 102 + 49 x 104) / 100 = 102.98; the others (25 x 102 + 25 x 104) / 50 = 103
    expect(posted.body.block.orders.map((o) => [o.status, o.filled_quantity, o.avg_price])).toEqual([
      ['filled', '100.000000', '102.980000'], ['filled', '50.000000', '103.000000'], ['filled', '50.000000', '103.000000'],
    ]);
    expect(await quantities([d1, d2, d3], alpha)).toEqual(['100.000000', '50.000000', '50.000000']);
    expect((await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-03', quantity: 1, price: 104 })).status).toBe(422);
  });

  it('cancelling a posted deal reverses its transactions and takes the fills back', async () => {
    expect((await dealer.post(`/api/orders/deals/${deal2.id}/cancel`, {})).status).toBe(400);
    const cancelled = await dealer.post(`/api/orders/deals/${deal2.id}/cancel`, { reason: 'Broker booked the wrong contract' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.deal).toMatchObject({ status: 'cancelled', cancel_reason: 'Broker booked the wrong contract' });
    expect(cancelled.body.block).toMatchObject({ status: 'part_filled', filled_quantity: '101.000000' });
    expect(cancelled.body.block.orders.map((o) => [o.status, o.filled_quantity, o.avg_price])).toEqual([
      ['part_filled', '51.000000', '102.000000'], ['part_filled', '25.000000', '102.000000'], ['part_filled', '25.000000', '102.000000'],
    ]);
    const statuses = (await query('select t.status from deal_allocation da join txn t on t.id = da.txn_id where da.deal_id = $1', [deal2.id])).rows.map((r) => r.status);
    expect(statuses).toEqual(['reversed', 'reversed', 'reversed']);
    expect(await quantities([d1, d2, d3], alpha)).toEqual(['51.000000', '25.000000', '25.000000']);
    expect((await dealer.post(`/api/orders/deals/${deal2.id}/cancel`, { reason: 'again' })).status).toBe(422);
  });

  it('prints a deal ticket and reports the allocation log', async () => {
    const pdf = await dealer.get(`/api/orders/deals/${deal1.id}/ticket.pdf`).buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.body.length).toBeGreaterThan(1000);

    const accountIds = [d1.id, d2.id, d3.id];
    const log = await getReport('trade-allocation-log').run(db, { accountIds, params: { from: '2025-04-01', to: '2025-04-30' } });
    expect(log.rows).toHaveLength(6);
    expect(log.rows[0]).toMatchObject({ deal_id: deal1.id, deal_ref: 'NB-7781', deal_status: 'posted', account_code: d1.code, quantity: '51.000000', gross_amount: '5202.0000', broker_name: 'Northfield Broking' });
    const open = await getReport('open-orders').run(db, { accountIds });
    expect(open.rows.map((r) => r.status)).toEqual(['Part filled', 'Part filled', 'Part filled', 'In a block']);
    expect(open.rows[0]).toMatchObject({ side: expect.stringMatching(/^(Buy|Sell)$/), order_type: expect.stringMatching(/^(Market|Limit)$/) });
    const all = await getReport('order-log').run(db, { accountIds, params: { from: '2000-01-01', to: '2100-01-01' } });
    expect(all.rows).toHaveLength(4);
  });

  it('closes a part-filled block at what was filled, and a cancelled blocked order leaves its block', async () => {
    const closed = await dealer.post(`/api/orders/blocks/${block.id}/cancel`, { reason: 'Day order expired' });
    expect(closed.body).toMatchObject({ status: 'filled', total_quantity: '101.000000' });
    expect(closed.body.orders.map((o) => [o.status, o.filled_quantity])).toEqual([['filled', '51.000000'], ['filled', '25.000000'], ['filled', '25.000000']]);

    const gone = await dealer.post('/api/orders/cancel', { ids: [orders[3].id], reason: 'Limit no longer wanted' });
    expect(gone.body.orders[0]).toMatchObject({ status: 'cancelled', block_id: null });
    expect((await dealer.get(`/api/orders/blocks/${limitBlock.id}`)).body).toMatchObject({ status: 'cancelled', order_count: 0 });
  });

  it('sells through the same path and an unfilled block can be withdrawn', async () => {
    const [sell] = await make([{ account_id: d1.id, security_id: alpha.id, side: 'sell', quantity: 40 }]);
    expect(sell.has_errors).toBe(false);
    await manager.post('/api/orders/verify', { ids: [sell.id] });
    let [b] = (await dealer.post('/api/orders/blocks', { order_ids: [sell.id], broker_id: broker.id })).body.blocks;
    await dealer.post(`/api/orders/blocks/${b.id}/send`);
    const withdrawn = await dealer.post(`/api/orders/blocks/${b.id}/cancel`, { reason: 'Wrong broker' });
    expect(withdrawn.body).toMatchObject({ status: 'cancelled', order_count: 0 });
    expect((await dealer.get(`/api/orders/${sell.id}`)).body).toMatchObject({ status: 'verified', block_id: null });

    [b] = (await dealer.post('/api/orders/blocks', { order_ids: [sell.id], broker_id: broker.id })).body.blocks;
    await dealer.post(`/api/orders/blocks/${b.id}/send`);
    const deal = (await dealer.post(`/api/orders/blocks/${b.id}/deals`, { trade_date: '2025-04-10', quantity: 40, price: 110, brokerage: 11 })).body;
    const posted = await dealer.post(`/api/orders/deals/${deal.id}/post`);
    expect(posted.body.block).toMatchObject({ status: 'filled', side: 'sell' });
    const t = (await query('select t.net_amount, tt.code from txn t join txn_type tt on tt.id = t.txn_type_id where t.id = $1', [posted.body.allocations[0].txn_id])).rows[0];
    expect(t).toEqual({ net_amount: '4389.0000', code: 'SELL' }); // 40 x 110 - 11
    expect(await quantities([d1], alpha)).toEqual(['11.000000']);
  });
});

describe('systematic plans', () => {
  let p; let fund; let liquid; let sip; let stp;

  it('validates a plan and works out its first run date', async () => {
    p = await fundedAccount(50000, { name: 'Plan Account' });
    fund = await pricedSecurity(20, { subtype: 'MF_EQ_OPEN', name: 'Sample Growth Fund', fund_option: 'growth' });
    liquid = await pricedSecurity(10, { subtype: 'MF_LIQUID', name: 'Sample Liquid Fund', fund_option: 'growth' });
    await buy(p, liquid, 1000, 10); // cash 40,000
    const post = (body) => admin.post('/api/systematic-plans', { account_id: p.id, kind: 'sip', security_id: fund.id, amount: '5000', start_date: '2025-01-10', ...body });
    expect((await post({ security_id: alpha.id })).body.error.details).toMatchObject([{ path: 'security_id', message: 'Choose a fund' }]);
    expect((await post({ kind: 'stp' })).body.error.details).toMatchObject([{ path: 'target_security_id' }]);
    expect((await post({ end_date: '2025-01-01' })).status).toBe(400);

    sip = (await post({ frequency: 'monthly', day_of_month: 5 })).body;
    expect(sip).toMatchObject({ status: 'active', next_run_date: '2025-02-05', last_run_date: null, target_security_id: null });
    // weekly from Monday 3 Feb, ending on the 5th: exactly one run
    stp = (await post({ kind: 'stp', security_id: liquid.id, target_security_id: fund.id, amount: '2000', frequency: 'weekly', start_date: '2025-02-03', end_date: '2025-02-05' })).body;
    expect(stp).toMatchObject({ next_run_date: '2025-02-03', day_of_month: null });
    // A plan is named by what it does, for whom and in which fund, not by a stored code and a row number.
    const names = (await admin.get('/api/systematic-plans', { lookup: 1 })).body;
    expect((names.rows ?? names).map((r) => r.label).sort()).toEqual([`SIP, ${p.code}, Sample Growth Fund`, `STP, ${p.code}, Sample Liquid Fund`]);
    const moved = await admin.put(`/api/systematic-plans/${sip.id}`, { day_of_month: 8 }); // 8 Feb 2025 is a Saturday
    expect(moved.body.next_run_date).toBe('2025-02-10');
    expect((await admin.put(`/api/systematic-plans/${sip.id}`, { day_of_month: 5 })).body.next_run_date).toBe('2025-02-05');
    expect((await admin.get('/api/orders/plans', { status: 'active' })).body.rows.map((r) => [r.kind, r.security_name, r.target_security_name])).toEqual([
      ['stp', 'Sample Liquid Fund', 'Sample Growth Fund'], ['sip', 'Sample Growth Fund', null],
    ]);
  });

  it('creates amount-based orders for the plans that are due and moves them on', async () => {
    const run = await tx((t) => generatePlanOrders(t, '2025-02-04', null));
    expect(run).toMatchObject({ plans: 1, orders: 2, completed: 1, failed: [] });
    const made = (await query('select * from trade_order where id = any($1) order by id', [run.order_ids])).rows;
    expect(made.map((o) => [o.side, o.security_id, o.amount, o.quantity, o.source, o.source_ref, o.status, o.order_date])).toEqual([
      ['sell', liquid.id, '2000.0000', null, 'plan', String(stp.id), 'draft', '2025-02-04'],
      ['buy', fund.id, '2000.0000', null, 'plan', String(stp.id), 'draft', '2025-02-04'],
    ]);
    expect(made[0].check_result).toMatchObject({ est_quantity: '200.000000', errors: [] });
    expect(made[0].batch_id).toBe(made[1].batch_id);
    expect((await query('select status, next_run_date, last_run_date from systematic_plan where id = $1', [stp.id])).rows[0]).toEqual({ status: 'completed', next_run_date: null, last_run_date: '2025-02-04' });

    const viaRoute = await admin.post('/api/orders/plans/run-due', { date: '2025-02-05' });
    expect(viaRoute.body).toMatchObject({ plans: 1, orders: 1, completed: 0 });
    expect((await query('select status, next_run_date, last_run_date from systematic_plan where id = $1', [sip.id])).rows[0]).toEqual({ status: 'active', next_run_date: '2025-03-05', last_run_date: '2025-02-05' });
    expect((await admin.post('/api/orders/plans/run-due', { date: '2025-02-05' })).body).toMatchObject({ plans: 0, orders: 0 });
    expect((await query("select status, summary from job_run where job = 'plan_orders' order by id desc limit 1")).rows[0]).toMatchObject({ status: 'done', summary: { plans: 0 } });

    const order = (await admin.get(`/api/orders/${viaRoute.body.order_ids[0]}`)).body;
    expect(order).toMatchObject({ basis: 'amount', amount: '5000.0000', quantity: null, side: 'buy', reason_code: 'DEPLOY', est_value: '5000.0000', has_errors: false });
    expect(order.check_result.est_quantity).toBe('250.000000');
  });

  it('an amount order is blocked by amount and filled in units', async () => {
    const order = (await admin.get('/api/orders', { scope_kind: 'account', scope_id: p.id, source: 'plan', side: 'buy', q: 'Growth' })).body.rows.find((o) => o.amount === '5000.0000');
    await admin.post('/api/orders/verify', { ids: [order.id] });
    const [b] = (await admin.post('/api/orders/blocks', { order_ids: [order.id] })).body.blocks;
    expect(b).toMatchObject({ basis: 'amount', total_amount: '5000.0000', open_amount: '5000.0000', open_quantity: null });
    await admin.post(`/api/orders/blocks/${b.id}/send`);
    const over = await admin.post(`/api/orders/blocks/${b.id}/deals`, { trade_date: '2025-02-06', quantity: 300, price: 20 });
    expect(over.status).toBe(422);
    expect(over.body.error.message).toBe('The deal is worth 6,000.00 but only 5,000.00 of the block is open');
    const deal = (await admin.post(`/api/orders/blocks/${b.id}/deals`, { trade_date: '2025-02-06', quantity: '249.9875', price: '20.0010' })).body; // 4,999.9999...
    const posted = await admin.post(`/api/orders/deals/${deal.id}/post`);
    expect(posted.body.allocations).toMatchObject([{ quantity: '249.987500', account_code: p.code }]);
    expect(posted.body.block).toMatchObject({ status: 'filled', filled_quantity: '249.987500', filled_amount: '5000.0000' });
    expect(posted.body.block.orders[0]).toMatchObject({ status: 'filled', filled_quantity: '249.987500', avg_price: '20.001000' });
    expect(await quantities([p], fund)).toEqual(['249.987500']);
  });
});

describe('the date orders are checked as of', () => {
  it('verify, recheck and edit take as_of, and default to the processing date when the books run ahead of the calendar', async () => {
    // A security whose only price is dated in the future, as in a database kept ahead of today.
    const future = await makeSecurity({ name: 'Horizon Metals' });
    await query("insert into price (security_id, date, close, source) values ($1, '2099-01-05', 50, 'manual')", [future.id]);
    const a = await fundedAccount(100000);
    const firmDate = (await query('select processing_date from firm order by id limit 1')).rows[0].processing_date;

    const created = await manager.post('/api/orders', { account_id: a.id, security_id: future.id, side: 'buy', quantity: 100, as_of: '2099-01-06' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'draft', has_errors: false, est_price: '50.000000' });
    expect(created.body.check_result.as_of).toBe('2099-01-06');

    // An explicit as_of is passed through to the checks.
    const early = await manager.post('/api/orders/recheck', { ids: [created.body.id], as_of: '2098-12-31' });
    expect(early.body.orders[0].check_result).toMatchObject({ as_of: '2098-12-31', errors: [expect.objectContaining({ code: 'no_price' })] });
    expect((await manager.post('/api/orders/verify', { ids: [created.body.id], as_of: '2098-12-31' })).body).toMatchObject({ verified: [], failed: [expect.objectContaining({ id: created.body.id })] });
    expect((await manager.post('/api/orders/verify', { ids: [created.body.id], as_of: 'soon' })).status).toBe(400);

    // Without as_of: today has no price for this security, so the firm's processing date is used; it is still too early here.
    const byDefault = await manager.post('/api/orders/recheck', { ids: [created.body.id] });
    expect(byDefault.body.orders[0].check_result.as_of).toBe(firmDate);
    try {
      // With the processing date ahead of today, that is the date used, and the order verifies.
      await query("update firm set processing_date = '2099-01-07'");
      const ahead = await manager.post('/api/orders/recheck', { ids: [created.body.id] });
      expect(ahead.body.orders[0].check_result).toMatchObject({ as_of: '2099-01-07', errors: [] });
      const edited = await manager.put(`/api/orders/${created.body.id}`, { quantity: 120 });
      expect(edited.body.check_result.as_of).toBe('2099-01-07');
      const verified = await manager.post('/api/orders/verify', { ids: [created.body.id] });
      expect(verified.body.verified.map((o) => [o.id, o.status, o.check_result.as_of])).toEqual([[created.body.id, 'verified', '2099-01-07']]);
    } finally {
      await query('update firm set processing_date = $1', [firmDate]);
    }
    // A security priced before today keeps today as the default, as before.
    const usual = await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 1 });
    expect(usual.body.check_result.as_of).toBe(new Date().toISOString().slice(0, 10));
  });
});
