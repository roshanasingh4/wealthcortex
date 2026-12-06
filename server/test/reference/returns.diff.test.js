// Independent re-verification of src/modules/performance/returns.js (and the pure period
// calculation in service.js) against the reference implementation in returns.ref.js.
//
// Part 1: worked examples with hand-checked numbers, asserted against BOTH sides.
// Part 2: seeded differential tests, 300+ random scenarios per property; the seed is in every
//         assertion message, so a failure can be replayed with rng(seed).
//
// Tolerances: exact-arithmetic figures (simple, Dietz, modified Dietz, linking, daily TWR) 1e-30
// relative; figures that need a root or a fractional power (XIRR, annualisation, risk) 1e-9
// relative, which is the accuracy of the double-precision reference.

import { describe, expect, it } from 'vitest';
import { D } from '../../src/lib/money.js';
import { calcPeriod } from '../../src/modules/performance/service.js';
import {
  activeSpan, annualize, beta, captureRatio, dietz, downsideDeviation, flowWeight, informationRatio, jensenAlpha, linkReturns, maxDrawdown, modifiedDietz,
  navReturn, sharpe, simpleReturn, sortino, stdev, trackingError, treynor, twrDaily, volatility, weightedStdev, xirr,
} from '../../src/modules/performance/returns.js';
import {
  Q, q, dayNo, refActiveDates, refAnnualize, refBeta, refCapture, refDietz, refDownsideDeviation, refExcess, refFlowWeight, refInformationRatio,
  refJensenAlpha, refLink, refMaxDrawdown, refModifiedDietz, refPeriodCashflows, refSharpe, refSimple, refSortino, refStdev, refTrackingError,
  refTreynor, refTwr, refVolatility, refWeightedStdev, refXirrRoots, shiftDate, show, within,
} from './returns.ref.js';
import { scenarios } from './rng.js';

const N = 300;
// The brute-force search covers rates up to 1e150: a gain over one or two days is an astronomical annual rate.
const WIDE = { maxRate: 1e150 };
const LONG = 180000;
const same = (prod, ref, tol, msg) => expect(within(prod, ref, tol), `${msg}: production ${show(prod)}, reference ${show(ref)}`).toBe(true);
const flowsOf = (rows) => rows.map(([date, amount]) => ({ date, amount }));
/** Index of the reference root the production rate equals (relative to 1 + rate), or -1. */
const rootIndex = (rate, roots, tol = 1e-7) => roots.findIndex((x) => Math.abs(x - rate.toNumber()) <= tol * Math.max(1e-6, Math.abs(1 + x)));

// =====================================================================================
// Part 1: worked examples
// =====================================================================================

describe('worked examples: simple, Dietz, modified Dietz', () => {
  it('simple return (standard formula): (1150 - 1000 - 50) / 1000 = 10%', () => {
    same(simpleReturn(1000, 1150, 50), '0.1', '1e-30', 'simple');
    same(refSimple(1000, 1150, 50), '0.1', '0', 'simple ref');
    expect(simpleReturn(0, 500, 500)).toBeNull();
    expect(refSimple(0, 500, 500)).toBeNull();
  });

  it('original Dietz (flows at mid-period): 100 / (1000 + 50/2) = 4/41', () => {
    const expected = new Q(4n, 41n); // 0.0975609756...
    same(dietz(1000, 1150, 50), expected, '1e-30', 'dietz');
    same(refDietz(1000, 1150, 50), expected, '0', 'dietz ref');
    // base 1000 - 2000/2 = 0: not defined
    expect(dietz(1000, 0, -2000)).toBeNull();
    expect(refDietz(1000, 0, -2000)).toBeNull();
  });

  it('modified Dietz, GIPS day weighting with start-of-day flows: W = (CD - D + 1) / CD', () => {
    // Period: close of 31 Mar 2024 to close of 30 Apr 2024, CD = 30 days.
    // BMV 100,000; +10,000 on 10 Apr (D = 10); EMV 115,000.
    // W = (30 - 10 + 1) / 30 = 0.7; average capital = 100,000 + 7,000 = 107,000; gain = 5,000.
    // R = 5,000 / 107,000 = 5/107 = 0.046728971962...
    // (With end-of-day flows the weight would be 20/30 and R = 5,000 / 106,666.67 = 0.046875: a convention.)
    const flows = [{ date: '2024-04-10', amount: 10000 }];
    same(flowWeight('2024-04-10', '2024-03-31', '2024-04-30'), '0.7', '1e-30', 'weight');
    same(refFlowWeight('2024-04-10', '2024-03-31', '2024-04-30'), '0.7', '0', 'weight ref');
    same(modifiedDietz(100000, 115000, flows, '2024-03-31', '2024-04-30'), new Q(5n, 107n), '1e-30', 'modified Dietz');
    same(refModifiedDietz(100000, 115000, flows, '2024-03-31', '2024-04-30'), new Q(5n, 107n), '0', 'modified Dietz ref');
  });

  it('modified Dietz: a flow on the first day weighs 1, on the last day 1/CD', () => {
    // First day (1 Apr): capital 100,000 + 10,000 x 1 = 110,000, gain 5,000 -> 1/22.
    // Last day (30 Apr): capital 100,000 + 10,000 / 30 = 100,333.33.., gain 5,000 -> 5,000 x 30 / 3,010,000 = 15/301.
    const first = [{ date: '2024-04-01', amount: 10000 }];
    const last = [{ date: '2024-04-30', amount: 10000 }];
    same(modifiedDietz(100000, 115000, first, '2024-03-31', '2024-04-30'), new Q(1n, 22n), '1e-30', 'first day');
    same(refModifiedDietz(100000, 115000, first, '2024-03-31', '2024-04-30'), new Q(1n, 22n), '0', 'first day ref');
    same(modifiedDietz(100000, 115000, last, '2024-03-31', '2024-04-30'), new Q(15n, 301n), '1e-30', 'last day');
    same(refModifiedDietz(100000, 115000, last, '2024-03-31', '2024-04-30'), new Q(15n, 301n), '0', 'last day ref');
  });

  it('modified Dietz is not defined when the average capital is zero or negative', () => {
    // 1,000 - 1,500 x 1 = -500
    const out = [{ date: '2024-04-01', amount: -1500 }];
    expect(modifiedDietz(1000, 0, out, '2024-03-31', '2024-04-30')).toBeNull();
    expect(refModifiedDietz(1000, 0, out, '2024-03-31', '2024-04-30')).toBeNull();
    // exactly zero: 1,000 - 2,000 x 15/30
    const half = [{ date: '2024-04-16', amount: -2000 }];
    expect(modifiedDietz(1000, 0, half, '2024-03-31', '2024-04-30')).toBeNull();
    expect(refModifiedDietz(1000, 0, half, '2024-03-31', '2024-04-30')).toBeNull();
  });
});

