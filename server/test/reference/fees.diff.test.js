// Independent re-verification of src/modules/fees/calc.js against the reference implementation
// in fees.ref.js.
//
// Part 1: worked examples with hand-checked numbers, asserted against BOTH sides.
// Part 2: seeded differential tests, 300+ random scenarios per property; the seed is in every
//         assertion message, so a failure can be replayed with rng(seed).
//
// Tolerances: billed amounts (2 decimals) and stored levels (4 or 10 decimals) must be IDENTICAL
// strings; unrounded intermediate figures (year fraction, slab amount, basis, unit value) 1e-30 relative.

import { describe, expect, it } from 'vitest';
import {
  applySlabs, dayFraction, entryLoad, exitLoad, invoiceTotals, managementFee, performanceFee, taxOn, unitValueSeries, valuationBasis,
} from '../../src/modules/fees/calc.js';
import { twrDaily } from '../../src/modules/performance/returns.js';
import {
  daysIn, refBasis, refDayFraction, refEntryLoad, refExitLoad, refInvoiceTotals, refManagementFee, refPerformanceFee, refSlabAmount, refTax, refUnitValues,
} from './fees.ref.js';
import { Q, q, refTwr, shiftDate, show, within } from './returns.ref.js';
import { scenarios } from './rng.js';

const N = 300;
const same = (prod, ref, tol, msg) => expect(within(prod, ref, tol), `${msg}: production ${show(prod)}, reference ${show(ref)}`).toBe(true);
const CR = 10000000;
const slab = (from_value, to_value, rate_pct, o = {}) => ({ asset_class_id: null, from_value, to_value, rate_pct, distributor_share_pct: null, ...o });
const template = (o = {}) => ({
  valuation_basis: 'average_daily', rate_level: 'portfolio', charge_at: 'end', slab_mode: 'stepped', min_annual: '0', fixed_annual: '0', day_basis: '365', ...o,
});
const terms = (o = {}) => ({
  hurdle_rate_pct: '0', hurdle_type: 'none', high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'annual', catch_up: false,
  before_expenses: false, first_charge_after_months: 0, partial_withdrawal: 'crystallize_proportionally', ...o,
});
const THREE = [slab(0, 1 * CR, 2), slab(1 * CR, 5 * CR, 1.5), slab(5 * CR, null, 1)];
/** Production management-fee lines as [kind, amount], the shape the reference returns. */
const kinds = (res) => res.lines.map((l) => [l.detail.kind, l.amount]);
/** Both sides of a management fee; asserts they agree and returns the production result. */
function bothManagement(input, msg = 'management fee') {
  const prod = managementFee(input);
  const ref = refManagementFee(input);
  expect(kinds(prod), `${msg}: lines`).toEqual(ref.lines);
  expect(prod.subtotal, `${msg}: subtotal`).toBe(ref.subtotal);
  expect(prod.days, `${msg}: days`).toBe(ref.days);
  // The total basis is informational. Per asset class it is a sum of 40-digit averages, so at an exact
  // half it can round the other way in the fourth decimal; the billed lines above are not affected.
  if (input.template.rate_level === 'asset_class') expect(within(prod.basis, ref.basis, '1e-11'), `${msg}: basis ${prod.basis} against ${ref.basis.toFixed(6)}`).toBe(true);
  else expect(prod.basis, `${msg}: basis`).toBe(ref.basis.toFixed(4));
  expect(prod.day_fraction === '0' ? '0.0000000000' : prod.day_fraction, `${msg}: day fraction`).toBe(ref.day_fraction.toFixed(10));
  return prod;
}
/** Both sides of a performance fee; asserts they agree and returns the production result. */
function bothPerformance(input, msg = 'performance fee') {
  const prod = performanceFee(input);
  const ref = refPerformanceFee(input);
  expect(prod.lines.map((l) => l.amount), `${msg}: lines`).toEqual(ref.lines);
  expect(prod.subtotal, `${msg}: subtotal`).toBe(ref.subtotal);
  if (ref.hwm_after === null) expect(prod.hwm_after, `${msg}: mark afterwards`).toBeNull();
  else {
    expect(prod.hwm_after, `${msg}: mark afterwards`).toEqual({
      value_per_unit: ref.hwm_after.value_per_unit.toFixed(10), fees_charged: ref.hwm_after.fees_charged.toFixed(4),
      fees_charged_per_unit: ref.hwm_after.fees_charged_per_unit.toFixed(10), moved: ref.hwm_after.moved,
    });
  }
  return prod;
}
const level = (from, to, value) => daysIn(from, to).map((date) => ({ date, value }));

// =====================================================================================
// Part 1: worked examples
// =====================================================================================

describe('worked examples: slabs (standard tiered and banded schedules)', () => {
  it('stepped charges each tranche at its own rate, flat the whole value at one rate', () => {
    // 3 crore on 0-1 cr 2%, 1-5 cr 1.5%, above 5 cr 1%.
    // stepped: 1 cr x 2% + 2 cr x 1.5% = 200,000 + 300,000 = 500,000.  flat: 3 cr x 1.5% = 450,000.
    same(applySlabs(3 * CR, THREE, 'stepped').amount, '500000', '0', 'stepped');
    same(refSlabAmount(3 * CR, THREE, 'stepped'), '500000', '0', 'stepped ref');
    same(applySlabs(3 * CR, THREE, 'flat').amount, '450000', '0', 'flat');
    same(refSlabAmount(3 * CR, THREE, 'flat'), '450000', '0', 'flat ref');
  });

  it('a value exactly on a slab boundary belongs to the slab above (lower bound included)', () => {
    // Exactly 1 crore. stepped: 1 cr x 2% = 200,000 (the boundary changes nothing).
    // flat: 1 cr x 1.5% = 150,000, while one paisa less is 9,999,999.99 x 2% = 199,999.9998:
    // a flat schedule drops by a quarter at the boundary (a property of flat schedules, not an error).
    same(applySlabs(1 * CR, THREE, 'stepped').amount, '200000', '0', 'stepped at the boundary');
    same(refSlabAmount(1 * CR, THREE, 'stepped'), '200000', '0', 'stepped at the boundary ref');
    same(applySlabs(1 * CR, THREE, 'flat').amount, '150000', '0', 'flat at the boundary');
    same(refSlabAmount(1 * CR, THREE, 'flat'), '150000', '0', 'flat at the boundary ref');
    same(applySlabs('9999999.99', THREE, 'flat').amount, '199999.9998', '0', 'flat just below');
    same(refSlabAmount('9999999.99', THREE, 'flat'), '199999.9998', '0', 'flat just below ref');
    // 5 crore exactly, stepped: 200,000 + 4 cr x 1.5% = 800,000
    same(applySlabs(5 * CR, THREE, 'stepped').amount, '800000', '0', 'stepped at the second boundary');
    same(refSlabAmount(5 * CR, THREE, 'stepped'), '800000', '0', 'stepped at the second boundary ref');
  });
});

