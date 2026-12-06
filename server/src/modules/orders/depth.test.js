// Order validity, price checks, fitting to cash and holdings, family cross trades, deals with accrued interest and
// outside the limit, the broker file, and plans that end after a number of instalments.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import { loginAs, makeAccount, makeBond, makeBroker, makeFamilyGroup, makeOwner, makePrice, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { allocate } from './engine.js';
import { buy, fundedAccount, pricedSecurity } from './factories.js';
import { generatePlanOrders } from './plans.js';
import { blockOrders, createOrders, expireOrders, fitOrders, verifyOrders } from './service.js';

const db = { query };
let alpha; let dealer; let manager; let checker;
const tx = (fn) => withTx(fn);
const make = (orders, options, user = null) => tx((t) => createOrders(t, orders, user, options));
const codes = (list) => list.map((e) => e.code);
const param = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);

// Alpha Industries is priced at 100 on 1 Jan 2025. Estimated charges are 0.25% of order value.
beforeAll(async () => {
  await resetDb();
  await param('order_stale_price_days', '0');
  const base = await seedBasics();
  alpha = base.equity;
  await makePrice(alpha.id, '2025-01-01', '100');
  dealer = await loginAs('dealer');
  manager = await loginAs('fund_manager');
  checker = await loginAs('checker');
});
afterAll(async () => {
  await param('order_stale_price_days', '7');
  await param('order_verify_four_eyes', 'false');
  await param('order_limit_price_band_pct', '20');
});

describe('price checks', () => {
  it('questions a limit more than the band away from the last price, and stops it on the costly side', async () => {
    const a = await fundedAccount(1000000);
    await buy(a, alpha, 100, 100);
    const order = (o) => ({ account_id: a.id, security_id: alpha.id, order_type: 'limit', quantity: 10, ...o });
    const [high, low, cheapSale, dearSale, edge] = await make([
      order({ side: 'buy', limit_price: '125' }), order({ side: 'buy', limit_price: '75' }), order({ side: 'sell', limit_price: '70' }),
      order({ side: 'sell', limit_price: '130' }), order({ side: 'buy', limit_price: '120' }),
    ]);
    // 125 is 25% above 100: a buy would overpay, so it is an error. 75 is 25% below: the buy may simply not trade.
    expect(high.check_result.errors).toEqual([{ code: 'limit_price_band', message: 'The limit of 125 is 25% above the last price of 100; more than 20% away is questioned. Correct the limit price' }]);
    expect(low.check_result.errors).toEqual([]);
    expect(low.check_result.warnings.find((w) => w.code === 'limit_price_band').message).toBe('The limit of 75 is 25% below the last price of 100; more than 20% away is questioned. The order may not trade');
    expect(codes(cheapSale.check_result.errors)).toEqual(['limit_price_band']);
    expect(codes(dearSale.check_result.errors)).toEqual([]);
    expect(codes(dearSale.check_result.warnings)).toContain('limit_price_band');
    // exactly 20% away is inside the band
    expect(codes([...edge.check_result.errors, ...edge.check_result.warnings])).not.toContain('limit_price_band');
    expect((await tx((t) => verifyOrders(t, [high.id], null))).failed).toMatchObject([{ id: high.id }]);
    // With the check switched off the same order passes.
    await param('order_limit_price_band_pct', '0');
    expect((await tx((t) => verifyOrders(t, [high.id], null))).verified).toMatchObject([{ id: high.id, status: 'verified' }]);
    await param('order_limit_price_band_pct', '20');
  });

  it('warns when a market order is valued at an old price', async () => {
    await param('order_stale_price_days', '7');
    const a = await fundedAccount(100000);
    const one = { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 10 };
    // priced 1 Jan: 7 days later is still inside the window, 19 days later is not
    const [fresh] = await make([one], { asOf: '2025-01-08' });
    expect(codes(fresh.check_result.warnings)).not.toContain('stale_price');
    expect(fresh.check_result.price_date).toBe('2025-01-01');
    const [old] = await make([{ ...one, quantity: 5 }], { asOf: '2025-01-20' });
    expect(old.check_result.warnings.find((w) => w.code === 'stale_price').message)
      .toBe('Alpha Industries was last priced on 2025-01-01, 19 days before 2025-01-20; the value of this order is an estimate from that price');
    // a limit order carries its own price
    const [limit] = await make([{ ...one, quantity: 3, order_type: 'limit', limit_price: '101' }], { asOf: '2025-01-20' });
    expect(codes(limit.check_result.warnings)).not.toContain('stale_price');
    await param('order_stale_price_days', '0');
  });
});