describe('worked examples: daily time-weighted return', () => {
  const run = (days) => ({ prod: twrDaily(days), ref: refTwr(days) });

  it('links daily returns; a deposit creates no return (GIPS: geometric linking of sub-period returns)', () => {
    // Day 1: 1,000 + 500 deposited at the start of the day, closes 1,575 -> +5%.
    // Day 2: no flow, closes 1,496.25 -> -5%.  Linked: 1.05 x 0.95 - 1 = -0.25%.
    const { prod, ref } = run([
      { date: '2025-01-01', value: 1000, flow: 0 }, { date: '2025-01-02', value: 1575, flow: 500 }, { date: '2025-01-03', value: '1496.25', flow: 0 },
    ]);
    same(prod.return, '-0.0025', '1e-30', 'twr');
    same(ref.ret, '-0.0025', '0', 'twr ref');
    same(prod.index, '99.75', '1e-30', 'index');
    same(linkReturns(['0.05', '-0.05']), '-0.0025', '1e-30', 'link');
    same(refLink(['0.05', '-0.05']), '-0.0025', '0', 'link ref');
  });

  it('a flow larger than the opening value: 100 + 10,000 closes 10,201 -> +1%', () => {
    const { prod, ref } = run([{ date: '2025-01-01', value: 100, flow: 0 }, { date: '2025-01-02', value: 10201, flow: 10000 }]);
    same(prod.return, '0.01', '1e-30', 'twr');
    same(ref.ret, '0.01', '0', 'twr ref');
  });

  it('starting from zero: 0 + 1,000 closes 1,010 -> +1%, nothing flagged', () => {
    const { prod, ref } = run([{ date: '2025-01-01', value: 0, flow: 0 }, { date: '2025-01-02', value: 1010, flow: 1000 }]);
    same(prod.return, '0.01', '1e-30', 'twr');
    same(ref.ret, '0.01', '0', 'twr ref');
    expect(prod.flagged).toEqual([]);
    expect(ref.flagged).toEqual([]);
  });

  it('a negative starting value has no return: the day counts as 0% and is flagged', () => {
    const { prod, ref } = run([
      { date: '2025-01-01', value: -50, flow: 0 }, { date: '2025-01-02', value: 100, flow: 0 }, { date: '2025-01-03', value: 102, flow: 0 },
    ]);
    same(prod.return, '0.02', '1e-30', 'twr');
    same(ref.ret, '0.02', '0', 'twr ref');
    expect(prod.flagged).toEqual(['2025-01-02']);
    expect(ref.flagged).toEqual(['2025-01-02']);
    expect(prod.days[0].empty).toBe(false);
    expect(ref.empty).toEqual([]);
  });

  it('days with no capital at all are flagged as empty (before the first deposit, after a full withdrawal)', () => {
    // Nothing until 1,000 arrives on day 2 (closes 1,000), 1,100 on day 3 (+10%), everything withdrawn on day 4, empty on day 5.
    // The withdrawal day itself is measured (1,100 paid out on 1,100 = 0%) and is not flagged.
    const days = [
      { date: '2024-12-31', value: 0, flow: 0 }, { date: '2025-01-01', value: 0, flow: 0 }, { date: '2025-01-02', value: 1000, flow: 1000 },
      { date: '2025-01-03', value: 1100, flow: 0 }, { date: '2025-01-04', value: 0, flow: -1100 }, { date: '2025-01-05', value: 0, flow: 0 },
    ];
    const { prod, ref } = run(days);
    same(prod.return, '0.1', '1e-30', 'twr');
    same(ref.ret, '0.1', '0', 'twr ref');
    expect(prod.flagged).toEqual(['2025-01-01', '2025-01-05']);
    expect(ref.flagged).toEqual(['2025-01-01', '2025-01-05']);
    expect(prod.days.filter((d) => d.empty).map((d) => d.date)).toEqual(ref.empty);
    expect(ref.empty).toEqual(['2025-01-01', '2025-01-05']);
    // The part with something to measure: from the 1 Jan close to 4 Jan.
    expect(activeSpan(days)).toEqual({ start: 1, end: 4 });
    expect(refActiveDates(days)).toEqual({ from: '2025-01-01', to: '2025-01-04' });
  });

  it('an account emptied with a charge on its last day: the payout counts at the end of that day', () => {
    // 1,000 at the close. Next day a closing fee of 10 is charged and the remaining 990 is paid out; the account closes at 0.
    // Start-of-day flows would give 0 / (1,000 - 990) - 1 = -100%, as if everything left had been lost.
    // Taken at the end of the day: after expenses (0 + 990) / 1,000 - 1 = -1%; before expenses (10 + 990) / 1,000 - 1 = 0%.
    const days = [{ date: '2025-01-01', value: 1000, flow: 0 }, { date: '2025-01-02', value: 0, flow: -990 }];
    const net = run(days);
    same(net.prod.return, '-0.01', '1e-30', 'net');
    same(net.ref.ret, '-0.01', '0', 'net ref');
    expect(net.prod.flagged).toEqual([]);
    expect(net.ref.flagged).toEqual([]);
    const gross = run([days[0], { ...days[1], addBack: 10 }]);
    same(gross.prod.return, '0', '1e-30', 'gross');
    same(gross.ref.ret, '0', '0', 'gross ref');
    // Sold higher during the last day and paid out 1,010: +1% (the flow is larger than the opening value).
    const up = run([days[0], { date: '2025-01-02', value: 0, flow: -1010 }]);
    same(up.prod.return, '0.01', '1e-30', 'paid out more than the opening value');
    same(up.ref.ret, '0.01', '0', 'paid out more ref');
    expect(up.prod.flagged).toEqual([]);
    // A part withdrawal that leaves money in the account stays a start-of-day flow: 505 / (1,000 - 500) - 1 = +1%.
    same(twrDaily([days[0], { date: '2025-01-02', value: 505, flow: -500 }]).return, '0.01', '1e-30', 'part withdrawal');
    // A loss of everything without a withdrawal is still -100%.
    same(twrDaily([days[0], { date: '2025-01-02', value: 0, flow: 0 }]).return, '-1', '1e-30', 'total loss');
  });

  it('active span: leading and trailing days with nothing in the account are left out', () => {
    const d = (date, value, flow, addBack = 0) => ({ date, value, flow, addBack });
    // Never funded: nothing to measure.
    expect(activeSpan([d('2025-01-01', 0, 0), d('2025-01-02', 0, 0)])).toBeNull();
    expect(refActiveDates([d('2025-01-01', 0, 0), d('2025-01-02', 0, 0)])).toBeNull();
    // Funded on the first day and never emptied: the whole period.
    expect(activeSpan([d('2025-01-01', 0, 0), d('2025-01-02', 100, 100), d('2025-01-03', 101, 0)])).toEqual({ start: 0, end: 2 });
    // Emptied, two idle days, funded again, idle at the end: the idle days in the middle stay in.
    const rows = [d('2025-01-01', 50, 0), d('2025-01-02', 0, -50), d('2025-01-03', 0, 0), d('2025-01-04', 0, 0), d('2025-01-05', 70, 70), d('2025-01-06', 0, -70), d('2025-01-07', 0, 0)];
    expect(activeSpan(rows)).toEqual({ start: 0, end: 5 });
    expect(refActiveDates(rows)).toEqual({ from: '2025-01-01', to: '2025-01-06' });
  });

  it('add-back (before-expenses return): closes 1,009 after a charge of 1 -> +1% gross, +0.9% net', () => {
    const gross = run([{ date: '2025-01-01', value: 1000, flow: 0 }, { date: '2025-01-02', value: 1009, flow: 0, addBack: 1 }]);
    const net = run([{ date: '2025-01-01', value: 1000, flow: 0 }, { date: '2025-01-02', value: 1009, flow: 0 }]);
    same(gross.prod.return, '0.01', '1e-30', 'gross');
    same(gross.ref.ret, '0.01', '0', 'gross ref');
    same(net.prod.return, '0.009', '1e-30', 'net');
    same(net.ref.ret, '0.009', '0', 'net ref');
  });

  it('unit-value return (standard formula): 11.5 / 10 - 1 = 15%', () => {
    same(navReturn(10, '11.5'), '0.15', '1e-30', 'nav return');
    expect(navReturn(0, 5)).toBeNull();
  });
});

