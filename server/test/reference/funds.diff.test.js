// Independent re-verification of src/modules/funds/calc.js against the reference implementation
// in funds.ref.js.
//
// Part 1: worked examples with hand-checked numbers, asserted against BOTH sides.
// Part 2: seeded differential tests, 300+ random scenarios per property; the seed is in every
//         assertion message, so a failure can be replayed with rng(seed).
//
// Tolerance: every figure here is a rounded decimal string and must be IDENTICAL on both sides.
// The investor XIRR is compared with the brute-force roots of returns.ref.js to 1e-7.
//
// Equalisation is not claimed by the funds module or its README: not supported, nothing to verify.

import { describe, expect, it } from 'vitest';
import {
  allocateClasses, costOfUnits, distributionPayout, expenseAccrued, holdingValue, investorXirr, navPerUnit, positions, redemptionProceeds, roundUnits, unitRollForward,
  unitsAllotted, unitsForAmount,
} from '../../src/modules/funds/calc.js';
import {
  refAllocate, refDistribution, refExpenseAccrued, refHoldingValue, refNav, refPositions, refRedemption, refRollForward, refUnitsAllotted, refUnitsForAmount,
} from './funds.ref.js';
import { Q, q, refXirrRoots, shiftDate } from './returns.ref.js';
import { scenarios } from './rng.js';

const N = 300;

// =====================================================================================
// Part 1: worked examples
// =====================================================================================

describe('worked examples: NAV per unit and its rounding', () => {
  it('net assets / units outstanding, half up to 4 places', () => {
    // 12,345,678.90 / 1,000,000 = 12.3456789 -> 12.3457
    expect(navPerUnit('12345678.90', '1000000')).toBe('12.3457');
    expect(refNav('12345678.90', '1000000')).toBe('12.3457');
    // 12,345,649.90 / 1,000,000 = 12.3456499 -> 12.3456
    expect(navPerUnit('12345649.90', '1000000')).toBe('12.3456');
    expect(refNav('12345649.90', '1000000')).toBe('12.3456');
    // an exact half goes up: 1,000.0005 / 10 = 100.00005 -> 100.0001
    expect(navPerUnit('1000.0005', '10')).toBe('100.0001');
    expect(refNav('1000.0005', '10')).toBe('100.0001');
    // a fund that publishes 2 places: 12.3456789 -> 12.35
    expect(navPerUnit('12345678.90', '1000000', { precision: 2 })).toBe('12.35');
    expect(refNav('12345678.90', '1000000', { precision: 2 })).toBe('12.35');
  });

  it('the face value while no units exist', () => {
    expect(navPerUnit('0', '0')).toBe('10.0000');
    expect(refNav('0', '0')).toBe('10.0000');
    expect(navPerUnit('500', '0', { faceValue: '1000' })).toBe('1000.0000');
    expect(refNav('500', '0', { faceValue: '1000' })).toBe('1000.0000');
  });
});

