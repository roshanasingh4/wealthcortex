import { beforeAll, describe, expect, it } from 'vitest';
import { pool, query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { getParam } from '../../lib/params.js';
import { api, loginAs, makeAccount, makeBenchmark, makePrice, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import {
  attribution, byAssetClass, bySecurity, compositeMonthly, compositeReturn, computeReturns, contribution, dailyAudit, ensureDaily,
  ensurePerformanceParams, periodHistory, periodTable, readSeries, resolveBenchmark, riskSummary, runPerformanceBatch, splitPeriods, storeSeries,
} from './service.js';

const db = { query };
let a; let b; let equity; let strategy; let benchmark; let admin;

// Account A (inception 1 Apr 2024, strategy benchmark "Sample Index")
//   01 Apr 2024  DEPOSIT 100000, BUY 1000 @ 100          value 100000 (all in the share)
//   30 Jun 2024  price 110                                value 110000
//   01 Jul 2024  DEPOSIT 110000 (left in cash)            value 220000
//   30 Sep 2024  price 121                                value 121000 + 110000 = 231000
//   31 Mar 2025  price 125                                value 235000
//   01 Apr 2025  price 130                                value 240000
//   30 Sep 2025  price 133.10                             value 243100
// Account B (inception 1 Apr 2024, no strategy)
//   01 Apr 2024  DEPOSIT 50000 (cash only)                value 50000
//   15 May 2024  MGMT_FEE 500                             value 49500
// Benchmark values: 31 Mar 2024 1000, 30 Sep 2024 1100, 31 Mar 2025 1150, 30 Sep 2025 1210
beforeAll(async () => {
  await resetDb();
  await ensurePerformanceParams(db);
  const base = await seedBasics();
  a = base.account;
  equity = base.equity;
  strategy = base.strategy;
  benchmark = await makeBenchmark({ name: 'Sample Index' });
  await query('update strategy set benchmark_id = $1 where id = $2', [benchmark.id, strategy.id]);
  for (const [date, value] of [['2024-03-31', 1000], ['2024-09-30', 1100], ['2025-03-31', 1150], ['2025-09-30', 1210]]) {
    await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [benchmark.id, date, value]);
  }
  b = await makeAccount({ name: 'Account B' });
  for (const [date, close] of [['2024-04-01', 100], ['2024-06-30', 110], ['2024-09-30', 121], ['2025-03-31', 125], ['2025-04-01', 130], ['2025-09-30', '133.10']]) {
    await makePrice(equity.id, date, close);
  }
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  await postTxn({ account_id: a.id, type: 'BUY', trade_date: '2024-04-01', security_id: equity.id, quantity: '1000', price: '100' });
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-07-01', gross_amount: '110000' });
  await postTxn({ account_id: b.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '50000' });
  await postTxn({ account_id: b.id, type: 'MGMT_FEE', trade_date: '2024-05-15', gross_amount: '500' });
  admin = await api();
});

describe('computeReturns', () => {
  it('time-weighted, money-weighted and modified Dietz differ around the mid-period deposit', async () => {
    const period = { from: '2024-03-31', to: '2024-09-30' };
    const twr = await computeReturns(db, [a.id], { ...period, method: 'twr_daily' });
    // 100 -> 110 is +10%; the deposit day is 220000 / (110000 + 110000) = 0; then 231000 / 220000 = +5%. 1.1 x 1.05 - 1 = 0.155
    expect(twr.total.return).toBe('0.15500000');
    expect(twr.total).toMatchObject({ begin_value: '0.0000', end_value: '231000.0000', net_flow: '210000.0000', gain: '21000.0000', days: 183, annualized: false, annualized_return: null, return_pct: '15.5000', flagged_days: 0 });
    expect(twr.rows).toHaveLength(1);
    expect(twr.rows[0]).toMatchObject({ account_id: a.id, return: '0.15500000' });

    // Modified Dietz: gain 21000 over 100000 x 183/183 + 110000 x 92/183 (1 Jul to 30 Sep inclusive = 92 days)
    // = 100000 + 55300.5464 = 155300.5464 -> 0.13522167
    const md = await computeReturns(db, [a.id], { ...period, method: 'modified_dietz' });
    expect(md.total.return).toBe('0.13522167');

    // XIRR: -100000 at the 31 Mar close, -110000 at the 30 Jun close, +231000 on 30 Sep:
    // 100000 (1+r)^(183/365) + 110000 (1+r)^(92/365) = 231000 -> r = 0.29134944 a year, 0.13677367 for the 183 days
    const mwr = await computeReturns(db, [a.id], { ...period, method: 'xirr' });
    expect(mwr.total.return).toBe('0.13677367');
    const r = (1 + Number(mwr.total.return)) ** (365 / 183) - 1;
    expect(100000 * (1 + r) ** (183 / 365) + 110000 * (1 + r) ** (92 / 365)).toBeCloseTo(231000, 1);

    // More money was at work in the weaker second leg, so both money-weighted figures are below the TWR.
    expect(Number(twr.total.return)).toBeGreaterThan(Number(mwr.total.return));
    expect(Number(mwr.total.return)).toBeGreaterThan(Number(md.total.return));

    // Dietz: 21000 / (0 + 210000 / 2) = 0.20. Simple return has no beginning value to divide by.
    expect((await computeReturns(db, [a.id], { ...period, method: 'dietz' })).total.return).toBe('0.20000000');
    expect((await computeReturns(db, [a.id], { ...period, method: 'simple' })).total.return).toBeNull();
    // With a beginning value: (121000 + 110000 - 220000) / 220000 from the 1 Jul close
    expect((await computeReturns(db, [a.id], { from: '2024-07-01', to: '2024-09-30', method: 'simple' })).total.return).toBe('0.05000000');
  });

  it('a deposit creates no time-weighted return', async () => {
    const r = await computeReturns(db, [a.id], { from: '2024-06-30', to: '2024-07-01', method: 'twr_daily' });
    expect(r.total).toMatchObject({ begin_value: '110000.0000', end_value: '220000.0000', net_flow: '110000.0000', gain: '0.0000', return: '0.00000000' });
  });

  it('uses the default_return_method parameter when no method is given', async () => {
    expect(await getParam(db, 'default_return_method')).toBe('twr_daily');
    expect((await computeReturns(db, [a.id], { from: '2024-03-31', to: '2024-09-30' })).method).toBe('twr_daily');
    await query("update parameter set value = 'modified_dietz' where key = 'default_return_method'");
    try {
      const r = await computeReturns(db, [a.id], { from: '2024-03-31', to: '2024-09-30' });
      expect([r.method, r.total.return]).toEqual(['modified_dietz', '0.13522167']);
    } finally {
      await query("update parameter set value = 'twr_daily' where key = 'default_return_method'");
    }
    await expect(computeReturns(db, [a.id], { from: '2024-03-31', to: '2024-09-30', method: 'guess' })).rejects.toMatchObject({ status: 400 });
    await expect(computeReturns(db, [a.id], { from: '2024-09-30', to: '2024-03-31' })).rejects.toMatchObject({ status: 400 });
  });

  it('aggregates accounts on summed values and flows, not by averaging', async () => {
    const r = await computeReturns(db, [a.id, b.id], { from: '2024-03-31', to: '2024-06-30', method: 'twr_daily' });
    const byId = Object.fromEntries(r.rows.map((x) => [x.account_id, x]));
    expect(byId[a.id].return).toBe('0.10000000'); // 110000 / 100000
    expect(byId[b.id].return).toBe('-0.01000000'); // 49500 / 50000
    // Together: 15 May 149500 / 150000, then 30 Jun 159500 / 149500 -> 159500 / 150000 - 1 = 0.06333333 (the average would be 0.045)
    expect(r.total.return).toBe('0.06333333');
    expect(r.total).toMatchObject({ end_value: '159500.0000', net_flow: '150000.0000', expenses: '500.0000', gain: '9500.0000' });
  });

  it('adds expenses back for a before-expenses return', async () => {
    const period = { from: '2024-03-31', to: '2024-06-30' };
    // 15 May: (49500 + 500) / 50000 - 1 = 0
    const twr = await computeReturns(db, [b.id], { ...period, method: 'twr_daily', beforeExpenses: true });
    expect(twr.total).toMatchObject({ return: '0.00000000', expenses: '500.0000', gain: '0.0000' });
    expect(twr.before_expenses).toBe(true);
    // Modified Dietz treats the fee as a withdrawal: gain = 49500 - (50000 - 500) = 0
    expect((await computeReturns(db, [b.id], { ...period, method: 'modified_dietz', beforeExpenses: true })).total.return).toBe('0.00000000');
    expect((await computeReturns(db, [b.id], { ...period, method: 'modified_dietz' })).total.gain).toBe('-500.0000');
  });

  it('ensureDaily fills only what is missing', async () => {
    expect((await ensureDaily(db, [a.id], '2024-03-31', '2024-09-30')).rebuilt).toBe(0);
    await query("delete from account_value_daily where account_id = $1 and date > '2024-09-20'", [a.id]);
    expect((await ensureDaily(db, [a.id], '2024-03-31', '2024-09-30')).rebuilt).toBe(1);
    expect((await computeReturns(db, [a.id], { from: '2024-03-31', to: '2024-09-30', method: 'twr_daily' })).total.return).toBe('0.15500000');
    expect((await ensureDaily(db, [a.id], '2024-03-31', '2024-09-30', { refresh: true })).rebuilt).toBe(1);
    expect((await ensureDaily(db, [], '2024-03-31', '2024-09-30')).rebuilt).toBe(0);
  });
});

describe('periodTable', () => {
  const byKey = (t) => Object.fromEntries(t.periods.map((p) => [p.key, p]));

  it('has the standard columns with benchmark and excess', async () => {
    const t = await periodTable(db, [a.id], '2025-09-30', { method: 'twr_daily' });
    expect(t.periods.map((p) => p.key)).toEqual(['1m', '3m', '6m', '1y', '3y', '5y', 'fytd', 'si']);
    expect(t).toMatchObject({ as_of: '2025-09-30', method: 'twr_daily', inception_date: '2024-04-01', annualize_after_days: 365 });
    expect(t.benchmark).toMatchObject({ id: benchmark.id, name: 'Sample Index', mixed: false });
    const p = byKey(t);
    // 1 year from the 30 Sep 2024 close: 243100 / 231000 - 1 = 0.05238095; 365 days is not over the threshold
    expect(p['1y']).toMatchObject({ from: '2024-09-30', days: 365, return: '0.05238095', annualized: false, return_pct: '5.2381' });
    // benchmark 1210 / 1100 - 1 = 10%; excess 5.2381 - 10 = -4.7619
    expect(p['1y']).toMatchObject({ benchmark_return: '0.10000000', benchmark_return_pct: '10.0000', excess_return_pct: '-4.7619' });
    // the last month holds only the 30 Sep price change, 130 -> 133.10: 243100 / 240000 - 1 = 0.01291667
    expect(p['1m']).toMatchObject({ from: '2025-08-30', return: '0.01291667', available: true });
    // the account did not exist three years ago
    expect(p['3y']).toMatchObject({ available: false, return: null, return_pct: null, excess_return: null });
    expect(p['5y'].available).toBe(false);
  });

  it('annualizes since inception once it is longer than the threshold', async () => {
    const p = byKey(await periodTable(db, [a.id], '2025-09-30', { method: 'twr_daily' })).si;
    // From the 31 Mar 2024 close: 1.1 x 243100 / 220000 - 1 = 0.2155 over 548 days
    expect(p).toMatchObject({ from: '2024-03-31', days: 548, return: '0.21550000', annualized: true });
    // 1.2155^(365/548) - 1 = 0.13881127
    expect(p.annualized_return).toBe('0.13881127');
    expect(Number(p.annualized_return)).toBeCloseTo(1.2155 ** (365 / 548) - 1, 7);
    expect(p.return_pct).toBe('13.8811');
    // benchmark 1210 / 1000 = +21% -> 1.21^(365/548) - 1 = 0.13537647; excess 13.8811 - 13.5376 = 0.3435
    expect(p).toMatchObject({ benchmark_return: '0.21000000', benchmark_annualized_return: '0.13537647', benchmark_return_pct: '13.5376', excess_return_pct: '0.3435' });

    // Six months in, it is not annualized.
    const early = byKey(await periodTable(db, [a.id], '2024-09-30', { method: 'twr_daily' })).si;
    expect(early).toMatchObject({ days: 183, return: '0.15500000', annualized: false, annualized_return: null, return_pct: '15.5000' });

    // A lower threshold parameter annualizes it: 1.155^(365/183) - 1
    await query("update parameter set value = '180' where key = 'annualize_after_days'");
    try {
      const low = byKey(await periodTable(db, [a.id], '2024-09-30', { method: 'twr_daily' })).si;
      expect(low.annualized).toBe(true);
      expect(Number(low.annualized_return)).toBeCloseTo(1.155 ** (365 / 183) - 1, 7);
    } finally {
      await query("update parameter set value = '365' where key = 'annualize_after_days'");
    }
  });

  it('starts the financial year to date at the 31 March close', async () => {
    // As of 31 Mar 2025 the year to date is the whole of FY 2024-25: 1.1 x 235000 / 220000 - 1 = 0.175 (365 days, not annualized)
    const last = byKey(await periodTable(db, [a.id], '2025-03-31', { method: 'twr_daily' })).fytd;
    expect(last).toMatchObject({ from: '2024-03-31', to: '2025-03-31', days: 365, return: '0.17500000', annualized: false });
    // One day later a new year has begun: 240000 / 235000 - 1 = 0.02127660
    const first = byKey(await periodTable(db, [a.id], '2025-04-01', { method: 'twr_daily' })).fytd;
    expect(first).toMatchObject({ from: '2025-03-31', days: 1, return: '0.02127660' });
    // And by 30 Sep 2025: 243100 / 235000 - 1 = 0.03446809; benchmark 1210 / 1150 - 1 = 0.05217391
    const later = byKey(await periodTable(db, [a.id], '2025-09-30', { method: 'twr_daily' })).fytd;
    expect(later).toMatchObject({ from: '2025-03-31', return: '0.03446809', benchmark_return: '0.05217391', excess_return: '-0.01770582' });
  });

  it('measures since inception from performance_start_date when there is one', async () => {
    await query("update account set performance_start_date = '2024-10-01' where id = $1", [a.id]);
    try {
      const t = await periodTable(db, [a.id], '2025-09-30', { method: 'twr_daily' });
      expect(t.inception_date).toBe('2024-10-01');
      // from the 30 Sep 2024 close, with 231000 already there
      expect(byKey(t).si).toMatchObject({ from: '2024-09-30', begin_value: '231000.0000', return: '0.05238095', annualized: false });
    } finally {
      await query('update account set performance_start_date = null where id = $1', [a.id]);
    }
  });

  it('prefers the account benchmark and says when accounts differ', async () => {
    const other = await makeBenchmark({ name: 'Second Index' });
    await query("insert into benchmark_value (benchmark_id, date, value) values ($1, '2024-09-30', 500), ($1, '2025-09-30', 600)", [other.id]);
    await query("insert into account_benchmark (account_id, benchmark_id, valid_from) values ($1, $2, '2025-01-01')", [a.id, other.id]);
    try {
      expect((await resolveBenchmark(db, [a.id], '2024-12-31')).id).toBe(benchmark.id); // not yet valid
      const t = await periodTable(db, [a.id], '2025-09-30', { method: 'twr_daily' });
      expect(t.benchmark).toMatchObject({ id: other.id, mixed: false });
      expect(byKey(t)['1y'].benchmark_return).toBe('0.20000000'); // Sample Index is flat from 30 Sep to 31 Dec 2024, then 600 / 500
      // Since inception the two are chained at the 31 Dec 2024 close: Sample Index 1000 -> 1100, then Second Index 500 -> 600.
      expect(byKey(t).si.benchmark_return).toBe('0.32000000'); // 1.1 x 1.2 - 1
      expect(t.benchmark_changes.map((c) => [c.from, c.to, c.benchmark_id])).toEqual([['2024-04-01', '2024-12-31', benchmark.id], ['2025-01-01', '2025-09-30', other.id]]);
      expect(t.notes.join(' ')).toMatch(/The benchmark changed during the period: Sample Index up to 31 Dec 2024, then Second Index after that/);
    } finally {
      await query('delete from account_benchmark where account_id = $1', [a.id]);
    }
    // B has no benchmark at all: A's is used and flagged as mixed.
    const both = await periodTable(db, [a.id, b.id], '2025-09-30', {});
    expect(both.benchmark).toMatchObject({ id: benchmark.id, mixed: true });
    expect(both.notes.join(' ')).toMatch(/different benchmarks/);
    expect(await resolveBenchmark(db, [b.id], '2025-09-30')).toBeNull();
    expect(byKey(await periodTable(db, [b.id], '2025-09-30', {}))['1y']).toMatchObject({ return: '0.00000000', benchmark_return: null, excess_return: null });
  });

  it('handles an empty coverage', async () => {
    const t = await periodTable(db, [], '2025-09-30', {});
    expect(t.periods.every((p) => p.return === null)).toBe(true);
    expect(t.notes).toContain('No accounts in this coverage.');
  });
});

describe('audit, history and stored series', () => {
  it('daily audit rows reproduce the return by hand', async () => {
    const audit = await dailyAudit(db, [a.id], '2024-06-28', '2024-07-02');
    expect(audit.rows.map((r) => [r.date, r.opening_value, r.flow, r.closing_value, r.daily_return_pct, r.linked_index])).toEqual([
      ['2024-06-28', null, null, '100000.0000', null, '100.000000'],
      ['2024-06-29', '100000.0000', '0.0000', '100000.0000', '0.000000', '100.000000'],
      ['2024-06-30', '100000.0000', '0.0000', '110000.0000', '10.000000', '110.000000'],
      ['2024-07-01', '110000.0000', '110000.0000', '220000.0000', '0.000000', '110.000000'],
      ['2024-07-02', '220000.0000', '0.0000', '220000.0000', '0.000000', '110.000000'],
    ]);
    expect(audit.totals).toMatchObject({ net_flow: '110000.0000', return: '0.10000000', linked_index: '110.000000', flagged_days: 0 });
    // Days before the first deposit are not counted as problems.
    expect((await dailyAudit(db, [a.id], '2024-03-25', '2024-04-02')).totals.flagged_days).toBe(0);
  });

  it('splits a range into months, quarters and financial years', () => {
    expect(splitPeriods('2024-03-31', '2024-06-15', 'monthly')).toEqual([
      { label: 'Apr 2024', from: '2024-03-31', to: '2024-04-30' }, { label: 'May 2024', from: '2024-04-30', to: '2024-05-31' },
      { label: 'Jun 2024', from: '2024-05-31', to: '2024-06-15' },
    ]);
    expect(splitPeriods('2024-05-15', '2024-12-31', 'quarterly').map((p) => [p.label, p.to])).toEqual([
      ['Apr-Jun 2024', '2024-06-30'], ['Jul-Sep 2024', '2024-09-30'], ['Oct-Dec 2024', '2024-12-31'],
    ]);
    expect(splitPeriods('2024-03-31', '2025-09-30', 'yearly')).toEqual([
      { label: 'FY 2024-25', from: '2024-03-31', to: '2025-03-31' }, { label: 'FY 2025-26', from: '2025-03-31', to: '2025-09-30' },
    ]);
  });

  it('period history links to the whole-period return', async () => {
    const h = await periodHistory(db, [a.id], '2024-03-31', '2025-09-30', { frequency: 'yearly', method: 'twr_daily' });
    expect(h.rows.map((r) => [r.label, r.return, r.benchmark_return_pct])).toEqual([['FY 2024-25', '0.17500000', '15.0000'], ['FY 2025-26', '0.03446809', '5.2174']]);
    expect(h.rows[1].cumulative_return_pct).toBe('21.5500');
    expect(h.totals).toMatchObject({ return_pct: '21.5500', benchmark_return_pct: '21.0000', excess_return_pct: '0.5500' });
    const monthly = await periodHistory(db, [a.id], '2024-03-31', '2024-09-30', {});
    expect(monthly.rows.map((r) => r.return_pct)).toEqual(['0.0000', '0.0000', '10.0000', '0.0000', '0.0000', '5.0000']);
    await expect(periodHistory(db, [a.id], '2024-03-31', '2024-09-30', { frequency: 'weekly' })).rejects.toMatchObject({ status: 400 });
  });

  it('stores a linked index starting at 100 and keeps it continuous', async () => {
    const stored = await storeSeries(pool, 'account', a.id, [a.id], '2024-03-31', '2024-09-30');
    expect(stored).toMatchObject({ rows: 184, linked_index: '115.5000000000' });
    let rows = await readSeries(db, 'account', a.id, '2024-03-31', '2025-12-31');
    expect(rows[0]).toMatchObject({ date: '2024-03-31', linked_index: '100.0000000000' });
    expect(rows.find((r) => r.date === '2024-06-30')).toMatchObject({ period_return: '0.100000000000', linked_index: '110.0000000000' });
    expect(rows[rows.length - 1]).toMatchObject({ date: '2024-09-30', linked_index: '115.5000000000' });

    // Extending continues from the stored index: 115.5 x 243100 / 231000 = 121.55
    await storeSeries(pool, 'account', a.id, [a.id], '2024-09-30', '2025-09-30');
    rows = await readSeries(db, 'account', a.id, '2024-03-31', '2025-12-31');
    expect(rows).toHaveLength(549);
    expect(rows[rows.length - 1]).toMatchObject({ date: '2025-09-30', linked_index: '121.5500000000' });

    // Re-running the first part changes nothing after it.
    await storeSeries(pool, 'account', a.id, [a.id], '2024-03-31', '2024-09-30');
    rows = await readSeries(db, 'account', a.id, '2024-03-31', '2025-12-31');
    expect(rows).toHaveLength(549);
    expect(rows[rows.length - 1].linked_index).toBe('121.5500000000');
    // Before-expenses series are kept apart.
    expect(await readSeries(db, 'account', a.id, '2024-03-31', '2025-12-31', { beforeExpenses: true })).toHaveLength(0);
  });

  it('the batch values every active account, stores its series and records a job run', async () => {
    const result = await runPerformanceBatch(pool, { from: '2024-03-31', to: '2024-09-30', user: admin.user });
    expect(result).toMatchObject({ status: 'done', accounts: 2, failed: [], days: 184 });
    const job = (await query('select * from job_run where id = $1', [result.job_run_id])).rows[0];
    expect(job).toMatchObject({ job: 'performance_batch', status: 'done', business_date: '2024-09-30', created_by: admin.user.id });
    expect(job.summary.accounts).toBe(2);
    expect(job.finished_at).not.toBeNull();
    const after = await readSeries(db, 'account', b.id, '2024-03-31', '2024-09-30');
    expect(after[after.length - 1].linked_index).toBe('99.0000000000');
    const before = await readSeries(db, 'account', b.id, '2024-03-31', '2024-09-30', { beforeExpenses: true });
    expect(before[before.length - 1].linked_index).toBe('100.0000000000');
    // A's later rows survive, still continuous.
    const rows = await readSeries(db, 'account', a.id, '2024-03-31', '2025-12-31');
    expect(rows[rows.length - 1]).toMatchObject({ date: '2025-09-30', linked_index: '121.5500000000' });
  });
});

describe('segments, contribution and attribution', () => {
  const period = ['2024-03-31', '2024-09-30'];

  it('by security: modified Dietz per segment, adding up to the portfolio', async () => {
    const s = await bySecurity(db, [a.id], ...period);
    expect(s.rows.map((r) => r.label)).toEqual(['Alpha Industries', 'Cash and other net assets']);
    const [share, cash] = s.rows;
    // The share: bought for 100000 on day 1 (weight 1), worth 121000 -> 21%
    expect(share).toMatchObject({ security_id: equity.id, begin_value: '0.0000', net_flow: '100000.0000', end_value: '121000.0000', gain: '21000.0000', return: '0.21000000' });
    // Cash: 100000 in and out on day 1, 110000 in on 1 Jul, nothing earned
    expect(cash).toMatchObject({ key: 'CASH', net_flow: '110000.0000', end_value: '110000.0000', gain: '0.0000', return: '0.00000000', contribution_pct: '0.0000' });
    // Average weights: 100000 / 155300.5464 = 64.3913% and 55300.5464 / 155300.5464 = 35.6087%
    expect([share.avg_weight_pct, cash.avg_weight_pct]).toEqual(['64.3913', '35.6087']);
    // Contribution = 0.643913 x 0.21 = 21000 / 155300.5464 = 13.5222%
    expect(share.contribution_pct).toBe('13.5222');
    expect(s.totals).toMatchObject({ gain: '21000.0000', return: '0.13522167' });
  });

  it('by asset class', async () => {
    const s = await byAssetClass(db, [a.id, b.id], '2024-03-31', '2024-06-30');
    expect(s.rows.map((r) => [r.asset_class_code, r.gain, r.securities])).toEqual([['EQ', '10000.0000', 1], ['CASH', '-500.0000', 0]]);
    // Before expenses the fee is treated as money taken out of cash.
    const gross = await byAssetClass(db, [a.id, b.id], '2024-03-31', '2024-06-30', { beforeExpenses: true });
    expect(gross.rows[1].gain).toBe('0.0000');
  });

  it('contribution shows the sum, the portfolio return and the residual', async () => {
    const c = await contribution(db, [a.id], ...period, { method: 'twr_daily' });
    // sum of contributions 13.5222% (the modified Dietz return); TWR 15.5%; residual 15.5 - 13.5222 = 1.9778
    expect(c.totals).toMatchObject({ contribution_sum: '0.13522167', portfolio_return: '0.15500000', residual: '0.01977833', residual_pct: '1.9778' });
    const md = await contribution(db, [a.id], ...period, { method: 'modified_dietz' });
    expect(md.totals.residual).toBe('0.00000000');
  });

  it('attribution needs benchmark weights', async () => {
    const none = await attribution(db, [a.id], null, ...period);
    expect(none.rows.map((r) => [r.asset_class_code, r.portfolio_weight_pct, r.portfolio_return_pct, r.allocation_pct, r.selection_pct, r.interaction_pct]))
      .toEqual([['EQ', '64.3913', '21.0000', null, null, null], ['CASH', '35.6087', '0.0000', null, null, null]]);
    expect(none.totals).toMatchObject({ allocation_pct: null, benchmark_return_pct: null, portfolio_return_pct: '13.5222' });
    expect(none.notes.join(' ')).toMatch(/No benchmark asset-class weights/);
  });

  it('attribution: allocation, selection and interaction add up to the active return', async () => {
    // Benchmark 60% equity returning 10%, 40% cash returning 0%: Rb = 6%
    const r = await attribution(db, [a.id], [{ asset_class_code: 'EQ', weight: 60, return: '0.10' }, { asset_class_code: 'CASH', weight: 40, return: 0 }], ...period);
    const [eq, cash] = r.rows;
    // Equity: wp 0.643913, wb 0.6, Rp 0.21, Rb_i 0.10
    //   allocation (0.043913)(0.10 - 0.06) = 0.1757%; selection 0.6 x 0.11 = 6.6%; interaction 0.043913 x 0.11 = 0.4830%
    expect(eq).toMatchObject({ benchmark_weight_pct: '60.0000', benchmark_return_pct: '10.0000', allocation_pct: '0.1757', selection_pct: '6.6000', interaction_pct: '0.4830' });
    // Cash: wp 0.356087, wb 0.4, both return 0: allocation (-0.043913)(0 - 0.06) = 0.2635%
    expect(cash).toMatchObject({ allocation_pct: '0.2635', selection_pct: '0.0000', interaction_pct: '0.0000' });
    // 0.1757 + 0.2635 + 6.6 + 0.4830 = 7.5222 = 13.5222 - 6
    expect(r.totals).toMatchObject({ benchmark_return_pct: '6.0000', active_return_pct: '7.5222', allocation_pct: '0.4391', selection_pct: '6.6000', interaction_pct: '0.4830', total_effect_pct: '7.5222' });

    // A class benchmark can stand in for the return: Sample Index made 10% over the period.
    const viaBenchmark = await attribution(db, [a.id], [{ asset_class_code: 'EQ', weight: 0.6, benchmark_id: benchmark.id }, { asset_class_code: 'CASH', weight: 0.4, return: 0 }], ...period);
    expect(viaBenchmark.totals.total_effect_pct).toBe('7.5222');
    // A missing class return leaves the effects empty.
    const partial = await attribution(db, [a.id], [{ asset_class_code: 'EQ', weight: 60 }, { asset_class_code: 'CASH', weight: 40, return: 0 }], ...period);
    expect(partial.totals.allocation_pct).toBeNull();
    await expect(attribution(db, [a.id], [{ asset_class_code: 'NOPE', weight: 1, return: 0 }], ...period)).rejects.toMatchObject({ status: 400 });
  });
});

describe('risk', () => {
  it('summarises risk against the benchmark', async () => {
    const r = await riskSummary(db, [a.id], '2024-03-31', '2025-09-30');
    expect(r.risk_free_rate_pct).toBe('6.5000');
    expect(r.benchmark.id).toBe(benchmark.id);
    // Starts at the 31 Mar 2024 close; 548 days, so the return is also annualized.
    expect(r.portfolio).toMatchObject({ return_pct: '21.5500', annualized_return_pct: '13.8811', max_drawdown_pct: '0.0000', drawdown_trough_date: null });
    expect(Number(r.portfolio.volatility_pct)).toBeGreaterThan(0);
    expect(Number(r.portfolio.sharpe)).toBeGreaterThan(0);
    expect(Number(r.portfolio.sortino)).toBeGreaterThan(0); // flat days fall short of the daily risk-free rate
    expect(r.benchmark_stats).toMatchObject({ return_pct: '21.0000', max_drawdown_pct: '0.0000' });
    expect(r.relative.excess_return_pct).toBe('0.5500');
    expect(r.relative.beta).not.toBeNull();
    expect(Number(r.relative.tracking_error_pct)).toBeGreaterThan(0);
    expect(r.observations).toBeGreaterThan(380);
  });

  it('leaves out benchmark measures when there is no benchmark', async () => {
    const r = await riskSummary(db, [b.id], '2024-03-31', '2024-09-30');
    expect(r.relative).toBeNull();
    expect(r.benchmark).toBeNull();
    // one fall of 1% on 15 May
    expect(r.portfolio).toMatchObject({ return_pct: '-1.0000', max_drawdown_pct: '-1.0000', drawdown_trough_date: '2024-05-15' });
    expect(r.notes.join(' ')).toMatch(/No benchmark/);
  });
});

describe('composites', () => {
  let composite; let memberB;

  it('creates a composite and members through the CRUD resources', async () => {
    const created = await admin.post('/api/composites', { code: 'CORE', name: 'Core equity composite', strategy_id: strategy.id, benchmark_id: benchmark.id });
    expect(created.status).toBe(201);
    composite = created.body;
    expect((await admin.post('/api/composite-members', { composite_id: composite.id, account_id: a.id, entry_date: '2024-04-01' })).status).toBe(201);
    const m = await admin.post('/api/composite-members', { composite_id: composite.id, account_id: b.id, entry_date: '2024-07-01' });
    expect(m.status).toBe(201);
    memberB = m.body;
    const list = await admin.get('/api/composite-members', { composite_id: composite.id });
    expect(list.body.rows).toHaveLength(2);
    expect(list.body.rows.map((r) => r.account_id_label).sort()).toEqual([`${a.code} - ${a.name}`, `${b.code} - ${b.name}`].sort());

    const overlap = await admin.post('/api/composite-members', { composite_id: composite.id, account_id: b.id, entry_date: '2024-08-01' });
    expect(overlap.status).toBe(422);
    const backwards = await admin.post('/api/composite-members', { composite_id: composite.id, account_id: b.id, entry_date: '2023-08-01', exit_date: '2023-07-01' });
    expect(backwards.status).toBe(400);
    expect((await (await loginAs('viewer')).post('/api/composites', { code: 'X', name: 'X' })).status).toBe(403);
  });

  it('counts an account only on the days it is a member', async () => {
    // To 30 Jun only A is in: +10% (all accounts together made 6.33%)
    const first = await compositeReturn(db, composite.id, '2024-03-31', '2024-06-30');
    expect(first).toMatchObject({ return: '0.10000000', accounts: 1, assets: '110000.0000', annualized: false });
    // From the 30 Jun close B is in with 49500: 1 Jul (220000 + 49500) / (110000 + 110000 + 49500) = 0;
    // 30 Sep (231000 + 49500) / 269500 - 1 = 0.04081633
    const second = await compositeReturn(db, composite.id, '2024-06-30', '2024-09-30');
    expect(second).toMatchObject({ return: '0.04081633', accounts: 2, assets: '280500.0000', flagged_days: 0 });

    // B leaves on 31 Aug: by 30 Sep the composite is A alone again, 231000 / 220000 - 1 = 5%
    expect((await admin.put(`/api/composite-members/${memberB.id}`, { exit_date: '2024-08-31' })).status).toBe(200);
    const third = await compositeReturn(db, composite.id, '2024-06-30', '2024-09-30');
    expect(third).toMatchObject({ return: '0.05000000', accounts: 1, assets: '231000.0000' });
    await expect(compositeReturn(db, 999999, '2024-06-30', '2024-09-30')).rejects.toMatchObject({ status: 404 });
  });

  it('monthly table with number of accounts and assets', async () => {
    const t = await compositeMonthly(db, composite.id, null, '2024-09-30');
    expect(t.from).toBe('2024-03-31'); // the day before the first entry
    expect(t.rows.map((r) => [r.label, r.return_pct, r.accounts, r.assets])).toEqual([
      ['Apr 2024', '0.0000', 1, '100000.0000'], ['May 2024', '0.0000', 1, '100000.0000'], ['Jun 2024', '10.0000', 1, '110000.0000'],
      ['Jul 2024', '0.0000', 2, '269500.0000'], ['Aug 2024', '0.0000', 2, '269500.0000'], ['Sep 2024', '5.0000', 1, '231000.0000'],
    ]);
    expect(t.rows[5].cumulative_return_pct).toBe('15.5000');
    // benchmark 1000 -> 1100 over the whole period; nothing changes before 30 Sep
    expect(t.rows[5].benchmark_return_pct).toBe('10.0000');
    expect(t.total).toMatchObject({ return: '0.15500000', return_pct: '15.5000', benchmark_return_pct: '10.0000', excess_return_pct: '5.5000', accounts: 1 });

    const res = await admin.get(`/api/performance/composites/${composite.id}/returns`, { to: '2024-09-30' });
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(6);
    expect(res.body.composite).toMatchObject({ code: 'CORE', benchmark_name: 'Sample Index' });
    expect((await admin.get('/api/performance/composites/999999/returns')).status).toBe(404);

    const empty = await admin.post('/api/composites', { code: 'EMPTY', name: 'Empty composite' });
    const none = await compositeMonthly(db, empty.body.id, null, '2024-09-30');
    expect(none).toMatchObject({ rows: [], total: null });
  });
});

describe('routes', () => {
  const scope = () => ({ scope_kind: 'account', scope_id: a.id });

  it('summary: period table and chart rebased to 100', async () => {
    const res = await admin.get('/api/performance/summary', { ...scope(), as_of: '2025-09-30' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ as_of: '2025-09-30', method: 'twr_daily', default_method: 'twr_daily', accounts: 1 });
    expect(res.body.periods).toHaveLength(8);
    expect(res.body.methods.map((m) => m.value)).toEqual(['simple', 'dietz', 'modified_dietz', 'twr_daily', 'xirr']);
    const { chart } = res.body;
    expect([chart.from, chart.to]).toEqual(['2024-09-30', '2025-09-30']);
    expect(chart.rows[0]).toEqual({ date: '2024-09-30', portfolio_index: '100.0000', benchmark_index: '100.0000' });
    // 243100 / 231000 and 1210 / 1100
    expect(chart.rows[chart.rows.length - 1]).toEqual({ date: '2025-09-30', portfolio_index: '105.2381', benchmark_index: '110.0000' });

    const ranged = await admin.get('/api/performance/summary', { ...scope(), as_of: '2025-09-30', chart_from: '2024-03-31', chart_to: '2024-09-30', method: 'modified_dietz', before_expenses: 'true' });
    expect(ranged.body).toMatchObject({ method: 'modified_dietz', before_expenses: true });
    expect(ranged.body.chart.rows[ranged.body.chart.rows.length - 1]).toMatchObject({ date: '2024-09-30', portfolio_index: '115.5000', benchmark_index: '110.0000' });
  });

  it('uses the processing date when no date is given', async () => {
    const res = await admin.get('/api/performance/summary', scope());
    expect(res.body.as_of).toBe('2025-03-31');
  });

  it('returns: one period, per account rows and total', async () => {
    const res = await admin.get('/api/performance/returns', { scope_kind: 'firm', from: '2024-03-31', to: '2024-06-30', method: 'twr_daily' });
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.total.return_pct).toBe('6.3333');
    expect(res.body.columns.map((c) => c.key)).toContain('return_pct');
    // default period: financial year to date
    const dflt = await admin.get('/api/performance/returns', { ...scope(), as_of: '2025-09-30' });
    expect(dflt.body).toMatchObject({ from: '2025-03-31', to: '2025-09-30' });
    expect(dflt.body.total.return).toBe('0.03446809');
  });

  it('segment, contribution, attribution, risk, history and series routes', async () => {
    const q = { ...scope(), from: '2024-03-31', to: '2024-09-30' };
    const byClass = await admin.get('/api/performance/by-asset-class', q);
    expect(byClass.body.rows.map((r) => r.key)).toEqual(['EQ', 'CASH']);
    expect((await admin.get('/api/performance/by-asset-class', { ...q, level: 'sector' })).body.rows.map((r) => r.key)).toEqual(['Unclassified', 'CASH']);
    expect((await admin.get('/api/performance/by-asset-class', { ...q, level: 'nope' })).status).toBe(400);
    expect((await admin.get('/api/performance/by-security', q)).body.rows[0].label).toBe('Alpha Industries');
    expect((await admin.get('/api/performance/contribution', q)).body.totals.residual_pct).toBe('1.9778');
    const attr = await admin.get('/api/performance/attribution', { ...q, benchmark_weights: JSON.stringify([{ asset_class_code: 'EQ', weight: 60, return: 0.1 }, { asset_class_code: 'CASH', weight: 40, return: 0 }]) });
    expect(attr.body.totals.total_effect_pct).toBe('7.5222');
    expect((await admin.get('/api/performance/attribution', q)).body.totals.total_effect_pct).toBeNull();
    expect((await admin.get('/api/performance/attribution', { ...q, benchmark_weights: 'not json' })).status).toBe(400);
    expect((await admin.get('/api/performance/risk', q)).body.portfolio.return_pct).toBe('15.5000');
    expect((await admin.get('/api/performance/history', { ...q, frequency: 'quarterly' })).body.rows.map((r) => r.return_pct)).toEqual(['10.0000', '5.0000']);

    const series = await admin.get('/api/performance/series', q);
    expect(series.body.stored).toBe(true);
    expect(series.body.rows[series.body.rows.length - 1].linked_index).toBe('115.5000000000');
    // Nothing is stored for the firm as a whole: computed on the fly.
    const firm = await admin.get('/api/performance/series', { scope_kind: 'firm', from: '2024-03-31', to: '2024-06-30' });
    expect(firm.body.stored).toBe(false);
    expect(firm.body.rows[firm.body.rows.length - 1].linked_index).toBe('106.333333');
  });

  it('audit as JSON and as CSV', async () => {
    const q = { ...scope(), from: '2024-06-28', to: '2024-07-02' };
    const json = await admin.get('/api/performance/audit', q);
    expect(json.body.rows).toHaveLength(5);
    expect(json.body.columns.map((c) => c.key)).toEqual(['date', 'opening_value', 'flow', 'expenses', 'closing_value', 'daily_return_pct', 'linked_index']);
    const csv = await admin.get('/api/performance/audit', { ...q, format: 'csv' });
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/performance-audit-2024-06-28-to-2024-07-02\.csv/);
    const lines = csv.text.trim().split('\n');
    expect(lines[0]).toBe('Date,Opening value,Capital flow,Expenses,Closing value,Daily return %,Linked index');
    expect(lines[3]).toBe('2024-06-30,100000.0000,0.0000,0.0000,110000.0000,10.000000,110.000000');
    expect(lines).toHaveLength(6);
  });

  it('validates input and enforces roles', async () => {
    expect((await admin.get('/api/performance/returns', { ...scope(), method: 'nope' })).status).toBe(400);
    expect((await admin.get('/api/performance/returns', { ...scope(), from: '2025-01-01', to: '2024-01-01' })).status).toBe(400);
    expect((await admin.get('/api/performance/returns', { ...scope(), from: 'yesterday' })).status).toBe(400);
    expect((await admin.get('/api/performance/audit', { ...scope(), from: '2000-01-01', to: '2024-01-01' })).status).toBe(400);
    expect((await admin.get('/api/performance/summary', { scope_kind: 'account' })).status).toBe(400);
    const viewer = await loginAs('viewer');
    expect((await viewer.get('/api/performance/summary', { ...scope(), as_of: '2024-09-30' })).status).toBe(200);
    expect((await viewer.post('/api/performance/batch', { from: '2024-03-31', to: '2024-04-30' })).status).toBe(403);
    const ops = await loginAs('operations');
    const run = await ops.post('/api/performance/batch', { from: '2024-03-31', to: '2024-04-30' });
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ status: 'done', accounts: 2 });
    expect((await ops.post('/api/performance/batch', { from: '2024-05-31', to: '2024-04-30' })).status).toBe(400);
    const jobs = await admin.get('/api/admin/jobs', { job: 'performance_batch' });
    expect(jobs.body.rows.length).toBeGreaterThanOrEqual(2);
  });

  it('limits a scoped user to their accounts', async () => {
    const rm = await loginAs('relationship_manager');
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [rm.user.id, b.id]);
    const res = await rm.get('/api/performance/returns', { scope_kind: 'firm', from: '2024-03-31', to: '2024-06-30' });
    expect(res.body.rows.map((r) => r.account_id)).toEqual([b.id]);
  });
});

