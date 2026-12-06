// Independent re-verification of the management-fee options in src/modules/fees/calc.js (fee holidays,
// maximum fee, values left out of the basis, slabs on a family's combined basis, and the edges of
// proration) against the reference implementation in fees.depth.ref.js and fees.ref.js.
//
// Part 1: worked examples with the arithmetic written out, asserted against BOTH sides.
// Part 2: seeded differential tests, 300 scenarios per property; the seed is in every assertion message.
// Billed amounts must be IDENTICAL strings.

import { describe, expect, it } from 'vitest';
import { basisValues, chargedSegments, familyManagementFees, managementFee } from '../../src/modules/fees/calc.js';
import { daysIn, refManagementFee } from './fees.ref.js';
import { refBasisValues, refFamilyFees, refManagementFeeDepth } from './fees.depth.ref.js';
import { shiftDate, within } from './returns.ref.js';
import { scenarios } from './rng.js';

const N = 300;
const CR = 10000000;
const slab = (from_value, to_value, rate_pct, o = {}) => ({ asset_class_id: null, from_value, to_value, rate_pct, distributor_share_pct: null, ...o });
const template = (o = {}) => ({
  valuation_basis: 'average_daily', rate_level: 'portfolio', charge_at: 'end', slab_mode: 'stepped', min_annual: '0', fixed_annual: '0', day_basis: '365', ...o,
});
const THREE = [slab(0, 1 * CR, 2), slab(1 * CR, 5 * CR, 1.5), slab(5 * CR, null, 1)];
const level = (from, to, value) => daysIn(from, to).map((date) => ({ date, value }));
const kinds = (res) => res.lines.map((l) => [l.detail.kind, l.amount]);

/** Both sides of one account's fee; asserts they agree and returns the production result. */
function both(input, msg = 'management fee') {
  const prod = managementFee(input);
  const ref = refManagementFeeDepth(input);
  expect(kinds(prod), `${msg}: lines`).toEqual(ref.lines);
  expect(prod.subtotal, `${msg}: subtotal`).toBe(ref.subtotal);
  expect(prod.days, `${msg}: days`).toBe(ref.days);
  expect(prod.day_fraction === '0' ? '0.0000000000' : prod.day_fraction, `${msg}: day fraction`).toBe(ref.day_fraction.toFixed(10));
  return prod;
}
/** Both sides of a family; asserts they agree and returns the production results. */
function bothFamily(inputs, msg = 'family') {
  const prod = familyManagementFees(inputs);
  const ref = refFamilyFees(inputs);
  expect(prod.map(kinds), `${msg}: lines`).toEqual(ref.map((r) => r.lines));
  expect(prod.map((p) => p.subtotal), `${msg}: subtotals`).toEqual(ref.map((r) => r.subtotal));
  expect(prod.map((p) => p.days), `${msg}: days`).toEqual(ref.map((r) => r.days));
  return prod;
}

// =====================================================================================
// Part 1: worked examples
// =====================================================================================