describe('worked examples: day basis across leap years', () => {
  it("'365' is Actual/365 Fixed: calendar 2024 charges 366/365 of the annual rate", () => {
    same(dayFraction('2024-01-01', '2024-12-31', '365'), new Q(366n, 365n), '1e-30', '365');
    same(refDayFraction('2024-01-01', '2024-12-31', '365'), new Q(366n, 365n), '0', '365 ref');
    same(dayFraction('2025-01-01', '2025-12-31', '365'), '1', '1e-30', '365 in a normal year');
  });

  it("'actual' gives exactly 1 for a calendar year, but not for a financial year that contains 29 February", () => {
    same(dayFraction('2024-01-01', '2024-12-31', 'actual'), '1', '1e-30', 'actual, calendar 2024');
    same(refDayFraction('2024-01-01', '2024-12-31', 'actual'), '1', '0', 'actual ref');
    // 1 Apr 2023 - 31 Mar 2024: 275 days of 2023 / 365 + 91 days of 2024 / 366 = 1.0020585...
    const fy2324 = new Q(275n, 365n).add(new Q(91n, 366n));
    same(dayFraction('2023-04-01', '2024-03-31', 'actual'), fy2324, '1e-30', 'FY 2023-24');
    same(refDayFraction('2023-04-01', '2024-03-31', 'actual'), fy2324, '0', 'FY 2023-24 ref');
    expect(fy2324.toFixed(7)).toBe('1.0020585');
    // 1 Apr 2024 - 31 Mar 2025: 275 / 366 + 90 / 365 = 0.9979415...
    const fy2425 = new Q(275n, 366n).add(new Q(90n, 365n));
    same(dayFraction('2024-04-01', '2025-03-31', 'actual'), fy2425, '1e-30', 'FY 2024-25');
    same(refDayFraction('2024-04-01', '2025-03-31', 'actual'), fy2425, '0', 'FY 2024-25 ref');
    expect(fy2425.toFixed(7)).toBe('0.9979415');
  });

  it('a 1% fee on 1 crore for the financial year 2023-24: 100,273.97 on 365, 100,205.85 on actual', () => {
    const input = (day_basis) => ({
      template: template({ day_basis }), slabs: [slab(0, null, 1)], period_from: '2023-04-01', period_to: '2024-03-31', values: level('2023-03-31', '2024-03-31', CR),
    });
    expect(bothManagement(input('365')).subtotal).toBe('100273.97'); // 100,000 x 366 / 365
    expect(bothManagement(input('actual')).subtotal).toBe('100205.85'); // 100,000 x 1.0020585
  });
});