describe('worked examples: XIRR', () => {
  it('Microsoft Excel XIRR documentation example gives 0.373362535', () => {
    const flows = flowsOf([['2008-01-01', -10000], ['2008-03-01', 2750], ['2008-10-30', 4250], ['2009-02-15', 3250], ['2009-04-01', 2750]]);
    const prod = xirr(flows);
    const roots = refXirrRoots(flows);
    expect(roots).toHaveLength(1);
    expect(prod.toNumber()).toBeCloseTo(0.373362535, 8);
    expect(roots[0]).toBeCloseTo(0.373362535, 8);
    same(prod, roots[0], '1e-10', 'excel example');
  });

  it('two sign changes, two roots (the Lorie-Savage pump problem: -1,600, +10,000, -10,000 -> 25% and 400%)', () => {
    // 1,600 x^2 - 10,000 x + 10,000 = 0 with x = 1 + r: x = (10,000 +- 6,000) / 3,200 = 1.25 or 5.
    // 1 Jan 2021 -> 1 Jan 2022 -> 1 Jan 2023 are exactly 365 and 730 days, so Actual/365 gives whole years.
    const flows = flowsOf([['2021-01-01', -1600], ['2022-01-01', 10000], ['2023-01-01', -10000]]);
    const roots = refXirrRoots(flows);
    expect(roots).toHaveLength(2);
    expect(roots[0]).toBeCloseTo(0.25, 9);
    expect(roots[1]).toBeCloseTo(4, 9);
    // Production returns the root Newton reaches from its 10% guess: 25%. A guess near the other root gives that one.
    same(xirr(flows), '0.25', '1e-10', 'root from the default guess');
    same(xirr(flows, { guess: 3.5 }), '4', '1e-10', 'root from a guess of 350%');
  });

  it('sign changes but no real root: -1,000, +3,000, -2,500 -> null', () => {
    // 1,000 x^2 - 3,000 x + 2,500 = 0 has discriminant 9e6 - 1e7 < 0.
    const flows = flowsOf([['2021-01-01', -1000], ['2022-01-01', 3000], ['2023-01-01', -2500]]);
    expect(refXirrRoots(flows)).toEqual([]);
    expect(xirr(flows)).toBeNull();
  });

  it('no sign change, or a single date: null', () => {
    expect(xirr(flowsOf([['2024-01-01', -100], ['2024-06-01', -50]]))).toBeNull();
    expect(refXirrRoots(flowsOf([['2024-01-01', -100], ['2024-06-01', -50]]))).toEqual([]);
    expect(xirr(flowsOf([['2024-01-01', 100], ['2024-06-01', 50]]))).toBeNull();
    expect(xirr(flowsOf([['2024-01-01', -100], ['2024-01-01', 150]]))).toBeNull();
  });

  it('very short periods give enormous annual rates: +1% in one day is 1.01^365 - 1 = 3,678.34%', () => {
    const one = flowsOf([['2025-01-01', -100], ['2025-01-02', 101]]);
    same(xirr(one), 1.01 ** 365 - 1, '1e-9', '1 day +1%');
    same(xirr(one), refXirrRoots(one)[0], '1e-9', '1 day +1% vs reference');
    // +20% in three days: 1.2^(365/3) - 1 = about 4.3e9
    const three = flowsOf([['2025-01-01', -100], ['2025-01-04', 120]]);
    same(xirr(three), 1.2 ** (365 / 3) - 1, '1e-9', '3 days +20%');
    // +10% in one day: 1.1^365 - 1 = about 1.28e15
    const big = flowsOf([['2025-01-01', -100], ['2025-01-02', 110]]);
    same(xirr(big), 1.1 ** 365 - 1, '1e-9', '1 day +10%');
  });

  it('rates near -100%: found down to -99.9999%, null below that floor (documented limit)', () => {
    // 10,000 -> 1 in exactly one year: -99.99%
    same(xirr(flowsOf([['2025-01-01', -10000], ['2026-01-01', 1]])), '-0.9999', '1e-9', '-99.99%');
    // -1% in one day: 0.99^365 - 1 = -97.448%
    same(xirr(flowsOf([['2025-01-01', -100], ['2025-01-02', 99]])), 0.99 ** 365 - 1, '1e-9', '1 day -1%');
    // -5% in one day: 0.95^365 - 1 = -99.9999993% is below the floor: no rate is returned
    expect(0.95 ** 365 - 1).toBeLessThan(-0.999999);
    expect(xirr(flowsOf([['2025-01-01', -100], ['2025-01-02', 95]]))).toBeNull();
    expect(refXirrRoots(flowsOf([['2025-01-01', -100], ['2025-01-02', 95]]))).toEqual([]);
  });

  it('regression: a root above 1,000,000 (100,000,000%) that Newton misses is still found', () => {
    // Money nearly triples in the first 20 days and later flows change sign several times; the only
    // root is about 1.189e8. Before the bracket list was extended past 1e6 this returned null.
    const flows = flowsOf([
      ['2017-04-21', -8491.08], ['2017-05-11', 23520.46], ['2019-10-05', 6577.11], ['2020-02-17', -56347.22],
      ['2020-11-11', -20827.09], ['2020-11-29', -41667.41], ['2021-04-12', 107452.54],
    ]);
    const roots = refXirrRoots(flows);
    expect(roots).toHaveLength(1);
    const prod = xirr(flows);
    expect(prod, 'production found no rate').not.toBeNull();
    same(prod, roots[0], '1e-7', 'extreme root');
  });
});

describe('worked examples: annualisation', () => {
  it('compound and simple, 365-day year (standard formula)', () => {
    // 21% over 730 days: 1.21^(365/730) - 1 = 10%; simple: 21% x 365 / 730 = 10.5%
    same(annualize('0.21', 730), '0.1', '1e-30', 'compound');
    same(refAnnualize(0.21, 730), '0.1', '1e-12', 'compound ref');
    same(annualize('0.21', 730, { method: 'simple' }), '0.105', '1e-30', 'simple');
    same(refAnnualize(0.21, 730, { method: 'simple' }), '0.105', '1e-12', 'simple ref');
  });

  it('only periods LONGER than the threshold are annualised', () => {
    same(annualize('0.21', 365), '0.21', '0', 'exactly the threshold');
    same(annualize('0.21', 200), '0.21', '0', 'shorter');
    same(annualize('0.21', 200, { threshold: 100 }), refAnnualize(0.21, 200, { threshold: 100 }), '1e-9', 'lower threshold');
    expect(refAnnualize(0.21, 365)).toBe(0.21);
  });

  it('a leap year is still divided by 365: 10% over the 366 days of 2024 is annualised to 1.1^(365/366) - 1', () => {
    // 31 Dec 2023 -> 31 Dec 2024 is 366 days, longer than the 365-day threshold, so a full calendar
    // year's 10% is shown as 9.9714%. Convention (365 always), not an error.
    expect(dayNo('2024-12-31') - dayNo('2023-12-31')).toBe(366);
    const expected = 1.1 ** (365 / 366) - 1;
    expect(expected).toBeCloseTo(0.099714, 6);
    same(annualize('0.1', 366), expected, '1e-9', 'leap year');
    same(refAnnualize(0.1, 366), expected, '1e-12', 'leap year ref');
  });

  it('-100% stays -100%; below -100% a compound rate is not defined', () => {
    same(annualize(-1, 730), '-1', '0', '-100%');
    expect(refAnnualize(-1, 730)).toBe(-1);
    expect(annualize('-1.2', 730)).toBeNull();
    expect(refAnnualize(-1.2, 730)).toBeNull();
  });
});

