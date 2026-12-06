import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import {
  api, loginAs, makeAccount, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb,
} from '../../../test/helpers.js';
import { generateDrawdownPayments, receiveDrawdownPayment } from '../clients/drawdowns.js';
import { runReport } from '../reports/runner.js';
import { dealingDate, investorStatement, unitRegister } from './service.js';

// Dealing cut-off, minimum amounts, the register on a past date, and the investor statement adding up.
//
// Sample Value Fund: face value 10, dealing cut-off 15:00, minimum holding 2,00,000.
// Strategy minimums: first subscription 10,00,000, further 1,00,000, redemption 50,000.
//   01 Apr  I1 subscribes 10,00,000 at 14:59 (in time). I2 subscribes 20,00,000 at 15:01 (after the cut-off).
//           The fund buys Alpha 10,000 at 50 = 5,00,000. NAV 10.0000 (no units yet): I1 gets 1,00,000 units.
//   02 Apr  Alpha 55: assets 5,50,000 + cash 25,00,000 = 30,50,000, less I2's 20,00,000 still waiting = 10,50,000
//           NAV = 10,50,000 / 1,00,000 = 10.5000. I2 is dealt today: 20,00,000 / 10.5 = 1,90,476.1905 units
//           (in time it would have been 2,00,000 units at 10.0000).
//   03 Apr  Alpha 55: 30,50,000 / 2,90,476.1905 = 10.49999... -> 10.5000. I1 asks to redeem 50,000 units at 16:00.
//   04 Apr  Alpha 60: 6,00,000 + 25,00,000 = 31,00,000 / 2,90,476.1905 = 10.67212... -> 10.6721
//           I1's redemption is dealt: 50,000 x 10.6721 = 5,33,605.00; cost 5,00,000; gain realised 33,605.00
//   12 Apr  I3 pays 6,00,000 of a 10,00,000 drawdown (20% of a 50,00,000 commitment, due 10 Apr).
const db = { query };
let ops; let checker; let admin; let strategy; let fundAccount; let i1; let i2; let i3; let alpha; let fund;
const publish = async (date) => {
  const draft = await ops.post(`/api/funds/${fund.id}/nav/compute`, { date });
  expect(draft.status).toBe(201);
  const done = await checker.post(`/api/funds/navs/${draft.body.navs[0].id}/publish`);
  expect(done.status).toBe(200);
  return done.body.nav_per_unit;
};
const allot = (date) => ops.post(`/api/funds/${fund.id}/allot-pending`, { date });

beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2025-04-30' });
  strategy = await makeStrategy({ name: 'Sample Value Fund', kind: 'aif', min_investment: '1000000', min_additional: '100000', min_redemption: '50000' });
  const trust = await makeOwner({ name: 'Sample Fund Trust', kind: 'trust' });
  fundAccount = await makeAccount({ owner_id: trust.id, name: 'Sample Value Fund assets', service_type: 'fund_account', account_kind: 'pool', strategy_id: strategy.id, inception_date: '2025-04-01' });
  const investor = (name) => makeAccount({ name, service_type: 'fund_investor', strategy_id: strategy.id, inception_date: '2025-04-01' });
  i1 = await investor('Investor One');
  i2 = await investor('Investor Two');
  i3 = await investor('Investor Three');
  alpha = await makeSecurity({ name: 'Alpha Industries' });
  for (const [date, close] of [['2025-04-01', '50'], ['2025-04-02', '55'], ['2025-04-04', '60']]) await makePrice(alpha.id, date, close);
  admin = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
});

