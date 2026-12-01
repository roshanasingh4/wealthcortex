import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import {
  api, loginAs, makeAccount, makeFamilyGroup, makeFuture, makeOwner, makePrice, makeSecurity, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { accountLeftovers } from './closeCheck.js';
import { accountValue, cashBalance, holdingsAsOf, rebuildDaily, valuationAsOf, valueSeries } from './service.js';

const db = { query };
const pick = (list, ...keys) => list.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
let group; let a; let b; let equity; let future; let shortFuture;

// Account A                                              cash after
//  05-01 DEPOSIT 100000                                   100000
//  05-02 BUY 100 @ 10, brokerage 10 (cost 1010)            98990
//  05-10 BUY 100 @ 12 (cost 1200)                          97790
//  06-01 SELL 150 @ 15 (FIFO: 1010 + 600 leaves 50 / 600) 100040
//  06-10 MGMT_FEE 500                                      99540
//  06-15 WITHDRAWAL 10000                                  89540
//  06-20 dividend accrual of 25, not yet received
// Account B (same family group)
//  05-03 DEPOSIT 50000                                     50000
//  05-04 BUY 10 @ 11                                       49890
//  05-20 BUY_OPEN 2 futures @ 100 x 50                     39890
//  05-22 SELL_OPEN 1 other future @ 200 x 50               49890
//  05-25 MARGIN_PAID 3000                                  46890
// Prices: equity 10.50 (05-02), 13 (05-15), 16 (06-03); future 104 (05-21); other future 190 (05-23)
beforeAll(async () => {
  await resetDb();
  const base = await seedBasics();
  equity = base.equity;
  future = await makeFuture({ name: 'Alpha Future' });
  shortFuture = await makeFuture({ name: 'Beta Future' });
  group = await makeFamilyGroup({ name: 'Meridian Family' });
  a = await makeAccount({ owner_id: (await makeOwner({ family_group_id: group.id })).id, name: 'Account A' });
  b = await makeAccount({ owner_id: (await makeOwner({ family_group_id: group.id })).id, name: 'Account B' });
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  // Posted out of date order on purpose: the back-dated buy forces a lot rebuild.
  await post(a, 'DEPOSIT', '2024-05-01', { gross_amount: '100000' });
  await post(a, 'BUY', '2024-05-10', { security_id: equity.id, quantity: '100', price: '12' });
  // (150 cannot be sold while only 100 are held; this attempt is rejected and must leave no trace)
  await post(a, 'SELL', '2024-06-01', { security_id: equity.id, quantity: '150', price: '15' }).catch(() => {});
  await post(a, 'BUY', '2024-05-02', { security_id: equity.id, quantity: '100', price: '10', brokerage: '10' });
  await post(a, 'SELL', '2024-06-01', { security_id: equity.id, quantity: '150', price: '15' });
  await post(a, 'MGMT_FEE', '2024-06-10', { gross_amount: '500' });
  await post(a, 'WITHDRAWAL', '2024-06-15', { gross_amount: '10000' });
  await query("insert into income_accrual (account_id, security_id, date, kind, amount) values ($1, $2, '2024-06-20', 'dividend', 25)", [a.id, equity.id]);
  await post(b, 'DEPOSIT', '2024-05-03', { gross_amount: '50000' });
  await post(b, 'BUY', '2024-05-04', { security_id: equity.id, quantity: '10', price: '11' });
  await post(b, 'BUY_OPEN', '2024-05-20', { security_id: future.id, quantity: '2', price: '100' });
  await post(b, 'SELL_OPEN', '2024-05-22', { security_id: shortFuture.id, quantity: '1', price: '200' });
  await post(b, 'MARGIN_PAID', '2024-05-25', { gross_amount: '3000' });
  await makePrice(equity.id, '2024-05-02', '10.5');
  await makePrice(equity.id, '2024-05-15', '13');
  await makePrice(equity.id, '2024-06-03', '16');
  await makePrice(future.id, '2024-05-21', '104');
  await makePrice(shortFuture.id, '2024-05-23', '190');
});

describe('holdings as of a date', () => {
  it('a past date before the sell shows the full position at that day\'s price', async () => {
    const [h] = await holdingsAsOf(db, [a.id], '2024-05-31');
    expect(h).toMatchObject({
      account_id: a.id, security_id: equity.id, security_name: 'Alpha Industries', asset_class_code: 'EQ', security_type_code: 'SHARE',
      security_subtype_code: 'EQ_LISTED', quantity: '200.000000', cost: '2210.0000', avg_cost: '11.050000', price: '13.000000',
      price_date: '2024-05-15', market_value: '2600.0000', unrealized_gain: '390.0000', accrued_income: '0.0000', priced: true,
    });
    // 2600 of a net value of 2600 + 97790 = 100390
    expect(h.weight_pct).toBe('2.5899');
    expect(await cashBalance(db, [a.id], '2024-05-31')).toEqual([{ account_id: a.id, balance: '97790.0000' }]);
  });

  it('walks back through history', async () => {
    expect(await holdingsAsOf(db, [a.id], '2024-04-30')).toEqual([]);
    expect(pick(await holdingsAsOf(db, [a.id], '2024-05-01'), 'quantity')).toEqual([]);
    expect(pick(await holdingsAsOf(db, [a.id], '2024-05-05'), 'quantity', 'cost', 'price', 'market_value', 'unrealized_gain')).toEqual([
      { quantity: '100.000000', cost: '1010.0000', price: '10.500000', market_value: '1050.0000', unrealized_gain: '40.0000' },
    ]);
    // On the sale date the price is still 13 (the 16 arrives on 06-03).
    expect(pick(await holdingsAsOf(db, [a.id], '2024-06-01'), 'quantity', 'cost', 'price', 'market_value')).toEqual([
      { quantity: '50.000000', cost: '600.0000', price: '13.000000', market_value: '650.0000' },
    ]);
    expect(pick(await holdingsAsOf(db, [a.id], '2024-06-30'), 'quantity', 'cost', 'price', 'market_value', 'unrealized_gain', 'accrued_income')).toEqual([
      { quantity: '50.000000', cost: '600.0000', price: '16.000000', market_value: '800.0000', unrealized_gain: '200.0000', accrued_income: '25.0000' },
    ]);
  });

  it('account value = market value + cash + accrued + other assets', async () => {
    expect(pick(await accountValue(db, [a.id], '2024-06-19'), 'market_value', 'cash', 'accrued', 'net_value')).toEqual([
      { market_value: '800.0000', cash: '89540.0000', accrued: '0.0000', net_value: '90340.0000' },
    ]);
    expect(pick(await accountValue(db, [a.id], '2024-06-30'), 'market_value', 'cash', 'accrued', 'other_assets', 'net_value')).toEqual([
      { market_value: '800.0000', cash: '89540.0000', accrued: '25.0000', other_assets: '0.0000', net_value: '90365.0000' },
    ]);
    expect((await accountValue(db, [a.id], '2024-04-30'))[0]).toMatchObject({ market_value: '0.0000', cash: '0.0000', net_value: '0.0000' });
  });

  it('derivatives use the multiplier; short positions are negative', async () => {
    const rows = await holdingsAsOf(db, [b.id], '2024-06-30');
    expect(pick(rows, 'security_id', 'quantity', 'cost', 'price', 'market_value', 'unrealized_gain')).toEqual([
      { security_id: future.id, quantity: '2.000000', cost: '10000.0000', price: '104.000000', market_value: '10400.0000', unrealized_gain: '400.0000' },
      { security_id: equity.id, quantity: '10.000000', cost: '110.0000', price: '16.000000', market_value: '160.0000', unrealized_gain: '50.0000' },
      { security_id: shortFuture.id, quantity: '-1.000000', cost: '-10000.0000', price: '190.000000', market_value: '-9500.0000', unrealized_gain: '500.0000' },
    ]);
    expect(rows[0].avg_cost).toBe('100.000000');
    // 160 + 10400 - 9500 = 1060 of holdings, 46890 cash, 3000 margin
    expect(pick(await accountValue(db, [b.id], '2024-06-30'), 'market_value', 'cash', 'other_assets', 'net_value')).toEqual([
      { market_value: '1060.0000', cash: '46890.0000', other_assets: '3000.0000', net_value: '50950.0000' },
    ]);
    // The day before and the day the margin is paid (equity still at 13: 130 + 10400 - 9500 = 1030 of holdings).
    // Net value does not move: margin is an asset, not a loss.
    expect((await accountValue(db, [b.id], '2024-05-24'))[0]).toMatchObject({ market_value: '1030.0000', cash: '49890.0000', other_assets: '0.0000', net_value: '50920.0000' });
    expect((await accountValue(db, [b.id], '2024-05-25'))[0]).toMatchObject({ market_value: '1030.0000', cash: '46890.0000', other_assets: '3000.0000', net_value: '50920.0000' });
  });

  it('an unpriced deposit is carried at cost', async () => {
    const fd = await makeSecurity({ subtype: 'FD_BANK', name: 'Sample Bank FD 7.1%' });
    const c = await makeAccount();
    await postTxn({ account_id: c.id, type: 'DEPOSIT_PLACE', security_id: fd.id, trade_date: '2024-05-01', quantity: '1', price: '20000' });
    expect(pick(await holdingsAsOf(db, [c.id], '2024-06-30'), 'cost', 'price', 'priced', 'market_value', 'unrealized_gain')).toEqual([
      { cost: '20000.0000', price: null, priced: false, market_value: '20000.0000', unrealized_gain: '0.0000' },
    ]);
  });

  it('coverage by family group aggregates two accounts', async () => {
    const ids = await resolveAccounts(db, null, 'family_group', group.id);
    expect(ids).toEqual([a.id, b.id]);
    const { holdings, accounts } = await valuationAsOf(db, ids, '2024-06-30');
    expect(holdings).toHaveLength(4);
    expect(accounts.map((x) => x.net_value)).toEqual(['90365.0000', '50950.0000']);
    expect(await cashBalance(db, ids, '2024-06-30')).toEqual([{ account_id: a.id, balance: '89540.0000' }, { account_id: b.id, balance: '46890.0000' }]);
  });
});

describe('rebuildDaily', () => {
  const FROM = '2024-04-28';
  const TO = '2024-07-05';
  const snapshot = async () => ({
    positions: (await query('select * from position_daily order by account_id, date, security_id')).rows,
    cash: (await query('select * from cash_daily order by account_id, date')).rows,
    values: (await query('select * from account_value_daily order by account_id, date')).rows,
  });

  it('fills every calendar date, is idempotent, and matches the as-of functions', async () => {
    const result = await withTx((tx) => rebuildDaily(tx, [a.id, b.id], FROM, TO));
    expect(result).toMatchObject({ accounts: 2, days: 69 });
    const first = await snapshot();
    expect(first.values).toHaveLength(138);
    expect(first.cash).toHaveLength(138);
    await withTx((tx) => rebuildDaily(tx, [a.id, b.id], FROM, TO));
    expect(await snapshot()).toEqual(first);
    // Rebuilding a slice in the middle changes nothing either.
    await withTx((tx) => rebuildDaily(tx, [a.id], '2024-06-01', '2024-06-12'));
    expect(await snapshot()).toEqual(first);

    for (const date of ['2024-04-28', '2024-05-01', '2024-05-02', '2024-05-05', '2024-05-22', '2024-05-31', '2024-06-01', '2024-06-03', '2024-06-20', '2024-06-30', '2024-07-05']) {
      const core = await valuationAsOf(db, [a.id, b.id], date);
      const values = first.values.filter((v) => v.date === date);
      expect(pick(values, 'account_id', 'market_value', 'cash', 'accrued', 'other_assets', 'payables', 'net_value'), date)
        .toEqual(pick(core.accounts, 'account_id', 'market_value', 'cash', 'accrued', 'other_assets', 'payables', 'net_value'));
      const positions = first.positions.filter((p) => p.date === date).map((p) => ({ ...p, price: p.price }));
      const expected = [...core.holdings].sort((x, y) => x.account_id - y.account_id || x.security_id - y.security_id);
      expect(pick(positions, 'account_id', 'security_id', 'quantity', 'cost', 'price', 'price_date', 'market_value', 'unrealized_gain', 'accrued_income'), date)
        .toEqual(pick(expected, 'account_id', 'security_id', 'quantity', 'cost', 'price', 'price_date', 'market_value', 'unrealized_gain', 'accrued_income'));
      expect(first.cash.filter((c) => c.date === date).map((c) => c.balance), date).toEqual(core.accounts.map((x) => x.cash));
    }
  });

  it('records capital flows and expenses on their dates', async () => {
    const { rows } = await query("select date, net_flow, expenses, net_value from account_value_daily where account_id = $1 and (net_flow <> 0 or expenses <> 0) order by date", [a.id]);
    expect(rows).toEqual([
      { date: '2024-05-01', net_flow: '100000.0000', expenses: '0.0000', net_value: '100000.0000' },
      { date: '2024-06-10', net_flow: '0.0000', expenses: '500.0000', net_value: '100340.0000' }, // 800 + 99540
      { date: '2024-06-15', net_flow: '-10000.0000', expenses: '0.0000', net_value: '90340.0000' }, // 800 + 89540
    ]);
    const series = await valueSeries(db, [a.id, b.id], '2024-06-29', '2024-06-30');
    expect(pick(series, 'date', 'net_value', 'cash')).toEqual([
      { date: '2024-06-29', net_value: '141315.0000', cash: '136430.0000' },
      { date: '2024-06-30', net_value: '141315.0000', cash: '136430.0000' },
    ]);
  });
});

describe('routes', () => {
  it('holdings per account with a cash line, grouped by asset class', async () => {
    const admin = await api();
    const res = await admin.get('/api/valuation/holdings', { scope_kind: 'account', scope_id: a.id, as_of: '2024-06-30' });
    expect(res.status).toBe(200);
    expect(pick(res.body.rows, 'security_code', 'security_name', 'market_value', 'weight_pct', 'group')).toEqual([
      { security_code: equity.code, security_name: 'Alpha Industries', market_value: '800.0000', weight_pct: '0.9130', group: 'EQ' },
      { security_code: 'CASH', security_name: 'Cash', market_value: '89540.0000', weight_pct: '99.0870', group: 'CASH' },
    ]);
    expect(res.body.totals).toMatchObject({ market_value: '800.0000', cash: '89540.0000', accrued: '25.0000', net_value: '90365.0000' });
    expect(res.body.groups.map((g) => g.key)).toEqual(['EQ', 'CASH']);
    // Cost and gain are of the holdings only (50 left at a cost of 600, worth 800): cash is never added to cost.
    expect(res.body.totals).toMatchObject({ cost: '600.0000', unrealized_gain: '200.0000', gain_pct: '33.3333' });
    expect(pick(res.body.rows, 'security_code', 'cost', 'gain_pct', 'weight_of_total_pct')).toEqual([
      { security_code: equity.code, cost: '600.0000', gain_pct: '33.3333', weight_of_total_pct: '0.9130' },
      { security_code: 'CASH', cost: '89540.0000', gain_pct: null, weight_of_total_pct: '99.0870' },
    ]);
    expect(pick(res.body.groups, 'key', 'cost', 'gain_pct')).toEqual([{ key: 'EQ', cost: '600.0000', gain_pct: '33.3333' }, { key: 'CASH', cost: '89540.0000', gain_pct: null }]);
    expect(res.body.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['gain_pct', 'weight_pct', 'weight_of_total_pct']));
  });

  it('family group coverage, consolidated and not', async () => {
    const admin = await api();
    const scope = { scope_kind: 'family_group', scope_id: group.id, as_of: '2024-06-30' };
    const split = await admin.get('/api/valuation/holdings', { ...scope, group_by: 'account' });
    expect(split.body.rows).toHaveLength(7); // 1 + cash, 3 + cash + margin
    expect(split.body.groups).toHaveLength(2);
    // Per account the weight is of that account (825 of 90,365); the weight of the total is of the family (141,315).
    expect(split.body.rows.find((r) => r.account_id === a.id && r.security_id === equity.id)).toMatchObject({ weight_pct: '0.9130', weight_of_total_pct: '0.5838' });
    const held = split.body.rows.filter((r) => !r.synthetic);
    expect(split.body.totals.cost).toBe(held.reduce((sum, r) => sum + Number(r.cost), 0).toFixed(4));
    expect(Number(split.body.totals.cost)).toBeLessThan(Number(split.body.totals.cash)); // cash is not in it
    const merged = await admin.get('/api/valuation/holdings', { ...scope, consolidate: 'true', group_by: 'none' });
    const eq = merged.body.rows.find((r) => r.security_id === equity.id);
    expect(eq).toMatchObject({ quantity: '60.000000', cost: '710.0000', market_value: '960.0000', unrealized_gain: '250.0000', accounts: 2, avg_cost: '11.833333' });
    expect(merged.body.rows.find((r) => r.security_code === 'CASH').market_value).toBe('136430.0000');
    expect(merged.body.rows.find((r) => r.security_code === 'OTHER_ASSETS').market_value).toBe('3000.0000');
    expect(merged.body.totals.net_value).toBe('141315.0000');
    expect(eq).toMatchObject({ gain_pct: '35.2113', weight_pct: eq.weight_of_total_pct }); // 250 on 710; consolidated, both weights are of the whole
    expect(merged.body.totals.cost).toBe(split.body.totals.cost);
    expect(merged.body.totals.gain_pct).toBe(split.body.totals.gain_pct);

    const summary = await admin.get('/api/valuation/summary', scope);
    expect(pick(summary.body.rows, 'key', 'market_value')).toEqual([{ key: 'EQ', market_value: '1860.0000' }, { key: 'CASH', market_value: '139430.0000' }]);
    expect(summary.body.totals.net_value).toBe('141315.0000');

    const accounts = await admin.get('/api/valuation/accounts', scope);
    expect(pick(accounts.body.rows, 'account_id', 'net_value')).toEqual([{ account_id: a.id, net_value: '90365.0000' }, { account_id: b.id, net_value: '50950.0000' }]);
    expect(accounts.body.totals.net_value).toBe('141315.0000');
    expect((await admin.get('/api/valuation/holdings', { ...scope, group_by: 'colour' })).status).toBe(400);
  });

  it('rebuild and series', async () => {
    const admin = await api();
    const viewer = await loginAs('viewer');
    const body = { scope_kind: 'family_group', scope_id: group.id, from: '2024-06-01', to: '2024-06-30' };
    expect((await viewer.post('/api/valuation/rebuild', body)).status).toBe(403);
    expect((await admin.post('/api/valuation/rebuild', { ...body, from: undefined })).status).toBe(400);
    const done = await admin.post('/api/valuation/rebuild', body);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ accounts: 2, days: 30 });
    const series = await viewer.get('/api/valuation/series', body);
    expect(series.body.rows).toHaveLength(30);
    expect(series.body.rows.at(-1)).toMatchObject({ date: '2024-06-30', net_value: '141315.0000' });
    expect(series.body.totals).toEqual({ net_flow: '-10000.0000', expenses: '500.0000' });
  });
});