describe('worked examples: risk measures (standard formulae)', () => {
  it('sample standard deviation and volatility', () => {
    // 1%, -2%, 3%, 0%: mean 0.5%; squared deviations 0.000025 + 0.000625 + 0.000625 + 0.000025 = 0.0013;
    // / (4 - 1) = 0.000433333..; sd = 0.0208166600; x sqrt(252) = 0.3304542328
    const xs = ['0.01', '-0.02', '0.03', '0'];
    same(stdev(xs), Math.sqrt(0.0013 / 3), '1e-12', 'sd');
    same(refStdev(xs), Math.sqrt(0.0013 / 3), '1e-12', 'sd ref');
    expect(stdev(xs).toNumber()).toBeCloseTo(0.02081666, 8);
    same(volatility(xs), Math.sqrt(0.0013 / 3) * Math.sqrt(252), '1e-12', 'vol');
    same(refVolatility(xs), Math.sqrt(0.0013 / 3) * Math.sqrt(252), '1e-12', 'vol ref');
  });

  it('maximum drawdown: +10%, -20%, +5%, -10% falls from 1.1 to 0.8316 = -24.4%', () => {
    const xs = ['0.1', '-0.2', '0.05', '-0.1'];
    const dd = maxDrawdown(xs);
    same(dd.drawdown, '-0.244', '1e-30', 'drawdown');
    same(refMaxDrawdown(xs), '-0.244', '1e-12', 'drawdown ref');
    expect([dd.peak, dd.trough]).toEqual([0, 3]);
    same(maxDrawdown(['0.01', '0.02']).drawdown, '0', '0', 'never falls');
  });

  it('Sharpe and Sortino', () => {
    // Monthly 2%, -1%, 3%, 0% with rf 6% a year (0.5% a month): mean 1%, excess 0.5% a month = 6% a year.
    // sd: deviations 1, -2, 2, -1 (%) -> sum of squares 10e-4, / 3, sqrt = 0.0182574186; x sqrt(12) = 0.0632455532
    // Sharpe = 0.06 / 0.0632455532 = 0.9486832981
    // Downside vs 0.5%: only -1% (-1.5%) and 0% (-0.5%): (2.25 + 0.25)e-4 / 4 = 0.0000625, sqrt = 0.00790569; x sqrt(12) = 0.0273861279
    // Sortino = 0.06 / 0.0273861279 = 2.1908902300
    const xs = ['0.02', '-0.01', '0.03', '0'];
    same(sharpe(xs, '0.06', 12), 0.06 / (Math.sqrt(0.001 / 3) * Math.sqrt(12)), '1e-12', 'sharpe');
    same(refSharpe(xs, 0.06, 12), 0.06 / (Math.sqrt(0.001 / 3) * Math.sqrt(12)), '1e-12', 'sharpe ref');
    expect(sharpe(xs, '0.06', 12).toNumber()).toBeCloseTo(0.9486833, 7);
    same(sortino(xs, '0.06', 12), 0.06 / (Math.sqrt(0.0000625) * Math.sqrt(12)), '1e-12', 'sortino');
    same(refSortino(xs, 0.06, 12), 0.06 / (Math.sqrt(0.0000625) * Math.sqrt(12)), '1e-12', 'sortino ref');
    expect(sortino(xs, '0.06', 12).toNumber()).toBeCloseTo(2.19089023, 7);
    // no variation: not defined
    expect(sharpe(['0.5', '0.5', '0.5'])).toBeNull();
    expect(refSharpe([0.5, 0.5, 0.5])).toBeNull();
  });

  it('beta, tracking error and information ratio', () => {
    // Portfolio = 2 x benchmark: beta 2. Active returns 1%, -2%, 3%, 0% -> tracking error = sd x sqrt(252),
    // information ratio = mean active 0.5% x 252 / tracking error = 1.26 / 0.3304542328 = 3.8129334
    const b = ['0.01', '-0.02', '0.03', '0'];
    const p = ['0.02', '-0.04', '0.06', '0'];
    same(beta(p, b), '2', '1e-30', 'beta');
    same(refBeta(p, b), '2', '1e-12', 'beta ref');
    const te = Math.sqrt(0.0013 / 3) * Math.sqrt(252);
    same(trackingError(p, b), te, '1e-12', 'tracking error');
    same(refTrackingError(p, b), te, '1e-12', 'tracking error ref');
    same(informationRatio(p, b), (0.005 * 252) / te, '1e-12', 'information ratio');
    same(refInformationRatio(p, b), (0.005 * 252) / te, '1e-12', 'information ratio ref');
    expect(beta(p, ['0.01', '0.01', '0.01', '0.01'])).toBeNull();
    expect(refBeta(p, [0.01, 0.01, 0.01, 0.01])).toBeNull();
  });

  it('population standard deviation, downside deviation and weighted standard deviation', () => {
    // 2%, -1%, 3%, 0%: mean 1%; squared deviations 1 + 4 + 4 + 1 = 10 (x 1e-4). Population: sqrt(10 / 4) % = 1.5811388%.
    const xs = ['0.02', '-0.01', '0.03', '0'];
    same(stdev(xs, { population: true }), Math.sqrt(0.00025), '1e-12', 'population sd');
    same(refStdev(xs, { population: true }), Math.sqrt(0.00025), '1e-12', 'population sd ref');
    // Downside against a 0.5% target: shortfalls 1.5% and 0.5% -> sqrt((2.25 + 0.25) / 4) % = 0.7905694%.
    same(downsideDeviation(xs, '0.005'), Math.sqrt(0.0000625), '1e-12', 'downside deviation');
    same(refDownsideDeviation(xs, 0.005), Math.sqrt(0.0000625), '1e-12', 'downside deviation ref');
    expect(downsideDeviation([], 0)).toBeNull();
    // Returns 10%, 20%, 30% with assets 1, 1, 2: mean (10 + 20 + 60) / 4 = 22.5%;
    // variance (156.25 + 6.25 + 2 x 56.25) / 4 = 68.75 -> 8.2915620%. Equal weights: sqrt(200 / 3) = 8.1649658%.
    same(weightedStdev(['0.10', '0.20', '0.30'], [1, 1, 2]), Math.sqrt(0.006875), '1e-12', 'asset-weighted dispersion');
    same(refWeightedStdev(['0.10', '0.20', '0.30'], [1, 1, 2]), Math.sqrt(0.006875), '1e-12', 'asset-weighted dispersion ref');
    same(weightedStdev(['0.10', '0.20', '0.30'], [5, 5, 5]), stdev(['0.10', '0.20', '0.30'], { population: true }), '1e-30', 'equal weights = population sd');
    expect(weightedStdev(['0.10'], [1])).toBeNull();
    expect(weightedStdev(['0.10', '0.20'], [0, 0])).toBeNull();
  });

  it('capture ratios, Jensen\'s alpha and Treynor', () => {
    // Benchmark +2%, -1%, +4%, -3%; portfolio +3%, -0.5%, +5%, -4%.
    const b = ['0.02', '-0.01', '0.04', '-0.03'];
    const p = ['0.03', '-0.005', '0.05', '-0.04'];
    // Up periods (1 and 3): portfolio sqrt(1.03 x 1.05) - 1 = 3.9951922%, benchmark sqrt(1.02 x 1.04) - 1 = 2.9951455% -> 1.3338892
    const up = (Math.sqrt(1.03 * 1.05) - 1) / (Math.sqrt(1.02 * 1.04) - 1);
    same(captureRatio(p, b, 'up'), up, '1e-12', 'up capture');
    same(refCapture(p, b, 'up'), up, '1e-12', 'up capture ref');
    // Down periods (2 and 4): portfolio sqrt(0.995 x 0.96) - 1 = -2.2656365%, benchmark sqrt(0.99 x 0.97) - 1 = -2.0051026% -> 1.1299354
    const down = (Math.sqrt(0.995 * 0.96) - 1) / (Math.sqrt(0.99 * 0.97) - 1);
    same(captureRatio(p, b, 'down'), down, '1e-12', 'down capture');
    same(refCapture(p, b, 'down'), down, '1e-12', 'down capture ref');
    expect(captureRatio(p, ['0.01', '0.01', '0.01', '0.01'], 'down')).toBeNull(); // the benchmark never fell
    // Means: portfolio 0.875%, benchmark 0.5%. Deviations (%): portfolio 2.125, -1.375, 4.125, -4.875; benchmark 1.5, -1.5, 3.5, -3.5.
    // Sum of products 3.1875 + 2.0625 + 14.4375 + 17.0625 = 36.75; benchmark squares 2.25 + 2.25 + 12.25 + 12.25 = 29 -> beta 36.75 / 29 = 1.2672414.
    // Risk-free 6% a year over 12 periods = 0.5% a period.
    // Alpha = (0.875% - 0.5% - 1.2672414 x (0.5% - 0.5%)) x 12 = 4.5%. Treynor = (0.875% - 0.5%) x 12 / 1.2672414 = 0.0355102.
    same(beta(p, b), 36.75 / 29, '1e-12', 'beta');
    same(jensenAlpha(p, b, '0.06', 12), 0.045, '1e-12', 'alpha');
    same(refJensenAlpha(p, b, 0.06, 12), 0.045, '1e-9', 'alpha ref');
    same(treynor(p, b, '0.06', 12), 0.045 / (36.75 / 29), '1e-12', 'treynor');
    same(refTreynor(p, b, 0.06, 12), 0.045 / (36.75 / 29), '1e-9', 'treynor ref');
    expect(jensenAlpha(p, ['0.01', '0.01', '0.01', '0.01'], 0, 12)).toBeNull(); // no benchmark variance, no beta
    expect(treynor(p, ['0.01', '0.01', '0.01', '0.01'], 0, 12)).toBeNull();
  });

  it('benchmark-relative excess is the arithmetic difference of the figures shown', () => {
    // 2 years: portfolio +21% (10% a year), benchmark +10.25% (5% a year): excess 5 points, not 1.10/1.05 - 1 = 4.76%.
    const shown = annualize('0.21', 730).minus(annualize('0.1025', 730));
    same(shown, '0.05', '1e-30', 'excess');
    same(refExcess(0.21, 0.1025, 730), '0.05', '1e-12', 'excess ref');
  });
});