describe('validity date', () => {
  it('keeps an order good through its date, then stops and cancels it', async () => {
    const a = await fundedAccount(100000);
    const one = { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 10 };
    await expect(make([{ ...one, valid_until: '2025-01-09' }], { asOf: '2025-01-10' })).rejects.toMatchObject({ details: [{ path: 'valid_until', message: 'Cannot be before 2025-01-10' }] });
    await expect(make([{ ...one, valid_until: 'soon' }], { asOf: '2025-01-10' })).rejects.toMatchObject({ details: [{ path: 'valid_until', message: 'Must be a date (YYYY-MM-DD)' }] });
    const [order] = await make([{ ...one, valid_until: '2025-01-15' }], { asOf: '2025-01-10' });
    const [open] = await make([{ ...one, quantity: 20 }], { asOf: '2025-01-10' });
    expect(order).toMatchObject({ valid_until: '2025-01-15', has_errors: false });

    // On the 15th it can still be verified; on the 16th the re-check stops it.
    const late = await tx((t) => verifyOrders(t, [order.id], null, { asOf: '2025-01-16' }));
    expect(late.failed).toMatchObject([{ id: order.id, message: 'This order was valid until 2025-01-15. Cancel it, or change the date if the instruction still stands' }]);
    const onTime = await tx((t) => verifyOrders(t, [order.id], null, { asOf: '2025-01-15' }));
    expect(onTime.verified).toMatchObject([{ id: order.id, status: 'verified' }]);
    // A verified order past its date cannot be handed to the dealer (today is long after it).
    await expect(tx((t) => blockOrders(t, [order.id], {}, null))).rejects.toMatchObject({ status: 422, message: `Order ${order.id} was valid until 2025-01-15. Cancel it, or have its date changed, before blocking` });

    expect(await tx((t) => expireOrders(t, '2025-01-15', manager.user))).toMatchObject({ expired: 0 });
    expect(await tx((t) => expireOrders(t, '2025-01-16', manager.user))).toEqual({ date: '2025-01-16', expired: 1, order_ids: [order.id] });
    const { rows } = await query('select id, status, cancel_reason, expired_at is not null as expired from trade_order where id = any($1) order by id', [[order.id, open.id]]);
    expect(rows).toEqual([
      { id: order.id, status: 'cancelled', cancel_reason: 'Validity ended on 2025-01-15', expired: true },
      { id: open.id, status: 'draft', cancel_reason: null, expired: false },
    ]);
    expect((await query("select action, user_id from audit_log where entity = 'trade_order' and entity_id = $1 and action = 'expire'", [order.id])).rows).toEqual([{ action: 'expire', user_id: manager.user.id }]);
    expect(await tx((t) => expireOrders(t, '2025-01-16', manager.user))).toMatchObject({ expired: 0 });
  });

  it('takes the date through the routes and keeps expiry of the whole firm from limited users', async () => {
    const a = await fundedAccount(100000);
    const created = await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 1, valid_until: '2099-12-31' });
    expect(created.body.valid_until).toBe('2099-12-31');
    const changed = await manager.put(`/api/orders/${created.body.id}`, { valid_until: '2099-06-30' });
    expect(changed.body.valid_until).toBe('2099-06-30');
    expect((await manager.put(`/api/orders/${created.body.id}`, { valid_until: null })).body.valid_until).toBeNull();
    expect((await manager.post('/api/orders/expire', {})).status).toBe(403);
    const limited = await loginAs('operations');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: a.id });
    expect((await limited.post('/api/orders/expire', { date: '2025-01-16' })).status).toBe(403);
    expect((await (await loginAs('operations')).post('/api/orders/expire', { date: '2025-01-16' })).body).toMatchObject({ expired: 0 });
  });
});

