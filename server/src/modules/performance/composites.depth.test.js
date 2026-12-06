import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { api, loginAs, makeAccount, makeBenchmark, makeOwner, makePrice, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { compositeAnnual, compositeMonthly, compositeReturn, ensurePerformanceParams, membershipWindow } from './service.js';

const db = { query };
let p; let q; let r; let x; let index; let admin; let main; let owner;

// One share, Alpha: 100 on 1 Apr 2024, 110 on 30 Jun 2024, 121 on 30 Sep 2024, 125 on 31 Mar 2025, unchanged after.
// P: 1 Apr 2024 deposit 100,000, buy 1,000 Alpha.                    100,000 -> 110,000 -> 121,000 -> 125,000
// Q: 1 Apr 2024 deposit 200,000, buy 1,000 Alpha, 100,000 in cash.   200,000 -> 210,000 -> 221,000 -> 225,000
// R: 1 Apr 2024 deposit 100,000 in cash; 15 Jan 2025 management fee 2,000.                    100,000 -> 98,000
// X (not in any composite): 1 Apr 2024 deposit 52,000 in cash.
// Index: 1,000 on 31 Mar 2024, 1,050 on 30 Jun 2024, unchanged after.
// Composite MAIN: P, Q and R from 1 Apr 2024, inception 1 Apr 2024, dispersion shown from 3 accounts.
beforeAll(async () => {
  await resetDb();
  await ensurePerformanceParams(db);
  const base = await seedBasics();
  owner = await makeOwner();
  index = await makeBenchmark({ name: 'Sample Index' });
  for (const [date, value] of [['2024-03-31', 1000], ['2024-06-30', 1050]]) await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [index.id, date, value]);
  for (const [date, close] of [['2024-04-01', 100], ['2024-06-30', 110], ['2024-09-30', 121], ['2025-03-31', 125]]) await makePrice(base.equity.id, date, close);
  p = await makeAccount({ name: 'Account P', owner_id: owner.id });
  q = await makeAccount({ name: 'Account Q', owner_id: owner.id });
  r = await makeAccount({ name: 'Account R', owner_id: owner.id });
  x = base.account;
  await postTxn({ account_id: p.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  await postTxn({ account_id: p.id, type: 'BUY', trade_date: '2024-04-01', security_id: base.equity.id, quantity: '1000', price: '100' });
  await postTxn({ account_id: q.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '200000' });
  await postTxn({ account_id: q.id, type: 'BUY', trade_date: '2024-04-01', security_id: base.equity.id, quantity: '1000', price: '100' });
  await postTxn({ account_id: r.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  await postTxn({ account_id: r.id, type: 'MGMT_FEE', trade_date: '2025-01-15', gross_amount: '2000' });
  await postTxn({ account_id: x.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '52000' });
  admin = await api();
  const created = await admin.post('/api/composites', { code: 'MAIN', name: 'Main composite', benchmark_id: index.id, inception_date: '2024-04-01', dispersion_min_accounts: 3 });
  expect(created.status).toBe(201);
  main = created.body;
  for (const acc of [p, q, r]) await admin.post('/api/composite-members', { composite_id: main.id, account_id: acc.id, entry_date: '2024-04-01' });
});

const sd = (xs, divisor) => {
  const m = xs.reduce((s, v) => s + v, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / divisor);
};

describe('composite options', () => {
  it('a new composite keeps the daily rule, no minimum and a dispersion threshold of 6', async () => {
    const plain = (await admin.post('/api/composites', { code: 'PLAIN', name: 'Plain composite' })).body;
    expect(plain).toMatchObject({ membership_rule: 'daily', minimum_assets: null, dispersion_min_accounts: 6 });
    expect((await admin.post('/api/composites', { code: 'BAD1', name: 'Bad rule', membership_rule: 'weekly' })).status).toBe(400);
    const negative = await admin.post('/api/composites', { code: 'BAD2', name: 'Bad minimum', minimum_assets: '-1' });
    expect(negative.status).toBe(400);
    expect(negative.body.error.details).toEqual([{ path: 'minimum_assets', message: 'Enter zero or more, or leave it empty' }]);
    expect((await admin.post('/api/composites', { code: 'BAD3', name: 'Bad threshold', dispersion_min_accounts: 1 })).status).toBe(400);
  });

  it('full calendar months: the window an entry and an exit date give', () => {
    const w = (entry_date, exit_date = null) => membershipWindow({ entry_date, exit_date }, 'full_months');
    expect(w('2024-04-01')).toEqual({ from: '2024-04-01', to: null }); // entered on the 1st: April is a full month
    expect(w('2024-04-02')).toEqual({ from: '2024-05-01', to: null });
    expect(w('2024-06-15', '2024-10-20')).toEqual({ from: '2024-07-01', to: '2024-09-30' });
    expect(w('2024-01-01', '2025-02-28')).toEqual({ from: '2024-01-01', to: '2025-02-28' }); // 28 Feb 2025 is the month end
    expect(w('2024-01-01', '2024-02-28')).toEqual({ from: '2024-01-01', to: '2024-01-31' }); // 2024 is a leap year: February ends on the 29th
    expect(w('2024-06-15', '2024-06-20')).toBeNull(); // never a full month
    expect(membershipWindow({ entry_date: '2024-06-15', exit_date: '2024-10-20' })).toEqual({ from: '2024-06-15', to: '2024-10-20' });
  });

  it('full calendar months against the daily rule', async () => {
    const fm = (await admin.post('/api/composites', { code: 'FM', name: 'Full months', membership_rule: 'full_months' })).body;
    await admin.post('/api/composite-members', { composite_id: fm.id, account_id: p.id, entry_date: '2024-06-15', exit_date: '2024-10-20' });
    // P counts from 1 Jul to 30 Sep: 110,000 -> 121,000 = +10%. Its +10% on 30 Jun is before it joined.
    const full = await compositeMonthly(db, fm.id, null, '2024-12-31');
    expect(full.from).toBe('2024-06-14');
    expect(full.rows.map((m) => [m.label, m.return_pct, m.accounts, m.assets])).toEqual([
      ['Jun 2024', '0.0000', 0, '0.0000'], ['Jul 2024', '0.0000', 1, '110000.0000'], ['Aug 2024', '0.0000', 1, '110000.0000'],
      ['Sep 2024', '10.0000', 1, '121000.0000'], ['Oct 2024', '0.0000', 0, '0.0000'], ['Nov 2024', '0.0000', 0, '0.0000'], ['Dec 2024', '0.0000', 0, '0.0000'],
    ]);
    expect(full.total.return_pct).toBe('10.0000');
    expect(full.notes[0]).toBe('An account joins at the start of its first full calendar month under management and leaves at the end of its last full month.');
    // The same dates under the daily rule: in from 15 Jun, so 30 Jun counts too: 1.1 x 1.1 - 1 = 21%.
    expect((await admin.put(`/api/composites/${fm.id}`, { membership_rule: 'daily' })).status).toBe(200);
    const daily = await compositeMonthly(db, fm.id, null, '2024-12-31');
    expect(daily.rows.map((m) => [m.return_pct, m.accounts])).toEqual([['10.0000', 1], ['0.0000', 1], ['0.0000', 1], ['10.0000', 1], ['0.0000', 0], ['0.0000', 0], ['0.0000', 0]]);
    expect(daily.total.return_pct).toBe('21.0000');
  });

  it('minimum account size: an account below it at the start of a month sits that month out', async () => {
    const min = (await admin.post('/api/composites', { code: 'MIN', name: 'Minimum size', minimum_assets: '150000', inception_date: '2024-04-01' })).body;
    for (const acc of [p, q, r]) await admin.post('/api/composite-members', { composite_id: min.id, account_id: acc.id, entry_date: '2024-04-01' });
    // At the 31 Mar close nobody has anything: April is empty. From May only Q (200,000) is large enough; P and R (100,000) never are.
    // Q: 30 Jun 210,000 / 200,000 = +5%; 30 Sep 221,000 / 210,000 = +5.2381%. Linked 221,000 / 200,000 - 1 = 10.5%.
    const t = await compositeMonthly(db, min.id, null, '2024-09-30');
    expect(t.rows.map((m) => [m.label, m.return_pct, m.accounts, m.assets])).toEqual([
      ['Apr 2024', '0.0000', 0, '0.0000'], ['May 2024', '0.0000', 1, '200000.0000'], ['Jun 2024', '5.0000', 1, '210000.0000'],
      ['Jul 2024', '0.0000', 1, '210000.0000'], ['Aug 2024', '0.0000', 1, '210000.0000'], ['Sep 2024', '5.2381', 1, '221000.0000'],
    ]);
    expect(t.total).toMatchObject({ return_pct: '10.5000', accounts: 1 });
    expect(t.notes).toContain('An account worth less than 150000.00 at the start of a month is left out for that month.');
  });

  it('asset-weighted and equal-weighted, after and before expenses', async () => {
    const year = ['2024-03-31', '2025-03-31'];
    // Together: 400,000 in on day 1, 448,000 at the end, no other flow: +12% after expenses.
    // Before expenses the 2,000 fee of 15 Jan is added back that day: 420/400 x 442/420 x 442/442 x 448/440 = 198,016 / 176,000 = +12.5091%.
    const asset = await compositeReturn(db, main.id, ...year);
    expect(asset).toMatchObject({ weighting: 'asset', return: '0.12000000', net_return_pct: '12.0000', gross_return_pct: '12.5091', accounts: 3, assets: '448000.0000' });
    // Equal-weighted: the average of the three accounts' returns on each day that something moved.
    //   30 Jun: (10% + 5% + 0) / 3;  30 Sep: (10% + 221/210 - 1 + 0) / 3;  15 Jan: (0 + 0 - 2%) / 3 (before expenses 0);
    //   31 Mar: (125/121 - 1 + 225/221 - 1 + 0) / 3.
    const jun = 1 + 0.15 / 3;
    const sep = 1 + (0.1 + 221 / 210 - 1) / 3;
    const mar = 1 + (125 / 121 - 1 + 225 / 221 - 1) / 3;
    const equal = await compositeReturn(db, main.id, ...year, { weighting: 'equal' });
    expect(equal.return_pct).toBe((100 * (jun * sep * (1 - 0.02 / 3) * mar - 1)).toFixed(4));
    expect(equal.gross_return_pct).toBe((100 * (jun * sep * mar - 1)).toFixed(4));
    expect(equal.return_pct).toBe('11.4667'); // 1.05 x 1.0507937 x 0.9933333 x 1.0170525 = 1.1146669
    await expect(compositeReturn(db, main.id, ...year, { weighting: 'median' })).rejects.toMatchObject({ status: 400 });

    const monthly = await compositeMonthly(db, main.id, null, '2025-03-31');
    expect(monthly.rows.find((m) => m.label === 'Jan 2025')).toMatchObject({ return_pct: '-0.4525', net_return_pct: '-0.4525', gross_return_pct: '0.0000' }); // 440,000 / 442,000 - 1
    expect(monthly.total).toMatchObject({ return_pct: '12.0000', gross_return_pct: '12.5091' });
    const res = await admin.get(`/api/performance/composites/${main.id}/returns`, { to: '2025-03-31', weighting: 'equal' });
    expect(res.body.total.return_pct).toBe('11.4667');
    expect(res.body.notes.join(' ')).toMatch(/Equal-weighted: each day's return is the simple average/);
    expect((await admin.get(`/api/performance/composites/${main.id}/returns`, { weighting: 'median' })).status).toBe(400);
  });
});

describe('composite year by year', () => {
  it('returns, accounts, assets, share of firm assets, dispersion and three-year standard deviation', async () => {
    const t = await compositeAnnual(db, main.id, '2027-03-31');
    expect(t).toMatchObject({ from: '2024-03-31', year: 'financial', weighting: 'asset', dispersion_min_accounts: 3 });
    expect(t.rows.map((y) => [y.label, y.from, y.to, y.full_year])).toEqual([
      ['FY 2024-25', '2024-03-31', '2025-03-31', true], ['FY 2025-26', '2025-03-31', '2026-03-31', true], ['FY 2026-27', '2026-03-31', '2027-03-31', true],
    ]);
    const [first, second, third] = t.rows;
    // FY 2024-25: +12% after expenses, +12.5091% before (see above); benchmark 1,050 / 1,000 = +5%.
    expect(first).toMatchObject({ net_return_pct: '12.0000', gross_return_pct: '12.5091', benchmark_return_pct: '5.0000', excess_return_pct: '7.0000', accounts: 3, assets: '448000.0000' });
    // Firm assets on 31 Mar 2025: the composite's 448,000 plus X's 52,000 = 500,000 -> 89.6%.
    expect(first).toMatchObject({ firm_assets: '500000.0000', pct_of_firm_assets: '89.6000' });
    // Dispersion of the accounts' own returns before expenses: P 25%, Q 12.5%, R 0%.
    //   Equal-weighted: mean 12.5%, sqrt((12.5^2 + 0 + 12.5^2) / 3) = 10.2062%.
    //   Asset-weighted by assets at the start of the year (100,000, 200,000, 100,000): mean 12.5%, sqrt(0.25 x 12.5^2 + 0.25 x 12.5^2) = 8.8388%.
    expect(first).toMatchObject({ dispersion_accounts: 3, dispersion_equal_weighted_pct: '10.2062', dispersion_asset_weighted_pct: '8.8388' });
    expect(first.dispersion_equal_weighted_pct).toBe((100 * sd([0.25, 0.125, 0], 3)).toFixed(4));
    // 36 months do not exist yet at the first two year ends.
    expect([first.three_year_sd_pct, second.three_year_sd_pct, first.benchmark_three_year_sd_pct]).toEqual([null, null, null]);
    // Nothing moves in the next two years.
    expect(second).toMatchObject({ net_return_pct: '0.0000', gross_return_pct: '0.0000', dispersion_equal_weighted_pct: '0.0000', dispersion_asset_weighted_pct: '0.0000', pct_of_firm_assets: '89.6000' });
    // Three years to 31 Mar 2027: 36 monthly returns before expenses, of which three are not zero:
    // June 2024 +5%, September 2024 442/420 - 1 = +5.2381%, March 2025 448/440 - 1 = +1.8182% (January 2025 is 0 before expenses).
    // Sample standard deviation x sqrt(12) = 4.2104%. Benchmark: one month of +5% in 36 -> 2.8868%.
    const months = [0.05, 442 / 420 - 1, 448 / 440 - 1, ...Array(33).fill(0)];
    expect(third.three_year_sd_pct).toBe((100 * sd(months, 35) * Math.sqrt(12)).toFixed(4));
    expect(third.three_year_sd_pct).toBe('4.2104');
    expect(third.benchmark_three_year_sd_pct).toBe((100 * sd([0.05, ...Array(35).fill(0)], 35) * Math.sqrt(12)).toFixed(4));
    expect(third.benchmark_three_year_sd_pct).toBe('2.8868');
    expect(t.notes.join(' ')).toMatch(/not shown for a year with fewer than 3 such accounts, or for a part year/);
    expect(t.notes.join(' ')).toMatch(/sample standard deviation of the 36 monthly returns, before expenses/);
  });

  it('dispersion is not shown below the composite threshold, or for a part year', async () => {
    await query('update composite set dispersion_min_accounts = 6 where id = $1', [main.id]);
    try {
      const t = await compositeAnnual(db, main.id, '2025-03-31');
      expect(t.rows[0]).toMatchObject({ full_year: true, dispersion_accounts: 3, dispersion_equal_weighted_pct: null, dispersion_asset_weighted_pct: null });
    } finally {
      await query('update composite set dispersion_min_accounts = 3 where id = $1', [main.id]);
    }
    // Calendar years: 2024 starts on 1 Apr and 2027 ends on 31 Mar, so both are part years.
    const cal = await compositeAnnual(db, main.id, '2027-03-31', { year: 'calendar' });
    expect(cal.rows.map((y) => [y.label, y.full_year, y.dispersion_accounts])).toEqual([['2024', false, null], ['2025', true, 3], ['2026', true, 3], ['2027', false, null]]);
    // 2025: 442,000 at the start, fee 2,000 on 15 Jan, 448,000 on 31 Mar: 448 / 442 - 1 = +1.3575% after expenses.
    expect(cal.rows[1].net_return_pct).toBe('1.3575');
    // P 125/121 - 1 = 3.3058%, Q 225/221 - 1 = 1.8100%, R 0% before expenses.
    expect(cal.rows[1].dispersion_equal_weighted_pct).toBe((100 * sd([125 / 121 - 1, 225 / 221 - 1, 0], 3)).toFixed(4));
    // December 2026 is the 33rd full month: still no three-year figure.
    expect(cal.rows[2].three_year_sd_pct).toBeNull();
    // An account that joined during the year is not in the dispersion: P alone under a late entry.
    const late = (await admin.post('/api/composites', { code: 'LATE', name: 'Late entry', dispersion_min_accounts: 2, inception_date: '2024-04-01' })).body;
    await admin.post('/api/composite-members', { composite_id: late.id, account_id: q.id, entry_date: '2024-04-01' });
    await admin.post('/api/composite-members', { composite_id: late.id, account_id: r.id, entry_date: '2024-04-01' });
    await admin.post('/api/composite-members', { composite_id: late.id, account_id: p.id, entry_date: '2024-05-10' });
    const l = await compositeAnnual(db, late.id, '2025-03-31');
    // Q 12.5% and R 0% were in all year: equal-weighted sqrt((6.25^2 + 6.25^2) / 2) = 6.25%; by assets (200,000 and 100,000) mean 8.3333%, sqrt(2/3 x 4.1667^2 + 1/3 x 8.3333^2) = 5.8926%.
    expect(l.rows[0]).toMatchObject({ accounts: 3, dispersion_accounts: 2, dispersion_equal_weighted_pct: '6.2500', dispersion_asset_weighted_pct: '5.8926' });
  });

  it('route and report; firm assets are kept from a user limited to some clients', async () => {
    const res = await admin.get(`/api/performance/composites/${main.id}/annual`, { to: '2025-03-31' });
    expect(res.status).toBe(200);
    expect(res.body.rows[0]).toMatchObject({ label: 'FY 2024-25', firm_assets: '500000.0000', pct_of_firm_assets: '89.6000' });
    expect((await admin.get(`/api/performance/composites/${main.id}/annual`, { year: 'lunar' })).status).toBe(400);
    expect((await admin.get('/api/performance/composites/999999/annual')).status).toBe(404);

    // A relationship manager limited to the family that owns P, Q and R sees the composite, without the firm total.
    const rm = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: owner.family_group_id });
    const limited = await rm.get(`/api/performance/composites/${main.id}/annual`, { to: '2025-03-31' });
    expect(limited.status).toBe(200);
    expect(limited.body.rows[0]).toMatchObject({ net_return_pct: '12.0000', firm_assets: null, pct_of_firm_assets: null });
    expect(limited.body.notes.join(' ')).not.toMatch(/Firm assets/);

    const report = getReport('composite-annual-performance');
    expect(report).toMatchObject({ category: 'Performance', coverage: false });
    const out = await report.run(db, { params: { composite_id: main.id, to: '2025-03-31' }, user: admin.user });
    expect(out.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['gross_return_pct', 'net_return_pct', 'firm_assets', 'pct_of_firm_assets', 'dispersion_asset_weighted_pct', 'three_year_sd_pct']));
    expect(out.rows[0]).toMatchObject({ label: 'FY 2024-25', from: '2024-04-01', to: '2025-03-31', net_return_pct: '12.0000' });
    const forRm = await report.run(db, { params: { composite_id: main.id, to: '2025-03-31' }, user: rm.user });
    expect(forRm.columns.map((c) => c.key)).not.toContain('firm_assets');
    expect(forRm.rows[0].firm_assets).toBeNull();
    await expect(report.run(db, { params: { to: '2025-03-31' }, user: admin.user })).rejects.toMatchObject({ status: 400 });
    const monthly = await getReport('composite-performance').run(db, { params: { composite_id: main.id, to: '2025-03-31', weighting: 'equal' }, user: admin.user });
    expect(monthly.columns.map((c) => c.key)).toContain('gross_return_pct');
    expect(monthly.totals.return_pct).toBe('11.4667');
  });
});