describe('worked examples: the period calculation of the service (pure part)', () => {
  const day = (date, value, flow = 0, expenses = 0, beforeExpenses = false) => ({ date, value: D(value), flow: D(flow), expenses: D(expenses), addBack: D(beforeExpenses ? expenses : 0) });

  it('XIRR dates a start-of-day flow at the previous close', () => {
    // 100,000 at the close of 31 Mar 2024; +110,000 on 1 Jul (dated 30 Jun); 231,000 on 30 Sep.
    // 31 Mar -> 30 Jun is 91 days, -> 30 Sep is 183 days: -100000 - 110000 / x^(91/365) + 231000 / x^(183/365) = 0.
    const days = [];
    for (let n = dayNo('2024-03-31'); n <= dayNo('2024-09-30'); n += 1) {
      const date = shiftDate('2024-03-31', n - dayNo('2024-03-31'));
      days.push(day(date, date < '2024-07-01' ? 100000 : date < '2024-09-30' ? 210000 : 231000, date === '2024-07-01' ? 110000 : 0));
    }
    const cash = refPeriodCashflows(days);
    expect(cash).toEqual([
      { date: '2024-03-31', amount: '-100000.0000000000' }, { date: '2024-06-30', amount: '-110000.0000000000' }, { date: '2024-09-30', amount: '231000.0000000000' },
    ]);
    const roots = refXirrRoots(cash);
    expect(roots).toHaveLength(1);
    const res = calcPeriod(days, 'xirr');
    same(res.irr, roots[0], '1e-9', 'irr');
    same(res.ret, (1 + roots[0]) ** (183 / 365) - 1, '1e-9', 'period return');
  });

  it('regression: an account emptied inside the period compounds its rate only to the last withdrawal', () => {
    // 1,000 at the close of 31 Dec 2024; 1,100 withdrawn at the start of 30 Jan 2025 (dated 29 Jan, 29 days);
    // nothing until 31 Dec 2025. The investor made 10%. The rate is 1.1^(365/29) - 1 = 231.9% a year.
    // Before the fix the period return was that rate compounded over all 365 days: 231.9% instead of 10%.
    const days = [];
    for (let i = 0; i <= 365; i += 1) {
      const date = shiftDate('2024-12-31', i);
      days.push(day(date, date < '2025-01-30' ? 1000 : 0, date === '2025-01-30' ? -1100 : 0));
    }
    const res = calcPeriod(days, 'xirr');
    same(res.irr, 1.1 ** (365 / 29) - 1, '1e-9', 'irr');
    same(res.ret, '0.1', '1e-9', 'period return');
  });

  it('before expenses: TWR adds the charge back, the other methods treat it as money taken out', () => {
    // 1,000 -> 1,009 after a charge of 1 on the second day.
    const days = [day('2025-01-01', 1000), day('2025-01-02', 1009, 0, 1, true)];
    same(calcPeriod(days, 'twr_daily').ret, '0.01', '1e-30', 'twr');
    same(calcPeriod(days, 'simple').ret, '0.01', '1e-30', 'simple'); // (1009 - 1000 + 1) / 1000
    same(calcPeriod(days, 'modified_dietz').ret, new Q(10n, 999n), '1e-30', 'modified Dietz'); // 10 / (1000 - 1 x 1/1)
    same(calcPeriod(days, 'dietz').ret, new Q(100n, 9995n), '1e-30', 'dietz'); // 10 / (1000 - 0.5)
  });
});

// =====================================================================================
// Part 2: seeded differential tests
// =====================================================================================

