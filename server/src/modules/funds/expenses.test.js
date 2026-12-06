import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, loginAs, makeAccount, makeFirm, makeOwner, makeStrategy, resetDb } from '../../../test/helpers.js';
import { expenseAccrued } from './calc.js';

// Fund expenses accrued into the NAV.
//
// Sample Income Fund: face value 10, cash only (no securities, so the books do not move by themselves).
//   01 Apr 2025  Investor One subscribes 36,50,000. NAV 10.0000 (no units yet): 3,65,000 units.
//   Expenses from 02 Apr: audit 36,500 a year (100 a day); trustee 0.73% a year of net assets (0.002% a day).
//   11 Apr  10 days: audit 1,000.00; trustee 36,50,000 x 10 x 0.73 / 36,500 = 730.00
//           NAV (36,50,000 - 1,730) / 3,65,000 = 9.99526... -> 9.9953
//   15 Apr  1,500 of the audit fee is paid out of the fund account.
//   21 Apr  20 days: audit 2,000.00; trustee (36,50,000 x 10 + 9.9953 x 3,65,000 x 10) x 0.00002
//           = (3,65,00,000 + 3,64,82,845) x 0.00002 = 1,459.6569 -> 1,459.66
//           owed 3,459.66 - 1,500 = 1,959.66; cash 36,48,500; net 36,46,540.34; NAV 9.99052... -> 9.9905
//           (the same NAV as without the payment: paying moves cash and the amount owed together)
let admin; let ops; let checker; let viewer; let fund; let investor; let audit; let trustee;
const publish = async (date) => {
  const draft = await ops.post(`/api/funds/${fund.id}/nav/compute`, { date });
  expect(draft.status).toBe(201);
  const done = await checker.post(`/api/funds/navs/${draft.body.navs[0].id}/publish`);
  expect(done.status).toBe(200);
  return done.body;
};

beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2025-04-30' });
  const strategy = await makeStrategy({ name: 'Sample Income Fund', kind: 'aif' });
  const trust = await makeOwner({ name: 'Sample Income Trust', kind: 'trust' });
  const fundAccount = await makeAccount({ owner_id: trust.id, name: 'Sample Income Fund assets', service_type: 'fund_account', account_kind: 'pool', strategy_id: strategy.id, inception_date: '2025-04-01' });
  investor = await makeAccount({ name: 'Investor One', service_type: 'fund_investor', strategy_id: strategy.id, inception_date: '2025-04-01' });
  admin = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  fund = (await admin.post('/api/funds', { name: 'Sample Income Fund', strategy_id: strategy.id, fund_account_id: fundAccount.id, launch_date: '2025-04-01' })).body;
  expect((await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: investor.id, date: '2025-04-01', amount: '3650000' })).status).toBe(201);
  expect((await publish('2025-04-01')).nav_per_unit).toBe('10.000000');
  expect((await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2025-04-01' })).body.allotted).toHaveLength(1);
});