describe('worked examples: units on subscription and redemption', () => {
  it('units = (amount - entry load) / NAV', () => {
    // (100,000 - 1,000) / 12.50 = 7,920
    expect(unitsAllotted('100000', '1000', '12.50')).toBe('7920.0000');
    expect(refUnitsAllotted('100000', '1000', '12.50')).toBe('7920.0000');
  });

  it('the rounding policy of the fund: half up or down', () => {
    // 100,000 / 7 = 14,285.714285...: 4 places -> .7143 half up, .7142 down
    expect(unitsAllotted('100000', '0', '7')).toBe('14285.7143');
    expect(refUnitsAllotted('100000', '0', '7')).toBe('14285.7143');
    expect(unitsAllotted('100000', '0', '7', { rounding: 'down' })).toBe('14285.7142');
    expect(refUnitsAllotted('100000', '0', '7', { rounding: 'down' })).toBe('14285.7142');
    // 3 places: 14,285.714 either way; 100,000 / 3 = 33,333.3333.. -> 33,333.333
    expect(unitsForAmount('100000', '7', { precision: 3 })).toBe('14285.714');
    expect(refUnitsForAmount('100000', '7', { precision: 3 })).toBe('14285.714');
    // Rounding half up can allot a hair more than was paid for: 14,285.7143 x 7 = 100,000.0001.
    expect(q('14285.7143').mul(7).gt(100000)).toBe(true);
    expect(q('14285.7142').mul(7).lte(100000)).toBe(true);
    expect(roundUnits('1.23455', { rounding: 'down' }).toFixed(4)).toBe('1.2345');
    expect(roundUnits('1.23455').toFixed(4)).toBe('1.2346');
  });

  it('redemption proceeds = units x NAV - exit load', () => {
    // 7,920 x 12.75 = 100,980.00; 1% load 1,009.80; proceeds 99,970.20
    const expected = { gross: '100980.00', exit_load: '1009.80', proceeds: '99970.20' };
    expect(redemptionProceeds('7920', '12.75', { exitLoadPct: '1' })).toEqual(expected);
    expect(refRedemption('7920', '12.75', { exitLoadPct: '1' })).toEqual(expected);
    // 1,234.5678 x 12.3457 = 15,241.6037.. -> 15,241.60; a fixed load of 25 -> 15,216.60
    expect(redemptionProceeds('1234.5678', '12.3457', { exitLoad: '25' })).toEqual({ gross: '15241.60', exit_load: '25.00', proceeds: '15216.60' });
    expect(refRedemption('1234.5678', '12.3457', { exitLoad: '25' })).toEqual({ gross: '15241.60', exit_load: '25.00', proceeds: '15216.60' });
    expect(holdingValue('1234.5678', '12.3457')).toBe('15241.60');
    expect(refHoldingValue('1234.5678', '12.3457')).toBe('15241.60');
  });
});

