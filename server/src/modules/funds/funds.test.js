import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import {
  api, loginAs, makeAccount, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb,
} from '../../../test/helpers.js';
import { generateDrawdownPayments, receiveDrawdownPayment } from '../clients/drawdowns.js';
import { runReport } from '../reports/runner.js';
import { accountValue } from '../valuation/service.js';
import { FUND_REPORT_CODES } from './reports.js';
import { computeNav, fundNetAssets, getFund, investorStatement, subscribe, allotPending, publishNav, unitRegister } from './service.js';

const db = { query };
let admin; let ops; let checker; let viewer;
let strategy; let fundAccount; let i1; let i2; let alpha; let fund;
const navIds = {};

// Sample Growth Fund (face value 10). Fund account F holds the assets; investors I1 and I2 hold units.
//   01 Apr  I1 subscribes 1,000,000            NAV 10.0000   -> 100,000 units
//   02 Apr  fund buys Alpha 5,000 @ 100 (500,000), cash 500,000
//   30 Apr  Alpha 110: assets 550,000 + 500,000 = 1,050,000; I2 subscribes 525,000
//           NAV = 1,050,000 / 100,000 = 10.5000  -> I2 gets 50,000 units; 150,000 units, net assets 1,575,000
//   31 May  Alpha 121.3711: 606,855.50 + 1,025,000 = 1,631,855.50; NAV = 10.879036 -> 10.8790
//           I2 redeems 10,000 units, exit load 1%: gross 108,790.00, load 1,087.90, paid 107,702.10
//   10 Jun  I1 transfers 20,000 units to I2: I1 80,000, I2 60,000
//   28 Jun  Alpha 130: 650,000 + 917,297.90 = 1,567,297.90; NAV = 11.194985 -> 11.1950
//           distribution 0.50 a unit, record 28 Jun, paid 29 Jun, tax 10%: I1 40,000, I2 30,000 (70,000 out)
//   29 Jun  1,497,297.90 / 140,000 = 10.694985 -> 10.6950 (0.5000 lower)
beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2024-06-30' });
  strategy = await makeStrategy({ name: 'Sample Growth Fund', kind: 'aif' });
  const owner = await makeOwner({ name: 'Sample Fund Trust', kind: 'trust' });
  fundAccount = await makeAccount({ owner_id: owner.id, name: 'Sample Growth Fund assets', service_type: 'fund_account', account_kind: 'pool', strategy_id: strategy.id });
  i1 = await makeAccount({ name: 'Investor One', service_type: 'fund_investor', strategy_id: strategy.id });
  i2 = await makeAccount({ name: 'Investor Two', service_type: 'fund_investor', strategy_id: strategy.id });
  alpha = await makeSecurity({ name: 'Alpha Industries', sector: 'Industrials' });
  for (const [date, close] of [['2024-04-02', '100'], ['2024-04-30', '110'], ['2024-05-31', '121.3711'], ['2024-06-28', '130']]) await makePrice(alpha.id, date, close);
  admin = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
});

const computeAndPublish = async (date) => {
  const draft = await ops.post(`/api/funds/${fund.id}/nav/compute`, { date });
  expect(draft.status).toBe(201);
  const nav = draft.body.navs[0];
  const pub = await checker.post(`/api/funds/navs/${nav.id}/publish`);
  expect(pub.status).toBe(200);
  navIds[date] = nav.id;
  return pub.body;
};