describe('worked examples: proration at the edges (the original reference agrees too)', () => {
  const run = (o = {}, t = {}) => {
    const input = { template: template(t), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: level('2025-03-31', '2025-06-30', CR), ...o };
    const prod = both(input);
    expect(kinds(prod)).toEqual(refManagementFee(input).lines);
    return prod;
  };

  it('an account that starts on the last day of the period is charged one day', () => {
    // 1 crore x 2% = 200,000 a year; 1 day: 200,000 / 365 = 547.945... -> 547.95
    const res = run({ inception_date: '2025-06-30', values: level('2025-06-30', '2025-06-30', CR) });
    expect([res.days, res.subtotal, res.charge_from]).toEqual([1, '547.95', '2025-06-30']);
  });

  it('an account closed on the first day of the period is charged one day', () => {
    const res = run({ closed_date: '2025-04-01' });
    expect([res.days, res.subtotal, res.charge_to]).toEqual([1, '547.95', '2025-04-01']);
  });

  it('an account closed before the period, or starting after it, is charged nothing', () => {
    expect(run({ closed_date: '2025-03-31' })).toMatchObject({ days: 0, lines: [], subtotal: '0.00', notes: ['The account was not open during this period'] });
    expect(run({ inception_date: '2025-07-01' })).toMatchObject({ days: 0, lines: [], subtotal: '0.00' });
  });

  it('started and closed inside the period: both ends count', () => {
    // 10 May to 19 May = 10 days: 200,000 x 10 / 365 = 5,479.452... -> 5,479.45
    const res = run({ inception_date: '2025-05-10', closed_date: '2025-05-19' });
    expect([res.days, res.subtotal]).toEqual([10, '5479.45']);
  });

  it('February of a leap year on both day bases', () => {
    const feb = { period_from: '2024-02-01', period_to: '2024-02-29', values: level('2024-01-31', '2024-02-29', CR) };
    // 29 days. 365: 200,000 x 29 / 365 = 15,890.410... -> 15,890.41.  actual: 200,000 x 29 / 366 = 15,846.994... -> 15,846.99
    expect(run(feb).subtotal).toBe('15890.41');
    expect(run(feb, { day_basis: 'actual' }).subtotal).toBe('15846.99');
  });

  it('an account that starts on 29 February: the leap day is charged', () => {
    const quarter = { period_from: '2024-01-01', period_to: '2024-03-31', inception_date: '2024-02-29', values: level('2024-02-29', '2024-03-31', CR) };
    // 29 Feb + 31 days of March = 32 days. 365: 200,000 x 32 / 365 = 17,534.246... -> 17,534.25.  actual: x 32 / 366 = 17,486.338... -> 17,486.34
    expect([run(quarter).days, run(quarter).subtotal]).toEqual([32, '17534.25']);
    expect(run(quarter, { day_basis: 'actual' }).subtotal).toBe('17486.34');
  });

  it('a period across a year end into a leap year on the actual basis', () => {
    // 1 Dec 2023 - 31 Jan 2024: 31 days / 365 + 31 days / 366 = 0.0849315 + 0.0846995 = 0.1696310; x 200,000 = 33,926.19...
    const res = run({ period_from: '2023-12-01', period_to: '2024-01-31', values: level('2023-11-30', '2024-01-31', CR) }, { day_basis: 'actual' });
    expect([res.days, res.subtotal]).toEqual([62, '33926.19']);
  });
});

describe('worked examples: maximum fee', () => {
  // Quarter 1 Apr - 30 Jun 2025 (91 days), 2% a year on a level 1 crore: 200,000 x 91 / 365 = 49,863.01.
  const run = (t, o = {}) => both({ template: template(t), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: level('2025-03-31', '2025-06-30', CR), ...o });

  it('a fee above the pro-rated maximum is brought down by a line of its own', () => {
    // maximum 150,000 a year x 91 / 365 = 37,397.260... -> 37,397.26; reduction 37,397.26 - 49,863.01 = -12,465.75
    const res = run({ max_annual: '150000' });
    expect(kinds(res)).toEqual([['slab_fee', '49863.01'], ['cap', '-12465.75']]);
    expect(res.subtotal).toBe('37397.26');
    expect(res.lines[1]).toMatchObject({ component: 'management', description: 'Reduction to the maximum fee', days: 91 });
    expect(res.lines[1].detail).toMatchObject({ maximum_for_period: '37397.26', slab_fee: '49863.01' });
  });

  it('a fee under the maximum is left alone; zero or empty means no maximum', () => {
    expect(kinds(run({ max_annual: '250000' }))).toEqual([['slab_fee', '49863.01']]);
    expect(kinds(run({ max_annual: '0' }))).toEqual([['slab_fee', '49863.01']]);
    expect(kinds(run({ max_annual: null }))).toEqual([['slab_fee', '49863.01']]);
  });

  it('the fixed charge is added after the maximum, and the maximum is pro-rated on the days charged', () => {
    // fixed 10,000 a year x 91 / 365 = 2,493.150... -> 2,493.15; total 37,397.26 + 2,493.15 = 39,890.41
    expect(run({ max_annual: '150000', fixed_annual: '10000' }).subtotal).toBe('39890.41');
    // from 17 May: 45 days. fee 200,000 x 45 / 365 = 24,657.53; maximum 150,000 x 45 / 365 = 18,493.150... -> 18,493.15
    const late = run({ max_annual: '150000' }, { inception_date: '2025-05-17', values: level('2025-05-17', '2025-06-30', CR) });
    expect(kinds(late)).toEqual([['slab_fee', '24657.53'], ['cap', '-6164.38']]);
  });

  it('the distributor share falls in the same proportion as the fee', () => {
    // share 30%: 49,863.0137 x 30% = 14,958.90; reduction share = 14,958.90 x 12,465.75 / 49,863.01 = 3,739.72...
    const res = managementFee({ template: template({ max_annual: '150000' }), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: level('2025-03-31', '2025-06-30', CR), account_share_pct: '30' });
    expect(res.lines.map((l) => l.distributor_share)).toEqual(['14958.90', '-3739.72']);
    expect(res.distributor_share).toBe('11219.18'); // = 37,397.26 x 30% = 11,219.178
  });
});