describe('worked examples: unit capital, cost, distributions, classes', () => {
  it('roll-forward: opening + issued - cancelled = closing', () => {
    // 100,000 + 7,920 + 120.5 + 300 - 2,000 - 100 = 106,240.5
    const txns = [
      { kind: 'subscription', units: '7920' }, { kind: 'redemption', units: '2000' }, { kind: 'transfer_in', units: '300' },
      { kind: 'transfer_out', units: '100' }, { kind: 'distribution_reinvest', units: '120.5' },
    ];
    const expected = { opening: '100000.0000', subscribed: '7920.0000', reinvested: '120.5000', transferred_in: '300.0000', redeemed: '2000.0000', transferred_out: '100.0000', closing: '106240.5000' };
    expect(unitRollForward('100000', txns)).toEqual(expected);
    expect(refRollForward('100000', txns)).toEqual(expected);
  });

  it('average cost: units leaving take their share of what was paid', () => {
    // 1,000 units for 10,000, then 1,000 for 12,000: 2,000 units costing 22,000 (11 each).
    // 500 redeemed take 5,500: 1,500 units costing 16,500. The rest redeemed takes it all.
    const txns = [
      { investor_account_id: 1, fund_class_id: null, kind: 'subscription', units: '1000', amount: '10000' },
      { investor_account_id: 1, fund_class_id: null, kind: 'subscription', units: '1000', amount: '12000' },
      { investor_account_id: 1, fund_class_id: null, kind: 'redemption', units: '500', amount: '6500' },
    ];
    const p = positions(txns).get('1:0');
    expect([p.units.toFixed(4), p.cost.toFixed(4)]).toEqual(['1500.0000', '16500.0000']);
    const rp = refPositions(txns).get('1:0');
    expect([rp.units.toFixed(4), rp.cost.toFixed(4)]).toEqual(['1500.0000', '16500.0000']);
    const all = [...txns, { investor_account_id: 1, fund_class_id: null, kind: 'redemption', units: '1500', amount: '20000' }];
    expect(positions(all).get('1:0').cost.toFixed(4)).toBe('0.0000');
    expect(refPositions(all).get('1:0').cost.toFixed(4)).toBe('0.0000');
    // 10,000 x 1 / 3 = 3,333.33333.. -> 3,333.3333
    expect(costOfUnits('3', '10000', '1').toFixed(4)).toBe('3333.3333');
  });

  it('distribution: units x amount per unit, less tax deducted', () => {
    // 1,500 x 0.35 = 525.00; 10% deducted = 52.50; paid 472.50
    expect(distributionPayout('1500', '0.35', '10')).toEqual({ gross: '525.00', tds: '52.50', net: '472.50' });
    expect(refDistribution('1500', '0.35', '10')).toEqual({ gross: '525.00', tds: '52.50', net: '472.50' });
    // 1,234.5678 x 0.1234 = 152.3456.. -> 152.35; 10% = 15.235 -> 15.24 (half up); paid 137.11
    expect(distributionPayout('1234.5678', '0.1234', '10')).toEqual({ gross: '152.35', tds: '15.24', net: '137.11' });
    expect(refDistribution('1234.5678', '0.1234', '10')).toEqual({ gross: '152.35', tds: '15.24', net: '137.11' });
  });

  it('class allocation: the class with the higher fee ends lower, and the parts add up to the net assets', () => {
    // Two classes of 1,000,000 each, fees 1% and 2%, 365 days, net assets 2,000,000.
    // Average rate 1.5%. Class A: 1,000,000 - 1,000,000 x (1% - 1.5%) = 1,005,000. Class B: 995,000.
    const classes = [{ id: 'A', base: '1000000', fee_pct: '1' }, { id: 'B', base: '1000000', fee_pct: '2' }];
    const expected = [{ id: 'A', net_assets: '1005000.0000' }, { id: 'B', net_assets: '995000.0000' }];
    expect(allocateClasses('2000000', classes, 365)).toEqual(expected);
    expect(refAllocate('2000000', classes, 365)).toEqual(expected);
    // Three unequal classes, 30 days, one sharing expenses: 1,000,000.01 does not divide evenly.
    // Whatever each class is rounded to, the last class takes the rest.
    const three = [{ id: 1, base: '333333.33', fee_pct: '1.25' }, { id: 2, base: '333333.33', fee_pct: '2.5' }, { id: 3, base: '333333.34', fee_pct: '0', expense_treatment: 'shared' }];
    const prod = allocateClasses('1000000.01', three, 30);
    expect(prod).toEqual(refAllocate('1000000.01', three, 30));
    expect(Q.sum(prod.map((c) => q(c.net_assets))).toFixed(4)).toBe('1000000.0100');
  });
});

// =====================================================================================
// Part 2: seeded differential tests
// =====================================================================================