describe(`differential: simple, Dietz, modified Dietz and linking (${N} scenarios each, 1e-30)`, () => {
  it('simple and original Dietz, including a zero or negative beginning value and base', () => {
    scenarios(N, (r, seed) => {
      const begin = r.chance(0.15) ? r.pick(['0', '-250.50']) : r.decimal(1, 5000000, 2);
      const end = r.decimal(0, 6000000, 2);
      const flow = r.chance(0.2) ? '0' : r.decimal(-3000000, 3000000, 2);
      same(simpleReturn(begin, end, flow), refSimple(begin, end, flow), '1e-30', `simple, seed ${seed}`);
      same(dietz(begin, end, flow), refDietz(begin, end, flow), '1e-30', `dietz, seed ${seed}`);
    });
  });

  it('flow weights for every position in the period, including outside it', () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2025-12-31');
      const to = shiftDate(from, r.int(0, 800));
      const date = shiftDate(from, r.int(-3, 805));
      same(flowWeight(date, from, to), refFlowWeight(date, from, to), '1e-30', `weight of ${date} in ${from}..${to}, seed ${seed}`);
    });
  });

  it('modified Dietz with flows on the first and the last day and a base at or below zero', () => {
    let nulls = 0;
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2025-12-31');
      const n = r.int(1, 400);
      const to = shiftDate(from, n);
      const begin = r.chance(0.2) ? '0' : r.decimal(100, 2000000, 2);
      const flows = [];
      if (r.chance(0.5)) flows.push({ date: shiftDate(from, 1), amount: r.decimal(-1500000, 1500000, 2) });
      if (r.chance(0.5)) flows.push({ date: to, amount: r.decimal(-1500000, 1500000, 2) });
      for (let i = r.int(0, 6); i > 0; i -= 1) flows.push({ date: shiftDate(from, r.int(1, n)), amount: r.decimal(-1500000, 1500000, 2) });
      const end = r.decimal(0, 4000000, 2);
      const ref = refModifiedDietz(begin, end, flows, from, to);
      if (ref === null) nulls += 1;
      same(modifiedDietz(begin, end, flows, from, to), ref, '1e-30', `modified Dietz ${from}..${to}, seed ${seed}`);
    });
    expect(nulls, 'the scenarios must include undefined results').toBeGreaterThan(10);
  });

  it('chain-linking, with null sub-periods skipped', () => {
    scenarios(N, (r, seed) => {
      const list = [];
      for (let i = r.int(0, 40); i > 0; i -= 1) list.push(r.chance(0.1) ? null : r.decimal(-0.9, 1.5, 6));
      same(linkReturns(list), refLink(list), '1e-30', `link, seed ${seed}`);
    });
  });
});

/** Random daily rows: zero and negative values, flows larger than the opening value, add-backs. */
function randomDays(r, { addBacks = true } = {}) {
  const start = r.date('2020-01-01', '2025-06-30');
  const count = r.int(2, 60);
  const rows = [];
  let value = r.chance(0.25) ? 0 : Number(r.decimal(1000, 500000, 2));
  if (r.chance(0.05)) value = -Number(r.decimal(1, 5000, 2));
  rows.push({ date: start, value: value.toFixed(2), flow: '0', expenses: '0' });
  for (let i = 1; i < count; i += 1) {
    let flow = 0;
    const kind = r.next();
    if (kind < 0.12) flow = Number(r.decimal(1, 200000, 2)); // deposit
    else if (kind < 0.16) flow = value > 0 ? Number((value * r.int(2, 30)).toFixed(2)) : Number(r.decimal(1000, 50000, 2)); // deposit far larger than the value
    else if (kind < 0.24 && value > 0) flow = -Number((value * r.next() * 0.8).toFixed(2)); // partial withdrawal
    else if (kind < 0.27 && value > 0) flow = -Number(value.toFixed(2)); // everything out
    else if (kind < 0.29) flow = -Number(r.decimal(1, 900000, 2)); // more out than there is
    const capital = value + flow;
    const expenses = addBacks && capital > 0 && r.chance(0.1) ? Number(r.decimal(0.01, 50, 2)) : 0;
    value = capital > 0 ? Math.max(0, capital * (1 + (r.next() - 0.48) * 0.08) - expenses) : r.chance(0.8) ? 0 : Number(r.decimal(-500, 500, 2));
    if (r.chance(0.01)) value = 0; // total loss
    value = Number(value.toFixed(2));
    rows.push({ date: shiftDate(start, i), value: value.toFixed(2), flow: flow.toFixed(2), expenses: expenses.toFixed(2) });
  }
  return rows;
}

describe(`differential: daily time-weighted return (${N} scenarios each, 1e-30)`, () => {
  it('net of expenses: return, index, flagged and empty days', () => {
    let flaggedSeen = 0;
    scenarios(N, (r, seed) => {
      const rows = randomDays(r);
      const prod = twrDaily(rows);
      const ref = refTwr(rows);
      same(prod.return, ref.ret, '1e-30', `twr, seed ${seed}`);
      same(prod.index, ref.ret.add(1).mul(100), '1e-30', `index, seed ${seed}`);
      expect(prod.flagged, `flagged days, seed ${seed}`).toEqual(ref.flagged);
      expect(prod.days.filter((d) => d.empty).map((d) => d.date), `empty days, seed ${seed}`).toEqual(ref.empty);
      // every single day against its own one-day reference
      prod.days.forEach((d, i) => same(d.return, refTwr([rows[i], rows[i + 1]]).ret, '1e-30', `day ${d.date}, seed ${seed}`));
      flaggedSeen += ref.flagged.length;
    });
    expect(flaggedSeen, 'the scenarios must include days with no capital').toBeGreaterThan(100);
  });

  it('before expenses: the charge of the day is added back', () => {
    scenarios(N, (r, seed) => {
      const rows = randomDays(r).map((d) => ({ ...d, addBack: d.expenses }));
      same(twrDaily(rows).return, refTwr(rows).ret, '1e-30', `gross twr, seed ${seed}`);
    });
  });

  it('linking the monthly-style sub-periods of a series gives the whole-period return', () => {
    scenarios(N, (r, seed) => {
      const rows = randomDays(r);
      const cut = r.int(1, rows.length - 1);
      const linked = linkReturns([twrDaily(rows.slice(0, cut + 1)).return, twrDaily(rows.slice(cut)).return]);
      same(linked, refTwr(rows).ret, '1e-30', `split at ${cut}, seed ${seed}`);
    });
  });

  it('active span against a list of the days that are not dead; trimming it never changes the return', () => {
    let trimmedSeen = 0;
    let emptiedSeen = 0;
    scenarios(N, (r, seed) => {
      // Random days with idle stretches put at the start and the end, and now and then an account emptied on its last active day.
      const core = randomDays(r).map((d) => ({ ...d, addBack: d.expenses }));
      const lead = r.int(0, 4);
      const tail = r.int(0, 4);
      const first = shiftDate(core[0].date, -lead);
      const rows = [];
      for (let i = 0; i < lead; i += 1) rows.push({ date: shiftDate(first, i), value: '0', flow: '0', expenses: '0', addBack: '0' });
      rows.push(...(lead ? [{ ...core[0], value: '0', flow: '0', expenses: '0', addBack: '0' }, ...core.slice(1)] : core));
      let lastDate = rows[rows.length - 1].date;
      if (tail && r.chance(0.7) && Number(rows[rows.length - 1].value) > 0) {
        lastDate = shiftDate(lastDate, 1);
        const fee = r.decimal(0, 5, 2);
        rows.push({ date: lastDate, value: '0', flow: q(fee).sub(rows[rows.length - 1].value).toFixed(2), expenses: fee, addBack: fee });
        emptiedSeen += 1;
      }
      for (let i = 1; i <= tail; i += 1) rows.push({ date: shiftDate(lastDate, i), value: rows[rows.length - 1].value, flow: '0', expenses: '0', addBack: '0' });
      const span = activeSpan(rows);
      const ref = refActiveDates(rows);
      expect(span === null ? null : { from: rows[span.start].date, to: rows[span.end].date }, `active dates, seed ${seed}`).toEqual(ref);
      same(twrDaily(rows).return, refTwr(rows).ret, '1e-30', `twr with idle days, seed ${seed}`);
      if (span) {
        same(twrDaily(rows.slice(span.start, span.end + 1)).return, refTwr(rows).ret, '1e-30', `trimmed twr, seed ${seed}`);
        if (span.start > 0 || span.end < rows.length - 1) trimmedSeen += 1;
      }
    });
    expect(trimmedSeen, 'the scenarios must include idle days to trim').toBeGreaterThan(100);
    expect(emptiedSeen, 'the scenarios must include emptied accounts').toBeGreaterThan(50);
  });
});