describe('worked examples: fee holiday', () => {
  const quarter = { period_from: '2025-04-01', period_to: '2025-06-30' };
  const may = [{ from: '2025-05-01', to: '2025-05-31' }];
  // 1 crore to 15 May, 2 crore from 16 May
  const stepUp = [...level('2025-03-31', '2025-05-15', CR), ...level('2025-05-16', '2025-06-30', 2 * CR)];

  it('the days of the holiday are not charged', () => {
    // 91 - 31 = 60 days: 200,000 x 60 / 365 = 32,876.712... -> 32,876.71
    const res = both({ template: template(), slabs: [slab(0, null, 2)], ...quarter, values: level('2025-03-31', '2025-06-30', CR), holidays: may });
    expect([res.days, res.subtotal]).toEqual([60, '32876.71']);
    expect(res.lines[0].description).toBe('Management fee on average daily value (fee holiday: 31 days not charged)');
    expect(res.lines[0].detail).toMatchObject({ holiday_days: 31, period_days: 91 });
    expect(res.notes).toEqual(['Fee holiday: 31 of the 91 days are not charged']);
  });

  it('an average of daily values leaves the holiday days out; a period-end value does not move', () => {
    // charged: April (30 days at 1 crore) and June (30 days at 2 crore): average 1.5 crore
    // 1.5 crore x 2% = 300,000 a year x 60 / 365 = 49,315.068... -> 49,315.07
    const average = both({ template: template(), slabs: [slab(0, null, 2)], ...quarter, values: stepUp, holidays: may });
    expect([average.basis, average.subtotal]).toEqual(['15000000.0000', '49315.07']);
    // period end: 2 crore x 2% = 400,000 a year x 60 / 365 = 65,753.424... -> 65,753.42
    const end = both({ template: template({ valuation_basis: 'period_end' }), slabs: [slab(0, null, 2)], ...quarter, values: stepUp, holidays: may });
    expect([end.basis, end.subtotal]).toEqual(['20000000.0000', '65753.42']);
  });

  it('minimum, maximum and fixed charge are pro-rated on the days charged', () => {
    // 10 lakh at 2% = 20,000 a year x 60 / 365 = 3,287.67; minimum 60,000 x 60 / 365 = 9,863.013... -> 9,863.01; top-up 6,575.34
    // fixed 3,650 x 60 / 365 = 600.00
    const res = both({ template: template({ min_annual: '60000', fixed_annual: '3650' }), slabs: [slab(0, null, 2)], ...quarter, values: level('2025-03-31', '2025-06-30', 1000000), holidays: may });
    expect(kinds(res)).toEqual([['slab_fee', '3287.67'], ['minimum', '6575.34'], ['fixed', '600.00']]);
  });

  it('a holiday over the whole period charges nothing, and one outside it changes nothing', () => {
    const all = both({ template: template({ min_annual: '60000', fixed_annual: '3650' }), slabs: [slab(0, null, 2)], ...quarter, values: level('2025-03-31', '2025-06-30', CR), holidays: [{ from: '2025-01-01', to: '2025-12-31' }] });
    expect(all).toMatchObject({ days: 0, lines: [], subtotal: '0.00', notes: ['The whole period is a fee holiday: no management fee is charged'] });
    const none = both({ template: template(), slabs: [slab(0, null, 2)], ...quarter, values: level('2025-03-31', '2025-06-30', CR), holidays: [{ from: '2025-07-01', to: '2025-07-31' }] });
    expect([none.days, none.subtotal, none.notes]).toEqual([91, '49863.01', []]);
  });

  it('across a year end on the actual basis each day charged counts in its own year', () => {
    // 1 Dec 2023 - 31 Jan 2024, holiday 16 Dec - 15 Jan: 15 days of 2023 and 16 days of 2024 are charged.
    // 1 crore x 1% = 100,000 x (15 / 365 + 16 / 366) = 100,000 x (0.0410959 + 0.0437158) = 8,481.17
    const res = both({ template: template({ day_basis: 'actual' }), slabs: [slab(0, null, 1)], period_from: '2023-12-01', period_to: '2024-01-31', values: level('2023-11-30', '2024-01-31', CR), holidays: [{ from: '2023-12-16', to: '2024-01-15' }] });
    expect([res.days, res.subtotal]).toEqual([31, '8481.17']);
  });

  it('several holidays, touching and overlapping the ends of the period', () => {
    expect(chargedSegments('2025-04-01', '2025-06-30', [{ from: '2025-03-20', to: '2025-04-05' }, { from: '2025-05-10', to: '2025-05-10' }, { from: '2025-06-25', to: '2025-07-15' }]))
      .toEqual([{ from: '2025-04-06', to: '2025-05-09' }, { from: '2025-05-11', to: '2025-06-24' }]);
    // 34 + 45 = 79 days: 200,000 x 79 / 365 = 43,287.671... -> 43,287.67
    const res = both({ template: template(), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: level('2025-03-31', '2025-06-30', CR),
      holidays: [{ from: '2025-03-20', to: '2025-04-05' }, { from: '2025-05-10', to: '2025-05-10' }, { from: '2025-06-25', to: '2025-07-15' }] });
    expect([res.days, res.subtotal]).toEqual([79, '43287.67']);
  });
});