describe(`differential: NAV, units and proceeds (${N} scenarios each, identical strings)`, () => {
  it('NAV per unit at 2 to 6 places, including no units and exact halves', () => {
    scenarios(N, (r, seed) => {
      const precision = r.pick([4, 4, 2, 3, 6]);
      const units = r.chance(0.08) ? '0' : r.decimal(1, 50000000, r.pick([0, 3, 4]));
      // sometimes build net assets that land exactly on a half of the last place
      const half = q(r.decimal(5, 500, precision)).add(new Q(5n, 10n ** BigInt(precision + 1)));
      const netAssets = r.chance(0.25) && units !== '0' ? half.mul(units).toFixed(12) : r.decimal(0, 900000000, 2);
      const opts = { precision, faceValue: r.pick(['10', '100', '1000']) };
      expect(navPerUnit(netAssets, units, opts), `nav(${netAssets}, ${units}, ${precision}), seed ${seed}`).toBe(refNav(netAssets, units, opts));
    });
  });

  it('units for a subscription and for an amount, half up and down', () => {
    scenarios(N, (r, seed) => {
      const amount = r.decimal(100, 50000000, 2);
      const load = r.chance(0.4) ? q(amount).mul(r.decimal(0, 3, 2)).div(100).toFixed(2) : '0';
      const nav = r.decimal(1, 5000, r.pick([2, 4]));
      const opts = { precision: r.pick([4, 4, 3, 2, 6]), rounding: r.pick(['half_up', 'down']) };
      const tag = `(${amount}, ${load}, ${nav}, ${JSON.stringify(opts)}), seed ${seed}`;
      const prod = unitsAllotted(amount, load, nav, opts);
      expect(prod, `unitsAllotted${tag}`).toBe(refUnitsAllotted(amount, load, nav, opts));
      expect(unitsForAmount(amount, nav, opts), `unitsForAmount${tag}`).toBe(refUnitsForAmount(amount, nav, opts));
      // rounding down never allots more than was paid for; half up is within half a unit step of the exact figure
      const exact = q(amount).sub(load).div(nav);
      if (opts.rounding === 'down') expect(q(prod).lte(exact), `down${tag}`).toBe(true);
      expect(q(prod).sub(exact).mul(10n ** BigInt(opts.precision)).lt(1) && q(prod).sub(exact).mul(10n ** BigInt(opts.precision)).gt(-1), `step${tag}`).toBe(true);
    });
  });

  it('redemption proceeds with a percentage or a fixed exit load, and holding value', () => {
    scenarios(N, (r, seed) => {
      const units = r.decimal(0.0001, 5000000, 4);
      const nav = r.decimal(1, 5000, 4);
      const gross = q(units).mul(nav);
      const opts = r.chance(0.3) ? { exitLoad: gross.mul(r.int(0, 50)).div(1000).toFixed(3) } : { exitLoadPct: r.decimal(0, 5, 2) };
      expect(redemptionProceeds(units, nav, opts), `redemption(${units}, ${nav}, ${JSON.stringify(opts)}), seed ${seed}`).toEqual(refRedemption(units, nav, opts));
      expect(holdingValue(units, nav), `holding value, seed ${seed}`).toBe(refHoldingValue(units, nav));
      const res = redemptionProceeds(units, nav, opts);
      expect(q(res.gross).sub(res.exit_load).toFixed(2), `gross - load = proceeds, seed ${seed}`).toBe(res.proceeds);
    });
  });

  it('distribution payout', () => {
    scenarios(N, (r, seed) => {
      const args = [r.decimal(0, 5000000, 4), r.decimal(0, 25, r.pick([2, 4, 6])), r.pick(['0', '10', '20', '7.5', '31.2'])];
      const prod = distributionPayout(...args);
      expect(prod, `distribution(${args.join(', ')}), seed ${seed}`).toEqual(refDistribution(...args));
      expect(q(prod.gross).sub(prod.tds).toFixed(2), `gross - tax = net, seed ${seed}`).toBe(prod.net);
    });
  });
});

const KINDS = ['subscription', 'subscription', 'subscription', 'redemption', 'redemption', 'transfer_in', 'transfer_out', 'distribution_reinvest'];

