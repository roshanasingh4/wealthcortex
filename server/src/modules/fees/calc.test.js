import { describe, expect, it } from 'vitest';
import { eachDay } from '../../lib/dates.js';
import {
  amountInWords, applySlabs, dayFraction, distributorShare, entryLoad, exitLoad, financialYear, invoiceTotals, isChargeDate, performancePeriodStart,
  managementFee, numberInWords, performanceFee, taxOn, unitValueSeries, valuationBasis,
} from './calc.js';

const CR = 10000000;
const flatValues = (from, to, value, extra = {}) => eachDay(from, to).map((date) => ({ date, value, ...extra }));
const template = (o = {}) => ({
  valuation_basis: 'average_daily', rate_level: 'portfolio', charge_at: 'end', slab_mode: 'stepped', min_annual: '0', fixed_annual: '0', day_basis: '365', ...o,
});
const slab = (from_value, to_value, rate_pct, o = {}) => ({ asset_class_id: null, from_value, to_value, rate_pct, distributor_share_pct: null, ...o });
const THREE = [slab(0, 1 * CR, 2), slab(1 * CR, 5 * CR, 1.5), slab(5 * CR, null, 1)];

describe('day fraction', () => {
  it('uses 365 days whatever the year when the basis is 365', () => {
    expect(dayFraction('2024-01-01', '2024-03-31', '365').toFixed(10)).toBe((91 / 365).toFixed(10)); // Jan 31 + Feb 29 + Mar 31 = 91
    expect(dayFraction('2025-04-01', '2025-06-30', '365').toFixed(10)).toBe((91 / 365).toFixed(10)); // 30 + 31 + 30
  });
  it('is leap-year aware on the actual basis', () => {
    expect(dayFraction('2024-01-01', '2024-03-31', 'actual').toFixed(10)).toBe((91 / 366).toFixed(10));
    expect(dayFraction('2024-01-01', '2024-12-31', 'actual').toString()).toBe('1');
    expect(dayFraction('2025-01-01', '2025-12-31', 'actual').toString()).toBe('1');
    // 1 Dec 2023 to 31 Jan 2024: 31 days in a 365-day year + 31 days in a 366-day year
    expect(dayFraction('2023-12-01', '2024-01-31', 'actual').toFixed(10)).toBe((31 / 365 + 31 / 366).toFixed(10));
  });
  it('is zero for an empty range', () => expect(dayFraction('2024-02-02', '2024-02-01').toString()).toBe('0'));
});

describe('slabs', () => {
  it('stepped: each tranche at its own rate', () => {
    // 7 crore: 1 cr x 2% = 2,00,000; 4 cr x 1.5% = 6,00,000; 2 cr x 1% = 2,00,000; total 10,00,000
    const { amount, tranches } = applySlabs(7 * CR, THREE, 'stepped');
    expect(amount.toString()).toBe('1000000');
    expect(tranches.map((t) => [t.portion.toString(), t.amount.toString()])).toEqual([['10000000', '200000'], ['40000000', '600000'], ['20000000', '200000']]);
  });
  it('stepped: a value inside the second slab stops there', () => {
    // 3 crore: 1 cr x 2% + 2 cr x 1.5% = 2,00,000 + 3,00,000
    expect(applySlabs(3 * CR, THREE, 'stepped').amount.toString()).toBe('500000');
  });
  it('flat: the whole value at the rate of the slab it falls in', () => {
    expect(applySlabs(7 * CR, THREE, 'flat').amount.toString()).toBe('700000'); // 7 cr x 1%
    expect(applySlabs(3 * CR, THREE, 'flat').amount.toString()).toBe('450000'); // 3 cr x 1.5%
    expect(applySlabs(0.5 * CR, THREE, 'flat').amount.toString()).toBe('100000'); // 50 lakh x 2%
  });
  it('flat: a value exactly on a boundary belongs to the higher slab', () => {
    expect(applySlabs(1 * CR, THREE, 'flat').amount.toString()).toBe('150000'); // 1 cr x 1.5%
  });
  it('charges nothing on zero, a negative value, or above the last closed slab', () => {
    expect(applySlabs(0, THREE).amount.toString()).toBe('0');
    expect(applySlabs(-5, THREE).amount.toString()).toBe('0');
    expect(applySlabs(300, [slab(0, 100, 1)], 'flat').amount.toString()).toBe('0');
    expect(applySlabs(300, [slab(0, 100, 1)], 'stepped').amount.toString()).toBe('1'); // only the first 100 x 1%
  });
});