describe('worked examples: values left out of the fee basis', () => {
  it('cash and excluded holdings come off the value and off their asset class', () => {
    // value 100 = equity 60 (class 1) + cash class 40 (class 9: cash 30 and a liquid fund 10); 20 of the equity is excluded
    const rows = [{ date: '2025-04-01', value: '100', cash: '30', by_asset_class: { 1: '60', 9: '40' }, excluded: [{ asset_class_id: 1, value: '20' }] }];
    const [day] = basisValues(rows, { excludeCash: true, cashClassId: 9 });
    expect([day.value.toString(), day.excluded_value.toString(), day.by_asset_class[1].toString(), day.by_asset_class[9].toString()]).toEqual(['50', '50', '40', '10']);
    expect(refBasisValues(rows, { excludeCash: true })[0].value.toFixed(0)).toBe('50');
    // without the template option only the excluded holding comes off: 100 - 20 = 80
    expect(basisValues(rows)[0].value.toString()).toBe('80');
    expect(refBasisValues(rows)[0].value.toFixed(0)).toBe('80');
    // nothing to leave out: the row is unchanged
    expect(basisValues([{ date: '2025-04-01', value: '100' }])[0].value.toString()).toBe('100');
  });

  it('an overdrawn cash balance is added back, so the basis is the investments alone', () => {
    // investments 120, cash -20: value 100; leaving cash out gives 120
    expect(basisValues([{ date: '2025-04-01', value: '100', cash: '-20' }], { excludeCash: true })[0].value.toString()).toBe('120');
  });

  it('the fee is charged on what is left, on every valuation basis', () => {
    // 1 crore of which 20 lakh cash and a 30 lakh holding excluded: 50 lakh x 2% x 91 / 365 = 24,931.506... -> 24,931.51
    const raw = daysIn('2025-03-31', '2025-06-30').map((date) => ({ date, value: CR, cash: 2000000, excluded: [{ asset_class_id: 1, value: 3000000 }] }));
    for (const valuation_basis of ['average_daily', 'period_end', 'period_start', 'average_month_end']) {
      const input = { template: template({ valuation_basis }), slabs: [slab(0, null, 2)], period_from: '2025-04-01', period_to: '2025-06-30', values: basisValues(raw, { excludeCash: true }) };
      expect(both(input, valuation_basis).subtotal).toBe('24931.51');
      expect(refManagementFeeDepth({ ...input, values: refBasisValues(raw, { excludeCash: true }) }).subtotal).toBe('24931.51');
    }
  });
});