describe('closing an account', () => {
  const tableThere = async (table) => Boolean((await query('select to_regclass($1) as t', [`public.${table}`])).rows[0].t);

  it('is refused while the account still has holdings or cash, naming what is left', async () => {
    const admin = await api();
    const res = await admin.post(`/api/accounts/${a.id}/close`, { effective_date: '2024-07-01' });
    expect(res.status).toBe(422);
    // Account A holds 50 of the equity and 89,540 of cash.
    expect(res.body.error.message).toBe(`Account ${a.code} cannot be closed: it still has 1 holding (${equity.code}) and a cash balance of 89,540.00. `
      + 'Sell or transfer out the holdings, withdraw the cash, cancel the orders and post or cancel the invoices first');
    expect((await query('select status, closed_date from account where id = $1', [a.id])).rows[0]).toEqual({ status: 'active', closed_date: null });
    expect(await accountLeftovers(db, a.id)).toEqual([`1 holding (${equity.code})`, 'a cash balance of 89,540.00']);
  });

  it('is allowed once the account is empty, and open orders or unposted invoices also stop it', async () => {
    const admin = await api();
    const empty = await makeAccount({ name: 'Emptied account' });
    await postTxn({ account_id: empty.id, type: 'DEPOSIT', trade_date: '2024-05-02', gross_amount: '5000' });
    await postTxn({ account_id: empty.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-03', quantity: '100', price: '10' });
    await postTxn({ account_id: empty.id, type: 'SELL', security_id: equity.id, trade_date: '2024-05-10', quantity: '100', price: '12' });
    expect(await accountLeftovers(db, empty.id)).toEqual(['a cash balance of 5,200.00']);
    await postTxn({ account_id: empty.id, type: 'WITHDRAWAL', trade_date: '2024-05-11', gross_amount: '5200' });
    expect(await accountLeftovers(db, empty.id)).toEqual([]);

    // The orders and fees modules' tables are read when those modules are installed.
    if (await tableThere('trade_order')) {
      const order = (await query("insert into trade_order (account_id, security_id, side, quantity, order_date) values ($1, $2, 'buy', 10, '2024-05-12') returning id", [empty.id, equity.id])).rows[0];
      expect(await accountLeftovers(db, empty.id)).toEqual(['1 open order']);
      expect((await admin.post(`/api/accounts/${empty.id}/close`, { effective_date: '2024-06-01' })).body.error.message).toMatch(/it still has 1 open order\./);
      await query("update trade_order set status = 'cancelled' where id = $1", [order.id]);
    }
    if (await tableThere('invoice')) {
      const run = (await query("insert into fee_run (period_from, period_to, components) values ('2024-04-01', '2024-06-30', '{management}') returning id")).rows[0];
      const invoice = (await query(`insert into invoice (fee_run_id, account_id, number, period_from, period_to, invoice_date)
        values ($1, $2, 'INV/TEST/0001', '2024-04-01', '2024-06-30', '2024-06-30') returning id`, [run.id, empty.id])).rows[0];
      expect(await accountLeftovers(db, empty.id)).toEqual(['1 fee invoice not yet posted']);
      expect((await admin.post(`/api/accounts/${empty.id}/close`, { effective_date: '2024-06-01' })).status).toBe(422);
      await query("update invoice set status = 'cancelled' where id = $1", [invoice.id]);
    }
    const closed = await admin.post(`/api/accounts/${empty.id}/close`, { effective_date: '2024-06-01' });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: 'closed', closed_date: '2024-06-01' });
  });
});
