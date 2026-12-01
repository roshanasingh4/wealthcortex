import { describe, expect, it } from 'vitest';
import {
  annualize, beta, dietz, flowWeight, informationRatio, linkReturns, maxDrawdown, modifiedDietz, navReturn, sharpe, simpleReturn,
  sortino, stdev, trackingError, twrDaily, volatility, xirr,
} from './returns.js';

const n = (d, dp = 10) => (d === null ? null : d.toDecimalPlaces(dp).toString());

describe('simple, Dietz and modified Dietz', () => {
  it('simple return takes flows out of the gain', () => {
    // (1150 - 1000 - 50) / 1000 = 0.10
    expect(n(simpleReturn(1000, 1150, 50))).toBe('0.1');
    // no flows: 1100 / 1000 - 1
    expect(n(simpleReturn('1000', '1100'))).toBe('0.1');
    // a loss with a withdrawal: (700 - 1000 + 200) / 1000 = -0.10
    expect(n(simpleReturn(1000, 700, -200))).toBe('-0.1');
    expect(simpleReturn(0, 500, 500)).toBeNull();
    expect(simpleReturn(-10, 500, 0)).toBeNull();
  });

  it('Dietz puts the flow at mid-period', () => {
    // gain 100 over 1000 + 50/2 = 1025 -> 0.0975609756...
    expect(n(dietz(1000, 1150, 50))).toBe('0.0975609756');
    // starting from nothing: gain 20 over 0 + 1000/2 = 500 -> 0.04
    expect(n(dietz(0, 1020, 1000))).toBe('0.04');
    // base 1000 - 2000/2 = 0 -> undefined
    expect(dietz(1000, 0, -2000)).toBeNull();
  });

  it('weights flows by the days they were invested, start of day', () => {
    // Period 31 Mar (close) to 30 Apr = 30 days.
    expect(n(flowWeight('2025-04-01', '2025-03-31', '2025-04-30'))).toBe('1'); // (29 + 1) / 30
    expect(n(flowWeight('2025-04-16', '2025-03-31', '2025-04-30'))).toBe('0.5'); // (14 + 1) / 30
    expect(n(flowWeight('2025-04-30', '2025-03-31', '2025-04-30'))).toBe('0.0333333333'); // 1 / 30
    expect(n(flowWeight('2025-03-01', '2025-03-31', '2025-04-30'))).toBe('1'); // clamped
    expect(n(flowWeight('2025-04-10', '2025-04-30', '2025-04-30'))).toBe('0'); // zero-length period
  });

  it('modified Dietz', () => {
    // begin 1000, +100 on 16 Apr (weight 0.5), end 1160.
    // gain = 1160 - 1000 - 100 = 60; average capital = 1000 + 50 = 1050; 60 / 1050 = 0.0571428571
    expect(n(modifiedDietz(1000, 1160, [{ date: '2025-04-16', amount: 100 }], '2025-03-31', '2025-04-30'))).toBe('0.0571428571');
    // two flows: +300 on 1 Apr (w 1), -150 on 30 Apr (w 1/30): gain = 1200 - 1000 - 150 = 50;
    // capital = 1000 + 300 - 5 = 1295; 50 / 1295 = 0.0386100386
    expect(n(modifiedDietz(1000, 1200, [{ date: '2025-04-01', amount: 300 }, { date: '2025-04-30', amount: -150 }], '2025-03-31', '2025-04-30')))
      .toBe('0.0386100386');
    // no flows reduces to the simple return
    expect(n(modifiedDietz(1000, 1100, [], '2025-03-31', '2025-04-30'))).toBe('0.1');
    // capital 1000 - 1000 x 1 = 0 -> undefined
    expect(modifiedDietz(1000, 0, [{ date: '2025-04-01', amount: -1000 }], '2025-03-31', '2025-04-30')).toBeNull();
  });
});