describe('worked examples: slabs on the family\'s combined basis', () => {
  const quarter = { period_from: '2025-04-01', period_to: '2025-06-30' };
  const member = (value, o = {}, t = {}) => ({ template: template(t), slabs: THREE, ...quarter, values: level('2025-03-31', '2025-06-30', value), ...o });

  it('three accounts of 3, 1 and 2 crore are charged as one holding of 6 crore', () => {
    // 6 crore on 0-1 cr 2%, 1-5 cr 1.5%, above 5 cr 1%: 200,000 + 600,000 + 100,000 = 900,000 a year
    // shares by basis: 450,000, 150,000 and 300,000 a year; x 91 / 365 = 112,191.780..., 37,397.260..., 74,794.520...
    const res = bothFamily([member(3 * CR), member(1 * CR), member(2 * CR)]);
    expect(res.map((r) => r.subtotal)).toEqual(['112191.78', '37397.26', '74794.52']);
    // they add up to the fee on the whole: 900,000 x 91 / 365 = 224,383.561... -> 224,383.56
    expect(res.reduce((a, r) => a + Number(r.subtotal) * 100, 0)).toBeCloseTo(22438356, 4);
    expect(res[0].lines[0].detail.family).toEqual({ basis: '60000000.0000', accounts: 3, share_pct: '50.000000', rounding_adjustment: '0.00' });
    expect(res[0].lines[0].rate_pct).toBe('1.500000'); // 450,000 on 3 crore
    // on its own the 3 crore account would pay 200,000 + 300,000 = 500,000 a year: 124,657.53
    expect(both(member(3 * CR)).subtotal).toBe('124657.53');
  });

  it('the paisa lost in rounding goes on the largest account, the first when they are equal', () => {
    // three accounts of 1 crore, flat: 3 crore falls in the 1.5% slab: 450,000 a year, 150,000 each
    // each 150,000 x 91 / 365 = 37,397.2602... -> 37,397.26, three times 112,191.78; the whole is 112,191.7808 -> 112,191.78: nothing lost
    expect(bothFamily([member(CR, {}, { slab_mode: 'flat' }), member(CR, {}, { slab_mode: 'flat' }), member(CR, {}, { slab_mode: 'flat' })]).map((r) => r.subtotal)).toEqual(['37397.26', '37397.26', '37397.26']);
    // one slab of 1% and three accounts of 1 crore: 100,000 x 91 / 365 = 24,931.5068... -> 24,931.51 each, 74,794.53 together;
    // the whole is 300,000 x 91 / 365 = 74,794.5205... -> 74,794.52, so the first account pays a paisa less
    const one = (o = {}) => ({ template: template(), slabs: [slab(0, null, 1)], ...quarter, values: level('2025-03-31', '2025-06-30', CR), ...o });
    const res = bothFamily([one(), one(), one()]);
    expect(res.map((r) => r.subtotal)).toEqual(['24931.50', '24931.51', '24931.51']);
    expect(res[0].lines[0].detail.family.rounding_adjustment).toBe('-0.01');
  });

  it('an account that joined during the period is charged its share for its own days', () => {
    // A: 3 crore all quarter (91 days). B: 2 crore from 17 May (45 days). Combined basis 5 crore:
    // 200,000 + 4 crore x 1.5% = 800,000 a year. A: 480,000 x 91 / 365 = 119,671.232... -> 119,671.23
    // B: 320,000 x 45 / 365 = 39,452.054... -> 39,452.05
    // unrounded they add up to 159,123.2877 -> 159,123.29, the rounded shares to 159,123.28: the paisa goes on A, the larger
    const res = bothFamily([member(3 * CR), member(2 * CR, { inception_date: '2025-05-17', values: level('2025-05-17', '2025-06-30', 2 * CR) })]);
    expect(res.map((r) => [r.days, r.subtotal])).toEqual([[91, '119671.24'], [45, '39452.05']]);
  });

  it('minimum and maximum are applied to each account after the sharing', () => {
    // 3 crore and 10 lakh: combined 3.1 crore: 200,000 + 2.1 crore x 1.5% = 515,000 a year
    // small account: 515,000 x 10 / 310 = 16,612.903... a year x 91 / 365 = 4,141.846... -> 4,141.85;
    //   minimum 50,000 x 91 / 365 = 12,465.753... -> 12,465.75: top-up 8,323.90
    // large account: 515,000 x 300 / 310 = 498,387.096... x 91 / 365 = 124,255.413... -> 124,255.41;
    //   maximum 400,000 x 91 / 365 = 99,726.027... -> 99,726.03: reduction -24,529.38
    const t = { min_annual: '50000', max_annual: '400000' };
    const res = bothFamily([member(3 * CR, {}, t), member(1000000, {}, t)]);
    expect(res.map(kinds)).toEqual([[['slab_fee', '124255.41'], ['cap', '-24529.38']], [['slab_fee', '4141.85'], ['minimum', '8323.90']]]);
  });

  it('a family of one is charged exactly as without the option', () => {
    const [alone] = bothFamily([member(3 * CR)]);
    expect(alone.subtotal).toBe(managementFee(member(3 * CR)).subtotal);
  });
});