describe('four eyes on verification', () => {
  it('when switched on, whoever raised or changed an order cannot verify it', async () => {
    const a = await fundedAccount(100000);
    const order = (await manager.post('/api/orders', { account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 10 })).body;
    await param('order_verify_four_eyes', 'true');
    const own = await manager.post('/api/orders/verify', { ids: [order.id] });
    expect(own.body).toMatchObject({ verified: [], failed: [{ id: order.id, message: 'You raised or changed this order, so someone else has to verify it', errors: [{ code: 'four_eyes' }] }] });
    const other = await checker.post('/api/orders/verify', { ids: [order.id] });
    expect(other.body.verified).toMatchObject([{ id: order.id, status: 'verified', verified_by: checker.user.id }]);
    await param('order_verify_four_eyes', 'false');
  });
});

describe('orders across a family', () => {
  it('points out when one account of a family would buy what another is selling', async () => {
    const family = await makeFamilyGroup({ name: 'Sample Family One' });
    const mk = async (name) => {
      const account = await makeAccount({ name, owner_id: (await makeOwner({ family_group_id: family.id })).id });
      await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-01-02', gross_amount: '100000' });
      return account;
    };
    const seller = await mk('Family Seller');
    const buyer = await mk('Family Buyer');
    const outsider = await fundedAccount(100000);
    await buy(seller, alpha, 100, 100);
    const [sell] = await make([{ account_id: seller.id, security_id: alpha.id, side: 'sell', quantity: 40 }]);
    expect(codes(sell.check_result.warnings)).toEqual([]);
    const [crossing] = await make([{ account_id: buyer.id, security_id: alpha.id, side: 'buy', quantity: 40 }]);
    expect(crossing.check_result.warnings).toEqual([{ code: 'cross_trade', message: `Another account of the same family (${seller.code}) has an open sell order in Alpha Industries. Check that the family is not trading with itself` }]);
    expect(crossing.has_errors).toBe(false);
    const [unrelated] = await make([{ account_id: outsider.id, security_id: alpha.id, side: 'buy', quantity: 40 }]);
    expect(codes(unrelated.check_result.warnings)).toEqual([]);
    // Same account, same side again: a repeat.
    const [repeat] = await make([{ account_id: buyer.id, security_id: alpha.id, side: 'buy', quantity: 5 }]);
    expect(repeat.check_result.warnings.find((w) => w.code === 'duplicate_order').message).toBe(`This account already has an open buy order in Alpha Industries (order ${crossing.id})`);
  });
});