describe('twrDaily', () => {
  it('chain-links daily returns with flows at the start of the day', () => {
    const r = twrDaily([
      { date: '2025-01-01', value: 1000, flow: 0 },
      { date: '2025-01-02', value: 1100, flow: 0 }, // 1100 / 1000 - 1 = 0.10
      { date: '2025-01-03', value: 1650, flow: 500 }, // 1650 / (1100 + 500) - 1 = 0.03125
      { date: '2025-01-04', value: 1485, flow: 0 }, // 1485 / 1650 - 1 = -0.10
    ]);
    expect(r.days.map((d) => n(d.return))).toEqual(['0.1', '0.03125', '-0.1']);
    // 1.1 x 1.03125 x 0.9 = 1.0209375
    expect(n(r.return)).toBe('0.0209375');
    expect(n(r.index)).toBe('102.09375');
    expect(r.days.map((d) => n(d.index))).toEqual(['110', '113.4375', '102.09375']);
    expect(n(r.days[1].open)).toBe('1100');
    expect(r.flagged).toEqual([]);
  });

  it('a deposit or a withdrawal alone creates no return', () => {
    expect(n(twrDaily([{ date: 'a', value: 1000 }, { date: 'b', value: 1500, flow: 500 }]).return)).toBe('0');
    expect(n(twrDaily([{ date: 'a', value: 1000 }, { date: 'b', value: 600, flow: -400 }]).return)).toBe('0');
  });

  it('starts from nothing: the first deposit is the base', () => {
    // day 1: 1010 / (0 + 1000) - 1 = 0.01
    const r = twrDaily([{ date: 'a', value: 0 }, { date: 'b', value: 1010, flow: 1000 }]);
    expect(n(r.return)).toBe('0.01');
    expect(r.flagged).toEqual([]);
  });

  it('flags days with no capital and lets them contribute nothing', () => {
    const r = twrDaily([
      { date: 'd0', value: 0 },
      { date: 'd1', value: 0, flow: 0 }, // nothing there yet: flagged, empty
      { date: 'd2', value: 1000, flow: 1000 }, // 0
      { date: 'd3', value: 1100, flow: 0 }, // 0.10
      { date: 'd4', value: 50, flow: -1100 }, // opening 1100 - 1100 = 0 but 50 left: flagged, not empty
      { date: 'd5', value: 55, flow: 0 }, // 55 / 50 - 1 = 0.10
      { date: 'd6', value: 30, flow: -100 }, // 55 - 100 < 0: flagged
    ]);
    expect(r.flagged).toEqual(['d1', 'd4', 'd6']);
    expect(r.days.map((d) => d.empty)).toEqual([true, false, false, false, false, false]);
    expect(r.days.map((d) => n(d.return))).toEqual(['0', '0', '0.1', '0', '0.1', '0']);
    expect(n(r.return)).toBe('0.21'); // 1.1 x 1.1
  });

  it('adds back expenses when asked', () => {
    // 10 of fees charged: (1090 + 10) / 1000 - 1 = 0.10, against 0.09 after expenses
    expect(n(twrDaily([{ date: 'a', value: 1000 }, { date: 'b', value: 1090, flow: 0, addBack: 10 }]).return)).toBe('0.1');
    expect(n(twrDaily([{ date: 'a', value: 1000 }, { date: 'b', value: 1090, flow: 0 }]).return)).toBe('0.09');
  });

  it('handles an empty or single-day series', () => {
    expect(n(twrDaily([]).return)).toBe('0');
    expect(n(twrDaily([{ date: 'a', value: 5 }]).index)).toBe('100');
  });
});

describe('xirr', () => {
  it('one year, one flow each way', () => {
    // -1000 then +1100 exactly 365 days later -> 10%
    expect(n(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 1100 }]), 8)).toBe('0.1');
    // a loss: +900 back -> -10%
    expect(n(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 900 }]), 8)).toBe('-0.1');
  });

  it('several flows', () => {
    // -1000, +100 after 365 days, +1100 after 730 days: 100 / 1.1 + 1100 / 1.21 = 90.909 + 909.091 = 1000 -> 10%
    expect(n(xirr([
      { date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 100 }, { date: '2027-01-01', amount: 1100 },
    ]), 8)).toBe('0.1');
    // the sign convention can be reversed and the order does not matter
    expect(n(xirr([
      { date: '2027-01-01', amount: -1100 }, { date: '2025-01-01', amount: 1000 }, { date: '2026-01-01', amount: -100 },
    ]), 8)).toBe('0.1');
  });

  it('a part-year is compounded up to a year', () => {
    // -1000, +1050 after 73 days (a fifth of a year): rate = 1.05^5 - 1 = 0.2762815625
    expect(n(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2025-03-15', amount: 1050 }]), 8)).toBe('0.27628156');
  });

  it('falls back to bisection for extreme rates', () => {
    // -1000 then +1 a year later: -99.9%
    expect(n(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 1 }]), 6)).toBe('-0.999');
    // -100 then +10000 a year later: +9900%
    expect(n(xirr([{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 10000 }]), 6)).toBe('99');
  });

  it('returns null when there is nothing to solve', () => {
    expect(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: -100 }])).toBeNull();
    expect(xirr([{ date: '2025-01-01', amount: 1000 }])).toBeNull();
    expect(xirr([])).toBeNull();
    // both flows on one day
    expect(xirr([{ date: '2025-01-01', amount: -1000 }, { date: '2025-01-01', amount: 1100 }])).toBeNull();
  });
});