// =====================================================================================
// Part 2: differential tests
// =====================================================================================

const randomSlabs = (r) => {
  const edges = [0];
  const n = r.int(1, 4);
  for (let i = 1; i < n; i += 1) edges.push(edges[i - 1] + r.int(1, 40) * 2500000);
  return edges.map((from, i) => slab(from, i === n - 1 ? (r.chance(0.85) ? null : from + r.int(1, 40) * 2500000) : edges[i + 1], r.decimal(0, 3, 2)));
};
const randomValues = (r, from, to) => {
  let value = Number(r.decimal(100000, 80000000, 2));
  return daysIn(shiftDate(from, -1), to).map((date) => {
    if (r.chance(0.08)) value = Math.max(0, value + Number(r.decimal(-5000000, 20000000, 2)));
    value = Math.round(value * (1 + (r.next() - 0.5) / 50) * 100) / 100;
    return { date, value: value.toFixed(2) };
  });
};
const randomHolidays = (r, from, to) => {
  const out = [];
  for (let i = r.int(0, 3); i > 0; i -= 1) {
    const start = shiftDate(from, r.int(-10, 100));
    out.push({ from: start, to: shiftDate(start, r.int(0, 45)) });
  }
  return out.filter((h) => h.from <= shiftDate(to, 20));
};
const randomTemplate = (r) => template({
  valuation_basis: r.pick(['average_daily', 'period_end', 'period_start', 'average_month_end']), charge_at: r.chance(0.15) ? 'begin' : 'end',
  slab_mode: r.pick(['stepped', 'flat']), day_basis: r.pick(['365', 'actual']), min_annual: r.chance(0.4) ? r.decimal(0, 200000, 2) : '0',
  max_annual: r.chance(0.5) ? r.decimal(200000, 900000, 2) : (r.chance(0.3) ? '0' : null), fixed_annual: r.chance(0.3) ? r.decimal(0, 50000, 2) : '0',
});