/** Assert production XIRR against the brute-force roots. Returns 'null' | index of the root matched. */
function checkXirr(flows, seed, label) {
  const roots = refXirrRoots(flows, WIDE);
  const prod = xirr(flows);
  const tag = `${label}, seed ${seed}, roots [${roots.join(', ')}]`;
  if (prod === null) {
    // Production searches -99.9999% .. 1e18; it may only give up when no root lies inside that range.
    const reachable = roots.filter((x) => x > -0.99999 && x < 1e17);
    expect(reachable, `production returned null but a root exists: ${tag}`).toEqual([]);
    return 'null';
  }
  const hit = rootIndex(prod, roots);
  expect(hit, `production rate ${prod.toString()} is not a root: ${tag}`).toBeGreaterThanOrEqual(0);
  return hit;
}

describe(`differential: XIRR against a brute-force root search (${N} scenarios each, 1e-7 relative to 1 + rate)`, () => {
  it('ordinary investments: money in, some flows, a closing value', () => {
    let solved = 0;
    scenarios(N, (r, seed) => {
      const d0 = r.date('2015-01-01', '2022-12-31');
      const flows = [{ date: d0, amount: `-${r.decimal(1000, 100000, 2)}` }];
      let invested = Number(flows[0].amount);
      for (let i = r.int(0, 6); i > 0; i -= 1) {
        const amount = r.chance(0.7) ? `-${r.decimal(100, 40000, 2)}` : r.decimal(100, 20000, 2);
        invested += Number(amount);
        flows.push({ date: shiftDate(d0, r.int(30, 1400)), amount });
      }
      flows.push({ date: shiftDate(d0, r.int(1401, 1800)), amount: (Math.max(100, -invested) * (0.4 + r.next() * 1.8)).toFixed(2) });
      if (checkXirr(flows, seed, 'ordinary') !== 'null') solved += 1;
    });
    expect(solved).toBeGreaterThan(N * 0.9);
  }, LONG);

  it('several sign changes: the rate returned is always a true root (which one is not fixed)', () => {
    const tally = { null: 0, single: 0, lowestOfSeveral: 0, otherOfSeveral: 0 };
    scenarios(N, (r, seed) => {
      const d0 = r.date('2015-01-01', '2022-12-31');
      const flows = [{ date: d0, amount: `-${r.decimal(1000, 100000, 2)}` }];
      for (let i = r.int(1, 8); i > 0; i -= 1) flows.push({ date: shiftDate(d0, r.int(1, 1400)), amount: r.decimal(-60000, 60000, 2) });
      flows.push({ date: shiftDate(d0, r.int(1401, 1500)), amount: r.decimal(-20000, 150000, 2) });
      const roots = refXirrRoots(flows, WIDE);
      const hit = checkXirr(flows, seed, 'sign changes');
      if (hit === 'null') tally.null += 1;
      else if (roots.length === 1) tally.single += 1;
      else if (hit === 0) tally.lowestOfSeveral += 1;
      else tally.otherOfSeveral += 1;
    });
    // Documented behaviour: with several roots production returns the one Newton reaches from 10%,
    // which is neither always the lowest nor always the nearest to the guess.
    expect(tally.lowestOfSeveral + tally.otherOfSeveral, JSON.stringify(tally)).toBeGreaterThan(5);
    expect(tally.otherOfSeveral, JSON.stringify(tally)).toBeGreaterThan(0);
  }, LONG);

  it('very short periods (1 to 3 days) and rates near -100%', () => {
    scenarios(N, (r, seed) => {
      const d0 = r.date('2019-01-01', '2025-12-31');
      const amount = Number(r.decimal(1000, 1000000, 2));
      let flows;
      if (r.chance(0.5)) {
        // 1 to 3 days, -1.5% .. +8%
        const growth = 1 + (r.int(-150, 800) / 10000);
        flows = [{ date: d0, amount: (-amount).toFixed(2) }, { date: shiftDate(d0, r.int(1, 3)), amount: (amount * growth).toFixed(2) }];
      } else {
        // almost everything lost over 6 months to 3 years
        flows = [{ date: d0, amount: (-amount).toFixed(2) }, { date: shiftDate(d0, r.int(180, 1100)), amount: (amount * r.int(1, 500) / 100000).toFixed(2) }];
      }
      checkXirr(flows, seed, 'short or near -100%');
    });
  }, LONG);

  it('no solution: flows all of one sign give null on both sides', () => {
    scenarios(N, (r, seed) => {
      const d0 = r.date('2015-01-01', '2024-12-31');
      const sign = r.chance() ? '-' : '';
      const flows = [];
      for (let i = r.int(1, 8); i > 0; i -= 1) flows.push({ date: shiftDate(d0, r.int(0, 2000)), amount: `${sign}${r.decimal(1, 90000, 2)}` });
      expect(xirr(flows), `one sign, seed ${seed}`).toBeNull();
      expect(refXirrRoots(flows), `one sign (reference), seed ${seed}`).toEqual([]);
    });
  });
});