describe('fund set-up', () => {
  it('takes a dealing cut-off time and a minimum holding, and checks them', async () => {
    const base = { name: 'Sample Value Fund', strategy_id: strategy.id, fund_account_id: fundAccount.id, launch_date: '2025-04-01' };
    const bad = await admin.post('/api/funds', { ...base, dealing_cutoff_time: '3 pm' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual([{ path: 'dealing_cutoff_time', message: 'Use hours and minutes, like 14:30' }]);
    const ok = await admin.post('/api/funds', { ...base, dealing_cutoff_time: '15:00', min_holding: '200000' });
    expect(ok.status).toBe(201);
    fund = ok.body;
    expect(fund).toMatchObject({ dealing_cutoff_time: '15:00:00', min_holding: '200000.0000' });
  });

  it('works out the first dealing date from the time received', () => {
    const f = { dealing_cutoff_time: '15:00:00' };
    expect(dealingDate(f, '2025-04-01', '14:59')).toBeNull();
    expect(dealingDate(f, '2025-04-01', '15:00')).toBeNull(); // at the cut-off is in time
    expect(dealingDate(f, '2025-04-01', '15:00:01')).toBe('2025-04-02');
    expect(dealingDate(f, '2025-12-31', '18:30')).toBe('2026-01-01');
    expect(dealingDate(f, '2025-04-01', null)).toBeNull(); // no time recorded: dealt from its own date, as before
    expect(dealingDate({ dealing_cutoff_time: null }, '2025-04-01', '23:59')).toBeNull(); // no cut-off on the fund
  });
});

describe('minimum subscription', () => {
  it('refuses a first subscription under the strategy minimum, with the amount to reach', async () => {
    const res = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2025-04-01', amount: '500000' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('A first subscription to Sample Value Fund must be at least 10,00,000.00. Increase the amount, or change the minimum on the strategy');
    expect(res.body.error.details).toEqual([{ path: 'amount', message: 'At least 10,00,000.00' }]);
    expect((await query('select count(*)::int as n from fund_unit_txn')).rows[0].n).toBe(0);
    expect((await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2025-04-01', amount: '1000000', received_time: '25:00' })).status).toBe(400);
  });
});

describe('dealing cut-off', () => {
  it('an instruction received after the cut-off waits for the next day\'s NAV', async () => {
    const early = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2025-04-01', amount: '1000000', received_time: '14:59' });
    expect(early.status).toBe(201);
    expect(early.body).toMatchObject({ received_time: '14:59:00', dealing_date: null });
    const late = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i2.id, date: '2025-04-01', amount: '2000000', received_time: '15:01' });
    expect(late.body).toMatchObject({ received_time: '15:01:00', dealing_date: '2025-04-02', status: 'pending' });
    await postTxn({ account_id: fundAccount.id, type: 'BUY', trade_date: '2025-04-01', security_id: alpha.id, quantity: '10000', price: '50' });

    expect(await publish('2025-04-01')).toBe('10.000000');
    const first = await allot('2025-04-01');
    expect(first.body.allotted.map((t) => [t.investor_code, t.units])).toEqual([[i1.code, '100000.000000']]);
    expect(first.body.skipped).toEqual([]);
    expect((await query('select status from fund_unit_txn where id = $1', [late.body.id])).rows[0].status).toBe('pending');

    // 02 Apr: (5,50,000 + 25,00,000 - 20,00,000 waiting) / 1,00,000 = 10.5000; 20,00,000 / 10.5 = 1,90,476.1905 units
    expect(await publish('2025-04-02')).toBe('10.500000');
    const second = await allot('2025-04-02');
    expect(second.body.allotted.map((t) => [t.investor_code, t.nav_date, t.nav_per_unit, t.units])).toEqual([[i2.code, '2025-04-02', '10.500000', '190476.190500']]);
  });

  it('a further subscription has its own minimum', async () => {
    const res = await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: i1.id, date: '2025-04-02', amount: '50000' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/^A further subscription to Sample Value Fund must be at least 1,00,000.00\./);
  });
});

describe('minimum redemption and minimum holding', () => {
  const redeem = (body) => ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: i1.id, date: '2025-04-03', ...body });

  it('refuses a redemption under the minimum', async () => {
    // 4,000 units x 10.5000 = 42,000, under 50,000
    const res = await redeem({ units: '4000' });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('A redemption from Sample Value Fund must be at least 50,000.00; this one is about 42,000.00 at the NAV of 2025-04-02. Redeem more, or redeem all 100000.0000 units to take everything out');
  });

  it('refuses a partial redemption that would leave less than the minimum holding, and says to redeem in full', async () => {
    // 90,000 units out leaves 10,000 x 10.5000 = 1,05,000, under 2,00,000
    const byUnits = await redeem({ units: '90000' });
    expect(byUnits.status).toBe(422);
    expect(byUnits.body.error.message).toBe(`This would leave ${i1.code} holding about 1,05,000.00, less than the minimum holding of 2,00,000.00. Redeem less, or redeem all 100000.0000 units instead`);
    expect(byUnits.body.error.details).toEqual([{ path: 'units', message: 'Would leave less than 2,00,000.00' }]);
    // by amount: 9,00,000 / 10.5 = 85,714.2857 units, leaving 14,285.7143 x 10.5 = 1,50,000.00
    const byAmount = await redeem({ amount: '900000' });
    expect(byAmount.status).toBe(422);
    expect(byAmount.body.error.message).toMatch(/holding about 1,50,000.00, less than the minimum holding/);
    expect(byAmount.body.error.details[0].path).toBe('amount');
  });

  it('allows taking everything out, whatever the minimums', async () => {
    const all = await redeem({ units: '100000' });
    expect(all.status).toBe(201);
    expect((await ops.post(`/api/funds/unit-transactions/${all.body.id}/cancel`, { reason: 'Asked in error' })).body.status).toBe('cancelled');
  });

  it('a redemption received after the cut-off is priced a day later', async () => {
    // 50,000 units = 5,25,000 at 10.5000, leaving 5,25,000: both minimums are met
    const res = await redeem({ units: '50000', received_time: '16:00' });
    expect(res.status).toBe(201);
    expect(res.body.dealing_date).toBe('2025-04-04');
    expect(await publish('2025-04-03')).toBe('10.500000');
    expect((await allot('2025-04-03')).body.allotted).toEqual([]);
    // 04 Apr: 31,00,000 / 2,90,476.1905 = 10.67212... -> 10.6721; 50,000 x 10.6721 = 5,33,605.00
    expect(await publish('2025-04-04')).toBe('10.672100');
    const done = await allot('2025-04-04');
    expect(done.body.allotted.map((t) => [t.nav_date, t.units, t.amount, t.proceeds, t.cost])).toEqual([['2025-04-04', '50000.000000', '533605.0000', '533605.0000', '500000.0000']]);
  });
});