describe('differential: fee holidays, maximum, minimum and fixed charge on one account', () => {
  it(`${N} scenarios agree line by line`, () => {
    let withHoliday = 0;
    let capped = 0;
    scenarios(N, (r, seed) => {
      const from = r.date('2023-01-01', '2028-12-31');
      const to = shiftDate(from, r.int(0, 200));
      const inception = r.chance(0.3) ? shiftDate(from, r.int(-20, 60)) : null;
      const closed = r.chance(0.2) ? shiftDate(to, -r.int(0, 60)) : null;
      const holidays = randomHolidays(r, from, to);
      const res = both({ template: randomTemplate(r), slabs: randomSlabs(r), period_from: from, period_to: to, inception_date: inception, closed_date: closed, values: randomValues(r, from, to), holidays }, `seed ${seed}`);
      if (res.lines.some((l) => l.detail.holiday_days)) withHoliday += 1;
      if (res.lines.some((l) => l.detail.kind === 'cap')) capped += 1;
    });
    expect(withHoliday, 'scenarios with a holiday inside the period').toBeGreaterThan(60);
    expect(capped, 'scenarios where the maximum bites').toBeGreaterThan(20);
  });
});

describe('differential: values left out of the basis', () => {
  it(`${N} scenarios: the adjusted values and the fee on them agree`, () => {
    scenarios(N, (r, seed) => {
      const from = r.date('2023-01-01', '2028-12-31');
      const to = shiftDate(from, r.int(0, 120));
      const excludeCash = r.chance(0.6);
      const raw = randomValues(r, from, to).map((v) => ({
        ...v, cash: r.decimal(-200000, 2000000, 2), excluded: Array.from({ length: r.int(0, 2) }, () => ({ asset_class_id: 1, value: r.decimal(0, 900000, 2) })),
      }));
      const prodRows = basisValues(raw, { excludeCash });
      const refRows = refBasisValues(raw, { excludeCash });
      prodRows.forEach((row, i) => expect(within(row.value, refRows[i].value, '0'), `day ${row.date}, seed ${seed}`).toBe(true));
      const t = randomTemplate(r);
      const slabs = randomSlabs(r);
      const prod = managementFee({ template: t, slabs, period_from: from, period_to: to, values: prodRows });
      const ref = refManagementFeeDepth({ template: t, slabs, period_from: from, period_to: to, values: refRows.map((x) => ({ date: x.date, value: x.value })) });
      expect(kinds(prod), `seed ${seed}`).toEqual(ref.lines);
    });
  });
});

describe('differential: slabs on the family\'s combined basis', () => {
  it(`${N} families of one to five accounts agree, and the shares add up to the rounded whole`, () => {
    let adjusted = 0;
    scenarios(N, (r, seed) => {
      const from = r.date('2023-01-01', '2028-12-31');
      const to = shiftDate(from, r.int(0, 200));
      const t = randomTemplate(r);
      const slabs = randomSlabs(r);
      const inputs = Array.from({ length: r.int(1, 5) }, () => ({
        template: t, slabs, period_from: from, period_to: to, inception_date: r.chance(0.3) ? shiftDate(from, r.int(-20, 60)) : null,
        closed_date: r.chance(0.15) ? shiftDate(to, -r.int(0, 60)) : null, values: randomValues(r, from, to), holidays: r.chance(0.2) ? randomHolidays(r, from, to) : [],
      }));
      const res = bothFamily(inputs, `seed ${seed}`);
      if (res.some((x) => x.lines.some((l) => l.detail.family && l.detail.family.rounding_adjustment !== '0.00'))) adjusted += 1;
      // every slab line stays within a few paise of the unrounded share (the adjustment is never more than n half-paise)
      for (const x of res) for (const l of x.lines.filter((y) => y.detail.family)) expect(Math.abs(Number(l.detail.family.rounding_adjustment)), `adjustment, seed ${seed}`).toBeLessThanOrEqual(0.03);
    });
    expect(adjusted, 'families where a paisa had to be placed').toBeGreaterThan(20);
  });
});