describe(`differential: unit capital and positions (${N} scenarios each, identical strings)`, () => {
  it('roll-forward identity: opening + subscribed + reinvested + transferred in - redeemed - transferred out = closing', () => {
    scenarios(N, (r, seed) => {
      const opening = r.decimal(0, 9000000, 4);
      const txns = Array.from({ length: r.int(0, 40) }, () => ({ kind: r.pick(KINDS), units: r.decimal(0.0001, 400000, 4) }));
      const prod = unitRollForward(opening, txns);
      expect(prod, `seed ${seed}`).toEqual(refRollForward(opening, txns));
      const identity = q(prod.opening).add(prod.subscribed).add(prod.reinvested).add(prod.transferred_in).sub(prod.redeemed).sub(prod.transferred_out);
      expect(identity.toFixed(4), `identity, seed ${seed}`).toBe(prod.closing);
    });
  });

  it('average-cost positions per investor and class', () => {
    scenarios(N, (r, seed) => {
      const held = new Map();
      const txns = [];
      for (let i = r.int(1, 40); i > 0; i -= 1) {
        const investor = r.int(1, 3);
        const cls = r.pick([null, null, 7, 8]);
        const key = `${investor}:${cls ?? 0}`;
        const have = held.get(key) ?? 0;
        let kind = r.pick(KINDS);
        if (have <= 0 && (kind === 'redemption' || kind === 'transfer_out') && r.chance(0.9)) kind = 'subscription';
        const out = kind === 'redemption' || kind === 'transfer_out';
        // units leaving: part of the holding, all of it, or (rarely) more than is held
        let units = Number(r.decimal(0.0001, 200000, 4));
        if (out) units = r.chance(0.25) ? have : r.chance(0.05) ? have + 10 : Number((have * r.next()).toFixed(4));
        if (!(units > 0)) units = 1;
        held.set(key, Number((have + (out ? -units : units)).toFixed(4)));
        txns.push({ investor_account_id: investor, fund_class_id: cls, kind, units: units.toFixed(4), amount: r.decimal(1, 5000000, 2), cost: r.decimal(1, 5000000, 4) });
      }
      const prod = positions(txns);
      const ref = refPositions(txns);
      expect([...prod.keys()].sort(), `holders, seed ${seed}`).toEqual([...ref.keys()].sort());
      for (const [key, p] of prod) {
        expect(p.units.toFixed(4), `units of ${key}, seed ${seed}`).toBe(ref.get(key).units.toFixed(4));
        expect(p.cost.toFixed(4), `cost of ${key}, seed ${seed}`).toBe(ref.get(key).cost.toFixed(4));
        if (p.units.isZero()) expect(p.cost.toFixed(4), `no units, no cost: ${key}, seed ${seed}`).toBe('0.0000');
      }
    });
  });
});

describe(`differential: class allocation (${N} scenarios, identical strings)`, () => {
  it('matches the reference and always adds up exactly to the net assets', () => {
    scenarios(N, (r, seed) => {
      const classes = Array.from({ length: r.int(1, 5) }, (_, i) => ({
        id: i + 1, base: r.chance(0.15) ? '0' : r.decimal(1000, 80000000, r.pick([2, 4])), fee_pct: r.decimal(0, 3, 2),
        ...(r.chance(0.3) ? { expense_treatment: 'shared' } : r.chance(0.5) ? { expense_treatment: 'class_fee' } : {}),
      }));
      const total = Q.sum(classes.map((c) => q(c.base)));
      const netAssets = total.mul(r.decimal(0.7, 1.4, 4)).toFixed(r.pick([2, 4]));
      const days = r.int(0, 400);
      const prod = allocateClasses(netAssets, classes, days);
      expect(prod, `seed ${seed}`).toEqual(refAllocate(netAssets, classes, days));
      const sum = Q.sum(prod.map((c) => q(c.net_assets)));
      expect(sum.toFixed(4), `parts add up, seed ${seed}`).toBe(total.gt(0) ? q(netAssets).toFixed(4) : '0.0000');
    });
  });
});