describe('valuation basis', () => {
  const values = [
    { date: '2024-03-31', value: '90' },
    { date: '2024-04-01', value: '100' }, { date: '2024-04-02', value: '100' }, { date: '2024-04-03', value: '200' }, { date: '2024-04-04', value: '200' },
  ];
  it('average daily is the mean of the days charged', () => {
    expect(valuationBasis(values, 'average_daily', '2024-04-01', '2024-04-04').basis.toString()).toBe('150'); // (100+100+200+200)/4
  });
  it('period end and period start', () => {
    expect(valuationBasis(values, 'period_end', '2024-04-01', '2024-04-04').basis.toString()).toBe('200');
    expect(valuationBasis(values, 'period_start', '2024-04-01', '2024-04-04').basis.toString()).toBe('90'); // close of 31 Mar
    // an account that starts on 2 Apr has nothing the day before: its first day is the opening value
    expect(valuationBasis(values.slice(2), 'period_start', '2024-04-02', '2024-04-04').basis.toString()).toBe('100');
  });
  it('average month end uses each month end in the period, and the last day if it is not one', () => {
    const q = [...flatValues('2024-04-01', '2024-04-30', '100'), ...flatValues('2024-05-01', '2024-05-31', '130'), ...flatValues('2024-06-01', '2024-06-30', '160')];
    expect(valuationBasis(q, 'average_month_end', '2024-04-01', '2024-06-30').basis.toString()).toBe('130'); // (100+130+160)/3
    expect(valuationBasis(q, 'average_month_end', '2024-04-01', '2024-06-15').basis.toString()).toBe('130'); // 30 Apr 100, 31 May 130, 15 Jun 160
  });
});

