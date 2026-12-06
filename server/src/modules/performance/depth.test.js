import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { api, makeAccount, makeBenchmark, makePrice, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import {
  EXPENSES_NOTE, attribution, benchmarkCalc, benchmarkSchedule, chartSeries, computeReturns, contribution, ensurePerformanceParams, periodHistory, periodTable,
  riskSummary, splitPeriods,
} from './service.js';

const db = { query };
let a; let b; let c; let d; let e; let equity; let one; let two; let admin;

beforeAll(async () => {
  await resetDb();
  await ensurePerformanceParams(db);
  const base = await seedBasics();
  a = base.account;
  equity = base.equity;
  one = await makeBenchmark({ name: 'Index One' });
  two = await makeBenchmark({ name: 'Index Two' });
  await query('update strategy set benchmark_id = $1 where id = $2', [one.id, base.strategy.id]);
  for (const [id, date, value] of [[one.id, '2024-03-31', 1000], [one.id, '2024-06-30', 1050], [one.id, '2024-09-30', 1100], [two.id, '2024-06-30', 200], [two.id, '2024-09-30', 230]]) {
    await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [id, date, value]);
  }
  for (const [date, close] of [['2024-04-01', 100], ['2024-06-30', 110], ['2024-09-30', 121], ['2025-03-31', 125]]) await makePrice(equity.id, date, close);
  b = await makeAccount({ name: 'Account B', strategy_id: base.strategy.id });
  c = await makeAccount({ name: 'Account C', strategy_id: base.strategy.id });
  d = await makeAccount({ name: 'Account D', strategy_id: base.strategy.id });
  e = await makeAccount({ name: 'Account E', strategy_id: base.strategy.id });
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  await postTxn({ account_id: a.id, type: 'BUY', trade_date: '2024-04-01', security_id: equity.id, quantity: '1000', price: '100' });
  await postTxn({ account_id: b.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '50000' });
  await postTxn({ account_id: b.id, type: 'MGMT_FEE', trade_date: '2024-05-15', gross_amount: '500' });
  await postTxn({ account_id: c.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  await postTxn({ account_id: c.id, type: 'MGMT_FEE', trade_date: '2024-06-10', gross_amount: '1000' });
  await postTxn({ account_id: c.id, type: 'WITHDRAWAL', trade_date: '2024-06-10', gross_amount: '99000' });
  await postTxn({ account_id: d.id, type: 'DEPOSIT', trade_date: '2024-07-01', gross_amount: '110000' });
  await postTxn({ account_id: d.id, type: 'BUY', trade_date: '2024-07-01', security_id: equity.id, quantity: '1000', price: '110' });
  await postTxn({ account_id: e.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000' });
  await postTxn({ account_id: e.id, type: 'WITHDRAWAL', trade_date: '2024-04-10', gross_amount: '1000' });
  await postTxn({ account_id: e.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '2000' });
  await postTxn({ account_id: e.id, type: 'MGMT_FEE', trade_date: '2024-05-15', gross_amount: '20' });
  admin = await api();
});

const byKey = (t) => Object.fromEntries(t.periods.map((p) => [p.key, p]));
const SIX = { from: '2024-03-31', to: '2024-09-30' };

// Account A (inception 1 Apr 2024): 1 Apr deposit 100,000, buy 1,000 @ 100; price 110 on 30 Jun, 121 on 30 Sep, 125 on 31 Mar 2025.
// Account B: 1 Apr deposit 50,000 in cash; 15 May management fee 500.
// Account C: 1 Apr deposit 100,000 in cash; 10 Jun management fee 1,000 and the remaining 99,000 withdrawn (closed).
// Account D (inception date 1 Apr 2024, but funded later): 1 Jul deposit 110,000, buy 1,000 @ 110.
// Account E: 1 Apr deposit 1,000; 10 Apr everything withdrawn; 1 May deposit 2,000; 15 May management fee 20.
// Index One (the strategy benchmark): 1,000 on 31 Mar, 1,050 on 30 Jun, 1,100 on 30 Sep 2024. Index Two: 200 on 30 Jun, 230 on 30 Sep 2024.

describe('partial periods', () => {
  it('an account emptied with a fee on its last day loses the fee, not everything', async () => {
    // 10 Jun: 100,000 at the open, fee 1,000, 99,000 paid out, closes at 0. Payout at the end of the day:
    // after expenses (0 + 99,000) / 100,000 - 1 = -1%; before expenses (1,000 + 99,000) / 100,000 - 1 = 0%.
    const twr = await computeReturns(db, [c.id], { ...SIX, method: 'twr_daily' });
    expect(twr.total).toMatchObject({ return: '-0.01000000', net_return_pct: '-1.0000', gross_return_pct: '0.0000', flagged_days: 0, net_flow: '1000.0000', expenses: '1000.0000' });
    // Measured from the 31 Mar close to 10 Jun, the last day with capital: 71 days.
    expect(twr.total).toMatchObject({ measured_from: '2024-03-31', measured_to: '2024-06-10', days: 71 });
    // Modified Dietz over those 71 days: gain -1,000 over 100,000 x 71/71 - 99,000 x 1/71 = 98,605.6338 -> -1.014141%
    expect((await computeReturns(db, [c.id], { ...SIX, method: 'modified_dietz' })).total.return).toBe('-0.01014141');
  });

  it('a closed account is not annualized over the years after it closed', async () => {
    const t = await periodTable(db, [c.id], '2025-09-30', { method: 'twr_daily' });
    const si = byKey(t).si;
    // 548 calendar days since inception, but capital for 71 of them: -1% stays -1% (over 548 days it would have shown -0.667% a year).
    expect(si).toMatchObject({ days: 548, measured_from: '2024-03-31', measured_to: '2024-06-10', measured_days: 71, annualized: false, return_pct: '-1.0000', gross_return_pct: '0.0000' });
    expect(t.notes.join(' ')).toMatch(/cover only the days with capital/);
    // Index One does not move between 31 Mar and 10 Jun (1,000 both days): the benchmark covers the same 71 days.
    expect(si).toMatchObject({ benchmark_return: '0.00000000', excess_return_pct: '-1.0000' });
  });

  it('an account funded after its inception date is measured, and compared, from the day the money came', async () => {
    // D: 110,000 in on 1 Jul, 121,000 on 30 Sep: +10% whichever way it is measured.
    const md = await computeReturns(db, [d.id], { ...SIX, method: 'modified_dietz' });
    // 11,000 / (110,000 x 92/92). Over the whole six months the weight would be 92/183 and the figure 19.89%.
    expect(md.total).toMatchObject({ return: '0.10000000', measured_from: '2024-06-30', measured_to: '2024-09-30', days: 92 });
    const t = await periodTable(db, [d.id], '2024-09-30', { method: 'twr_daily' });
    // Since inception starts at the 31 Mar close, the money on 1 Jul: Index One from 30 Jun, 1,100 / 1,050 - 1 = 4.7619% (not the 10% since 31 Mar).
    expect(byKey(t).si).toMatchObject({ from: '2024-03-31', measured_from: '2024-06-30', return_pct: '10.0000', benchmark_return_pct: '4.7619', excess_return_pct: '5.2381' });

    const h = await periodHistory(db, [d.id], SIX.from, SIX.to, { method: 'twr_daily' });
    // April to June: nothing in the account, so no return to compare and no benchmark figure.
    expect(h.rows.slice(0, 3).map((r) => [r.label, r.return_pct, r.benchmark_return_pct, r.excess_return_pct])).toEqual([
      ['Apr 2024', '0.0000', null, null], ['May 2024', '0.0000', null, null], ['Jun 2024', '0.0000', null, null],
    ]);
    expect(h.rows[5]).toMatchObject({ label: 'Sep 2024', return_pct: '10.0000', benchmark_return_pct: '4.7619', cumulative_return_pct: '10.0000' });
    expect(h.totals).toMatchObject({ return_pct: '10.0000', benchmark_return_pct: '4.7619', excess_return_pct: '5.2381', measured_from: '2024-06-30', days: 92 });
  });

  it('an account that stood empty for a while and was funded again keeps one linked return', async () => {
    // E: 1,000 in, all out on 10 Apr (0%), empty until 2,000 arrives on 1 May (0%), fee 20 on 15 May: 1,980 / 2,000 - 1 = -1%.
    const twr = await computeReturns(db, [e.id], { ...SIX, method: 'twr_daily' });
    expect(twr.total).toMatchObject({ return: '-0.01000000', gross_return_pct: '0.0000', flagged_days: 0, measured_from: '2024-03-31', measured_to: '2024-09-30', days: 183 });
    // The monthly returns link to the same figure: April 0%, May -1%, then nothing.
    const h = await periodHistory(db, [e.id], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(h.rows.map((r) => r.return_pct)).toEqual(['0.0000', '-1.0000', '0.0000', '0.0000', '0.0000', '0.0000']);
    expect(h.rows[5].cumulative_return_pct).toBe(twr.total.return_pct);
  });

  it('accounts with different start dates are aggregated on summed values, and the months link to the period', async () => {
    // A alone to 30 Jun: +10%. 1 Jul: (110,000 + 110,000 in) -> 220,000 = 0%. 30 Sep: 242,000 / 220,000 = +10%. 1.1 x 1.1 - 1 = 21%.
    const r = await computeReturns(db, [a.id, d.id], { ...SIX, method: 'twr_daily' });
    expect(r.total).toMatchObject({ return: '0.21000000', end_value: '242000.0000', net_flow: '210000.0000', days: 183 });
    expect(Object.fromEntries(r.rows.map((x) => [x.account_id, [x.return, x.days]]))).toEqual({ [a.id]: ['0.21000000', 183], [d.id]: ['0.10000000', 92] });
    const h = await periodHistory(db, [a.id, d.id], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(h.rows.map((x) => x.return_pct)).toEqual(['0.0000', '0.0000', '10.0000', '0.0000', '0.0000', '10.0000']);
    expect(h.rows[5].cumulative_return_pct).toBe('21.0000');
  });

  it('annualizes only beyond the threshold: 365 days is a period return, 366 days is annualized', async () => {
    // A since inception: 31 Mar 2024 close to 31 Mar 2025 = 365 days, 125,000 / 100,000 - 1 = 25%.
    const year = byKey(await periodTable(db, [a.id], '2025-03-31', { method: 'twr_daily' })).si;
    expect(year).toMatchObject({ days: 365, annualized: false, annualized_return: null, return_pct: '25.0000' });
    // One day more (nothing changes on 1 Apr 2025): 1.25^(365/366) - 1 = 24.9238%.
    const longer = byKey(await periodTable(db, [a.id], '2025-04-01', { method: 'twr_daily' })).si;
    expect(longer).toMatchObject({ days: 366, annualized: true, return: '0.25000000', return_pct: (100 * (1.25 ** (365 / 366) - 1)).toFixed(4) });
    expect(longer.return_pct).toBe('24.9238');
  });
});

describe('after and before expenses side by side', () => {
  it('the period table carries both whatever the switch says', async () => {
    // B: 49,500 / 50,000 - 1 = -1% after expenses; (49,500 + 500) / 50,000 - 1 = 0% before.
    const net = await periodTable(db, [b.id], '2024-09-30', {});
    expect(byKey(net).si).toMatchObject({ return_pct: '-1.0000', net_return_pct: '-1.0000', gross_return_pct: '0.0000', expenses: '500.0000' });
    const gross = await periodTable(db, [b.id], '2024-09-30', { beforeExpenses: true });
    expect(byKey(gross).si).toMatchObject({ return_pct: '0.0000', net_return_pct: '-1.0000', gross_return_pct: '0.0000' });
    expect(net.notes).toContain(EXPENSES_NOTE);
    // No expenses, no note: A.
    expect((await periodTable(db, [a.id], '2024-09-30', {})).notes).not.toContain(EXPENSES_NOTE);
    const h = await periodHistory(db, [b.id], SIX.from, SIX.to, {});
    expect(h.rows[1]).toMatchObject({ label: 'May 2024', return_pct: '-1.0000', net_return_pct: '-1.0000', gross_return_pct: '0.0000' });
    expect(h.totals).toMatchObject({ net_return_pct: '-1.0000', gross_return_pct: '0.0000' });
  });

  it('reports show both columns', async () => {
    const out = await getReport('performance-with-benchmark').run(db, { accountIds: [b.id], params: { as_of: '2024-09-30' }, user: admin.user });
    expect(out.columns.map((x) => x.key)).toEqual(expect.arrayContaining(['return_pct', 'net_return_pct', 'gross_return_pct']));
    expect(out.rows.find((r) => r.key === 'si')).toMatchObject({ net_return_pct: '-1.0000', gross_return_pct: '0.0000' });
    expect(out.notes).toContain(EXPENSES_NOTE);
    const res = await admin.get('/api/performance/returns', { scope_kind: 'account', scope_id: b.id, ...SIX });
    expect(res.body.columns.map((x) => x.key)).toEqual(expect.arrayContaining(['net_return_pct', 'gross_return_pct']));
    expect(res.body.total).toMatchObject({ net_return_pct: '-1.0000', gross_return_pct: '0.0000' });
  });
});

describe('benchmark over time', () => {
  it('a benchmark that changed inside the period is chained at the change', async () => {
    // A moves from Index One (its strategy's) to Index Two from 1 Jul 2024, i.e. at the 30 Jun close.
    await query("insert into account_benchmark (account_id, benchmark_id, valid_from) values ($1, $2, '2024-07-01')", [a.id, two.id]);
    const schedule = await benchmarkSchedule(db, [a.id], SIX.from, SIX.to);
    expect(schedule.segments.map((s) => [s.from, s.to, s.benchmark.id])).toEqual([['2024-03-31', '2024-06-30', one.id], ['2024-06-30', '2024-09-30', two.id]]);

    const t = await periodTable(db, [a.id], '2024-09-30', { method: 'twr_daily' });
    expect(t.benchmark).toMatchObject({ id: two.id, name: 'Index Two' });
    // Index One 1,050 / 1,000 = +5% to 30 Jun, then Index Two 230 / 200 = +15%: 1.05 x 1.15 - 1 = 20.75%.
    // (Index Two alone has no value on 31 Mar, so without chaining there would be no benchmark figure at all.)
    expect(byKey(t).si).toMatchObject({ return_pct: '21.0000', benchmark_return: '0.20750000', excess_return_pct: '0.2500' });
    // A period that starts after the change uses the new benchmark only.
    expect(byKey(t)['3m']).toMatchObject({ from: '2024-06-30', benchmark_return: '0.15000000' });
    expect(t.benchmark_changes).toEqual([
      { from: '2024-04-01', to: '2024-06-30', benchmark_id: one.id, benchmark_name: 'Index One' },
      { from: '2024-07-01', to: '2024-09-30', benchmark_id: two.id, benchmark_name: 'Index Two' },
    ]);
    expect(t.notes.join(' ')).toMatch(/Index One up to 30 Jun 2024, then Index Two after that/);

    // Month by month: each month takes the benchmark in force in it.
    const h = await periodHistory(db, [a.id], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(h.rows.map((r) => r.benchmark_return_pct)).toEqual(['0.0000', '0.0000', '5.0000', '0.0000', '0.0000', '15.0000']);
    expect(h.totals.benchmark_return_pct).toBe('20.7500');

    // The chart and the risk summary follow the same chain.
    const chart = await chartSeries(db, [a.id], SIX.from, SIX.to);
    const at = Object.fromEntries(chart.rows.map((r) => [r.date, r.benchmark_index]));
    expect([at['2024-03-31'], at['2024-06-30'], at['2024-07-01'], at['2024-09-30']]).toEqual(['100.0000', '105.0000', '105.0000', '120.7500']);
    const summary = await admin.get('/api/performance/summary', { scope_kind: 'account', scope_id: a.id, as_of: '2024-09-30', chart_from: '2024-03-31' });
    expect(summary.body.chart.rows.at(-1)).toMatchObject({ portfolio_index: '121.0000', benchmark_index: '120.7500' });
    expect(summary.body.benchmark_changes).toHaveLength(2);
    const risk = await riskSummary(db, [a.id], SIX.from, SIX.to);
    expect(risk.benchmark_stats.return_pct).toBe('20.7500');
    expect(risk.relative.excess_return_pct).toBe('0.2500');
    // A benchmark asked for by id is used alone for the whole period.
    expect((await chartSeries(db, [a.id], SIX.from, SIX.to, { benchmarkId: one.id })).rows.at(-1).benchmark_index).toBe('110.0000');
  });

  it('a first benchmark set from a later date also covers the time before it', async () => {
    // An account with no strategy benchmark whose only benchmark row starts on 1 Jul 2024: Index One is used from the start.
    const lone = await makeAccount({ name: 'Account without a strategy' });
    await postTxn({ account_id: lone.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000' });
    await query("insert into account_benchmark (account_id, benchmark_id, valid_from) values ($1, $2, '2024-07-01')", [lone.id, one.id]);
    const schedule = await benchmarkSchedule(db, [lone.id], SIX.from, SIX.to);
    expect(schedule.segments.map((s) => [s.from, s.to, s.benchmark.id])).toEqual([['2024-03-31', '2024-09-30', one.id]]);
    expect(byKey(await periodTable(db, [lone.id], '2024-09-30', {})).si.benchmark_return).toBe('0.10000000');
  });

  it('a blended benchmark is rebalanced as the parameter says, and the note states it', async () => {
    // Index Three: 100 on 31 Mar, 120 on 30 Jun, 108 on 30 Sep 2024. Blend: half Index One, half Index Three.
    const three = await makeBenchmark({ name: 'Index Three' });
    for (const [date, value] of [['2024-03-31', 100], ['2024-06-30', 120], ['2024-09-30', 108]]) await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [three.id, date, value]);
    const blend = await makeBenchmark({ name: 'Half and half', kind: 'blend' });
    await query('insert into benchmark_component (benchmark_id, component_id, weight) values ($1, $2, 50), ($1, $3, 50)', [blend.id, one.id, three.id]);
    await query("insert into account_benchmark (account_id, benchmark_id) values ($1, $2)", [b.id, blend.id]);

    // No rebalancing inside the period: 0.5 x 10% + 0.5 x 8% = 9%.
    const none = await benchmarkCalc(db);
    expect(none.rebalancing).toBe('none');
    expect((await none.ret(blend.id, SIX.from, SIX.to)).toFixed(8)).toBe('0.09000000');
    const t = await periodTable(db, [b.id], '2024-09-30', {});
    expect(byKey(t).si.benchmark_return).toBe('0.09000000');
    expect(t.blend_rebalancing).toBe('none');
    expect(t.notes.join(' ')).toMatch(/Half and half is a blend: its weights apply at the start of each measured period and are not rebalanced inside it/);

    // Monthly: only June and September move. June 0.5 x 5% + 0.5 x 20% = 12.5%;
    // September 0.5 x (1,100 / 1,050 - 1) + 0.5 x (108 / 120 - 1) = 0.5 x 4.7619% - 0.5 x 10% = -2.6190%. 1.125 x 0.973810 - 1 = 9.5536%.
    await query("update parameter set value = 'monthly' where key = 'benchmark_blend_rebalancing'");
    try {
      const monthly = await benchmarkCalc(db);
      expect((await monthly.ret(blend.id, SIX.from, SIX.to)).toFixed(8)).toBe((1.125 * (1 + (1100 / 1050 - 1) / 2 - 0.05) - 1).toFixed(8));
      const m = await periodTable(db, [b.id], '2024-09-30', {});
      expect(byKey(m).si.benchmark_return).toBe('0.09553571');
      expect(m.notes.join(' ')).toMatch(/rebalanced to its stated weights at every calendar month end/);
      // An index is not affected by the parameter.
      expect((await monthly.ret(one.id, SIX.from, SIX.to)).toFixed(8)).toBe('0.10000000');
      // The monthly history is the same either way, and now links to the period figure.
      const h = await periodHistory(db, [b.id], SIX.from, SIX.to, {});
      expect(h.rows.map((r) => r.benchmark_return_pct)).toEqual(['0.0000', '0.0000', '12.5000', '0.0000', '0.0000', '-2.6190']);
      expect(h.totals.benchmark_return_pct).toBe('9.5536');
    } finally {
      await query("update parameter set value = 'none' where key = 'benchmark_blend_rebalancing'");
    }
  });
});

describe('attribution reconciliation', () => {
  it('shows the residual between the effects and the actual active return', async () => {
    // A is all equity: weight 100%, modified Dietz 21%. Benchmark: equity 100% with a supplied return of 10%.
    // Allocation (1 - 1) x ... = 0; selection 1 x (21% - 10%) = 11%; interaction 0. The effects explain 11%.
    const r = await attribution(db, [a.id], [{ asset_class_code: 'EQ', weight: 100, return: '0.10' }], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(r.totals).toMatchObject({ active_return_pct: '11.0000', selection_pct: '11.0000', allocation_pct: '0.0000', total_effect_pct: '11.0000' });
    // Actual: time-weighted 21% less the account's chained benchmark 20.75% = 0.25%. Residual 0.25% - 11% = -10.75%,
    // all of it on the benchmark side (supplied 10% against the benchmark's own 20.75%); the portfolio side is 0 (21% both ways).
    expect(r.reconciliation).toEqual({
      actual_portfolio_return_pct: '21.0000', actual_benchmark_return_pct: '20.7500', actual_active_return_pct: '0.2500',
      explained_pct: '11.0000', residual_pct: '-10.7500', portfolio_residual_pct: '0.0000', benchmark_residual_pct: '-10.7500',
    });
    expect(r.notes.join(' ')).toMatch(/residual of -10\.7500%/);

    // When the asset-class benchmark returns reproduce the benchmark, nothing is left over.
    const exact = await attribution(db, [a.id], [{ asset_class_code: 'EQ', weight: 100, return: '0.2075' }], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(exact.reconciliation).toMatchObject({ explained_pct: '0.2500', residual_pct: '0.0000' });
    // Without weights there are no effects and no residual.
    expect((await attribution(db, [a.id], null, SIX.from, SIX.to)).reconciliation).toMatchObject({ actual_active_return_pct: '0.2500', explained_pct: null, residual_pct: null });

    const report = await getReport('performance-attribution').run(db, {
      accountIds: [a.id], user: admin.user, params: { from: '2024-04-01', to: '2024-09-30', method: 'twr_daily', benchmark_weights: '[{"asset_class_code":"EQ","weight":100,"return":0.1}]' },
    });
    expect(report.rows.slice(-2).map((x) => [x.asset_class, x.total_effect_pct])).toEqual([['Residual (not explained by the effects)', '-10.7500'], ['Actual active return', '0.2500']]);
    const res = await admin.get('/api/performance/attribution', { scope_kind: 'account', scope_id: a.id, ...SIX, method: 'twr_daily', benchmark_weights: JSON.stringify([{ asset_class_code: 'EQ', weight: 100, return: 0.1 }]) });
    expect(res.body.reconciliation.residual_pct).toBe('-10.7500');
  });

  it('contributions of several securities with several flows add up, with the residual shown', async () => {
    // F: 1 Apr deposit 300,000; buy 1,000 Alpha @ 100 and 1,000 Beta @ 50. 1 Jul buy 500 more Beta @ 60.
    // Beta prices: 50 on 1 Apr, 60 on 30 Jun, 66 on 30 Sep. Alpha: 100, 110, 121.
    const beta = await makeSecurity({ name: 'Beta Works' });
    for (const [date, close] of [['2024-04-01', 50], ['2024-06-30', 60], ['2024-09-30', 66]]) await makePrice(beta.id, date, close);
    const f = await makeAccount({ name: 'Account F' });
    await postTxn({ account_id: f.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '300000' });
    await postTxn({ account_id: f.id, type: 'BUY', trade_date: '2024-04-01', security_id: equity.id, quantity: '1000', price: '100' });
    await postTxn({ account_id: f.id, type: 'BUY', trade_date: '2024-04-01', security_id: beta.id, quantity: '1000', price: '50' });
    await postTxn({ account_id: f.id, type: 'BUY', trade_date: '2024-07-01', security_id: beta.id, quantity: '500', price: '60' });
    const r = await contribution(db, [f.id], SIX.from, SIX.to, { method: 'twr_daily' });
    const rows = Object.fromEntries(r.rows.map((x) => [x.label, x]));
    // Portfolio: 300,000 in on day 1 (weight 183/183), ends 121,000 + 99,000 + 120,000 cash = 340,000: gain 40,000, capital 300,000.
    // Alpha: gain 21,000 -> contribution 21,000 / 300,000 = 7%. Its own return 21,000 / 100,000 = 21%.
    expect(rows['Alpha Industries']).toMatchObject({ gain: '21000.0000', return_pct: '21.0000', contribution_pct: '7.0000' });
    // Beta: bought 50,000 on day 1 and 30,000 on 1 Jul (weight 92/183); ends 1,500 x 66 = 99,000: gain 19,000.
    // Own return 19,000 / (50,000 + 30,000 x 92/183) = 19,000 / 65,081.967 = 29.1940%. Contribution 19,000 / 300,000 = 6.3333%.
    expect(rows['Beta Works']).toMatchObject({ gain: '19000.0000', net_flow: '80000.0000', return_pct: '29.1940', contribution_pct: '6.3333' });
    // Cash: 300,000 in, 180,000 spent, 120,000 left: no gain, no contribution.
    expect(rows['Cash and other net assets']).toMatchObject({ gain: '0.0000', contribution_pct: '0.0000' });
    // 7% + 6.3333% + 0% = 13.3333% = the modified Dietz return 40,000 / 300,000.
    expect(r.totals).toMatchObject({ contribution_sum_pct: '13.3333', modified_dietz_return_pct: '13.3333' });
    // Time-weighted: no external flow after day 1, so 340,000 / 300,000 - 1 = 13.3333% too, and the residual is 0.
    expect(r.totals).toMatchObject({ portfolio_return_pct: '13.3333', residual_pct: '0.0000' });
    // With XIRR as the method the residual is the gap to it: 13.3333% a period for 183 days either way (one flow), so still 0.
    expect((await contribution(db, [f.id], SIX.from, SIX.to, { method: 'xirr' })).totals.residual_pct).toBe('0.0000');
    // Two accounts together (A adds 100,000 on day 1 and 21,000 of gain in Alpha): (21,000 + 21,000 + 19,000) / 400,000 = 15.25%.
    const both = await contribution(db, [a.id, f.id], SIX.from, SIX.to, { method: 'twr_daily' });
    expect(both.totals).toMatchObject({ contribution_sum_pct: '15.2500', portfolio_return_pct: '15.2500', residual_pct: '0.0000' });
  });
});

describe('risk statistics', () => {
  it('monthly returns, the minimum number of observations and the stated conventions', async () => {
    // A from the 31 Mar close to 30 Sep: monthly returns 0, 0, 10%, 0, 0, 10%; benchmark (chained) 0, 0, 5%, 0, 0, 15%.
    const few = await riskSummary(db, [a.id], SIX.from, SIX.to, { frequency: 'monthly' });
    expect(few).toMatchObject({ frequency: 'monthly', periods_per_year: 12, observations: 6, minimum_observations: 12, sufficient: false });
    // Six monthly returns are too few: no volatility or ratio, but the return and the drawdown are facts and stay.
    expect(few.portfolio).toMatchObject({ return_pct: '21.0000', volatility_pct: null, sharpe: null, sortino: null, downside_deviation_pct: null, max_drawdown_pct: '0.0000' });
    expect(few.relative).toMatchObject({ excess_return_pct: '0.2500', beta: null, tracking_error_pct: null, up_capture: null, jensen_alpha_pct: null });
    expect(few.notes.join(' ')).toMatch(/Only 6 monthly returns in this period\. Volatility, the ratios and the benchmark-relative risk measures need at least 12/);

    await query("update parameter set value = '6' where key = 'risk_min_monthly_observations'");
    try {
      const r = await riskSummary(db, [a.id], SIX.from, SIX.to, { frequency: 'monthly' });
      expect(r.sufficient).toBe(true);
      // Mean 3.3333%. Squared deviations: 4 x 0.033333^2 + 2 x 0.066667^2 = 0.0133333.
      // Sample: sqrt(0.0133333 / 5) = 5.16398% a month, x sqrt(12) = 17.8885%.
      expect(r.portfolio.volatility_pct).toBe((100 * Math.sqrt(0.04 / 3 / 5) * Math.sqrt(12)).toFixed(4));
      expect(r.portfolio.volatility_pct).toBe('17.8885');
      // Risk-free 6.5% a year = 0.541667% a month. Sharpe = (3.3333% - 0.541667%) x 12 / 17.8885% = 1.872727.
      expect(Number(r.portfolio.sharpe)).toBeCloseTo(((0.1 / 3 - 0.065 / 12) * 12) / (Math.sqrt(0.04 / 3 / 5) * Math.sqrt(12)), 5);
      // Downside: four months fall short of 0.541667% by 0.541667%: sqrt(4 x 0.00541667^2 / 6) = 0.442269% a month, x sqrt(12) = 1.5321%.
      expect(r.portfolio.downside_deviation_pct).toBe('1.5321');
      // Beta: sum of products 4 x 0.033333^2 + 0.066667 x 0.016667 + 0.066667 x 0.116667 = 0.0133333;
      // benchmark squares 4 x 0.033333^2 + 0.016667^2 + 0.116667^2 = 0.0183333 -> 8 / 11 = 0.727273.
      expect(r.relative.beta).toBe('0.727273');
      // Up months (June, September): portfolio sqrt(1.1 x 1.1) - 1 = 10%; benchmark sqrt(1.05 x 1.15) - 1 = 9.88630%: 1.011501. Never down.
      expect(r.relative.up_capture).toBe((0.1 / (Math.sqrt(1.05 * 1.15) - 1)).toFixed(6));
      expect(r.relative.down_capture).toBeNull();
      // Alpha: both means are 3.3333%, so (3.3333% - 0.541667%) x (1 - 8/11) x 12 = 9.1364%. Treynor (3.3333% - 0.541667%) x 12 / (8/11) = 0.460625.
      expect(r.relative.jensen_alpha_pct).toBe('9.1364');
      expect(r.relative.treynor).toBe('0.460625');
      expect(r.conventions).toMatchObject({
        standard_deviation: 'Sample (divide by n - 1)', annualization: 'Standard deviation x square root of 12; mean return x 12',
        risk_free_rate: '6.5000% a year, divided by 12 for one period (0.541667%)', minimum_observations: '6 monthly returns',
      });
      // Population: sqrt(0.0133333 / 6) x sqrt(12) = 16.3299%.
      const population = await riskSummary(db, [a.id], SIX.from, SIX.to, { frequency: 'monthly', deviation: 'population' });
      expect(population.portfolio.volatility_pct).toBe('16.3299');
      expect(population.conventions.standard_deviation).toBe('Population (divide by n)');
    } finally {
      await query("update parameter set value = '12' where key = 'risk_min_monthly_observations'");
    }
  });

  it('a part month at either end is left out of the monthly statistics but not of the return', async () => {
    // 15 Apr to 15 Sep: full months May, June, July, August (0, 10%, 0, 0). The return still covers 30 Jun only: +10%.
    const r = await riskSummary(db, [a.id], '2024-04-15', '2024-09-15', { frequency: 'monthly' });
    expect(r).toMatchObject({ observations: 4, sufficient: false });
    expect(r.portfolio.return_pct).toBe('10.0000');
  });

  it('daily stays the default, with its own minimum', async () => {
    const r = await riskSummary(db, [a.id], SIX.from, SIX.to);
    expect(r).toMatchObject({ frequency: 'daily', periods_per_year: 252, minimum_observations: 20, sufficient: true, deviation: 'sample' });
    expect(Number(r.portfolio.volatility_pct)).toBeGreaterThan(0);
    // Ten days are too few.
    const short = await riskSummary(db, [a.id], '2024-06-20', '2024-06-30');
    expect(short.sufficient).toBe(false);
    expect(short.portfolio).toMatchObject({ return_pct: '10.0000', volatility_pct: null, sharpe: null });
    expect(short.notes.join(' ')).toMatch(/need at least 20 and are not shown; choose a longer period\./);
    await expect(riskSummary(db, [a.id], SIX.from, SIX.to, { frequency: 'weekly' })).rejects.toMatchObject({ status: 400 });
    await expect(riskSummary(db, [a.id], SIX.from, SIX.to, { deviation: 'other' })).rejects.toMatchObject({ status: 400 });
  });

  it('route and report take the frequency', async () => {
    const res = await admin.get('/api/performance/risk', { scope_kind: 'account', scope_id: a.id, ...SIX, frequency: 'monthly' });
    expect(res.body).toMatchObject({ frequency: 'monthly', observations: 6 });
    expect((await admin.get('/api/performance/risk', { scope_kind: 'account', scope_id: a.id, ...SIX, frequency: 'hourly' })).status).toBe(400);
    const report = await getReport('risk-adjusted-performance').run(db, { accountIds: [a.id], user: admin.user, params: { from: '2024-04-01', to: '2024-09-30', frequency: 'monthly' } });
    expect(report.rows.map((x) => x.measure)).toEqual(expect.arrayContaining(['Downside deviation (annualized)', 'Jensen\'s alpha (annualized)', 'Treynor ratio', 'Upside capture', 'Downside capture']));
    expect(report.notes.join(' ')).toMatch(/6 monthly returns/);
    expect(report.notes.join(' ')).toMatch(/Standard deviation: sample \(divide by n - 1\)\. Risk-free rate: 6\.5000% a year, divided by 12/);
  });
});

describe('returns year by year', () => {
  it('splits by calendar year as well as by financial year', () => {
    expect(splitPeriods('2023-12-31', '2025-06-30', 'calendar_yearly')).toEqual([
      { label: '2024', from: '2023-12-31', to: '2024-12-31' }, { label: '2025', from: '2024-12-31', to: '2025-06-30' },
    ]);
    // 2024 is a leap year: the calendar year is 366 days and still one row.
    expect(splitPeriods('2024-03-31', '2025-03-31', 'calendar_yearly').map((p) => p.label)).toEqual(['2024', '2025']);
  });

  it('calendar years since inception with the benchmark and the excess', async () => {
    // A: 2024 (from the 31 Mar close) 121,000 / 100,000 = +21%; 2025 to 31 Mar: 125,000 / 121,000 - 1 = 3.3058%. Linked: 25%.
    // Benchmark: chained 20.75% in 2024; Index Two has no later value, so 0% in 2025.
    const h = await periodHistory(db, [a.id], '2024-03-31', '2025-03-31', { frequency: 'calendar_yearly', method: 'twr_daily' });
    expect(h.rows.map((r) => [r.label, r.from, r.to, r.return_pct, r.benchmark_return_pct, r.excess_return_pct, r.cumulative_return_pct])).toEqual([
      ['2024', '2024-03-31', '2024-12-31', '21.0000', '20.7500', '0.2500', '21.0000'],
      ['2025', '2024-12-31', '2025-03-31', '3.3058', '0.0000', '3.3058', '25.0000'],
    ]);
    expect(h.totals).toMatchObject({ return_pct: '25.0000', days: 365, annualized_return_pct: null });
    // The route starts at inception when asked to, whatever `from` would have been.
    const res = await admin.get('/api/performance/history', { scope_kind: 'account', scope_id: a.id, to: '2025-03-31', frequency: 'calendar_yearly', since_inception: 'true' });
    expect(res.body.from).toBe('2024-03-31');
    expect(res.body.rows.map((r) => r.label)).toEqual(['2024', '2025']);
    expect((await admin.get('/api/performance/history', { scope_kind: 'account', scope_id: a.id, frequency: 'weekly' })).status).toBe(400);
    // Financial years over the same span: one row, FY 2024-25, +25%.
    const fy = await admin.get('/api/performance/history', { scope_kind: 'account', scope_id: a.id, to: '2025-03-31', frequency: 'yearly', since_inception: 'true' });
    expect(fy.body.rows.map((r) => [r.label, r.return_pct])).toEqual([['FY 2024-25', '25.0000']]);
    // The report does the same and shows the first day of each row.
    const report = await getReport('performance-history').run(db, { accountIds: [a.id], user: admin.user, params: { from: '2025-01-01', to: '2025-03-31', frequency: 'calendar_yearly', since_inception: true, method: 'twr_daily' } });
    expect(report.rows.map((r) => [r.label, r.from, r.to])).toEqual([['2024', '2024-04-01', '2024-12-31'], ['2025', '2025-01-01', '2025-03-31']]);
    expect(report.columns.map((x) => x.key)).toEqual(expect.arrayContaining(['net_return_pct', 'gross_return_pct', 'benchmark_return_pct', 'excess_return_pct']));
  });
});
