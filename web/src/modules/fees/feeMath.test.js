import { describe, expect, it } from 'vitest';
import { annualFee, slabProblems, workedExample } from './feeMath.js';
import { describeTerms, isZero, periodPresets } from './util.js';

const slab = (from_value, to_value, rate_pct, o = {}) => ({ component: 'management', asset_class_id: null, from_value, to_value, rate_pct, ...o });
const THREE = [slab('0', '10000000', '2'), slab('10000000', '50000000', '1.5'), slab('50000000', '', '1')];

describe('worked example (mirrors the server rules)', () => {
  it('1% on 5 crore for 91 days', () => {
    // 5,00,000 a year x 91 / 365 = 1,24,657.534 -> 1,24,657.53; GST 18% = 22,438.3554 -> 22,438.36
    expect(workedExample({ basis: '50000000', days: 91, slabs: [slab('0', '', '1')], tax_rate_pct: '18' }))
      .toEqual({ fee: '124657.53', top_up: '0.00', reduction: '0.00', fixed: '0.00', subtotal: '124657.53', tax: '22438.36', total: '147095.89' });
  });
  it('stepped against flat on 7 crore for 90 days', () => {
    // stepped: 2,00,000 + 6,00,000 + 2,00,000 = 10,00,000 x 90 / 365 = 2,46,575.34; flat: 7,00,000 x 90 / 365 = 1,72,602.74
    expect(workedExample({ basis: '70000000', days: 90, slabs: THREE, slab_mode: 'stepped', tax_rate_pct: '0' }).fee).toBe('246575.34');
    expect(workedExample({ basis: '70000000', days: 90, slabs: THREE, slab_mode: 'flat', tax_rate_pct: '0' }).fee).toBe('172602.74');
    // exactly on a boundary a flat slab is the higher one: 1 crore x 1.5% for a year
    expect(workedExample({ basis: '10000000', days: 365, slabs: THREE, slab_mode: 'flat' }).fee).toBe('150000.00');
  });
  it('tops up to the minimum and adds the fixed charge', () => {
    // 73 days = a fifth of a year: 20,00,000 x 1% x 0.2 = 4,000; minimum 50,000 x 0.2 = 10,000 -> top-up 6,000; fixed 3,650 x 0.2 = 730
    expect(workedExample({ basis: '2000000', days: 73, slabs: [slab('0', '', '1')], min_annual: '50000', fixed_annual: '3650', tax_rate_pct: '18' }))
      .toEqual({ fee: '4000.00', top_up: '6000.00', reduction: '0.00', fixed: '730.00', subtotal: '10730.00', tax: '1931.40', total: '12661.40' });
  });
  it('brings the fee down to the maximum, before the fixed charge', () => {
    // 73 days = a fifth of a year: 5 crore x 1% x 0.2 = 1,00,000; maximum 3,00,000 x 0.2 = 60,000 -> reduction 40,000; fixed 730
    expect(workedExample({ basis: '50000000', days: 73, slabs: [slab('0', '', '1')], max_annual: '300000', fixed_annual: '3650', tax_rate_pct: '18' }))
      .toEqual({ fee: '100000.00', top_up: '0.00', reduction: '40000.00', fixed: '730.00', subtotal: '60730.00', tax: '10931.40', total: '71661.40' });
    // an empty or zero maximum is no maximum
    expect(workedExample({ basis: '50000000', days: 73, slabs: [slab('0', '', '1')], max_annual: '' }).reduction).toBe('0.00');
    expect(workedExample({ basis: '50000000', days: 73, slabs: [slab('0', '', '1')], max_annual: '0' }).subtotal).toBe('100000.00');
  });
  it('is null without a usable value or day count, and ignores incomplete rows', () => {
    expect(workedExample({ basis: '', days: 91, slabs: [] })).toBeNull();
    expect(workedExample({ basis: '100', days: 0, slabs: [] })).toBeNull();
    expect(annualFee('1000', [slab('0', '', '')], 'stepped')).toBe(0n);
  });
});

describe('slab problems', () => {
  it('finds overlaps, open slabs in the middle and bad ranges', () => {
    expect(slabProblems([slab('0', '100', '1'), slab('50', '', '2')])).toEqual([{ index: 1, field: 'from_value', message: 'Overlaps the slab before it' }]);
    expect(slabProblems([slab('0', '', '1'), slab('100', '', '2')])).toEqual([{ index: 0, field: 'to_value', message: 'Only the last slab can be open ended' }]);
    expect(slabProblems([slab('100', '50', '1')])).toEqual([{ index: 0, field: 'to_value', message: 'Must be more than from' }]);
    expect(slabProblems(THREE)).toEqual([]);
    // the same range under another component or asset class is not an overlap
    expect(slabProblems([slab('0', '', '1'), slab('0', '', '20', { component: 'performance' }), slab('0', '', '2', { asset_class_id: 3 })])).toEqual([]);
  });
});

describe('helpers', () => {
  it('period presets follow the financial year', () => {
    const p = Object.fromEntries(periodPresets('2025-05-14').map((x) => [x.id, [x.from, x.to]]));
    expect(p).toEqual({ month: ['2025-04-01', '2025-04-30'], quarter: ['2025-01-01', '2025-03-31'], half: ['2024-10-01', '2025-03-31'], year: ['2024-04-01', '2025-03-31'] });
    const jan = Object.fromEntries(periodPresets('2025-01-20').map((x) => [x.id, [x.from, x.to]]));
    expect(jan).toEqual({ month: ['2024-12-01', '2024-12-31'], quarter: ['2024-10-01', '2024-12-31'], half: ['2024-04-01', '2024-09-30'], year: ['2023-04-01', '2024-03-31'] });
    expect(periodPresets('2024-03-10')[0]).toMatchObject({ from: '2024-02-01', to: '2024-02-29' });
  });
  it('describes performance terms in plain language', () => {
    const text = describeTerms({ hurdle_type: 'fixed', hurdle_rate_pct: '8', high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'annual', first_charge_after_months: 12, partial_withdrawal: 'crystallize_proportionally' },
      [{ component: 'performance', rate_pct: '20' }]);
    expect(text).toMatch(/^20% of the gain above a hurdle of 8% a year, pro-rated for the period, and only above the high-water mark\./);
    expect(text).toMatch(/Charged at the financial year end/);
    expect(text).toMatch(/first charge is 12 months/);
    expect(describeTerms(null)).toBe('No performance fee.');
  });
  it('recognises zero without floats', () => {
    expect([isZero('0.0000'), isZero('0'), isZero(null), isZero('0.01'), isZero('797.21')]).toEqual([true, true, true, false, false]);
  });
});