describe('fitting orders to cash and holdings', () => {
  it('cuts a buy to the cash there is and a sell to what can be sold', async () => {
    const a = await fundedAccount(100000);
    // 1,200 x 100 = 1,20,000 + 0.25% = 1,20,300 against 1,00,000.
    const [big] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 1200 }]);
    expect(big.check_result).toMatchObject({ available_cash: '100000.0000', errors: [{ code: 'insufficient_cash' }] });
    const out = await tx((t) => fitOrders(t, [big.id], manager.user));
    // 1,00,000 / 1.0025 = 99,750.62 -> 997 shares = 99,700 + 249.25 charges = 99,949.25
    expect(out.fitted).toEqual([{ id: big.id, field: 'quantity', from: '1200.000000', to: '997.000000' }]);
    expect(out.orders[0]).toMatchObject({ quantity: '997.000000', est_value: '99700.0000', has_errors: false });
    expect(out.orders[0].check_result.est_charges).toBe('249.2500');
    expect((await query("select after from audit_log where entity = 'trade_order' and entity_id = $1 and action = 'update'", [big.id])).rows[0].after).toMatchObject({ quantity: '997.000000', fitted_to: 'cash' });
    // Nothing left to adjust the second time.
    expect((await tx((t) => fitOrders(t, [big.id], manager.user))).unchanged).toEqual([{ id: big.id, message: 'Nothing to adjust: the order passes its checks' }]);

    const b = await fundedAccount(100000);
    await buy(b, alpha, 100, 100);
    const [held] = await make([{ account_id: b.id, security_id: alpha.id, side: 'sell', quantity: 30 }]);
    const [tooMany] = await make([{ account_id: b.id, security_id: alpha.id, side: 'sell', quantity: 150 }]);
    expect(tooMany.check_result).toMatchObject({ saleable_quantity: '70.000000', errors: [{ code: 'insufficient_quantity' }] });
    const sold = await tx((t) => fitOrders(t, [held.id, tooMany.id], manager.user));
    expect(sold.fitted).toEqual([{ id: tooMany.id, field: 'quantity', from: '150.000000', to: '70.000000' }]);
    expect(sold.unchanged).toEqual([{ id: held.id, message: 'Nothing to adjust: the order passes its checks' }]);
    expect(sold.orders.map((o) => o.has_errors)).toEqual([false, false]);

    // No cash at all: the order is left alone and said to be so.
    const empty = await makeAccount({ name: 'Empty Account' });
    const [none] = await make([{ account_id: empty.id, security_id: alpha.id, side: 'buy', quantity: 5 }]);
    expect((await tx((t) => fitOrders(t, [none.id], manager.user))).unchanged).toEqual([{ id: none.id, message: 'No cash is available for this buy. Cancel it or raise cash first' }]);
  });

  it('cuts a fund order placed for an amount to whole rupees, and is closed to other clients and to viewers', async () => {
    const a = await fundedAccount(100000);
    const fund = await pricedSecurity(20, { subtype: 'MF_EQ_OPEN', name: 'Sample Value Fund', fund_option: 'growth' });
    const order = (await manager.post('/api/orders', { account_id: a.id, security_id: fund.id, side: 'buy', amount: '150000' })).body;
    const fit = await manager.post('/api/orders/fit', { ids: [order.id] });
    expect(fit.status).toBe(200);
    expect(fit.body.fitted).toEqual([{ id: order.id, field: 'amount', from: '150000.0000', to: '99750.0000' }]);
    expect(fit.body.orders[0].has_errors).toBe(false);
    expect((await (await loginAs('viewer')).post('/api/orders/fit', { ids: [order.id] })).status).toBe(403);
    const limited = await loginAs('fund_manager');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: (await fundedAccount(10)).id });
    expect((await limited.post('/api/orders/fit', { ids: [order.id] })).status).toBe(404);
    const verified = await manager.post('/api/orders/verify', { ids: [order.id] });
    expect(verified.body.verified).toHaveLength(1);
    expect((await manager.post('/api/orders/fit', { ids: [order.id] })).status).toBe(422);
  });
});