describe(`differential: investor money-weighted return (${N} scenarios, 1e-7)`, () => {
  it('the rate is a root of the investor cash flows with the holding value at the end', () => {
    let solved = 0;
    scenarios(N, (r, seed) => {
      const d0 = r.date('2018-01-01', '2023-12-31');
      const flows = [{ date: d0, amount: `-${r.decimal(10000, 5000000, 2)}` }];
      for (let i = r.int(0, 6); i > 0; i -= 1) flows.push({ date: shiftDate(d0, r.int(20, 900)), amount: r.chance(0.6) ? `-${r.decimal(1000, 2000000, 2)}` : r.decimal(1000, 1500000, 2) });
      if (r.chance(0.1)) flows.push({ date: shiftDate(d0, 5), amount: '0' });
      const endDate = shiftDate(d0, r.int(901, 1500));
      const paidIn = flows.reduce((s, f) => s - Number(f.amount), 0);
      const endValue = r.chance(0.08) ? '0' : (Math.max(1000, paidIn) * (0.5 + r.next() * 1.5)).toFixed(2);
      const prod = investorXirr(flows, endDate, endValue);
      const cash = [...flows, ...(Number(endValue) > 0 ? [{ date: endDate, amount: endValue }] : [])];
      const roots = refXirrRoots(cash);
      if (prod.rate === null) {
        expect(roots.filter((x) => x > -0.99999 && x < 1e17), `no rate but a root exists, seed ${seed}`).toEqual([]);
        expect(prod.rate_pct).toBeNull();
        return;
      }
      solved += 1;
      const rate = Number(prod.rate);
      expect(roots.some((x) => Math.abs(x - rate) <= 1e-7 * Math.max(1, Math.abs(x))), `rate ${prod.rate} is not one of [${roots.join(', ')}], seed ${seed}`).toBe(true);
      // both figures are rounded from the same unrounded rate, so they agree to within the rounding of the 8th decimal
      expect(Math.abs(Number(prod.rate_pct) - rate * 100) <= 0.000051, `percent ${prod.rate_pct} against rate ${prod.rate}, seed ${seed}`).toBe(true);
    });
    expect(solved).toBeGreaterThan(N * 0.8);
  }, 120000);
});

describe('worked examples: fund expenses accrued into the NAV', () => {
  it('a fixed amount a year and a percentage of the net assets of the latest NAV before each day', () => {
    const audit = { basis: 'fixed', annual_amount: '36500', accrue_from: '2025-04-02' };
    // 10 days x 100
    expect(expenseAccrued(audit, '2025-04-11')).toEqual({ accrued: '1000.00', days: 10, days_without_base: 0 });
    expect(refExpenseAccrued(audit, '2025-04-11')).toEqual({ accrued: '1000.00', days: 10, days_without_base: 0 });
    // 0.73% a year: 10 days on 36,50,000 then 10 days on 36,48,284.5 -> 1,459.6569
    const trustee = { basis: 'pct_net_assets', rate_pct: '0.73', accrue_from: '2025-04-02' };
    const bases = [{ date: '2025-04-01', net_assets: '3650000' }, { date: '2025-04-11', net_assets: '3648284.5' }];
    expect(expenseAccrued(trustee, '2025-04-21', bases).accrued).toBe('1459.66');
    expect(refExpenseAccrued(trustee, '2025-04-21', bases).accrued).toBe('1459.66');
  });
});

describe(`differential: fund expenses (${N} scenarios, identical strings)`, () => {
  it('the segment sum equals the day-by-day sum, with and without an end date and bases', () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2020-01-01', '2025-12-31');
      const expense = r.chance(0.4)
        ? { basis: 'fixed', annual_amount: r.decimal(0, 5000000, r.pick([0, 2, 4])), accrue_from: from }
        : { basis: 'pct_net_assets', rate_pct: r.decimal(0, 3, r.pick([2, 4, 6])), accrue_from: from };
      if (r.chance(0.3)) expense.accrue_to = shiftDate(from, r.int(0, 400));
      const upTo = shiftDate(from, r.int(-5, 800));
      const bases = [];
      let d = shiftDate(from, -r.int(0, 60));
      for (let i = r.int(0, 25); i > 0; i -= 1) {
        bases.push({ date: d, net_assets: r.decimal(0, 900000000, r.pick([2, 4])) });
        d = shiftDate(d, r.int(1, 45));
      }
      const prod = expenseAccrued(expense, upTo, bases);
      const ref = refExpenseAccrued(expense, upTo, bases);
      expect(prod, `seed ${seed}`).toEqual(ref);
    });
  }, 120000);
});