describe('unit holder register on a past date', () => {
  const rows = async (asOf) => (await unitRegister(db, fund.id, asOf)).rows.map((r) => [r.investor_code, r.units, r.nav_per_unit, r.value]);

  it('ignores dealings after the date and uses the NAV in force then', async () => {
    // 01 Apr: only I1 has units; I2's money arrived that day but was dealt on 02 Apr
    expect(await rows('2025-04-01')).toEqual([[i1.code, '100000.0000', '10.0000', '1000000.00']]);
    // 02 Apr: 1,90,476.1905 x 10.5 = 20,00,000.00
    expect(await rows('2025-04-02')).toEqual([[i1.code, '100000.0000', '10.5000', '1050000.00'], [i2.code, '190476.1905', '10.5000', '2000000.00']]);
    // 03 Apr: the redemption was asked for but is dealt on 04 Apr
    expect((await rows('2025-04-03'))[0]).toEqual([i1.code, '100000.0000', '10.5000', '1050000.00']);
    // 04 Apr: 50,000 x 10.6721 = 5,33,605.00; cost falls to 5,00,000
    const reg = await unitRegister(db, fund.id, '2025-04-04');
    expect(reg.rows[0]).toMatchObject({ units: '50000.0000', nav_per_unit: '10.6721', value: '533605.00', cost: '500000.00', gain: '33605.00' });
    expect(reg.nav_date).toBe('2025-04-04');
    // before the launch nobody holds anything
    expect(await rows('2025-03-31')).toEqual([]);
    // a later date with no newer NAV keeps the last one
    expect((await unitRegister(db, fund.id, '2025-04-09')).nav_date).toBe('2025-04-04');
  });

  it('the route takes the date', async () => {
    const res = await ops.get(`/api/funds/${fund.id}/register`, { as_of: '2025-04-01' });
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.totals).toMatchObject({ units: '100000.0000', value: '1000000.00', investors: 1 });
  });
});

describe('investor statement', () => {
  it('adds up: opening units plus movements are the closing units, valued at the NAV of the date', async () => {
    const s = await investorStatement(db, fund.id, i1.id, '2025-04-01', '2025-04-30');
    expect(s.opening).toEqual({ date: '2025-03-31', units: '0.0000', value: '0.00' });
    expect(s.units).toEqual({ opening: '0.0000', subscribed: '100000.0000', reinvested: '0.0000', transferred_in: '0.0000', redeemed: '50000.0000', transferred_out: '0.0000', closing: '50000.0000' });
    const u = s.units;
    expect(Number(u.opening) + Number(u.subscribed) + Number(u.reinvested) + Number(u.transferred_in) - Number(u.redeemed) - Number(u.transferred_out)).toBe(Number(u.closing));
    expect(s.closing).toEqual({ date: '2025-04-30', units: u.closing, value: '533605.00' }); // 50,000 x 10.6721
    expect(s.transactions.at(-1).balance_units).toBe(s.closing.units);
    // cost: 10,00,000 paid in, half of it left with the units redeemed; gain realised = 5,33,605 - 5,00,000
    expect(s.transactions.map((t) => [t.kind, t.units, t.cost, t.gain])).toEqual([['subscription', '100000.0000', null, null], ['redemption', '-50000.0000', '500000.00', '33605.00']]);
    expect(s.costs).toEqual({ opening: '0.00', closing: '500000.00', unrealised_gain: '33605.00' });
    expect(s.totals).toMatchObject({ subscribed: '1000000.00', redeemed: '533605.00', realised_gain: '33605.00' });
    expect(s.commitment).toBeNull();
  });

  it('a later period opens where the earlier one closed', async () => {
    const first = await investorStatement(db, fund.id, i1.id, '2025-04-01', '2025-04-03');
    const second = await investorStatement(db, fund.id, i1.id, '2025-04-04', '2025-04-30');
    expect(first.closing).toEqual({ date: '2025-04-03', units: '100000.0000', value: '1050000.00' });
    expect(second.opening).toEqual(first.closing);
    expect(second.costs.opening).toBe(first.costs.closing);
    expect(second.units).toMatchObject({ opening: '100000.0000', redeemed: '50000.0000', closing: '50000.0000' });
  });
});