describe('reports', () => {
  const CODES = [
    'portfolio-performance', 'performance-with-benchmark', 'performance-history', 'performance-by-security', 'contribution-analysis',
    'performance-attribution', 'risk-adjusted-performance', 'performance-audit', 'composite-performance',
  ];
  const TYPES = ['text', 'date', 'integer', 'quantity', 'price', 'money', 'percent'];

  it('registers every performance report with a well-formed result', async () => {
    const composite = (await query("select id from composite where code = 'CORE'")).rows[0];
    for (const code of CODES) {
      const report = getReport(code);
      expect(report, code).toBeTruthy();
      expect(report.category).toBe('Performance');
      expect(report.description).toBeTruthy();
      const params = { as_of: '2025-09-30', from: '2024-04-01', to: '2024-09-30', composite_id: composite.id };
      if (code === 'composite-performance') delete params.from;
      const out = await report.run(db, { accountIds: [a.id], params, user: admin.user, coverage: { scope_kind: 'account', scope_id: a.id } });
      expect(typeof out.title, code).toBe('string');
      expect(Array.isArray(out.columns) && out.columns.length > 0, code).toBe(true);
      for (const c of out.columns) {
        expect(typeof c.key).toBe('string');
        expect(typeof c.label).toBe('string');
        expect(TYPES, `${code}.${c.key}`).toContain(c.type);
      }
      expect(Array.isArray(out.rows) && out.rows.length > 0, code).toBe(true);
      const keys = new Set(out.columns.map((c) => c.key));
      for (const row of out.rows) expect(Object.keys(row).some((k) => keys.has(k)), code).toBe(true);
      if (out.totals) expect(typeof out.totals).toBe('object');
      if (out.notes) expect(out.notes.every((n) => typeof n === 'string'), code).toBe(true);
    }
    expect(getReport('composite-performance').coverage).toBe(false);
  });

  it('report figures come from the service', async () => {
    const run = (code, params) => getReport(code).run(db, { accountIds: [a.id], params, user: admin.user });
    const table = await run('performance-with-benchmark', { as_of: '2025-09-30', method: 'twr_daily' });
    const si = table.rows.find((r) => r.key === 'si');
    // the report shows the first day of the period, not the opening valuation date
    expect(si).toMatchObject({ from: '2024-04-01', return_pct: '13.8811', benchmark_return_pct: '13.5376', basis: 'Annualized' });
    expect(table.rows.find((r) => r.key === '3y').basis).toBe('Not available');
    // "From 1 Apr 2024" measures from the 31 Mar close
    const history = await run('performance-history', { from: '2024-04-01', to: '2024-09-30', frequency: 'quarterly' });
    expect(history.rows.map((r) => [r.from, r.to, r.return_pct])).toEqual([['2024-04-01', '2024-06-30', '10.0000'], ['2024-07-01', '2024-09-30', '5.0000']]);
    expect(history.totals.return_pct).toBe('15.5000');
    const audit = await run('performance-audit', { from: '2024-06-29', to: '2024-07-02' });
    expect(audit.rows).toHaveLength(5);
    expect(audit.totals.linked_index).toBe('110.000000');
    const contrib = await run('contribution-analysis', { from: '2024-04-01', to: '2024-09-30', method: 'twr_daily' });
    expect(contrib.totals.contribution_pct).toBe('13.5222');
    expect(contrib.notes[0]).toMatch(/Residual: 1\.9778%/);
    const attr = await run('performance-attribution', { from: '2024-04-01', to: '2024-09-30', benchmark_weights: '[{"asset_class_code":"EQ","weight":60,"return":0.1},{"asset_class_code":"CASH","weight":40,"return":0}]' });
    expect(attr.totals.total_effect_pct).toBe('7.5222');
    await expect(run('composite-performance', { to: '2024-09-30' })).rejects.toMatchObject({ status: 400 });
  });
});