describe('worked examples: management fee basis, proration, minimum', () => {
  // Quarter 1 Apr - 30 Jun 2025 (91 days), 2% a year, Actual/365.
  const values = [...level('2025-03-31', '2025-05-15', CR), ...level('2025-05-16', '2025-06-30', 2 * CR)];
  const run = (o = {}, extra = {}) => bothManagement({ template: template(o), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values, ...extra });

  it('a level 1 crore for the quarter: 200,000 x 91 / 365 = 49,863.01', () => {
    const res = bothManagement({ template: template(), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: level('2025-03-31', '2025-06-30', CR) });
    expect(res.subtotal).toBe('49863.01');
    expect(res.days).toBe(91);
  });

  it('1 crore added on 16 May: what each basis charges for the same quarter', () => {
    // average daily: (45 days x 1 cr + 46 days x 2 cr) / 91 = 15,054,945.0549; x 2% x 91/365 = 27,400,000 / 365 = 75,068.49
    expect(run({ valuation_basis: 'average_daily' }).subtotal).toBe('75068.49');
    // period end: 2 cr x 2% x 91/365 = 99,726.03 (the new money is charged for the whole quarter)
    expect(run({ valuation_basis: 'period_end' }).subtotal).toBe('99726.03');
    // period start: the 31 March close of 1 cr -> 49,863.01 (the new money is not charged at all)
    expect(run({ valuation_basis: 'period_start' }).subtotal).toBe('49863.01');
    // average month end: (1 cr + 2 cr + 2 cr) / 3 = 16,666,666.6667; x 2% x 91/365 = 83,105.02
    expect(run({ valuation_basis: 'average_month_end' }).subtotal).toBe('83105.02');
    // charged in advance: always the opening value
    expect(run({ valuation_basis: 'average_daily', charge_at: 'begin' }).subtotal).toBe('49863.01');
  });

  it('an account opened on 16 May is charged 46 days; one closed on 15 May 45 days', () => {
    const opened = [...level('2025-03-31', '2025-05-15', 0), ...level('2025-05-16', '2025-06-30', CR)];
    const res = bothManagement({ template: template(), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', inception_date: '2025-05-16', values: opened });
    expect([res.days, res.subtotal]).toEqual([46, '25205.48']); // 200,000 x 46 / 365
    // the opening-value basis falls back to the first day's value for an account that started inside the period
    const start = bothManagement({ template: template({ valuation_basis: 'period_start' }), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', inception_date: '2025-05-16', values: opened });
    expect(start.subtotal).toBe('25205.48');
    const closed = bothManagement({ template: template(), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', closed_date: '2025-05-15', values: level('2025-03-31', '2025-06-30', CR) });
    expect([closed.days, closed.subtotal]).toEqual([45, '24657.53']); // 200,000 x 45 / 365
    // opened after the period: nothing
    const later = bothManagement({ template: template(), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', inception_date: '2025-07-01', values: opened });
    expect([later.days, later.subtotal]).toEqual([0, '0.00']);
  });

  it('minimum fee top-up and fixed charge, both pro-rated', () => {
    // 10 lakh at 1%: 10,000 x 91/365 = 2,493.15. Minimum 25,000 a year: 6,232.88 -> top-up 3,739.73.
    // Fixed 1,200 a year: 299.18. Total 2,493.15 + 3,739.73 + 299.18 = 6,532.06.
    const res = bothManagement({
      template: template({ min_annual: '25000', fixed_annual: '1200' }), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30',
      values: level('2025-03-31', '2025-06-30', 1000000),
    });
    expect(kinds(res)).toEqual([['slab_fee', '2493.15'], ['minimum', '3739.73'], ['fixed', '299.18']]);
    expect(res.subtotal).toBe('6532.06');
  });
});

describe('worked examples: performance fee (standard hurdle / high-water-mark conventions)', () => {
  // Financial year 1 Apr 2025 - 31 Mar 2026 (365 days). Unit value 100 -> 120, closing value 1,200,000 (10,000 units). 20% fee.
  const base = (o = {}) => ({
    terms: terms(), slabs: [slab(0, null, 20)], slab_mode: 'stepped', day_basis: '365', tax_rate_pct: '18',
    period_from: '2025-04-01', period_to: '2026-03-31', inception_date: '2020-04-01',
    opening_unit_value: 100, closing_unit_value: 120, closing_value: 1200000, hwm: { value_per_unit: 100, fees_charged: 0 },
    benchmark_return: null, withdrawals: [], pending_deduction: 0, ...o,
  });

  it('high-water mark only: 20% x (1,200,000 - 1,000,000) = 40,000; the mark moves to the unit value after fee and tax', () => {
    const res = bothPerformance(base());
    expect(res.subtotal).toBe('40000.00');
    // fee 40,000 + 18% tax 7,200 leaves the account: (1,200,000 - 47,200) / 10,000 units = 115.28
    expect(res.hwm_after).toEqual({ value_per_unit: '115.2800000000', fees_charged: '0.0000', fees_charged_per_unit: '0.0000000000', moved: true });
  });

  it('below the mark nothing is charged and the mark stays (a drawdown has to be recovered first)', () => {
    const res = bothPerformance(base({ opening_unit_value: 105, closing_unit_value: 114, closing_value: 1140000, hwm: { value_per_unit: '115.28', fees_charged: 0 } }));
    expect(res.subtotal).toBe('0.00');
    expect(res.hwm_after).toEqual({ value_per_unit: '115.2800000000', fees_charged: '0.0000', fees_charged_per_unit: '0.0000000000', moved: false });
    // back above it: 20% x (120 - 115.28) x 10,000 = 9,440
    expect(bothPerformance(base({ opening_unit_value: 114, hwm: { value_per_unit: '115.28', fees_charged: 0 } })).subtotal).toBe('9440.00');
  });

  it('fixed (hard) hurdle of 8%: 20% x (120 - 108) x 10,000 = 24,000', () => {
    expect(bothPerformance(base({ terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8' }) })).subtotal).toBe('24000.00');
    // without a mark the hurdle alone applies: the same here
    expect(bothPerformance(base({ terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8', high_water_mark: false }), hwm: null })).subtotal).toBe('24000.00');
  });

  it('the threshold is the larger of the mark and the hurdle: mark 115, hurdle 108 -> 20% x 5 x 10,000 = 10,000', () => {
    expect(bothPerformance(base({ terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8' }), hwm: { value_per_unit: 115, fees_charged: 0 } })).subtotal).toBe('10000.00');
  });

  it('catch-up (soft hurdle): above the hurdle the fee is on the whole gain, 20% x 20 x 10,000 = 40,000; below it nothing', () => {
    const t = terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8', catch_up: true });
    expect(bothPerformance(base({ terms: t })).subtotal).toBe('40000.00');
    expect(bothPerformance(base({ terms: t, closing_unit_value: 107, closing_value: 1070000 })).subtotal).toBe('0.00');
    // Just above the hurdle the fee jumps from 0 to 20% x 8.01 x 10,000 = 16,020, more than the 100 earned above the hurdle.
    expect(bothPerformance(base({ terms: t, closing_unit_value: '108.01', closing_value: 1080100 })).subtotal).toBe('16020.00');
  });

  it('benchmark hurdle: benchmark +12% -> 20% x (120 - 112) x 10,000 = 16,000', () => {
    expect(bothPerformance(base({ terms: terms({ hurdle_type: 'benchmark' }), benchmark_return: '0.12' })).subtotal).toBe('16000.00');
  });

  it("mark that never resets: the fee on the whole gain less what was already charged against the mark, per unit", () => {
    // 4 a unit on the whole gain (20% x 20), 3 a unit already charged -> 1 x 10,000 units = 10,000;
    // the running total becomes 40,000, 4 a unit is now charged and the mark stays 100.
    const res = bothPerformance(base({ terms: terms({ hwm_reset: 'never' }), hwm: { value_per_unit: 100, fees_charged: 30000, fees_charged_per_unit: 3 } }));
    expect(res.subtotal).toBe('10000.00');
    expect(res.hwm_after).toEqual({ value_per_unit: '100.0000000000', fees_charged: '40000.0000', fees_charged_per_unit: '4.0000000000', moved: false });
  });

  describe('mark that never resets, with deposits and withdrawals (regressions)', () => {
    // Year 1: 10,000 units, 100 -> 120, fee 20% x 20 x 10,000 = 40,000, that is 4 a unit charged against the mark of 100.
    const never = (o = {}) => base({ terms: terms({ hwm_reset: 'never' }), hwm: { value_per_unit: 100, fees_charged: 40000, fees_charged_per_unit: 4 }, opening_unit_value: 120, ...o });

    it('a deposit does not make the fee already charged fall due again', () => {
      // A deposit at 120 doubles the units to 20,000 (value 2,400,000). No gain since.
      // Fee on the whole gain 4 a unit, 4 a unit already charged -> nothing.
      // (Tracked as an amount this charged 20% x 20 x 20,000 - 40,000 = 40,000 a second time.)
      const flat = bothPerformance(never({ closing_unit_value: 120, closing_value: 2400000 }));
      expect(flat.subtotal).toBe('0.00');
      expect(flat.hwm_after).toEqual({ value_per_unit: '100.0000000000', fees_charged: '40000.0000', fees_charged_per_unit: '4.0000000000', moved: false });
      // Then 120 -> 126 on the 20,000 units: 20% x 26 = 5.2 a unit, less 4 = 1.2 x 20,000 = 24,000 (20% of the 120,000 gained).
      const up = bothPerformance(never({ closing_unit_value: 126, closing_value: 2520000 }));
      expect(up.subtotal).toBe('24000.00');
      expect(up.hwm_after).toEqual({ value_per_unit: '100.0000000000', fees_charged: '64000.0000', fees_charged_per_unit: '5.2000000000', moved: false });
    });

    it('a withdrawal takes its share of the fees paid with it', () => {
      // Half the units were withdrawn after the charge: 5,000 left. 120 -> 126: (5.2 - 4) x 5,000 = 6,000, 20% of the 30,000 gained.
      // (Tracked as an amount: 5.2 x 5,000 = 26,000 less 40,000 -> nothing, and nothing until 140.)
      expect(bothPerformance(never({ closing_unit_value: 126, closing_value: 630000 })).subtotal).toBe('6000.00');
    });

    it('a crystallized fee is only the part not charged before, and is not carried to the units that stay', () => {
      // 240,000 withdrawn at 120 = 2,000 units: 4 a unit accrued, 4 already charged -> no line (it was 8,000 again).
      // 250,000 withdrawn at 125 = 2,000 units: (20% x 25 - 4) x 2,000 = 2,000.
      // Period end, 8,000 units at 126: (5.2 - 4) x 8,000 = 9,600. Total 11,600.
      const res = bothPerformance(never({
        closing_unit_value: 126, closing_value: 1008000,
        withdrawals: [{ date: '2025-06-30', amount: 240000, unit_value: 120 }, { date: '2025-09-30', amount: 250000, unit_value: 125 }],
      }));
      expect(res.lines.map((l) => l.amount)).toEqual(['2000.00', '9600.00']);
      expect(res.lines[0].detail.already_charged_against_mark).toBe('8000.00');
      // The units that stay have 5.2 a unit charged; the 2,000 crystallized belong to units that left.
      expect(res.hwm_after).toEqual({ value_per_unit: '100.0000000000', fees_charged: '51600.0000', fees_charged_per_unit: '5.2000000000', moved: false });
    });

    it('a mark that moves is not affected: the per-unit figure is not used', () => {
      const res = bothPerformance(base({ hwm: { value_per_unit: 100, fees_charged: 40000, fees_charged_per_unit: 4 } }));
      expect(res.subtotal).toBe('40000.00');
    });
  });

  it('fees pending on the same invoice that take up the whole closing value: no fee and no broken figures', () => {
    for (const pending of [1200000, 1500000]) {
      const res = bothPerformance(base({ pending_deduction: pending }));
      expect(res.subtotal).toBe('0.00');
      expect(res.lines).toEqual([]);
      expect(JSON.stringify(res)).not.toMatch(/NaN|Infinity/);
      expect(res.detail).toMatchObject({ units: '0.000000', value_charged_on: (1200000 - pending).toFixed(4), excess_value: '0.0000' });
      expect(res.notes.join(' ')).toMatch(/take up the whole closing value/);
      expect(res.hwm_after).toEqual({ value_per_unit: '100.0000000000', fees_charged: '0.0000', fees_charged_per_unit: '0.0000000000', moved: false });
    }
  });

  it('crystallization on a withdrawal, hurdle pro-rated to that day', () => {
    // 240,000 withdrawn on 30 Sep 2025 at a unit value of 112: 240,000 / 112 = 2,142.857142.. units leave.
    // Hurdle to 30 Sep: 8% x 183 / 365 = 4.0109589% -> 104.0109589 a unit.
    // 20% x (112 - 104.0109589) x 2,142.857142 = 3,423.87
    // Period end on the 10,000 units still held: 20% x (120 - 108) x 10,000 = 24,000.
    const res = bothPerformance(base({
      terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8' }), withdrawals: [{ date: '2025-09-30', amount: 240000, unit_value: 112 }],
    }));
    expect(res.lines.map((l) => l.amount)).toEqual(['3423.87', '24000.00']);
    expect(res.subtotal).toBe('27423.87');
  });

  it('fees of the same invoice are taken off the closing value first (unless before expenses)', () => {
    // 11,800 of management fee and tax pending: value charged on 1,188,200 -> 20% x 188,200 = 37,640.
    expect(bothPerformance(base({ pending_deduction: 11800 })).subtotal).toBe('37640.00');
    expect(bothPerformance(base({ pending_deduction: 11800, terms: terms({ before_expenses: true }) })).subtotal).toBe('40000.00');
  });

  it('performance slabs over the excess return: 10% on the first 10 points, 20% above', () => {
    // excess 20%: stepped 10 x 10% + 10 x 20% = 3% of 1,000,000 = 30,000; flat: 20 x 20% = 4% = 40,000
    const slabs = [slab(0, 10, 10), slab(10, null, 20)];
    expect(bothPerformance(base({ slabs, slab_mode: 'stepped' })).subtotal).toBe('30000.00');
    expect(bothPerformance(base({ slabs, slab_mode: 'flat' })).subtotal).toBe('40000.00');
  });
});

describe('worked examples: the unit value used for performance fees against the reported time-weighted return', () => {
  it('flow timing differs: a withdrawal leaves at the END of the day for fees, at the START of the day for performance', () => {
    // Day 1: 1,000 deposited, closes 1,000. Day 2: 500 withdrawn, closes 550 (the account made 50).
    const rows = [{ date: '2025-04-01', value: 1000, flow: 1000, expenses: 0 }, { date: '2025-04-02', value: 550, flow: -500, expenses: 0 }];
    // Fees: (550 + 500) / 1,000 - 1 = +5% -> unit value 105.
    const units = unitValueSeries(rows);
    same(units[1].unit_value, '105', '1e-30', 'fee unit value');
    same(refUnitValues(rows)[1].unit_value, '105', '0', 'fee unit value ref');
    // Performance: 550 / (1,000 - 500) - 1 = +10% -> index 110.
    const days = [{ date: '2025-03-31', value: 0, flow: 0 }, ...rows];
    same(twrDaily(days).return, '0.1', '1e-30', 'reported TWR');
    same(refTwr(days).ret, '0.1', '0', 'reported TWR ref');
    // A 20% fee over a mark of 100 on the 550 left: with the fee unit value 20% x 5 x (550 / 105) = 5.24;
    // had the reported TWR been used it would be 20% x 10 x (550 / 110) = 10.00.
    const fee = (unit) => performanceFee({
      terms: terms(), slabs: [slab(0, null, 20)], period_from: '2025-04-01', period_to: '2025-04-02', inception_date: '2025-04-01',
      opening_unit_value: 100, closing_unit_value: unit, closing_value: 550, hwm: { value_per_unit: 100, fees_charged: 0 }, withdrawals: [], pending_deduction: 0,
    }).subtotal;
    expect(fee(units[1].unit_value)).toBe('5.24');
    expect(fee(twrDaily(days).index)).toBe('10.00');
  });

  it('deposits are treated the same way on both sides (start of day)', () => {
    const rows = [{ date: '2025-04-01', value: 1000, flow: 1000, expenses: 0 }, { date: '2025-04-02', value: 1575, flow: 500, expenses: 0 }];
    same(unitValueSeries(rows)[1].unit_value, '105', '1e-30', 'fee unit value');
    same(twrDaily([{ date: '2025-03-31', value: 0, flow: 0 }, ...rows]).index, '105', '1e-30', 'performance index');
  });
});

describe('worked examples: loads and tax', () => {
  it('entry load by the size of each deposit; the boundary belongs to the slab above', () => {
    // up to 10 lakh 1%, 10 lakh and more 0.5%: 500,000 -> 5,000; exactly 1,000,000 -> 5,000; 999,999.99 -> 10,000.00
    const input = {
      deposits: [{ date: '2025-04-10', amount: 500000 }, { date: '2025-05-10', amount: 1000000 }, { date: '2025-06-10', amount: '999999.99' }, { date: '2025-07-10', amount: 100 }],
      slabs: [slab(0, 1000000, 1), slab(1000000, null, 0.5)], period_from: '2025-04-01', period_to: '2025-06-30',
    };
    expect(entryLoad(input).lines.map((l) => l.amount)).toEqual(['5000.00', '5000.00', '10000.00']);
    expect(refEntryLoad(input).lines).toEqual(['5000.00', '5000.00', '10000.00']);
    expect(entryLoad(input).subtotal).toBe('20000.00');
  });

  it('exit load, first in first out by holding period', () => {
    // In: 100,000 on 1 Jan 2025, 50,000 on 1 Jun 2025. Out: 120,000 on 1 Sep 2025.
    // Held under 180 days 2%, 180 to 364 days 1%, a year or more 0%.
    // 100,000 held 243 days -> 1% = 1,000; 20,000 held 92 days -> 2% = 400. Load 1,400.
    const slabs = [slab(0, 180, 2), slab(180, 365, 1), slab(365, null, 0)];
    const input = {
      contributions: [{ date: '2025-01-01', amount: 100000 }, { date: '2025-06-01', amount: 50000 }],
      withdrawals: [{ date: '2025-09-01', amount: 120000 }], slabs, period_from: '2025-07-01', period_to: '2025-09-30',
    };
    expect(exitLoad(input).subtotal).toBe('1400.00');
    expect(refExitLoad(input).subtotal).toBe('1400.00');
    // A second withdrawal of 50,000 on 2 Jan 2026: the 30,000 left of June is 215 days old -> 300; the other 20,000 is
    // beyond everything paid in (gains), held since 1 Jan 2025 = 366 days -> 0. An earlier-period withdrawal still uses up money.
    const next = { ...input, withdrawals: [...input.withdrawals, { date: '2026-01-02', amount: 50000 }], period_from: '2026-01-01', period_to: '2026-03-31' };
    expect(exitLoad(next).lines.map((l) => l.amount)).toEqual(['300.00']);
    expect(refExitLoad(next).lines).toEqual(['300.00']);
    // exactly 180 days is already the lower rate: 100,000 from 1 Jan 2025 withdrawn on 30 Jun 2025 -> 1%
    const edge = { contributions: [{ date: '2025-01-01', amount: 100000 }], withdrawals: [{ date: '2025-06-30', amount: 100000 }], slabs, period_from: '2025-04-01', period_to: '2025-06-30' };
    expect(exitLoad(edge).subtotal).toBe('1000.00');
    expect(refExitLoad(edge).subtotal).toBe('1000.00');
  });

  it('tax is rounded once on the subtotal, not line by line', () => {
    // three lines of 10.01 at 18%: on the subtotal 30.03 x 18% = 5.4054 -> 5.41; line by line 3 x 1.80 = 5.40
    const lines = [{ amount: '10.01', distributor_share: '0' }, { amount: '10.01', distributor_share: '0' }, { amount: '10.01', distributor_share: '0' }];
    expect(invoiceTotals(lines, 18)).toMatchObject({ subtotal: '30.03', tax: '5.41', total: '35.44' });
    expect(refInvoiceTotals(['10.01', '10.01', '10.01'], 18)).toEqual({ subtotal: '30.03', tax: '5.41', total: '35.44' });
    expect(taxOn('10.01', 18).times(3).toFixed(2)).toBe('5.40');
    // half a paisa rounds up: 0.25 x 18% = 0.045 -> 0.05
    expect(taxOn('0.25', 18).toFixed(2)).toBe('0.05');
    expect(refTax('0.25', 18).toFixed(2)).toBe('0.05');
  });
});

// =====================================================================================
// Part 2: seeded differential tests
// =====================================================================================

/** A random slab schedule over 0..top: 1 to 4 slabs, usually from zero, usually open ended, sometimes with a gap. */
function randomSlabs(r, top, { rateMax = 3, assetClassId = null } = {}) {
  const count = r.int(1, 4);
  const step = top / 5;
  const slabs = [];
  let from = r.chance(0.85) ? 0 : step * r.int(1, 2);
  for (let i = 0; i < count; i += 1) {
    const to = i === count - 1 && r.chance(0.8) ? null : from + step * r.int(1, 2);
    slabs.push(slab(String(from), to === null ? null : String(to), r.decimal(0, rateMax, r.pick([0, 2, 4])), { asset_class_id: assetClassId }));
    if (to === null) break;
    from = to + (r.chance(0.1) ? step : 0);
  }
  return r.chance() ? slabs : slabs.reverse();
}

/** A value for a schedule: often exactly on a boundary, or one paisa either side. */
function valueFor(r, slabs, top) {
  const edges = slabs.flatMap((s) => [s.from_value, s.to_value]).filter((e) => e !== null && Number(e) > 0);
  if (edges.length && r.chance(0.4)) return q(r.pick(edges)).add(r.pick(['0', '0', '0.01', '-0.01'])).toFixed(2);
  return r.decimal(0, top * 1.6, 2);
}

describe(`differential: year fraction and slabs (${N} scenarios each, exact)`, () => {
  it("year fraction on '365' and 'actual' across leap years", () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2029-12-31');
      const to = shiftDate(from, r.int(-2, 800));
      for (const basis of ['365', 'actual']) {
        same(dayFraction(from, to, basis), from > to ? '0' : refDayFraction(from, to, basis), '1e-30', `${basis} ${from}..${to}, seed ${seed}`);
      }
    });
  });

  it('stepped and flat schedules, with values on the exact boundaries', () => {
    let onEdge = 0;
    scenarios(N, (r, seed) => {
      const top = r.pick([100, 50000, 5 * CR]);
      const slabs = randomSlabs(r, top);
      for (let i = 0; i < 4; i += 1) {
        const value = valueFor(r, slabs, top);
        if (slabs.some((s) => q(s.from_value).eq(value) || (s.to_value !== null && q(s.to_value).eq(value)))) onEdge += 1;
        for (const mode of ['stepped', 'flat']) {
          same(applySlabs(value, slabs, mode).amount, refSlabAmount(value, slabs, mode), '1e-30', `${mode} on ${value} with ${JSON.stringify(slabs.map((s) => [s.from_value, s.to_value, s.rate_pct]))}, seed ${seed}`);
        }
      }
    });
    expect(onEdge, 'the scenarios must include exact boundaries').toBeGreaterThan(100);
  });
});

/** Daily values from the day before `from` to `to`: a drifting value with a few inflows and outflows, zero before inception. */
function randomValues(r, from, to, { inception = null, classes = null } = {}) {
  let value = Number(r.decimal(50000, 80000000, 2));
  return daysIn(shiftDate(from, -1), to).map((date) => {
    if (r.chance(0.04)) value += Number(r.decimal(10000, 20000000, 2));
    if (r.chance(0.02)) value *= 0.3 + r.next() * 0.6;
    value *= 1 + (r.next() - 0.5) * 0.03;
    const shown = inception && date < inception ? 0 : value;
    const row = { date, value: shown.toFixed(4) };
    if (classes) {
      // split the value between the classes; the last one takes the rest
      let left = q(row.value);
      row.by_asset_class = {};
      classes.forEach((id, i) => {
        const part = i === classes.length - 1 ? left : left.mul(r.int(0, 60)).div(100).round(4);
        row.by_asset_class[id] = part.toFixed(4);
        left = left.sub(part);
      });
    }
    return row;
  });
}

describe(`differential: management fee (${N} scenarios each, identical amounts)`, () => {
  it('the four valuation bases on random daily values', () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2028-12-31');
      const to = shiftDate(from, r.int(0, 400));
      const inception = r.chance(0.3) ? shiftDate(from, r.int(0, 30)) : null;
      const values = randomValues(r, from, to, { inception });
      const start = inception && inception > from && inception <= to ? inception : from;
      for (const basis of ['average_daily', 'period_end', 'period_start', 'average_month_end']) {
        same(valuationBasis(values, basis, start, to).basis, refBasis(values, basis, start, to), '1e-30', `${basis} ${start}..${to}, seed ${seed}`);
      }
    });
  });

  it('whole fee: basis, slab mode, day basis, inception and closure inside the period, minimum, fixed charge', () => {
    const seen = { minimum: 0, fixed: 0, partial: 0, notOpen: 0 };
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2028-12-31');
      const to = shiftDate(from, r.pick([r.int(0, 45), r.int(80, 95), r.int(360, 370)]));
      const inception = r.chance(0.35) ? shiftDate(from, r.int(-200, 120)) : null;
      const closed = r.chance(0.25) ? shiftDate(to, -r.int(0, 60)) : null;
      const slabs = randomSlabs(r, 5 * CR);
      const input = {
        template: template({
          valuation_basis: r.pick(['average_daily', 'period_end', 'period_start', 'average_month_end']), slab_mode: r.pick(['stepped', 'flat']),
          day_basis: r.pick(['365', 'actual']), charge_at: r.chance(0.2) ? 'begin' : 'end',
          min_annual: r.chance(0.4) ? r.decimal(1000, 400000, 2) : '0', fixed_annual: r.chance(0.3) ? r.decimal(100, 20000, 2) : '0',
        }),
        slabs, period_from: from, period_to: to, inception_date: inception, closed_date: closed, values: randomValues(r, from, to, { inception }),
      };
      const res = bothManagement(input, `seed ${seed}`);
      if (res.lines.some((l) => l.detail.kind === 'minimum')) seen.minimum += 1;
      if (res.lines.some((l) => l.detail.kind === 'fixed')) seen.fixed += 1;
      if (res.days === 0) seen.notOpen += 1;
      else if ((inception && inception > from) || (closed && closed < to)) seen.partial += 1;
    });
    expect(seen.minimum, JSON.stringify(seen)).toBeGreaterThan(20);
    expect(seen.fixed, JSON.stringify(seen)).toBeGreaterThan(20);
    expect(seen.partial, JSON.stringify(seen)).toBeGreaterThan(40);
  });

  it('rates by asset class: own slabs for a class, the general slabs for the others', () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2019-01-01', '2028-12-31');
      const to = shiftDate(from, r.int(0, 120));
      const classes = r.pick([['1', '2'], ['3', '7', '12'], ['5']]);
      const slabs = [...randomSlabs(r, 5 * CR), ...(r.chance(0.8) ? randomSlabs(r, 2 * CR, { assetClassId: Number(classes[0]) }) : [])];
      bothManagement({
        template: template({
          rate_level: 'asset_class', valuation_basis: r.pick(['average_daily', 'period_end', 'period_start', 'average_month_end']),
          slab_mode: r.pick(['stepped', 'flat']), day_basis: r.pick(['365', 'actual']), min_annual: r.chance(0.3) ? r.decimal(1000, 400000, 2) : '0',
        }),
        slabs, period_from: from, period_to: to, values: randomValues(r, from, to, { classes }),
      }, `seed ${seed}`);
    });
  });
});

/** Random daily rows of an account from its first day: deposits, withdrawals (partial and total), expenses. */
function randomAccountRows(r) {
  const start = r.date('2020-01-01', '2025-06-30');
  const rows = [];
  let value = 0;
  for (let i = 0, n = r.int(2, 80); i < n; i += 1) {
    let flow = 0;
    const kind = r.next();
    if (i === 0 || (value === 0 && r.chance(0.5))) flow = Number(r.decimal(10000, 5000000, 2));
    else if (kind < 0.1) flow = Number(r.decimal(100, 3000000, 2));
    else if (kind < 0.18 && value > 0) flow = -Number((value * r.next() * 0.9).toFixed(2));
    else if (kind < 0.2 && value > 0) flow = -Number(value.toFixed(2));
    const expenses = value > 0 && r.chance(0.1) ? Number(r.decimal(0.01, 500, 2)) : 0;
    const growth = 1 + (r.next() - 0.48) * 0.06;
    // inflows are invested for the day; outflows leave at the end of it
    value = flow >= 0 ? (value + flow) * growth - expenses : Math.max(0, value * growth + flow - expenses);
    value = Number(Math.max(0, value).toFixed(2));
    rows.push({ date: shiftDate(start, i), value: value.toFixed(2), flow: flow.toFixed(2), expenses: expenses.toFixed(2) });
  }
  return rows;
}

describe(`differential: unit value (${N} scenarios each, 1e-30)`, () => {
  for (const beforeExpenses of [false, true]) {
    it(`unit bookkeeping gives the same unit value as chained returns (${beforeExpenses ? 'before' : 'after'} expenses)`, () => {
      scenarios(N, (r, seed) => {
        const rows = randomAccountRows(r);
        const prod = unitValueSeries(rows, { beforeExpenses });
        const ref = refUnitValues(rows, { beforeExpenses });
        prod.forEach((p, i) => same(p.unit_value, ref[i].unit_value, '1e-30', `unit value on ${p.date}, seed ${seed}`));
      });
    });
  }

  it('without withdrawals the fee unit value is the performance index; with withdrawals it is not', () => {
    let differ = 0;
    scenarios(N, (r, seed) => {
      const rows = randomAccountRows(r);
      const days = [{ date: shiftDate(rows[0].date, -1), value: 0, flow: 0 }, ...rows];
      const unit = unitValueSeries(rows)[rows.length - 1].unit_value;
      const index = twrDaily(days).index;
      const outflow = rows.findIndex((d) => Number(d.flow) < 0);
      // up to the day before the first withdrawal the two conventions are the same thing
      const upTo = outflow < 0 ? rows.length : outflow;
      if (upTo > 0) same(unitValueSeries(rows)[upTo - 1].unit_value, twrDaily(days.slice(0, upTo + 1)).index, '1e-30', `before any withdrawal, seed ${seed}`);
      if (outflow >= 0 && !within(unit, index, '1e-9')) differ += 1;
    });
    expect(differ, 'withdrawals must make the two conventions differ in many scenarios').toBeGreaterThan(50);
  });
});

/** A random performance-fee input. */
function randomPerformance(r) {
  const from = r.date('2019-04-01', '2027-04-01');
  const to = shiftDate(from, r.pick([r.int(1, 120), 364, 365]));
  const inception = r.chance(0.3) ? shiftDate(from, r.int(-400, 60)) : null;
  const hwmOn = r.chance(0.7);
  const openUnit = r.decimal(60, 180, 4);
  const closeUnit = q(openUnit).mul(r.decimal(0.8, 1.6, 4)).toFixed(6);
  const multi = r.chance(0.35);
  const withdrawals = [];
  for (let i = r.int(0, 3); i > 0; i -= 1) {
    withdrawals.push({ date: shiftDate(from, r.int(-5, 370)), amount: r.decimal(1000, 3000000, 2), unit_value: q(openUnit).mul(r.decimal(0.9, 1.5, 4)).toFixed(6) });
  }
  const input = {
    terms: terms({
      hurdle_type: r.pick(['none', 'fixed', 'benchmark']), hurdle_rate_pct: r.decimal(0, 15, 2), high_water_mark: hwmOn, hwm_reset: r.pick(['on_charge', 'never']),
      catch_up: r.chance(0.4), before_expenses: r.chance(0.3), partial_withdrawal: r.pick(['crystallize_proportionally', 'none']),
      first_charge_after_months: inception && r.chance(0.3) ? r.pick([6, 12, 18]) : 0,
    }),
    slabs: multi ? [slab(0, r.pick([5, 10]), r.decimal(5, 15, 2)), slab(r.pick([10, 12]), null, r.decimal(15, 30, 2))] : [slab(0, null, r.decimal(5, 30, 2))],
    slab_mode: r.pick(['stepped', 'flat']), day_basis: r.pick(['365', 'actual']), tax_rate_pct: r.pick(['18', '0', '12.5']),
    period_from: from, period_to: to, inception_date: inception,
    opening_unit_value: openUnit, closing_unit_value: closeUnit, closing_value: r.chance(0.03) ? '0' : r.decimal(10000, 90000000, 2),
    hwm: hwmOn && r.chance(0.1) ? null : { value_per_unit: r.chance(0.3) ? '100' : q(openUnit).mul(r.decimal(0.85, 1.3, 4)).toFixed(10), fees_charged: r.chance(0.5) ? '0' : r.decimal(0, 400000, 4), fees_charged_per_unit: r.chance(0.4) ? '0' : r.decimal(0, 12, 6) },
    benchmark_return: r.chance(0.1) ? null : r.decimal(-0.2, 0.35, 6),
    withdrawals, pending_deduction: r.chance(0.5) ? '0' : (r.chance(0.04) ? 'all' : r.decimal(0, 60000, 2)),
  };
  // now and then the other fees of the invoice take up the whole closing value
  if (input.pending_deduction === 'all') input.pending_deduction = input.closing_value;
  return input;
}

describe(`differential: performance fee (${N} scenarios each, identical amounts and marks)`, () => {
  it('hurdle (none, fixed, benchmark), high-water mark (both reset modes), catch-up, crystallization, pending deduction', () => {
    const seen = { charged: 0, crystallized: 0, moved: 0, never: 0, none: 0 };
    scenarios(N * 2, (r, seed) => {
      const input = randomPerformance(r);
      const res = bothPerformance(input, `seed ${seed}`);
      if (res.lines.length) seen.charged += 1;
      else seen.none += 1;
      if (res.lines.some((l) => l.detail.kind === 'crystallized')) seen.crystallized += 1;
      if (res.hwm_after?.moved) seen.moved += 1;
      if (res.lines.length && input.terms.high_water_mark && input.terms.hwm_reset === 'never') seen.never += 1;
    });
    for (const k of Object.keys(seen)) expect(seen[k], JSON.stringify(seen)).toBeGreaterThan(30);
  });

  it('with one open slab the fee is rate x max(0, value - max(mark value, hurdle value))', () => {
    scenarios(N, (r, seed) => {
      const input = { ...randomPerformance(r), withdrawals: [] };
      input.slabs = [slab(0, null, r.decimal(5, 30, 2))];
      input.terms = { ...input.terms, catch_up: false, hwm_reset: 'on_charge', first_charge_after_months: 0, hurdle_type: r.pick(['none', 'fixed']) };
      if (q(input.closing_value).isZero()) return;
      // the textbook formula, straight in money
      const units = q(input.closing_value).div(input.closing_unit_value);
      const value = q(input.closing_value).sub(input.terms.before_expenses ? 0 : input.pending_deduction);
      const first = input.inception_date && input.inception_date > input.period_from ? input.inception_date : input.period_from;
      const hurdle = input.terms.hurdle_type === 'fixed' ? q(input.terms.hurdle_rate_pct).div(100).mul(refDayFraction(first, input.period_to, input.day_basis)) : q(0);
      const hurdleValue = q(input.opening_unit_value).mul(q(1).add(hurdle)).mul(units);
      const markValue = q(input.hwm?.value_per_unit ?? 100).mul(units);
      let floor = hurdleValue;
      if (input.terms.high_water_mark) floor = input.terms.hurdle_type === 'none' ? markValue : Q.max(markValue, hurdleValue);
      const expected = q(input.slabs[0].rate_pct).div(100).mul(Q.max(0, value.sub(floor))).round(2);
      expect(performanceFee(input).subtotal, `seed ${seed}`).toBe(expected.toFixed(2));
    });
  });
});

describe(`differential: loads and tax (${N} scenarios each, identical amounts)`, () => {
  it('entry load by deposit size', () => {
    scenarios(N, (r, seed) => {
      const slabs = randomSlabs(r, 5000000, { rateMax: 2.5 });
      const from = r.date('2020-01-01', '2026-12-31');
      const deposits = [];
      for (let i = r.int(0, 8); i > 0; i -= 1) deposits.push({ date: shiftDate(from, r.int(-20, 110)), amount: r.chance(0.1) ? '0' : valueFor(r, slabs, 5000000) });
      const input = { deposits, slabs, period_from: from, period_to: shiftDate(from, 90) };
      const prod = entryLoad(input);
      const ref = refEntryLoad(input);
      expect(prod.lines.map((l) => l.amount), `seed ${seed}`).toEqual(ref.lines);
      expect(prod.subtotal, `seed ${seed}`).toBe(ref.subtotal);
    });
  });

  it('exit load: first in first out, holding-period slabs, withdrawals before the period and beyond the money paid in', () => {
    const seen = { charged: 0, beyond: 0 };
    scenarios(N, (r, seed) => {
      const start = r.date('2019-01-01', '2024-12-31');
      const edges = r.pick([[180, 365], [365], [90, 365, 730], [30]]);
      const slabs = edges.map((e, i) => slab(i === 0 ? 0 : edges[i - 1], e, r.decimal(0.25, 3, 2)));
      if (r.chance(0.8)) slabs.push(slab(edges[edges.length - 1], null, r.pick(['0', '0', '0.25'])));
      const contributions = [];
      const withdrawals = [];
      for (let i = r.int(0, 6); i > 0; i -= 1) contributions.push({ date: shiftDate(start, r.int(0, 900)), amount: r.decimal(1000, 2000000, 2) });
      for (let i = r.int(0, 6); i > 0; i -= 1) {
        // sometimes exactly a slab edge after a contribution, to sit on the boundary
        const date = contributions.length && r.chance(0.3) ? shiftDate(r.pick(contributions).date, r.pick(edges)) : shiftDate(start, r.int(0, 1300));
        withdrawals.push({ date, amount: r.decimal(500, 1500000, 2) });
      }
      const from = shiftDate(start, r.int(0, 700));
      const input = { contributions, withdrawals, slabs, period_from: from, period_to: shiftDate(from, r.int(90, 730)) };
      const prod = exitLoad(input);
      const ref = refExitLoad(input);
      expect(prod.lines.map((l) => l.amount), `seed ${seed}`).toEqual(ref.lines);
      expect(prod.subtotal, `seed ${seed}`).toBe(ref.subtotal);
      if (prod.lines.length) seen.charged += 1;
      if (prod.lines.some((l) => l.detail.parts.some((p) => p.beyond_contributions))) seen.beyond += 1;
    });
    expect(seen.charged, JSON.stringify(seen)).toBeGreaterThan(80);
    expect(seen.beyond, JSON.stringify(seen)).toBeGreaterThan(20);
  });

  it('tax on the subtotal, rounded once', () => {
    let differs = 0;
    scenarios(N, (r, seed) => {
      const amounts = Array.from({ length: r.int(1, 8) }, () => r.decimal(0.01, r.pick([50, 5000, 900000]), 2));
      const rate = r.pick(['18', '18', '12.5', '5', '0', '28']);
      const prod = invoiceTotals(amounts.map((amount) => ({ amount, distributor_share: '0' })), rate);
      const ref = refInvoiceTotals(amounts, rate);
      expect({ subtotal: prod.subtotal, tax: prod.tax, total: prod.total }, `seed ${seed}`).toEqual(ref);
      same(taxOn(ref.subtotal, rate), refTax(ref.subtotal, rate), '0', `tax, seed ${seed}`);
      const lineByLine = Q.sum(amounts.map((a) => refTax(a, rate)));
      if (!lineByLine.eq(ref.tax)) differs += 1;
    });
    expect(differs, 'rounding line by line must differ from rounding once in some scenarios').toBeGreaterThan(20);
  });
});