describe('commitments on the statement and the register', () => {
  it('money called against a commitment is not held to the subscription minimum', async () => {
    await insert(db, 'commitment', { account_id: i3.id, amount: '5000000', date: '2025-04-01' });
    const drawdown = await insert(db, 'drawdown', { scope_kind: 'account', scope_id: i3.id, date: '2025-04-10', pct: '20', purpose: 'investment' });
    await withTx((tx) => generateDrawdownPayments(tx, drawdown.id, null));
    const payment = (await query('select * from drawdown_payment where drawdown_id = $1', [drawdown.id])).rows[0];
    expect(payment.amount_due).toBe('1000000.0000');
    await withTx((tx) => receiveDrawdownPayment(tx, payment.id, { amount: '600000', paid_date: '2025-04-12' }, null));
    const sub = await ops.post(`/api/funds/drawdown-payments/${payment.id}/subscribe`);
    expect(sub.status).toBe(201); // 6,00,000 is under the 10,00,000 first-subscription minimum
    expect(sub.body).toMatchObject({ amount: '600000.0000', date: '2025-04-12' });
    await publish('2025-04-12');
    expect((await allot('2025-04-12')).body.allotted).toHaveLength(1);
  });

  it('the statement shows what is committed, called, received and still undrawn', async () => {
    const s = await investorStatement(db, fund.id, i3.id, '2025-04-01', '2025-04-30');
    // committed 50,00,000; called 20% = 10,00,000; received 6,00,000; 4,00,000 called and overdue since 10 Apr; undrawn 40,00,000
    expect(s.commitment).toEqual({ committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00', outstanding: '400000.00', overdue: '400000.00', pct_drawn: '20.0000' });
    const report = await runReport(db, 'fund-investor-statement', { fund_id: fund.id, account_id: i3.id, from: '2025-04-01', to: '2025-04-30' }, { id: 1, roles: ['admin'] });
    const section = report.sections.find((x) => x.title === 'Commitment');
    expect(section.rows.map((r) => [r.line, r.amount])).toEqual([
      ['Committed', '5000000.00'], ['Drawn (called)', '1000000.00'], ['Received', '600000.00'], ['Called, not yet received', '400000.00'], ['Of which overdue', '400000.00'], ['Undrawn commitment', '4000000.00'],
    ]);
    // before the drawdown date nothing is called
    expect((await investorStatement(db, fund.id, i3.id, '2025-04-01', '2025-04-09')).commitment).toMatchObject({ called: '0.00', undrawn: '5000000.00', overdue: '0.00' });
  });

  it('the register carries the commitment beside the units', async () => {
    const reg = await unitRegister(db, fund.id, '2025-04-30');
    expect(reg.has_commitments).toBe(true);
    const row = reg.rows.find((r) => r.investor_account_id === i3.id);
    expect(row).toMatchObject({ committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00' });
    expect(reg.rows.find((r) => r.investor_account_id === i1.id)).toMatchObject({ committed: null, undrawn: null });
    expect(reg.commitment_totals).toEqual({ committed: '5000000.00', called: '1000000.00', received: '600000.00', undrawn: '4000000.00' });
    const report = await runReport(db, 'fund-unit-holder-register', { fund_id: fund.id, as_of: '2025-04-30' }, { id: 1, roles: ['admin'] });
    expect(report.sections[0].columns.map((c) => c.key)).toEqual(expect.arrayContaining(['committed', 'called', 'received', 'undrawn']));
    // on a date before any commitment the columns are not there
    const early = await runReport(db, 'fund-unit-holder-register', { fund_id: fund.id, as_of: '2025-03-31' }, { id: 1, roles: ['admin'] });
    expect(early.sections[0].columns.map((c) => c.key)).not.toContain('committed');
  });
});