describe('management fee', () => {
  it('flat rate for a quarter: 1% on 5 crore for 91 days', () => {
    // 5,00,00,000 x 1% = 5,00,000 a year; x 91 / 365 = 1,24,657.534... -> 1,24,657.53
    const res = managementFee({ template: template(), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', values: flatValues('2025-04-01', '2025-06-30', 5 * CR) });
    expect(res.days).toBe(91);
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toMatchObject({ component: 'management', basis_amount: '50000000.0000', rate_pct: '1.000000', days: 91, amount: '124657.53' });
    expect(res.subtotal).toBe('124657.53');
    // GST 18% of 1,24,657.53 = 22,438.3554 -> 22,438.36; total 1,47,095.89
    expect(invoiceTotals(res.lines, 18)).toMatchObject({ subtotal: '124657.53', tax: '22438.36', total: '147095.89' });
  });

  it('stepped against flat slabs on 7 crore for 90 days', () => {
    const input = { slabs: THREE, period_from: '2025-01-01', period_to: '2025-03-31', values: flatValues('2025-01-01', '2025-03-31', 7 * CR) };
    // stepped: 10,00,000 a year x 90 / 365 = 2,46,575.342... -> 2,46,575.34; effective rate 10,00,000 / 7 cr = 1.428571%
    const stepped = managementFee({ ...input, template: template() });
    expect(stepped.lines[0]).toMatchObject({ amount: '246575.34', rate_pct: '1.428571', days: 90 });
    expect(stepped.lines[0].detail.tranches.map((t) => t.fee)).toEqual(['49315.0685', '147945.2055', '49315.0685']);
    // flat: 7 cr x 1% = 7,00,000 a year x 90 / 365 = 1,72,602.739... -> 1,72,602.74
    const flat = managementFee({ ...input, template: template({ slab_mode: 'flat' }) });
    expect(flat.lines[0]).toMatchObject({ amount: '172602.74', rate_pct: '1.000000' });
  });

  it('is leap-year aware on the actual day basis', () => {
    const input = { slabs: [slab(0, null, 1)], period_from: '2024-01-01', period_to: '2024-03-31', values: flatValues('2024-01-01', '2024-03-31', 3660000) };
    // 36,60,000 x 1% = 36,600 a year. actual: x 91 / 366 = 9,100.00. 365: x 91 / 365 = 9,124.931... -> 9,124.93
    expect(managementFee({ ...input, template: template({ day_basis: 'actual' }) }).subtotal).toBe('9100.00');
    expect(managementFee({ ...input, template: template() }).subtotal).toBe('9124.93');
  });

  it('charges an account that joined mid-period from its inception', () => {
    // 17 May to 30 Jun = 15 + 30 = 45 days. 10,00,000 x 1% = 10,000 x 45 / 365 = 1,232.876... -> 1,232.88
    const res = managementFee({
      template: template(), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', inception_date: '2025-05-17',
      values: [...flatValues('2025-04-01', '2025-05-16', 0), ...flatValues('2025-05-17', '2025-06-30', 1000000)],
    });
    expect(res).toMatchObject({ charge_from: '2025-05-17', charge_to: '2025-06-30', days: 45, basis: '1000000.0000', subtotal: '1232.88' });
  });

  it('charges an account that closed mid-period up to its closure', () => {
    // 1 Apr to 30 Apr = 30 days. 10,000 x 30 / 365 = 821.917... -> 821.92
    const res = managementFee({
      template: template(), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', closed_date: '2025-04-30',
      values: [...flatValues('2025-04-01', '2025-04-30', 1000000), ...flatValues('2025-05-01', '2025-06-30', 0)],
    });
    expect(res).toMatchObject({ charge_to: '2025-04-30', days: 30, subtotal: '821.92' });
    const neverOpen = managementFee({ template: template(), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', inception_date: '2025-07-01', values: [] });
    expect(neverOpen).toMatchObject({ days: 0, lines: [], subtotal: '0.00' });
  });

  it('applies per-asset-class rates, with the unassigned slab as the default', () => {
    // 73 days = one fifth of a year.
    // Equity (id 1) 6,00,000 x 2% = 12,000 x 0.2 = 2,400.00
    // Fixed income (id 2) 3,00,000 x 0.5% = 1,500 x 0.2 = 300.00
    // Cash (id 7), no own slab, default 1%: 1,00,000 x 1% = 1,000 x 0.2 = 200.00
    const res = managementFee({
      template: template({ rate_level: 'asset_class' }),
      slabs: [slab(0, null, 2, { asset_class_id: 1 }), slab(0, null, 0.5, { asset_class_id: 2 }), slab(0, null, 1)],
      period_from: '2025-04-01', period_to: '2025-06-12', asset_classes: { 1: 'Equity', 2: 'Fixed income', 7: 'Cash and equivalents' },
      values: flatValues('2025-04-01', '2025-06-12', 1000000, { by_asset_class: { 1: 600000, 2: 300000, 7: 100000 } }),
    });
    expect(res.days).toBe(73);
    expect(res.lines.map((l) => [l.description, l.basis_amount, l.rate_pct, l.amount])).toEqual([
      ['Management fee on average daily value: Equity', '600000.0000', '2.000000', '2400.00'],
      ['Management fee on average daily value: Fixed income', '300000.0000', '0.500000', '300.00'],
      ['Management fee on average daily value: Cash and equivalents', '100000.0000', '1.000000', '200.00'],
    ]);
    expect(res).toMatchObject({ subtotal: '2900.00', basis: '1000000.0000' });
  });

  it('tops up to the pro-rated minimum and adds the pro-rated fixed charge', () => {
    // 73 days = 0.2 year. Slab fee 20,00,000 x 1% x 0.2 = 4,000. Minimum 50,000 x 0.2 = 10,000 -> top-up 6,000.
    // Fixed 3,650 x 0.2 = 730. Subtotal 4,000 + 6,000 + 730 = 10,730.
    const res = managementFee({
      template: template({ min_annual: '50000', fixed_annual: '3650' }), slabs: [slab(0, null, 1)],
      period_from: '2025-04-01', period_to: '2025-06-12', values: flatValues('2025-04-01', '2025-06-12', 2000000),
    });
    expect(res.lines.map((l) => [l.detail.kind, l.amount])).toEqual([['slab_fee', '4000.00'], ['minimum', '6000.00'], ['fixed', '730.00']]);
    expect(res.subtotal).toBe('10730.00');
    // No top-up once the slab fee reaches the minimum: 60,00,000 x 1% x 0.2 = 12,000 > 10,000
    const above = managementFee({ template: template({ min_annual: '50000' }), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-12', values: flatValues('2025-04-01', '2025-06-12', 6000000) });
    expect(above.lines.map((l) => l.detail.kind)).toEqual(['slab_fee']);
  });

  it('charges the minimum even when the account holds nothing', () => {
    const res = managementFee({ template: template({ min_annual: '36500' }), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-04-10', values: flatValues('2025-04-01', '2025-04-10', 0) });
    expect(res.lines.map((l) => [l.detail.kind, l.amount])).toEqual([['minimum', '1000.00']]); // 36,500 x 10 / 365
  });

  it('advance billing uses the opening value whatever the valuation basis', () => {
    // Opening value (31 Mar) 8,00,000; the period itself averages 10,00,000. 8,00,000 x 1% x 91 / 365 = 1,994.520... -> 1,994.52
    const values = [{ date: '2025-03-31', value: 800000 }, ...flatValues('2025-04-01', '2025-06-30', 1000000)];
    const advance = managementFee({ template: template({ charge_at: 'begin' }), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', values });
    expect(advance.lines[0]).toMatchObject({ basis_amount: '800000.0000', amount: '1994.52' });
    expect(advance.lines[0].detail.valuation_basis).toBe('period_start');
    const arrears = managementFee({ template: template(), slabs: [slab(0, null, 1)], period_from: '2025-04-01', period_to: '2025-06-30', values });
    expect(arrears.lines[0].amount).toBe('2493.15'); // 10,000 x 91 / 365 = 2,493.150...
  });

  it('works out the distributor share tranche by tranche', () => {
    // 3 crore for a full year (365 days), stepped: 1 cr x 2% = 2,00,000 (slab share 40% = 80,000);
    // 2 cr x 1.5% = 3,00,000 (no slab share, account share 25% = 75,000). Share 1,55,000.
    const res = managementFee({
      template: template(), slabs: [slab(0, 1 * CR, 2, { distributor_share_pct: 40 }), slab(1 * CR, null, 1.5)],
      period_from: '2025-04-01', period_to: '2026-03-31', values: flatValues('2025-04-01', '2026-03-31', 3 * CR), account_share_pct: '25', distributor_default_pct: '10',
    });
    expect(res.subtotal).toBe('500000.00');
    expect(res.distributor_share).toBe('155000.00');
  });
});

describe('distributor share and tax', () => {
  it('takes the slab share, else the account share, else the distributor default', () => {
    expect(distributorShare('1000', '40', '25', '10').toFixed(2)).toBe('400.00');
    expect(distributorShare('1000', null, '25', '10').toFixed(2)).toBe('250.00');
    expect(distributorShare('1000', null, null, '10').toFixed(2)).toBe('100.00');
    expect(distributorShare('1000', null, null, null).toFixed(2)).toBe('0.00');
    expect(distributorShare('1000', 0, '25', '10').toFixed(2)).toBe('0.00'); // an explicit zero on the slab wins
  });
  it('rounds tax half up to paise', () => {
    expect(taxOn('1000.25', 18).toFixed(2)).toBe('180.05'); // 180.045 -> 180.05
    expect(taxOn('100', 0).toFixed(2)).toBe('0.00');
  });
});

describe('time-weighted unit value', () => {
  it('ignores deposits and withdrawals and follows investment return', () => {
    const series = unitValueSeries([
      { date: '2024-04-01', value: 1000, flow: 1000 },   // first deposit: 1000 / (0 + 1000) - 1 = 0        -> 100
      { date: '2024-04-02', value: 1100, flow: 0 },      // 1100 / 1000 - 1 = +10%                         -> 110
      { date: '2024-04-03', value: 2200, flow: 1100 },   // 2200 / (1100 + 1100) - 1 = 0                   -> 110
      { date: '2024-04-04', value: 2310, flow: 0 },      // 2310 / 2200 - 1 = +5%                          -> 115.5
      { date: '2024-04-05', value: 1155, flow: -1155 },  // (1155 + 1155) / 2310 - 1 = 0 (out at day end)  -> 115.5
      { date: '2024-04-06', value: 1039.5, flow: 0 },    // 1039.5 / 1155 - 1 = -10%                       -> 103.95
    ]);
    expect(series.map((s) => s.unit_value.toFixed(4))).toEqual(['100.0000', '110.0000', '110.0000', '115.5000', '115.5000', '103.9500']);
  });
  it('adds expenses back for a before-expenses return', () => {
    const rows = [{ date: '2024-04-01', value: 1000, flow: 1000, expenses: 0 }, { date: '2024-04-02', value: 990, flow: 0, expenses: 10 }];
    expect(unitValueSeries(rows)[1].unit_value.toFixed(4)).toBe('99.0000');
    expect(unitValueSeries(rows, { beforeExpenses: true })[1].unit_value.toFixed(4)).toBe('100.0000');
  });
  it('a full withdrawal does not divide by zero', () => {
    const series = unitValueSeries([{ date: 'a', value: 1000, flow: 1000 }, { date: 'b', value: 0, flow: -1050 }, { date: 'c', value: 0, flow: 0 }]);
    expect(series.map((s) => s.unit_value.toFixed(2))).toEqual(['100.00', '105.00', '105.00']);
  });
});

describe('performance fee', () => {
  const terms = (o = {}) => ({
    hurdle_rate_pct: '0', hurdle_type: 'none', high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'annual', catch_up: false,
    before_expenses: false, first_charge_after_months: 0, partial_withdrawal: 'crystallize_proportionally', ...o,
  });
  const TWENTY = [slab(0, null, 20)];
  // Opening unit value 100, closing 110, closing value 11,00,000 -> 10,000 units.
  const base = (o = {}) => ({
    terms: terms(), slabs: TWENTY, slab_mode: 'stepped', day_basis: '365', tax_rate_pct: 18, period_from: '2025-04-01', period_to: '2025-06-12',
    opening_unit_value: 100, closing_unit_value: 110, closing_value: 1100000, hwm: { value_per_unit: 100, fees_charged: 0 }, ...o,
  });

  it('charges the rate on the gain above the high-water mark', () => {
    // 20% x (110 - 100) x 10,000 units = 20,000
    const res = performanceFee(base());
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toMatchObject({ component: 'performance', amount: '20000.00', basis_amount: '100000.0000', rate_pct: '20.000000' });
    expect(res.detail).toMatchObject({ units: '10000.000000', hwm_base: '1000000.0000', threshold_value: '1000000.0000', excess_value: '100000.0000', excess_return_pct: '10.000000' });
    // After the fee and 18% GST (23,600) leave, the unit value is 110 x (11,00,000 - 23,600) / 11,00,000 = 107.64
    expect(res.hwm_after).toMatchObject({ value_per_unit: '107.6400000000', moved: true });
  });

  it('pro-rates a fixed hurdle for the period: 8% a year over 73 days is 1.6%', () => {
    // hurdle unit value 100 x 1.016 = 101.6 > mark 100. Fee 20% x (110 - 101.6) x 10,000 = 16,800
    const res = performanceFee(base({ terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8' }) }));
    expect(res.subtotal).toBe('16800.00');
    expect(res.detail).toMatchObject({ hurdle_per_unit: '101.6000000000', hurdle_base: '1016000.0000', threshold_per_unit: '101.6000000000' });
  });

  it('uses the higher of the high-water mark and the hurdle', () => {
    // mark 105 > hurdle 101.6: 20% x (110 - 105) x 10,000 = 10,000
    const res = performanceFee(base({ terms: terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8' }), hwm: { value_per_unit: 105 } }));
    expect(res.subtotal).toBe('10000.00');
  });

  it('uses the benchmark return as the hurdle', () => {
    // benchmark +4%: hurdle 104. Fee 20% x 6 x 10,000 = 12,000
    const res = performanceFee(base({ terms: terms({ hurdle_type: 'benchmark' }), benchmark_return: '0.04' }));
    expect(res.subtotal).toBe('12000.00');
    expect(res.detail.benchmark_return_pct).toBe('4.000000');
    const missing = performanceFee(base({ terms: terms({ hurdle_type: 'benchmark' }), benchmark_return: null }));
    expect(missing.subtotal).toBe('20000.00');
    expect(missing.notes.join(' ')).toMatch(/benchmark has no values/);
  });

  it('charges nothing below the high-water mark and leaves the mark where it is', () => {
    const res = performanceFee(base({ hwm: { value_per_unit: 120 } }));
    expect(res.lines).toEqual([]);
    expect(res.subtotal).toBe('0.00');
    expect(res.hwm_after).toMatchObject({ value_per_unit: '120.0000000000', moved: false });
    expect(res.notes[0]).toMatch(/not above the threshold/);
  });

  it('after a drawdown charges only the gain above the old mark', () => {
    // mark 107.64, the period opened at 95 and closed at 112 on 10,000 units: 20% x (112 - 107.64) x 10,000 = 8,720
    const res = performanceFee(base({ opening_unit_value: 95, closing_unit_value: 112, closing_value: 1120000, hwm: { value_per_unit: '107.64' } }));
    expect(res.subtotal).toBe('8720.00');
  });

  it('steps performance slabs over the excess return', () => {
    // excess return 10%: first 5 points at 10% = 0.5, next 5 points at 20% = 1.0 -> 1.5% of the base 100 = 1.5 a unit x 10,000 = 15,000
    const res = performanceFee(base({ slabs: [slab(0, 5, 10), slab(5, null, 20)] }));
    expect(res.subtotal).toBe('15000.00');
    expect(res.detail.tranches.map((t) => t.fee)).toEqual(['5000.0000', '10000.0000']);
    // flat: the whole 10% at the 20% slab = 20,000
    expect(performanceFee(base({ slabs: [slab(0, 5, 10), slab(5, null, 20)], slab_mode: 'flat' })).subtotal).toBe('20000.00');
  });

  it('waits for the first charge date', () => {
    const res = performanceFee(base({ terms: terms({ first_charge_after_months: 12 }), inception_date: '2025-01-15' }));
    expect(res.lines).toEqual([]);
    expect(res.hwm_after).toBeNull();
    expect(res.notes[0]).toMatch(/2026-01-15/);
    // a period ending the day before the first anniversary is charged
    const due = performanceFee(base({ terms: terms({ first_charge_after_months: 12 }), inception_date: '2024-06-13' }));
    expect(due.subtotal).toBe('20000.00');
  });

  it('crystallizes on a partial withdrawal in proportion to the units withdrawn', () => {
    // On the withdrawal day the unit value is 108 and 2,16,000 leaves = 2,000 units: 20% x (108 - 100) x 2,000 = 3,200.
    // Period end: 8,000 units left at 110 (value 8,80,000): 20% x 10 x 8,000 = 16,000. Total 19,200.
    const input = base({ closing_value: 880000, withdrawals: [{ date: '2025-05-10', amount: 216000, unit_value: 108 }] });
    const res = performanceFee(input);
    expect(res.lines.map((l) => [l.detail.kind, l.amount])).toEqual([['crystallized', '3200.00'], ['performance', '16000.00']]);
    expect(res.lines[0].detail).toMatchObject({ units_withdrawn: '2000.000000', withdrawn: '216000.0000' });
    expect(res.subtotal).toBe('19200.00');
    // switched off: only the period-end fee on what is left
    expect(performanceFee({ ...input, terms: terms({ partial_withdrawal: 'none' }) }).subtotal).toBe('16000.00');
    // a withdrawal while under the mark crystallizes nothing
    expect(performanceFee(base({ closing_value: 880000, withdrawals: [{ date: '2025-05-10', amount: 196000, unit_value: 98 }] })).subtotal).toBe('16000.00');
  });

  it('with a mark that never resets, charges the cumulative fee less what was already charged', () => {
    // mark stays 100; 20,000 already charged on 10,000 units = 2 a unit. Now 115: (20% x 15 - 2) x 10,000 = 10,000
    const mark = { value_per_unit: 100, fees_charged: 20000, fees_charged_per_unit: 2 };
    const res = performanceFee(base({ terms: terms({ hwm_reset: 'never' }), closing_unit_value: 115, closing_value: 1150000, hwm: mark }));
    expect(res.subtotal).toBe('10000.00');
    expect(res.hwm_after).toMatchObject({ value_per_unit: '100.0000000000', fees_charged: '30000.0000', fees_charged_per_unit: '3.0000000000', moved: false });
    // and nothing while the cumulative fee is below what was charged
    const flat = performanceFee(base({ terms: terms({ hwm_reset: 'never' }), closing_unit_value: 108, closing_value: 1080000, hwm: mark }));
    expect(flat.subtotal).toBe('0.00');
    expect(flat.hwm_after).toMatchObject({ fees_charged: '20000.0000', fees_charged_per_unit: '2.0000000000' });
  });

  it('with a mark that never resets, what was charged follows the units: a deposit is not charged again, a withdrawal takes its share', () => {
    const mark = { value_per_unit: 100, fees_charged: 20000, fees_charged_per_unit: 2 };
    const never = (o) => performanceFee(base({ terms: terms({ hwm_reset: 'never' }), hwm: mark, opening_unit_value: 110, ...o }));
    // charged at 110 (2 a unit); a deposit then doubled the units to 20,000 and nothing was gained: no fee
    expect(never({ closing_unit_value: 110, closing_value: 2200000 }).subtotal).toBe('0.00');
    // half the units withdrawn instead (5,000 left), then 110 -> 115: (3 - 2) x 5,000 = 5,000
    expect(never({ closing_unit_value: 115, closing_value: 575000 }).subtotal).toBe('5000.00');
    // 220,000 withdrawn at 110 (2,000 units) crystallizes nothing: those units were charged up to 110 already
    const res = never({ closing_unit_value: 115, closing_value: 920000, withdrawals: [{ date: '2025-05-10', amount: 220000, unit_value: 110 }] });
    expect(res.lines.map((l) => [l.detail.kind, l.amount])).toEqual([['performance', '8000.00']]);
  });

  it('gives no fee and no broken figures when the other fees of the invoice take up the whole closing value', () => {
    const res = performanceFee(base({ pending_deduction: 1100000 }));
    expect(res).toMatchObject({ lines: [], subtotal: '0.00' });
    expect(res.detail).toMatchObject({ units: '0.000000', excess_value: '0.0000', value_charged_on: '0.0000' });
    expect(JSON.stringify(res)).not.toContain('NaN');
  });

  it('catch-up charges the whole gain once the hurdle is passed', () => {
    const t = terms({ hurdle_type: 'fixed', hurdle_rate_pct: '8', catch_up: true });
    expect(performanceFee(base({ terms: t })).subtotal).toBe('20000.00'); // 20% x (110 - 100) x 10,000
    // 101 is below the hurdle of 101.6: nothing
    expect(performanceFee(base({ terms: t, closing_unit_value: 101, closing_value: 1010000 })).subtotal).toBe('0.00');
  });

  it('takes management fees charged at the same period end off the value first, unless before expenses', () => {
    // 11,000 pending: value 10,89,000, unit value 108.9, still 10,000 units: 20% x 8.9 x 10,000 = 17,800
    const net = performanceFee(base({ pending_deduction: 11000 }));
    expect(net.subtotal).toBe('17800.00');
    expect(net.detail).toMatchObject({ value_charged_on: '1089000.0000', closing_unit_value: '108.9000000000' });
    const gross = performanceFee(base({ pending_deduction: 11000, terms: terms({ before_expenses: true }) }));
    expect(gross.subtotal).toBe('20000.00');
    expect(gross.hwm_after.value_per_unit).toBe('110.0000000000'); // a gross unit value is not reduced by the fee
  });

  it('without a high-water mark the base is the opening unit value', () => {
    // opened at 104: 20% x (110 - 104) x 10,000 = 12,000
    const res = performanceFee(base({ terms: terms({ high_water_mark: false }), opening_unit_value: 104, hwm: null }));
    expect(res.subtotal).toBe('12000.00');
    expect(res.hwm_after).toBeNull();
  });

  it('gives the distributor the share of the performance slab', () => {
    const res = performanceFee(base({ slabs: [slab(0, null, 20, { distributor_share_pct: 30 })] }));
    expect(res.distributor_share).toBe('6000.00');
  });
});

describe('loads', () => {
  const EXIT = [slab(0, 365, 2), slab(365, 730, 1), slab(730, null, 0)];
  const contributions = [{ date: '2024-04-01', amount: 100000 }, { date: '2024-10-01', amount: 50000 }];

  it('exit load by holding period, oldest money first', () => {
    // Withdraw 1,20,000 on 1 May 2025.
    // 1,00,000 from 1 Apr 2024: 395 days -> 1% = 1,000. 20,000 from 1 Oct 2024: 212 days -> 2% = 400. Load 1,400.
    const res = exitLoad({ contributions, withdrawals: [{ date: '2025-05-01', amount: 120000 }], slabs: EXIT, period_from: '2025-04-01', period_to: '2025-06-30' });
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toMatchObject({ component: 'exit_load', amount: '1400.00', basis_amount: '120000.0000' });
    expect(res.lines[0].detail.parts.map((p) => [p.days_held, p.amount, p.load])).toEqual([[395, '100000.0000', '1000.0000'], [212, '20000.0000', '400.0000']]);
  });

  it('earlier withdrawals use up the oldest contributions without being charged again', () => {
    // 30,000 withdrawn on 1 Dec 2024 (before the period) came out of the April money.
    // 1 May 2025: 70,000 left from April (395 days, 1% = 700) + 50,000 from October (212 days, 2% = 1,000) = 1,700
    const res = exitLoad({
      contributions, withdrawals: [{ date: '2024-12-01', amount: 30000 }, { date: '2025-05-01', amount: 120000 }], slabs: EXIT, period_from: '2025-04-01', period_to: '2025-06-30',
    });
    expect(res.lines.map((l) => l.amount)).toEqual(['1700.00']);
  });

  it('money beyond the contributions counts as held since the first contribution', () => {
    // 1,60,000 out on 1 May 2025: 1,000 + 50,000 x 2% = 1,000 + 10,000 beyond contributions at 395 days 1% = 100 -> 2,100
    const res = exitLoad({ contributions, withdrawals: [{ date: '2025-05-01', amount: 160000 }], slabs: EXIT, period_from: '2025-04-01', period_to: '2025-06-30' });
    expect(res.subtotal).toBe('2100.00');
  });

  it('no exit load after the last slab', () => {
    const res = exitLoad({ contributions, withdrawals: [{ date: '2026-10-05', amount: 150000 }], slabs: EXIT, period_from: '2026-10-01', period_to: '2026-12-31' });
    expect(res.lines).toEqual([]);
  });

  it('entry load on each deposit in the period by the size of the deposit', () => {
    const slabs = [slab(0, 1000000, 1), slab(1000000, null, 0.5, { distributor_share_pct: 50 })];
    const res = entryLoad({
      deposits: [{ date: '2025-03-31', amount: 900000 }, { date: '2025-04-10', amount: 500000 }, { date: '2025-05-10', amount: 2000000 }],
      slabs, period_from: '2025-04-01', period_to: '2025-06-30', account_share_pct: '10',
    });
    // 5,00,000 x 1% = 5,000 (share 10% = 500); 20,00,000 x 0.5% = 10,000 (slab share 50% = 5,000). The March deposit is outside.
    expect(res.lines.map((l) => [l.amount, l.distributor_share])).toEqual([['5000.00', '500.00'], ['10000.00', '5000.00']]);
    expect(res.subtotal).toBe('15000.00');
  });
});

describe('charge dates, financial year and words', () => {
  it('knows performance charge dates', () => {
    expect(isChargeDate('2025-03-31', 'annual')).toBe(true);
    expect(isChargeDate('2025-06-30', 'annual')).toBe(false);
    expect(isChargeDate('2025-06-30', 'quarterly')).toBe(true);
    expect(isChargeDate('2025-05-31', 'quarterly')).toBe(false);
    expect(isChargeDate('2025-06-15', 'quarterly')).toBe(false);
    expect(isChargeDate('2026-08-14', 'on_anniversary', '2024-08-15')).toBe(true);
    expect(isChargeDate('2026-08-15', 'on_anniversary', '2024-08-15')).toBe(false);
  });
  it('knows where the performance period of a charge date starts', () => {
    expect(performancePeriodStart('2025-03-31', 'annual')).toBe('2024-04-01');
    expect(performancePeriodStart('2025-03-31', 'quarterly')).toBe('2025-01-01');
    expect(performancePeriodStart('2024-12-31', 'quarterly')).toBe('2024-10-01');
    expect(performancePeriodStart('2026-08-14', 'on_anniversary')).toBe('2025-08-15');
  });
  it('labels the Indian financial year', () => {
    expect(financialYear('2025-03-31')).toBe('2024-25');
    expect(financialYear('2025-04-01')).toBe('2025-26');
    expect(financialYear('2000-01-15')).toBe('1999-00');
  });
  it('writes amounts in words with lakh and crore', () => {
    expect(numberInWords(0)).toBe('zero');
    expect(numberInWords(100000)).toBe('one lakh');
    expect(numberInWords(1000000000)).toBe('one hundred crore');
    expect(amountInWords('12345678.90')).toBe('Rupees one crore twenty-three lakh forty-five thousand six hundred seventy-eight and paise ninety only');
    expect(amountInWords('147095.89')).toBe('Rupees one lakh forty-seven thousand ninety-five and paise eighty-nine only');
    expect(amountInWords('500')).toBe('Rupees five hundred only');
    expect(amountInWords('1001.05')).toBe('Rupees one thousand one and paise five only');
  });
});