describe('expenseAccrued (pure)', () => {
  it('a fixed amount: a 365th of the year for each day, both ends included, rounded once', () => {
    const e = { basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-02' };
    expect(expenseAccrued(e, '2025-04-11')).toEqual({ accrued: '1000.00', days: 10, days_without_base: 0 });
    expect(expenseAccrued(e, '2025-04-01')).toEqual({ accrued: '0.00', days: 0, days_without_base: 0 });
    // 1,00,000 a year for 1 day: 273.9726... -> 273.97; for 2 days 547.9452... -> 547.95 (not 2 x 273.97)
    expect(expenseAccrued({ ...e, annual_amount: '100000' }, '2025-04-02').accrued).toBe('273.97');
    expect(expenseAccrued({ ...e, annual_amount: '100000' }, '2025-04-03').accrued).toBe('547.95');
    // an end date stops it; a whole financial year is the annual amount (leap years: 366/365)
    expect(expenseAccrued({ ...e, accrue_to: '2025-04-05' }, '2025-06-30')).toMatchObject({ accrued: '400.00', days: 4 });
    expect(expenseAccrued({ basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-01', accrue_to: '2026-03-31' }, '2026-12-31').accrued).toBe('36500.00');
    expect(expenseAccrued({ basis: 'fixed', annual_amount: '36500', accrue_from: '2023-04-01', accrue_to: '2024-03-31' }, '2024-12-31').accrued).toBe('36600.00');
  });

  it('a percentage of net assets: each day takes the latest base dated before it; days before any base carry nothing', () => {
    const e = { basis: 'pct_net_assets', rate_pct: '0.73', accrue_from: '2025-04-02' };
    const bases = [{ date: '2025-04-11', net_assets: '3648284.5' }, { date: '2025-04-01', net_assets: '3650000' }];
    expect(expenseAccrued(e, '2025-04-11', bases)).toEqual({ accrued: '730.00', days: 10, days_without_base: 0 });
    expect(expenseAccrued(e, '2025-04-21', bases)).toEqual({ accrued: '1459.66', days: 20, days_without_base: 0 });
    // a base dated on the day itself is not used for that day: (36,50,000 x 10 + 36,48,284.5) x 0.00002 = 802.9657
    expect(expenseAccrued(e, '2025-04-12', bases).accrued).toBe('802.97');
    // starting before the first base: 31 Mar and 1 Apr have none
    const early = expenseAccrued({ ...e, accrue_from: '2025-03-31' }, '2025-04-03', bases);
    expect(early).toEqual({ accrued: '146.00', days: 4, days_without_base: 2 });
    // a base long before the start only covers the days from the start
    expect(expenseAccrued({ ...e, accrue_from: '2025-04-05' }, '2025-04-06', [{ date: '2025-01-01', net_assets: '3650000' }]).accrued).toBe('146.00');
  });
});

describe('expenses on a fund', () => {
  it('are checked, and only the right roles may add them', async () => {
    const bad = await ops.post(`/api/funds/${fund.id}/expenses`, { name: '', basis: 'fixed', accrue_from: 'soon' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path)).toEqual(['name', 'annual_amount', 'accrue_from']);
    const pct = await ops.post(`/api/funds/${fund.id}/expenses`, { name: 'Trustee', basis: 'pct_net_assets', rate_pct: '101', accrue_from: '2025-04-02' });
    expect(pct.body.error.details).toEqual([{ path: 'rate_pct', message: 'Give a percentage a year between 0 and 100' }]);
    expect((await viewer.post(`/api/funds/${fund.id}/expenses`, { name: 'Audit', basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-02' })).status).toBe(403);
    // the NAV of 1 April is published: an expense cannot reach back into it
    const back = await ops.post(`/api/funds/${fund.id}/expenses`, { name: 'Audit', basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-01' });
    expect(back.status).toBe(422);
    expect(back.body.error.message).toMatch(/NAV of 2025-04-01 is published/);
  });

  it('accrue into the NAV: 1,730 owed after 10 days', async () => {
    audit = (await ops.post(`/api/funds/${fund.id}/expenses`, { name: 'Audit fee', basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-02' })).body;
    trustee = (await ops.post(`/api/funds/${fund.id}/expenses`, { name: 'Trustee fee', basis: 'pct_net_assets', rate_pct: '0.73', accrue_from: '2025-04-02', notes: 'Trust deed' })).body;
    expect(audit).toMatchObject({ basis: 'fixed', annual_amount: '36500.0000', rate_pct: null, accrue_to: null });
    expect(trustee).toMatchObject({ basis: 'pct_net_assets', rate_pct: '0.730000', annual_amount: null });
    const listed = await viewer.get(`/api/funds/${fund.id}/expenses`, { as_of: '2025-04-11' });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ accrued: '1730.00', paid: '0.00', payable: '1730.00' });
    expect(listed.body.rows.map((r) => [r.name, r.accrued, r.payable])).toEqual([['Audit fee', '1000.00', '1000.00'], ['Trustee fee', '730.00', '730.00']]);
    const nav = await publish('2025-04-11');
    expect(nav).toMatchObject({ net_assets: '3648270.0000', units_outstanding: '365000.000000', nav_per_unit: '9.995300' });
    expect(nav.detail).toMatchObject({ account_value: '3650000.0000', expenses_accrued: '1730.0000', expenses_payable: '1730.0000' });
  });

  it('a payment moves cash and the amount owed together, so the NAV does not change', async () => {
    expect((await viewer.post(`/api/funds/${fund.id}/expenses/${audit.id}/payments`, { date: '2025-04-15', amount: '1500' })).status).toBe(403);
    const bad = await ops.post(`/api/funds/${fund.id}/expenses/${audit.id}/payments`, { date: '2025-04-15', amount: '0' });
    expect(bad.body.error.details).toEqual([{ path: 'amount', message: 'Give an amount above zero' }]);
    const paid = await ops.post(`/api/funds/${fund.id}/expenses/${audit.id}/payments`, { date: '2025-04-15', amount: '1500' });
    expect(paid.status).toBe(201);
    const t = (await query('select t.net_amount, t.account_id, tt.code as type_code from txn t join txn_type tt on tt.id = t.txn_type_id where t.id = $1', [paid.body.txn_id])).rows[0];
    expect(t).toMatchObject({ type_code: 'EXPENSE', account_id: fund.fund_account_id, net_amount: '-1500.0000' });
    const listed = (await viewer.get(`/api/funds/${fund.id}/expenses`, { as_of: '2025-04-21' })).body;
    expect(listed).toMatchObject({ accrued: '3459.66', paid: '1500.00', payable: '1959.66' });
    const draft = (await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2025-04-21' })).body.navs[0];
    expect(draft).toMatchObject({ net_assets: '3646540.3400', nav_per_unit: '9.990500' });
    expect(draft.detail).toMatchObject({ account_value: '3648500.0000', expenses_paid: '1500.0000', expenses_payable: '1959.6600' });
    // the net asset statement shows it as a liability and agrees with the NAV
    const stmt = (await viewer.get(`/api/funds/${fund.id}/net-assets`, { as_of: '2025-04-21' })).body;
    expect(stmt).toMatchObject({ cash: '3648500.00', expenses_payable: '1959.66', net_assets: '3646540.34' });
  });

  it('cancelling the payment reverses it: cash back, owed again, same NAV', async () => {
    const payment = (await query('select id from fund_expense_payment where fund_expense_id = $1', [audit.id])).rows[0];
    expect((await ops.post(`/api/funds/${fund.id}/expense-payments/${payment.id}/cancel`, {})).status).toBe(400);
    const done = await ops.post(`/api/funds/${fund.id}/expense-payments/${payment.id}/cancel`, { reason: 'Paid from the wrong account' });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'cancelled', cancel_reason: 'Paid from the wrong account' });
    expect((await ops.post(`/api/funds/${fund.id}/expense-payments/${payment.id}/cancel`, { reason: 'again' })).status).toBe(422);
    const draft = (await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2025-04-21' })).body.navs[0];
    expect(draft).toMatchObject({ net_assets: '3646540.3400', nav_per_unit: '9.990500' });
    expect(draft.detail).toMatchObject({ account_value: '3650000.0000', expenses_payable: '3459.6600' });
  });

  it('what a published NAV includes cannot be changed: end the expense instead', async () => {
    const changed = await ops.put(`/api/funds/${fund.id}/expenses/${audit.id}`, { name: 'Audit fee', basis: 'fixed', annual_amount: '50000', accrue_from: '2025-04-02' });
    expect(changed.status).toBe(422);
    expect(changed.body.error.message).toMatch(/NAV of 2025-04-11 already includes this expense/);
    const tooEarly = await ops.put(`/api/funds/${fund.id}/expenses/${audit.id}`, { name: 'Audit fee', basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-02', accrue_to: '2025-04-10' });
    expect(tooEarly.status).toBe(422);
    const ended = await ops.put(`/api/funds/${fund.id}/expenses/${audit.id}`, { name: 'Statutory audit', basis: 'fixed', annual_amount: '36500.00', accrue_from: '2025-04-02', accrue_to: '2025-04-15' });
    expect(ended.status).toBe(200);
    expect(ended.body).toMatchObject({ name: 'Statutory audit', accrue_to: '2025-04-15' });
    // 14 days of audit = 1,400.00 on 21 Apr, whatever the later days
    const listed = (await viewer.get(`/api/funds/${fund.id}/expenses`, { as_of: '2025-04-21' })).body;
    expect(listed.rows.find((r) => r.id === audit.id)).toMatchObject({ accrued: '1400.00' });
    expect((await ops.put(`/api/funds/${fund.id}/expenses/999999`, { name: 'x', basis: 'fixed', annual_amount: '1', accrue_from: '2025-05-01' })).status).toBe(404);
  });

  it('a fund without expenses is valued as before', async () => {
    const strategy = await makeStrategy({ name: 'Sample Plain Fund', kind: 'aif' });
    const acct = await makeAccount({ name: 'Sample Plain Fund assets', service_type: 'fund_account', account_kind: 'pool', strategy_id: strategy.id, inception_date: '2025-04-01' });
    const plain = (await admin.post('/api/funds', { name: 'Sample Plain Fund', strategy_id: strategy.id, fund_account_id: acct.id, launch_date: '2025-04-01' })).body;
    const stmt = (await viewer.get(`/api/funds/${plain.id}/net-assets`, { as_of: '2025-04-21' })).body;
    expect(stmt).toMatchObject({ expenses_payable: '0.00' });
    // an expense on one fund is not seen from another
    expect((await ops.post(`/api/funds/${plain.id}/expenses/${audit.id}/payments`, { date: '2025-04-15', amount: '1' })).status).toBe(404);
  });
});