describe('fund set-up', () => {
  it('needs a unitized strategy and a fund account', async () => {
    const plain = await makeStrategy({ name: 'Plain PMS' });
    const bad = await admin.post('/api/funds', { name: 'Wrong', strategy_id: plain.id, fund_account_id: fundAccount.id });
    expect(bad.status).toBe(422);
    const notFund = await admin.post('/api/funds', { name: 'Wrong', strategy_id: strategy.id, fund_account_id: i1.id });
    expect(notFund.status).toBe(422);
    const ok = await admin.post('/api/funds', { name: 'Sample Growth Fund', strategy_id: strategy.id, fund_account_id: fundAccount.id, launch_date: '2024-04-01' });
    expect(ok.status).toBe(201);
    fund = ok.body;
    expect(fund).toMatchObject({ unit_face_value: '10.0000', unit_precision: 4, nav_frequency: 'daily', classes_enabled: false, status: 'active' });
    expect((await admin.post('/api/funds', { name: 'Twice', strategy_id: strategy.id, fund_account_id: fundAccount.id })).status).toBe(409);
    expect((await viewer.post('/api/funds', { name: 'No', strategy_id: strategy.id, fund_account_id: fundAccount.id })).status).toBe(403);
  });
});

describe('subscriptions and NAV', () => {
  it('keeps a subscription pending until the NAV of its date is published, then allots units', async () => {
    const sub = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2024-04-01', amount: '1000000' });
    expect(sub.status).toBe(201);
    expect(sub.body).toMatchObject({ kind: 'subscription', status: 'pending', units: null, amount: '1000000.0000', investor_code: i1.code });
    // The money is in the fund account as a capital deposit linked to the unit transaction.
    const cash = (await query('select t.*, tt.code from txn t join txn_type tt on tt.id = t.txn_type_id where t.id = $1', [sub.body.cash_txn_id])).rows[0];
    expect(cash).toMatchObject({ code: 'DEPOSIT', account_id: fundAccount.id, net_amount: '1000000.0000', source: 'system', source_ref: `fund_unit_txn:${sub.body.id}`, trade_date: '2024-04-01' });

    // Nothing can be allotted without a published NAV.
    expect((await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' })).status).toBe(422);

    const draft = await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-01' });
    expect(draft.status).toBe(201);
    // No units yet and the subscription money is not the existing holders': NAV is the face value.
    expect(draft.body.navs[0]).toMatchObject({ status: 'draft', nav_per_unit: '10.000000', net_assets: '0.0000', units_outstanding: '0.000000' });
    navIds['2024-04-01'] = draft.body.navs[0].id;
  });

  it('applies maker-checker to publishing', async () => {
    const id = navIds['2024-04-01'];
    // Operations cannot publish at all; the maker cannot publish even with the right role.
    expect((await ops.post(`/api/funds/navs/${id}/publish`)).status).toBe(403);
    const both = await loginAs('operations', 'fund_manager');
    const own = await both.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-01' });
    expect(own.body.navs[0].id).toBe(id);
    const refused = await both.post(`/api/funds/navs/${id}/publish`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/someone else/);
    // Recomputing as operations makes operations the maker again; the checker publishes.
    await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-01' });
    const pub = await checker.post(`/api/funds/navs/${id}/publish`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ status: 'published', published_by: checker.user.id });

    const allot = await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' });
    expect(allot.status).toBe(200);
    expect(allot.body.allotted).toHaveLength(1);
    expect(allot.body.allotted[0]).toMatchObject({ status: 'allotted', units: '100000.000000', nav_per_unit: '10.000000', nav_date: '2024-04-01' });
  });

  it('prices the second investor at the NAV of their own date', async () => {
    await postTxn({ account_id: fundAccount.id, type: 'BUY', trade_date: '2024-04-02', security_id: alpha.id, quantity: '5000', price: '100' });
    await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i2.id, date: '2024-04-30', amount: '525000' });
    const nav = await computeAndPublish('2024-04-30');
    // 550,000 of shares + 500,000 cash; the 525,000 just received is left out.
    expect(nav).toMatchObject({ nav_per_unit: '10.500000', net_assets: '1050000.0000', units_outstanding: '100000.000000' });
    const allot = await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-30' });
    expect(allot.body.allotted[0]).toMatchObject({ investor_account_id: i2.id, units: '50000.000000', nav_per_unit: '10.500000' });

    const reg = await unitRegister(db, fund.id, '2024-04-30');
    expect(reg.rows.map((r) => [r.investor_code, r.units, r.value, r.pct_of_fund])).toEqual([
      [i1.code, '100000.0000', '1050000.00', '66.6667'], [i2.code, '50000.0000', '525000.00', '33.3333'],
    ]);
    // Everything the investors hold is everything the fund account is worth.
    expect(reg.totals.value).toBe('1575000.00');
    expect((await accountValue(db, [fundAccount.id], '2024-04-30'))[0].net_value).toBe('1575000.0000');
  });

  it('rounds the NAV to 4 places and investor values agree with net assets within rounding', async () => {
    const nav = await computeAndPublish('2024-05-31');
    expect(nav).toMatchObject({ nav_per_unit: '10.879000', net_assets: '1631855.5000', units_outstanding: '150000.000000' });
    const reg = await unitRegister(db, fund.id, '2024-05-31');
    expect(reg.totals.value).toBe('1631850.00');
    // 150,000 units x half of the last NAV decimal (0.00005) = 7.50 at most
    expect(Math.abs(Number(reg.totals.value) - 1631855.5)).toBeLessThanOrEqual(7.5);
  });

  it('refuses to change a published NAV', async () => {
    const again = await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-05-31' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/published and cannot be recomputed/);
    expect((await checker.post(`/api/funds/navs/${navIds['2024-05-31']}/publish`)).status).toBe(409);
    // No route or CRUD resource edits a NAV row.
    expect((await admin.put(`/api/funds/navs/${navIds['2024-05-31']}`, { nav_per_unit: '1' })).status).toBe(404);
    expect((await query('select nav_per_unit, status from fund_nav where id = $1', [navIds['2024-05-31']])).rows[0]).toEqual({ nav_per_unit: '10.879000', status: 'published' });
  });
});