describe('deals', () => {
  it('shares accrued interest like a charge, exactly', () => {
    // 123.45 over 6 and 4 of 10 bonds: 74.07 and 49.38
    const a = allocate([{ id: 1, account_id: 1, remaining: '6' }, { id: 2, account_id: 2, remaining: '4' }], { quantity: '10', price: '1010', accrued_interest: '123.45' });
    expect(a.map((x) => x.accrued_interest)).toEqual(['74.0700', '49.3800']);
    // 100.01 over three equal orders: 33.3367 each, and the first takes the rounding difference (100.01 - 66.6734 = 33.3366)
    const b = allocate([1, 2, 3].map((id) => ({ id, account_id: id, remaining: '1' })), { quantity: '3', price: '1000', accrued_interest: '100.01' });
    expect(b.map((x) => x.accrued_interest)).toEqual(['33.3366', '33.3367', '33.3367']);
    // a deal without the field allocates as before
    expect(allocate([{ id: 1, account_id: 1, remaining: '1' }], { quantity: '1', price: '5' })[0].accrued_interest).toBeUndefined();
  });

  it('posts a bond deal with its accrued interest and refuses interest on a share', async () => {
    const bond = await makeBond({ maturity_date: '2030-06-30', issue_date: '2020-06-30' });
    await makePrice(bond.id, '2025-01-01', '1000');
    const one = await fundedAccount(100000, { name: 'Bond One' });
    const two = await fundedAccount(100000, { name: 'Bond Two' });
    const orders = await make([{ account_id: one.id, security_id: bond.id, side: 'buy', quantity: 6 }, { account_id: two.id, security_id: bond.id, side: 'buy', quantity: 4 }]);
    await tx((t) => verifyOrders(t, orders.map((o) => o.id), null));
    const block = (await dealer.post('/api/orders/blocks', { order_ids: orders.map((o) => o.id) })).body.blocks[0];
    await dealer.post(`/api/orders/blocks/${block.id}/send`);
    const deal = await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 10, price: 1010, accrued_interest: '123.45' });
    expect(deal.status).toBe(201);
    expect(deal.body.accrued_interest).toBe('123.4500');
    const posted = await dealer.post(`/api/orders/deals/${deal.body.id}/post`);
    expect(posted.status).toBe(200);
    expect(posted.body.totals).toMatchObject({ quantity: '10.000000', accrued_interest: '123.4500' });
    expect(posted.body.allocations.map((x) => [x.account_code, x.quantity, x.accrued_interest])).toEqual([[one.code, '6.000000', '74.0700'], [two.code, '4.000000', '49.3800']]);
    // 6 x 1,010 + 74.07 = 6,134.07 ; 4 x 1,010 + 49.38 = 4,089.38
    const txns = (await query('select accrued_interest, net_amount from txn where id = any($1) order by id', [posted.body.allocations.map((x) => x.txn_id)])).rows;
    expect(txns).toEqual([{ accrued_interest: '74.0700', net_amount: '-6134.0700' }, { accrued_interest: '49.3800', net_amount: '-4089.3800' }]);

    const a = await fundedAccount(100000);
    const [share] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 10 }]);
    await tx((t) => verifyOrders(t, [share.id], null));
    const shareBlock = (await dealer.post('/api/orders/blocks', { order_ids: [share.id] })).body.blocks[0];
    await dealer.post(`/api/orders/blocks/${shareBlock.id}/send`);
    const bad = await dealer.post(`/api/orders/blocks/${shareBlock.id}/deals`, { trade_date: '2025-04-01', quantity: 10, price: 100, accrued_interest: '5' });
    expect(bad.body.error.details).toEqual([{ path: 'accrued_interest', message: 'Only for bonds and other interest-bearing securities' }]);
  });

  it('refuses a deal on the wrong side of the limit until a reason is given', async () => {
    const a = await fundedAccount(100000);
    const [order] = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 100, order_type: 'limit', limit_price: '100' }]);
    await tx((t) => verifyOrders(t, [order.id], null));
    const block = (await dealer.post('/api/orders/blocks', { order_ids: [order.id] })).body.blocks[0];
    await dealer.post(`/api/orders/blocks/${block.id}/send`);
    const url = `/api/orders/blocks/${block.id}/deals`;
    const over = await dealer.post(url, { trade_date: '2025-04-01', quantity: 50, price: '100.5' });
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({
      message: "The deal price of 100.5 is above the block's limit of 100. Check the price; if it is right, say why it was accepted",
      details: [{ path: 'outside_limit_reason', message: 'Required when the price is outside the limit' }],
    });
    const explained = await dealer.post(url, { trade_date: '2025-04-01', quantity: 50, price: '100.5', outside_limit_reason: 'Fund manager agreed by phone to complete the order' });
    expect(explained.status).toBe(201);
    expect(explained.body.outside_limit_reason).toBe('Fund manager agreed by phone to complete the order');
    await dealer.post(`/api/orders/deals/${explained.body.id}/post`);
    // At or inside the limit no reason is asked for, and one that is sent is not kept.
    const inside = await dealer.post(url, { trade_date: '2025-04-01', quantity: 50, price: '99.75', outside_limit_reason: 'not needed' });
    expect(inside.status).toBe(201);
    expect(inside.body.outside_limit_reason).toBeNull();
  });

  it('gives one file of the open blocks of a broker', async () => {
    const broker = await makeBroker({ code: 'BRKEXP' });
    const a = await fundedAccount(100000);
    await buy(a, alpha, 100, 100);
    const made = await make([{ account_id: a.id, security_id: alpha.id, side: 'buy', quantity: 20 }, { account_id: a.id, security_id: alpha.id, side: 'sell', quantity: 10 }]);
    await tx((t) => verifyOrders(t, made.map((o) => o.id), null));
    const blocks = (await dealer.post('/api/orders/blocks', { order_ids: made.map((o) => o.id), broker_id: broker.id })).body.blocks;
    expect(blocks).toHaveLength(2);
    const file = await dealer.get('/api/orders/blocks/export.csv', { broker_id: broker.id });
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toContain('blocks-BRKEXP-');
    const [buyBlock, sellBlock] = [...blocks].sort((x, y) => x.id - y.id);
    expect(file.text.trim().split('\n')).toEqual([
      'block_id,broker_code,exchange_code,security_code,isin,security_name,side,order_type,limit_price,quantity,amount,open_quantity,open_amount,accounts,status',
      `${buyBlock.id},BRKEXP,,${alpha.code},,Alpha Industries,${buyBlock.side.toUpperCase()},MARKET,,${buyBlock.side === 'buy' ? 20 : 10},,${buyBlock.side === 'buy' ? 20 : 10},,1,open`,
      `${sellBlock.id},BRKEXP,,${alpha.code},,Alpha Industries,${sellBlock.side.toUpperCase()},MARKET,,${sellBlock.side === 'buy' ? 20 : 10},,${sellBlock.side === 'buy' ? 20 : 10},,1,open`,
    ]);
    expect((await dealer.get('/api/orders/blocks/export.csv', {})).status).toBe(400);
    expect((await dealer.get('/api/orders/blocks/export.csv', { broker_id: broker.id, status: 'filled' })).status).toBe(400);
    // A user limited to another client gets the heading only.
    const limited = await loginAs('dealer');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: (await fundedAccount(10)).id });
    expect((await limited.get('/api/orders/blocks/export.csv', { broker_id: broker.id })).text.trim().split('\n')).toHaveLength(1);
  });
});