describe('nav, annualize, link', () => {
  it('navReturn', () => {
    expect(n(navReturn(10, 12.5))).toBe('0.25'); // 12.5 / 10 - 1
    expect(n(navReturn('20', '19'))).toBe('-0.05');
    expect(navReturn(0, 10)).toBeNull();
  });

  it('annualizes only beyond the threshold', () => {
    // 21% over 730 days: 1.21^(365/730) - 1 = 0.10
    expect(n(annualize(0.21, 730))).toBe('0.1');
    // simple: 0.21 x 365 / 730 = 0.105
    expect(n(annualize(0.21, 730, { method: 'simple' }))).toBe('0.105');
    // 200 days and exactly 365 days are not annualized with the default threshold
    expect(n(annualize(0.05, 200))).toBe('0.05');
    expect(n(annualize(0.05, 365))).toBe('0.05');
    // threshold 180: 0.10 x 365 / 200 = 0.1825
    expect(n(annualize(0.1, 200, { method: 'simple', threshold: 180 }))).toBe('0.1825');
    // -19% over 730 days: 0.81^0.5 - 1 = -0.10
    expect(n(annualize(-0.19, 730))).toBe('-0.1');
    expect(n(annualize(-1, 730))).toBe('-1');
    expect(annualize(-1.2, 730)).toBeNull();
    expect(annualize(null, 730)).toBeNull();
  });

  it('linkReturns', () => {
    expect(n(linkReturns([0.1, 0.1]))).toBe('0.21');
    expect(n(linkReturns([0.5, -0.5]))).toBe('-0.25'); // 1.5 x 0.5 - 1
    expect(n(linkReturns(['0.02', null, '0.03']))).toBe('0.0506'); // 1.02 x 1.03 - 1
    expect(n(linkReturns([]))).toBe('0');
  });
});

describe('risk measures', () => {
  const series = [0.01, 0.03, -0.01, 0.01];

  it('standard deviation and volatility', () => {
    // mean 0.01; squared deviations 0 + 0.0004 + 0.0004 + 0 = 0.0008; / 3; sqrt = 0.0163299316
    expect(n(stdev(series))).toBe('0.0163299316');
    // monthly: sqrt(0.0008 / 3 x 12) = sqrt(0.0032) = 0.0565685425
    expect(n(volatility(series, 12))).toBe('0.0565685425');
    // daily default: sqrt(0.0008 / 3 x 252) = sqrt(0.0672) = 0.2592296279
    expect(n(volatility(series))).toBe('0.2592296279');
    expect(volatility([0.01])).toBeNull();
  });

  it('maximum drawdown', () => {
    // levels 1.1, 0.88, 0.924, 0.8316: peak 1.1 (index 0), trough 0.8316 (index 3): 0.8316 / 1.1 - 1 = -0.244
    const dd = maxDrawdown([0.1, -0.2, 0.05, -0.1]);
    expect(n(dd.drawdown)).toBe('-0.244');
    expect([dd.peak, dd.trough]).toEqual([0, 3]);
    // falls from the start: peak is the starting level
    const d2 = maxDrawdown([-0.1, 0.2]);
    expect(n(d2.drawdown)).toBe('-0.1');
    expect([d2.peak, d2.trough]).toEqual([-1, 0]);
    expect(n(maxDrawdown([0.01, 0.02]).drawdown)).toBe('0');
  });

  it('Sharpe', () => {
    // monthly, rf 6%: per-period 0.005; mean excess 0.005 x 12 = 0.06; / 0.0565685425 = 1.0606601718
    expect(n(sharpe(series, 0.06, 12))).toBe('1.0606601718');
    expect(sharpe([0.01, 0.01, 0.01], 0, 12)).toBeNull(); // no variation
  });

  it('Sortino', () => {
    // [0.02, -0.01, 0.03, -0.02], target 0: mean 0.005; downside squares 0.0001 + 0.0004 = 0.0005;
    // / 4 = 0.000125; annualized deviation sqrt(0.000125 x 12) = sqrt(0.0015) = 0.0387298335;
    // 0.005 x 12 / 0.0387298335 = 1.5491933385
    expect(n(sortino([0.02, -0.01, 0.03, -0.02], 0, 12))).toBe('1.5491933385');
    expect(sortino([0.02, 0.01], 0, 12)).toBeNull(); // nothing below target
  });

  it('beta, tracking error and information ratio', () => {
    const b = [0.01, 0.02, -0.01, 0.02];
    // p = 2b + 0.001 -> beta exactly 2
    expect(n(beta(b.map((x) => 2 * x + 0.001), b))).toBe('2');
    // p = [0.02, 0.01, -0.02, 0.03]: both means 0.01; dp = [0.01, 0, -0.03, 0.02], db = [0, 0.01, -0.02, 0.01]
    // covariance sum 0 + 0 + 0.0006 + 0.0002 = 0.0008; benchmark variance sum 0.0001 + 0.0004 + 0.0001 = 0.0006; 4/3
    expect(n(beta([0.02, 0.01, -0.02, 0.03], b))).toBe('1.3333333333');
    expect(beta([0.01, 0.02], [0.01, 0.01])).toBeNull();
    // active = [0.02, -0.01, -0.01, 0.02]: mean 0.005, deviations +-0.015, sum of squares 0.0009;
    // sqrt(0.0009 / 3 x 12) = sqrt(0.0036) = 0.06
    const p = [0.03, 0.01, -0.02, 0.04];
    expect(n(trackingError(p, b, 12))).toBe('0.06');
    // 0.005 x 12 / 0.06 = 1
    expect(n(informationRatio(p, b, 12))).toBe('1');
    expect(informationRatio(b, b, 12)).toBeNull();
    expect(() => beta([0.01], [0.01, 0.02])).toThrow();
  });
});