describe('redemption and transfer', () => {
  it('rejects a redemption of more units than are held', async () => {
    const r = await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31', units: '50000.0001' });
    expect(r.status).toBe(422);
    expect(r.body.error.message).toMatch(/holds 50000.0000 units/);
    const byAmount = await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31', amount: '600000' });
    expect(byAmount.status).toBe(422);
    expect((await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31' })).status).toBe(400);
    expect((await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31', units: '1', amount: '10' })).status).toBe(400);
  });

  it('pays units x NAV less the exit load out of the fund account', async () => {
    const r = await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31', units: '10000', exit_load_pct: '1' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'pending', requested_units: '10000.000000', cash_txn_id: null });
    // A second request cannot take the units the first is waiting for.
    expect((await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i2.id, date: '2024-05-31', units: '40000.5' })).status).toBe(422);
    const allot = await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-05-31' });
    expect(allot.body.allotted[0]).toMatchObject({
      kind: 'redemption', status: 'allotted', units: '10000.000000', nav_per_unit: '10.879000', amount: '108790.0000', exit_load: '1087.9000', proceeds: '107702.1000', cost: '105000.0000',
    });
    const cash = (await query('select t.net_amount, t.trade_date, tt.code from txn t join txn_type tt on tt.id = t.txn_type_id where t.id = $1', [allot.body.allotted[0].cash_txn_id])).rows[0];
    expect(cash).toEqual({ net_amount: '-107702.1000', trade_date: '2024-05-31', code: 'WITHDRAWAL' });
    expect((await accountValue(db, [fundAccount.id], '2024-05-31'))[0].net_value).toBe('1524153.4000');
    // The NAV basis of the day still shows the assets before the redemption was paid.
    expect((await fundNetAssets(db, await getFund(db, fund.id), '2024-05-31')).net_assets).toBe('1631855.5000');
  });

  it('moves units between investors without cash', async () => {
    const before = (await accountValue(db, [fundAccount.id], '2024-06-10'))[0].net_value;
    expect((await ops.post(`/api/funds/${fund.id}/transfer`, { from_account_id: i1.id, to_account_id: i2.id, date: '2024-06-10', units: '100000.5' })).status).toBe(422);
    expect((await ops.post(`/api/funds/${fund.id}/transfer`, { from_account_id: i1.id, to_account_id: i1.id, date: '2024-06-10', units: '5' })).status).toBe(400);
    const t = await ops.post(`/api/funds/${fund.id}/transfer`, { from_account_id: i1.id, to_account_id: i2.id, date: '2024-06-10', units: '20000' });
    expect(t.status).toBe(201);
    expect(t.body.out).toMatchObject({ kind: 'transfer_out', investor_account_id: i1.id, units: '20000.000000', cost: '200000.0000', amount: '217580.0000', nav_per_unit: '10.879000', cash_txn_id: null, status: 'allotted' });
    expect(t.body.in).toMatchObject({ kind: 'transfer_in', investor_account_id: i2.id, pair_id: t.body.out.id, cost: '200000.0000' });
    expect((await accountValue(db, [fundAccount.id], '2024-06-10'))[0].net_value).toBe(before);
    const reg = await unitRegister(db, fund.id, '2024-06-10');
    expect(reg.rows.map((r) => [r.investor_code, r.units, r.cost])).toEqual([[i1.code, '80000.0000', '800000.00'], [i2.code, '60000.0000', '620000.00']]);
    expect(reg.totals.units).toBe('140000.0000');
  });
});

describe('distribution', () => {
  let dist;
  it('previews payouts by units on the record date', async () => {
    const nav = await computeAndPublish('2024-06-28');
    expect(nav).toMatchObject({ nav_per_unit: '11.195000', net_assets: '1567297.9000', units_outstanding: '140000.000000' });
    expect((await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-06-28', payment_date: '2024-06-27', amount_per_unit: '0.5' })).status).toBe(400);
    const d = await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-06-28', payment_date: '2024-06-29', kind: 'income', amount_per_unit: '0.5', tds_rate: '10' });
    expect(d.status).toBe(201);
    dist = d.body;
    expect(dist).toMatchObject({ status: 'declared', preview: true, totals: { units: '140000.0000', gross: '70000.00', tds: '7000.00', net: '63000.00' } });
    expect(dist.payouts.map((p) => [p.investor_code, p.units, p.gross, p.tds, p.net])).toEqual([
      [i1.code, '80000.0000', '40000.00', '4000.00', '36000.00'], [i2.code, '60000.0000', '30000.00', '3000.00', '27000.00'],
    ]);
    // Declaring moves no money.
    expect((await accountValue(db, [fundAccount.id], '2024-06-29'))[0].net_value).toBe('1567297.9000');
  });

  it('pays the cash out and the NAV falls by the amount per unit', async () => {
    // Paying is asked for with a reason and happens when someone else approves.
    expect((await ops.post(`/api/funds/distributions/${dist.id}/pay`)).status).toBe(400);
    const asked = await ops.post(`/api/funds/distributions/${dist.id}/pay`, { reason: 'Board approved the payout' });
    expect(asked.status).toBe(202);
    expect(asked.body.action_request).toMatchObject({ kind: 'distribution_pay', status: 'pending', summary: expect.stringContaining('70,000.00') });
    expect((await ops.get(`/api/funds/distributions/${dist.id}`)).body.status).toBe('declared');
    const approved = await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(approved.status).toBe(200);
    const paid = { body: approved.body.result };
    expect(paid.body).toMatchObject({ status: 'paid', paid_by: checker.user.id, preview: false, total_gross: '70000.0000', total_tds: '7000.0000', total_net: '63000.0000' });
    expect(paid.body.payouts).toHaveLength(2);
    const out = (await query("select net_amount from txn where source_ref = $1 and status = 'posted' order by id", [`fund_distribution:${dist.id}`])).rows.map((r) => r.net_amount);
    expect(out).toEqual(['-63000.0000', '-7000.0000']);
    expect((await ops.post(`/api/funds/distributions/${dist.id}/pay`, { reason: 'Again' })).status).toBe(422);

    const nav = await computeAndPublish('2024-06-29');
    expect(nav).toMatchObject({ nav_per_unit: '10.695000', net_assets: '1497297.9000' });
    expect((11.195 - Number(nav.nav_per_unit)).toFixed(4)).toBe('0.5000');
    const reg = await unitRegister(db, fund.id, '2024-06-30');
    expect(reg.rows.map((r) => [r.investor_code, r.value, r.pct_of_fund])).toEqual([[i1.code, '855600.00', '57.1429'], [i2.code, '641700.00', '42.8571']]);
    expect(Math.abs(Number(reg.totals.value) - 1497297.9)).toBeLessThanOrEqual(7);
  });
});

describe('investor statement', () => {
  it('shows opening, each unit transaction, distributions, closing and a positive XIRR', async () => {
    const res = await ops.get(`/api/funds/${fund.id}/investors/${i1.id}/statement`, { from: '2024-04-01', to: '2024-06-30' });
    expect(res.status).toBe(200);
    const s = res.body;
    expect(s.opening).toEqual({ date: '2024-03-31', units: '0.0000', value: '0.00' });
    expect(s.closing).toEqual({ date: '2024-06-30', units: '80000.0000', value: '855600.00' });
    expect(s.units).toMatchObject({ opening: '0.0000', subscribed: '100000.0000', transferred_out: '20000.0000', closing: '80000.0000' });
    expect(s.transactions.map((t) => [t.date, t.kind, t.amount, t.nav_per_unit, t.units, t.balance_units])).toEqual([
      ['2024-04-01', 'subscription', '1000000.00', '10.0000', '100000.0000', '100000.0000'],
      ['2024-06-10', 'transfer_out', '217580.00', '10.8790', '-20000.0000', '80000.0000'],
    ]);
    expect(s.distributions).toHaveLength(1);
    expect(s.distributions[0]).toMatchObject({ payment_date: '2024-06-29', units: '80000.0000', gross: '40000.00', tds: '4000.00', net: '36000.00' });
    expect(s.totals).toMatchObject({ subscribed: '1000000.00', redeemed: '0.00', distributions_gross: '40000.00', fees: '0.00' });
    // 1,000,000 in; 217,580 transferred away, 40,000 distributed, 855,600 still held: more out than in.
    expect(Number(s.xirr)).toBeGreaterThan(0);
    expect(Number(s.xirr_pct)).toBeGreaterThan(0);
  });

  it('carries the opening balance into a later period and shows a redemption', async () => {
    const s = await investorStatement(db, fund.id, i2.id, '2024-05-01', '2024-06-30');
    expect(s.opening).toEqual({ date: '2024-04-30', units: '50000.0000', value: '525000.00' });
    expect(s.transactions.map((t) => [t.kind, t.units, t.proceeds, t.load])).toEqual([['redemption', '-10000.0000', '107702.10', '1087.90'], ['transfer_in', '20000.0000', null, '0.00']]);
    expect(s.closing).toEqual({ date: '2024-06-30', units: '60000.0000', value: '641700.00' });
    expect(s.totals.redeemed).toBe('107702.10');
    expect(Number(s.xirr)).toBeGreaterThan(0);
    const early = await investorStatement(db, fund.id, i2.id, '2024-04-01', '2024-04-30');
    expect(early.xirr).toBeNull(); // paid in and valued on the same day: no period to measure
  });
});

describe('superseding a NAV', () => {
  it('needs a reason, keeps the old row and re-prices nothing', async () => {
    const id = navIds['2024-04-30'];
    expect((await checker.post(`/api/funds/navs/${id}/supersede`, {})).status).toBe(400);
    expect((await ops.post(`/api/funds/navs/${id}/supersede`, { reason: 'Late price' })).status).toBe(403);
    const asked = await checker.post(`/api/funds/navs/${id}/supersede`, { reason: 'Late price for Alpha', nav_per_unit: '10.51' });
    expect(asked.status).toBe(202);
    expect(asked.body.action_request).toMatchObject({ kind: 'nav_supersede', payload: { nav_per_unit: '10.51' }, reason: 'Late price for Alpha' });
    expect((await query('select status from fund_nav where id = $1', [id])).rows[0].status).toBe('published'); // nothing yet
    // The checker who asked cannot approve it; another checker or an administrator can.
    expect((await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`)).status).toBe(403);
    const approved = await admin.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(approved.status).toBe(200);
    const res = { body: approved.body.result };
    expect(res.body).toMatchObject({ status: 'published', published_by: admin.user.id, supersedes_id: id, supersede_reason: 'Late price for Alpha', nav_per_unit: '10.510000', date: '2024-04-30' });
    expect((await query('select status, nav_per_unit from fund_nav where id = $1', [id])).rows[0]).toEqual({ status: 'superseded', nav_per_unit: '10.500000' });
    // The subscription dealt at the old NAV keeps its units and price.
    const dealt = (await query("select units, nav_per_unit from fund_unit_txn where investor_account_id = $1 and kind = 'subscription'", [i2.id])).rows[0];
    expect(dealt).toEqual({ units: '50000.000000', nav_per_unit: '10.500000' });
    expect((await checker.post(`/api/funds/navs/${id}/supersede`, { reason: 'Again' })).status).toBe(422);
    const list = await ops.get(`/api/funds/${fund.id}/nav`, { from: '2024-04-30', to: '2024-04-30' });
    expect(list.body.rows.map((n) => n.status)).toEqual(['published', 'superseded']);
    const series = await ops.get(`/api/funds/${fund.id}/nav-series`);
    expect(series.body.rows.map((n) => [n.date, n.nav_per_unit])).toEqual([
      ['2024-04-01', '10.000000'], ['2024-04-30', '10.510000'], ['2024-05-31', '10.879000'], ['2024-06-28', '11.195000'], ['2024-06-29', '10.695000'],
    ]);
  });
});

describe('summary, cancellation and drawdowns', () => {
  it('cancels a pending subscription and returns the money', async () => {
    const sub = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2024-06-30', amount: '50000' });
    expect((await accountValue(db, [fundAccount.id], '2024-06-30'))[0].net_value).toBe('1547297.9000');
    // Money waiting for units is not the existing holders'.
    expect((await fundNetAssets(db, await getFund(db, fund.id), '2024-06-30')).net_assets).toBe('1497297.9000');
    expect((await ops.post(`/api/funds/unit-transactions/${sub.body.id}/cancel`, {})).status).toBe(400);
    const c = await ops.post(`/api/funds/unit-transactions/${sub.body.id}/cancel`, { reason: 'Cheque returned' });
    expect(c.body).toMatchObject({ status: 'cancelled', cancel_reason: 'Cheque returned' });
    expect((await accountValue(db, [fundAccount.id], '2024-06-30'))[0].net_value).toBe('1497297.9000');
    expect((await ops.post(`/api/funds/unit-transactions/${sub.body.id}/cancel`, { reason: 'Twice' })).status).toBe(422);
  });

  it('turns a drawdown receipt into a subscription once', async () => {
    await insert(db, 'commitment', { account_id: i1.id, amount: '2000000', date: '2024-04-01' });
    await insert(db, 'commitment', { account_id: i2.id, amount: '1000000', date: '2024-04-01' });
    const drawdown = await insert(db, 'drawdown', { scope_kind: 'strategy', scope_id: strategy.id, date: '2024-06-20', pct: '50', purpose: 'investment' });
    await withTx((tx) => generateDrawdownPayments(tx, drawdown.id, null));
    const payment = (await query('select * from drawdown_payment where drawdown_id = $1 and account_id = $2', [drawdown.id, i1.id])).rows[0];
    expect(payment.amount_due).toBe('1000000.0000');
    expect((await ops.post(`/api/funds/drawdown-payments/${payment.id}/subscribe`)).status).toBe(422); // nothing received yet
    await withTx((tx) => receiveDrawdownPayment(tx, payment.id, { amount: '400000', paid_date: '2024-06-30' }, null));
    const sub = await ops.post(`/api/funds/drawdown-payments/${payment.id}/subscribe`);
    expect(sub.status).toBe(201);
    expect(sub.body).toMatchObject({ kind: 'subscription', status: 'pending', amount: '400000.0000', date: '2024-06-30', drawdown_payment_id: payment.id, investor_account_id: i1.id });
    expect((await ops.post(`/api/funds/drawdown-payments/${payment.id}/subscribe`)).status).toBe(422);
    await withTx((tx) => receiveDrawdownPayment(tx, payment.id, { amount: '100000', paid_date: '2024-06-30' }, null));
    expect((await ops.post(`/api/funds/drawdown-payments/${payment.id}/subscribe`)).body.amount).toBe('100000.0000');

    const summary = await ops.get(`/api/funds/${fund.id}/summary`);
    expect(summary.body).toMatchObject({
      nav_date: '2024-06-29', nav_per_unit: '10.6950', units_outstanding: '140000.0000', net_assets: '1497300.00', investor_count: 2, pending_transactions: 2,
      commitments: { committed: '3000000.00', called: '1500000.00', received: '500000.00', undrawn: '1500000.00', outstanding: '1000000.00', pct_drawn: '50.0000' },
    });
    const overview = await ops.get('/api/funds/overview');
    expect(overview.body.rows).toHaveLength(1);
    expect(overview.body.rows[0]).toMatchObject({ id: fund.id, name: 'Sample Growth Fund', nav_per_unit: '10.6950', investor_count: 2 });
    const mine = await ops.get(`/api/funds/investor-holdings/${i1.id}`);
    expect(mine.body.rows[0]).toMatchObject({ fund_id: fund.id, units: '80000.0000', value: '855600.00', cost: '800000.00', pending_transactions: 2 });
    const list = await ops.get(`/api/funds/${fund.id}/unit-transactions`, { status: 'pending' });
    expect(list.body.rows).toHaveLength(2);
  });
});

describe('fund reports', () => {
  it('registers and runs every fund report', async () => {
    const user = admin.user;
    const nav = await runReport(db, 'fund-nav-history', { fund_id: fund.id, from: '2024-04-01', to: '2024-06-30' }, user);
    expect(nav.category).toBe('Fund');
    expect(nav.sections[0].rows.map((r) => r.nav_per_unit)).toEqual(['10.0000', '10.5100', '10.8790', '11.1950', '10.6950']);
    const reg = await runReport(db, 'fund-unit-holder-register', { fund_id: fund.id, as_of: '2024-06-30' }, user);
    expect(reg.sections[0].totals).toMatchObject({ units: '140000.0000', value: '1497300.00', cost: '1420000.00' });
    const st = await runReport(db, 'fund-investor-statement', { fund_id: fund.id, account_id: i1.id, from: '2024-04-01', to: '2024-06-30' }, user);
    expect(st.sections.map((s) => s.title)).toEqual(['Capital account', 'Unit transactions', 'Distributions', 'Fees charged', 'Cost and gain', 'Commitment']);
    expect(st.sections[0].rows.at(-1)).toMatchObject({ units: '80000.0000', value: '855600.00' });
    expect(st.notes[0]).toMatch(/Money-weighted return \(XIRR\)/);
    const ledger = await runReport(db, 'fund-investor-ledger', { fund_id: fund.id, from: '2024-04-01', to: '2024-06-30', status: 'allotted' }, user);
    expect(ledger.sections[0].rows).toHaveLength(5);
    expect(ledger.sections[0].totals.units).toBe('140000.0000');
    const com = await runReport(db, 'fund-commitment-status', { fund_id: fund.id, as_of: '2024-06-30' }, user);
    expect(com.sections[0].rows.find((r) => r.account_code === i1.code)).toMatchObject({ committed: '2000000.00', called: '1000000.00', received: '500000.00', undrawn: '1000000.00', pct_drawn: '50.0000', overdue: '500000.00' });
    const dist = await runReport(db, 'fund-distribution-statement', { fund_id: fund.id, from: '2024-04-01', to: '2024-06-30' }, user);
    expect(dist.sections[0].totals).toMatchObject({ gross: '70000.00', tds: '7000.00', net: '63000.00' });
    const nas = await runReport(db, 'fund-net-asset-statement', { fund_id: fund.id, as_of: '2024-06-29' }, user);
    const line = (name) => nas.sections[0].rows.find((r) => r.line === name);
    expect(line('Total investments').amount).toBe('650000.00');
    expect(line('Cash and bank').amount).toBe('847297.90');
    expect(line('Net assets').amount).toBe('1497297.90');
    expect(nas.sections[1].rows[0]).toMatchObject({ units: '140000.0000', nav_per_unit: '10.6950', value: '1497300.00' });
    const catalogue = await admin.get('/api/reports');
    const codes = catalogue.body.categories.find((c) => c.category === 'Fund').reports.map((r) => r.code);
    expect(codes.sort()).toEqual([...FUND_REPORT_CODES].sort());
    const pdf = await admin.get('/api/reports/fund-investor-statement/run', { fund_id: fund.id, account_id: i1.id, from: '2024-04-01', to: '2024-06-30', format: 'pdf' });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/pdf/);
  });
});

describe('unit classes', () => {
  it('gives each class its own NAV, lower for the class with the higher fee', async () => {
    // Two classes share 1,000,000 of cash for 73 days (0.2 year) with no market movement.
    // A: 600,000 at 2%, B: 400,000 at 1%. Fees 2,400 and 800, average 0.32%: A bears 480 more, B 480 less.
    // A: 599,520 / 60,000 = 9.9920. B: 400,480 / 40,000 = 10.0120.
    const s2 = await makeStrategy({ name: 'Sample Class Fund', kind: 'aif' });
    const acct = await makeAccount({ name: 'Class fund assets', service_type: 'fund_account', strategy_id: s2.id });
    const a = await makeAccount({ name: 'Class A investor', service_type: 'fund_investor', strategy_id: s2.id });
    const b = await makeAccount({ name: 'Class B investor', service_type: 'fund_investor', strategy_id: s2.id });
    const f = (await admin.post('/api/funds', { name: 'Sample Class Fund', strategy_id: s2.id, fund_account_id: acct.id, classes_enabled: true })).body;
    for (const [code, fee] of [['A', '2'], ['B', '1']]) {
      expect((await admin.post('/api/fund-classes', { fund_id: f.id, code, name: `Class ${code}`, management_fee_pct: fee })).status).toBe(201);
    }
    expect((await ops.post(`/api/funds/${f.id}/subscribe`, { investor_account_id: a.id, date: '2024-04-01', amount: '600000' })).status).toBe(400); // class required
    await subscribe(db, { fund_id: f.id, investor_account_id: a.id, date: '2024-04-01', amount: '600000', class: 'A' }, ops.user);
    await subscribe(db, { fund_id: f.id, investor_account_id: b.id, date: '2024-04-01', amount: '400000', class: 'B' }, ops.user);
    const first = await computeNav(db, f.id, '2024-04-01', ops.user);
    expect(first.navs.map((n) => n.nav_per_unit)).toEqual(['10.000000', '10.000000']);
    for (const n of first.navs) await publishNav(db, n.id, checker.user);
    expect((await allotPending(db, f.id, '2024-04-01', ops.user)).allotted).toHaveLength(2);
    const later = await computeNav(db, f.id, '2024-06-13', ops.user);
    expect(later.navs.map((n) => [n.net_assets, n.units_outstanding, n.nav_per_unit])).toEqual([
      ['599520.0000', '60000.000000', '9.992000'], ['400480.0000', '40000.000000', '10.012000'],
    ]);
    const summary = await ops.get(`/api/funds/${f.id}/summary`);
    expect(summary.body.navs).toHaveLength(2);
    expect(summary.body.nav_per_unit).toBeNull();
  });
});