describe('plans that end or pause', () => {
  it('skips an instalment when asked and completes after the agreed number', async () => {
    const admin = await loginAs('admin');
    const p = await fundedAccount(50000, { name: 'Instalment Account' });
    const fund = await pricedSecurity(20, { subtype: 'MF_EQ_OPEN', name: 'Sample Growth Fund', fund_option: 'growth' });
    const post = (body) => admin.post('/api/systematic-plans', { account_id: p.id, kind: 'sip', security_id: fund.id, amount: '5000', start_date: '2025-02-05', frequency: 'monthly', day_of_month: 5, ...body });
    expect((await post({ max_installments: 0 })).body.error.details).toEqual([{ path: 'max_installments', message: 'Must be a whole number, 1 or more' }]);
    expect((await post({ skip_installments: 500 })).body.error.details).toEqual([{ path: 'skip_installments', message: 'Must be a whole number, at most 120' }]);
    const plan = (await post({ max_installments: 2, skip_installments: 1, installments_done: 9 })).body;
    expect(plan).toMatchObject({ next_run_date: '2025-02-05', max_installments: 2, skip_installments: 1, installments_done: 0 });

    // 5 Feb is skipped: no orders, and the plan moves to 5 Mar.
    const skipped = await tx((t) => generatePlanOrders(t, '2025-02-05', admin.user));
    expect(skipped).toMatchObject({ plans: 0, orders: 0, skipped: 1 });
    expect((await query('select next_run_date, skip_installments, skipped_count, installments_done, status from systematic_plan where id = $1', [plan.id])).rows[0])
      .toEqual({ next_run_date: '2025-03-05', skip_installments: 0, skipped_count: 1, installments_done: 0, status: 'active' });
    // 5 Mar: first instalment. 5 Apr 2025 is a Saturday, so the second falls on Monday the 7th and completes the plan.
    expect(await tx((t) => generatePlanOrders(t, '2025-03-05', admin.user))).toMatchObject({ plans: 1, orders: 1, completed: 0 });
    expect((await query('select next_run_date, installments_done from systematic_plan where id = $1', [plan.id])).rows[0]).toEqual({ next_run_date: '2025-04-07', installments_done: 1 });
    expect(await tx((t) => generatePlanOrders(t, '2025-04-07', admin.user))).toMatchObject({ plans: 1, orders: 1, completed: 1 });
    expect((await query('select next_run_date, installments_done, status from systematic_plan where id = $1', [plan.id])).rows[0]).toEqual({ next_run_date: null, installments_done: 2, status: 'completed' });
    expect(await tx((t) => generatePlanOrders(t, '2025-05-05', admin.user))).toMatchObject({ plans: 0, orders: 0 });
    expect((await admin.put(`/api/systematic-plans/${plan.id}`, { max_installments: 1 })).body.error.details).toEqual([{ path: 'max_installments', message: '2 instalments are already done' }]);
  });
});