describe(`differential: the period calculation of the service (${N} scenarios, all five methods)`, () => {
  it('feeds each method the right inputs: net flow, weights, add-back, flows dated d - 1 for XIRR', () => {
    scenarios(N, (r, seed) => {
      const beforeExpenses = r.chance(0.4);
      const rows = randomDays(r);
      const days = rows.map((d) => ({ date: d.date, value: D(d.value), flow: D(d.flow), expenses: D(d.expenses), addBack: D(beforeExpenses ? d.expenses : 0) }));
      const from = rows[0].date;
      const to = rows[rows.length - 1].date;
      const begin = rows[0].value;
      const end = rows[rows.length - 1].value;
      // expenses added back count as money taken out for the non-TWR methods
      const adjusted = rows.slice(1).map((d) => ({ date: d.date, amount: q(d.flow).sub(beforeExpenses ? d.expenses : 0) }));
      const net = Q.sum(adjusted.map((f) => f.amount));
      const tag = `seed ${seed}, before expenses ${beforeExpenses}`;
      same(calcPeriod(days, 'simple').ret, refSimple(begin, end, net), '1e-30', `simple, ${tag}`);
      same(calcPeriod(days, 'dietz').ret, refDietz(begin, end, net), '1e-30', `dietz, ${tag}`);
      same(calcPeriod(days, 'modified_dietz').ret, refModifiedDietz(begin, end, adjusted.filter((f) => !f.amount.isZero()), from, to), '1e-30', `modified Dietz, ${tag}`);
      const twr = calcPeriod(days, 'twr_daily');
      const refT = refTwr(rows.map((d) => ({ ...d, addBack: beforeExpenses ? d.expenses : 0 })));
      same(twr.ret, refT.ret, '1e-30', `twr, ${tag}`);
      expect(twr.flagged, `flagged, ${tag}`).toBe(refT.flagged.length - refT.empty.length);
      same(twr.gain, q(end).sub(begin).sub(net), '1e-30', `gain, ${tag}`);

      const cash = refPeriodCashflows(rows, { beforeExpenses });
      const roots = refXirrRoots(cash, WIDE);
      const mwr = calcPeriod(days, 'xirr');
      if (mwr.irr === null) {
        expect(roots.filter((x) => x > -0.99999 && x < 1e17), `xirr null but a root exists, ${tag}`).toEqual([]);
        expect(mwr.ret, `xirr return, ${tag}`).toBeNull();
      } else {
        const hit = rootIndex(mwr.irr, roots);
        expect(hit, `xirr ${mwr.irr.toString()} is not a root of [${roots.join(', ')}], ${tag}`).toBeGreaterThanOrEqual(0);
        // the rate compounded from the first cash flow to the last
        const span = Math.max(...cash.map((c) => dayNo(c.date))) - Math.min(...cash.map((c) => dayNo(c.date)));
        same(mwr.ret, Math.exp((span / 365) * Math.log1p(mwr.irr.toNumber())) - 1, '1e-7', `xirr period return, ${tag}`);
      }
    });
  }, LONG);
});

describe(`differential: annualisation (${N} scenarios, 1e-9)`, () => {
  it('threshold, compound and simple, 365-day year', () => {
    scenarios(N, (r, seed) => {
      const ret = r.chance(0.05) ? '-1' : r.decimal(-1.3, 4, 6);
      const days = r.chance(0.1) ? r.pick([365, 366, 730, 731]) : r.int(-5, 4000);
      const method = r.pick(['compound', 'simple']);
      const threshold = r.pick([365, 365, 0, 30, 366, 1000]);
      same(annualize(ret, days, { method, threshold }), refAnnualize(Number(ret), days, { method, threshold }), '1e-9', `annualize(${ret}, ${days}, ${method}, ${threshold}), seed ${seed}`);
    });
  });

  it('benchmark-relative excess: both sides annualised the same way, then subtracted', () => {
    scenarios(N, (r, seed) => {
      const p = r.decimal(-0.8, 3, 6);
      const b = r.decimal(-0.8, 3, 6);
      const days = r.int(1, 3000);
      const prod = annualize(p, days).minus(annualize(b, days));
      same(prod, refExcess(Number(p), Number(b), days), '1e-9', `excess, seed ${seed}`);
    });
  });
});

describe(`differential: risk measures against naive two-pass formulas (${N} scenarios each, 1e-9)`, () => {
  const series = (r, n) => Array.from({ length: n }, () => r.decimal(-0.06, 0.065, 6));

  it('standard deviation, volatility, Sharpe and Sortino', () => {
    scenarios(N, (r, seed) => {
      const xs = series(r, r.int(1, 150));
      const periods = r.pick([252, 12, 52]);
      const rf = r.decimal(0, 0.09, 4);
      same(stdev(xs), refStdev(xs), '1e-9', `sd, seed ${seed}`);
      same(volatility(xs, periods), refVolatility(xs, periods), '1e-9', `volatility, seed ${seed}`);
      same(sharpe(xs, rf, periods), refSharpe(xs, Number(rf), periods), '1e-9', `sharpe, seed ${seed}`);
      same(sortino(xs, rf, periods), refSortino(xs, Number(rf), periods), '1e-9', `sortino, seed ${seed}`);
      same(stdev(xs, { population: true }), refStdev(xs, { population: true }), '1e-9', `population sd, seed ${seed}`);
      same(volatility(xs, periods, { population: true }), refVolatility(xs, periods, { population: true }), '1e-9', `population volatility, seed ${seed}`);
      same(downsideDeviation(xs, q(rf).div(periods).toFixed(12)), refDownsideDeviation(xs, Number(rf) / periods), '1e-9', `downside deviation, seed ${seed}`);
    });
  });

  it('weighted standard deviation against the values written out once per unit of weight', () => {
    scenarios(N, (r, seed) => {
      const n = r.int(1, 40);
      const xs = series(r, n);
      const weights = xs.map(() => r.int(0, 25));
      const ref = weights.every((w) => w === 0) ? null : refWeightedStdev(xs, weights);
      same(weightedStdev(xs, weights), ref, '1e-9', `weighted sd, seed ${seed}`);
    });
  });

  it('maximum drawdown against every pair of levels', () => {
    scenarios(N, (r, seed) => {
      const xs = series(r, r.int(0, 150));
      const dd = maxDrawdown(xs);
      same(dd.drawdown, refMaxDrawdown(xs), '1e-9', `drawdown, seed ${seed}`);
      if (dd.trough >= 0) {
        // the reported peak and trough really are that fall
        const level = (i) => refLink(xs.slice(0, i + 1)).add(1);
        same(dd.drawdown, level(dd.trough).div(level(dd.peak)).sub(1), '1e-25', `peak ${dd.peak} to trough ${dd.trough}, seed ${seed}`);
        expect(dd.peak, `peak before trough, seed ${seed}`).toBeLessThan(dd.trough);
      }
    });
  });

  it('beta, tracking error and information ratio', () => {
    scenarios(N, (r, seed) => {
      const n = r.int(1, 150);
      const b = series(r, n);
      const slope = Number(r.decimal(0.2, 1.8, 2));
      const p = b.map((x) => (Number(x) * slope + Number(r.decimal(-0.01, 0.01, 6))).toFixed(8));
      const periods = r.pick([252, 12]);
      same(beta(p, b), refBeta(p, b), '1e-9', `beta, seed ${seed}`);
      same(trackingError(p, b, periods), refTrackingError(p, b, periods), '1e-9', `tracking error, seed ${seed}`);
      same(informationRatio(p, b, periods), refInformationRatio(p, b, periods), '1e-9', `information ratio, seed ${seed}`);
      const rf = r.decimal(0, 0.09, 4);
      same(captureRatio(p, b, 'up'), refCapture(p, b, 'up'), '1e-9', `up capture, seed ${seed}`);
      same(captureRatio(p, b, 'down'), refCapture(p, b, 'down'), '1e-9', `down capture, seed ${seed}`);
      // Compared to 1e-7: the reference works in doubles and alpha is a small difference of larger numbers.
      same(jensenAlpha(p, b, rf, periods), refJensenAlpha(p, b, Number(rf), periods), '1e-7', `alpha, seed ${seed}`);
      same(treynor(p, b, rf, periods), refTreynor(p, b, Number(rf), periods), '1e-7', `treynor, seed ${seed}`);
    });
  });
});
