// Day-count fractions and accrued interest: production (processing/accruals.js) against the
// reference written from the ISDA definitions. Pure: no database.

import { describe, expect, it } from 'vitest';
import { accruedInterest, dailyInterest, lastCouponDate, yearFraction } from '../../src/modules/processing/accruals.js';
import { scenarios } from './rng.js';
import { accruedInterestRef, days30360, lastCouponOnOrBefore, yearFractionRef } from './accruals.ref.js';

const CONVENTIONS = ['ACT/365', 'ACT/360', '30/360', 'ACT/ACT'];
const asNumber = (f) => Number(f.num) / Number(f.den);
const plus = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

describe('published examples', () => {
  it('Actual/Actual (ISDA): 1 Nov 2003 to 1 May 2004 = 61/365 + 121/366 = 0.497724380567', () => {
    expect(asNumber(yearFractionRef('ACT/ACT', '2003-11-01', '2004-05-01'))).toBeCloseTo(0.497724380567, 12);
    expect(yearFraction('ACT/ACT', '2003-11-01', '2004-05-01').toNumber()).toBeCloseTo(0.497724380567, 12);
  });

  it('30/360 Bond Basis day counts from the ISDA rule', () => {
    // [from, to, days]
    const cases = [
      ['2024-01-15', '2024-07-15', 180],
      ['2024-01-31', '2024-02-29', 29], // D1 31 -> 30; February is not adjusted in Bond Basis
      ['2024-01-30', '2024-03-31', 60], // D2 31 -> 30 because D1 is 30
      ['2024-01-15', '2024-03-31', 76], // D2 stays 31 because D1 is not above 29
      ['2023-02-28', '2023-03-31', 33],
      ['2023-12-31', '2024-12-31', 360],
      ['2024-02-29', '2024-03-01', 2],
    ];
    for (const [from, to, days] of cases) {
      expect(days30360(from, to), `${from} to ${to}`).toBe(days);
      expect(yearFraction('30/360', from, to).times(360).toNumber(), `${from} to ${to}`).toBe(days);
    }
  });

  it('Actual/365 (Fixed) and Actual/360 over the leap day of 2024', () => {
    expect(yearFraction('ACT/365', '2024-01-01', '2025-01-01').toFixed(10)).toBe('1.0027397260'); // 366 / 365
    expect(yearFraction('ACT/360', '2024-01-01', '2025-01-01').toFixed(10)).toBe('1.0166666667'); // 366 / 360
    expect(yearFraction('ACT/ACT', '2024-01-01', '2025-01-01').toFixed(10)).toBe('1.0000000000');
  });

  it('accrued interest on 10 bonds of 1,000 at 8%', () => {
    const bond = (o) => ({ face_value: '1000', coupon_rate: '8', ...o });
    // 30 days: 10,000 x 8% x 30/365 = 65.7534; x 30/360 = 66.6667
    for (const f of [accruedInterest, accruedInterestRef]) {
      expect(f(bond({ day_count: 'ACT/365' }), '10', '2024-01-01', '2024-01-31')).toBe('65.7534');
      expect(f(bond({ day_count: 'ACT/360' }), '10', '2024-01-01', '2024-01-31')).toBe('66.6667');
      expect(f(bond({ day_count: '30/360' }), '10', '2024-01-15', '2024-07-15')).toBe('400.0000');
      // 22 Dec 2023 to 11 Jan 2024: 10 days of 2023 and 10 of 2024: 800 x (10/365 + 10/366) = 43.7757
      expect(f(bond({ day_count: 'ACT/ACT' }), '10', '2023-12-22', '2024-01-11')).toBe('43.7757');
    }
  });
});

describe('differential: year fraction and accrued interest', () => {
  it('year fraction, 600 random periods per convention, to 1e-15', () => {
    for (const c of CONVENTIONS) {
      scenarios(600, (r, seed) => {
        const from = r.date('2015-01-01', '2030-12-31');
        const to = plus(from, r.pick([1, 2, 29, 30, 31, 59, 181, 365, 366, 800, 3000]) + r.int(0, 3));
        const ref = yearFractionRef(c, from, to);
        const prod = yearFraction(c, from, to);
        expect(prod.times(ref.den.toString()).minus(ref.num.toString()).abs().lt('1e-15'), `seed ${seed} ${c} ${from} ${to}`).toBe(true);
      });
    }
  });

  it('accrued interest with issue and maturity clipping, 600 random cases, identical to four places', () => {
    scenarios(600, (r, seed) => {
      const from = r.date('2019-01-01', '2026-12-31');
      const to = plus(from, r.int(0, 800));
      const s = {
        face_value: r.pick(['100', '1000', '10', '100000', '1']), coupon_rate: r.decimal(0, 15, r.pick([0, 2, 4])), day_count: r.pick(CONVENTIONS),
        issue_date: r.chance(0.3) ? plus(from, r.int(-50, 50)) : null, maturity_date: r.chance(0.3) ? plus(to, r.int(-50, 50)) : null,
      };
      const q = String(r.int(1, 100000));
      expect(accruedInterest(s, q, from, to), `seed ${seed} ${JSON.stringify(s)} ${q} ${from} ${to}`).toBe(accruedInterestRef(s, q, from, to));
    });
  });

  it('last coupon date, 600 random bonds', () => {
    scenarios(600, (r, seed) => {
      const maturity = r.date('2026-01-01', '2040-12-31');
      const frequency = r.pick([1, 2, 4, 12]);
      const date = r.date('2020-01-01', maturity);
      expect(lastCouponDate({ maturity_date: maturity, coupon_frequency: frequency }, date), `seed ${seed} ${maturity} ${frequency} ${date}`).toBe(lastCouponOnOrBefore(maturity, frequency, date));
    });
  });
});

describe('daily accrual adds up to the quoted accrued interest on every date', () => {
  it('regression: 30/360 on the 31st of a month', () => {
    // 100 bonds of 1,000 at 9%, 30/360, coupons on 15 January and 15 July. Accrued interest quoted for 31 March 2025
    // counts 76 days from 15 January (30 + 30 + 16): 100,000 x 9% x 76/360 = 1,900.00.
    // Counted one day at a time (the old way) 30 -> 31 March earns nothing: 75 days, 1,875.00, short by 25.00 on the
    // financial year-end. On 1 April both give 76 days.
    const bond = { face_value: '1000', coupon_rate: '9', coupon_frequency: 2, day_count: '30/360', maturity_date: '2030-07-15' };
    const sum = (to, f) => {
      let total = 0;
      for (let d = '2025-01-16'; d <= to; d = plus(d, 1)) total += Number(f(bond, '100', plus(d, -1), d));
      return total.toFixed(2);
    };
    expect(accruedInterestRef(bond, '100', '2025-01-15', '2025-03-31')).toBe('1900.0000');
    expect(sum('2025-03-31', accruedInterest)).toBe('1875.00'); // day by day, the old behaviour
    expect(sum('2025-03-31', dailyInterest)).toBe('1900.00');
    expect(sum('2025-04-01', dailyInterest)).toBe('1900.00');
    expect(sum('2025-03-30', dailyInterest)).toBe('1875.00');
  });

  it('300 random bonds per convention: the sum of daily rows since the last coupon equals the direct figure within 0.0001 a day', () => {
    for (const c of CONVENTIONS) {
      scenarios(300, (r, seed) => {
        const maturity = r.date('2027-01-01', '2035-12-31');
        const frequency = r.pick([1, 2, 4]);
        const bond = { face_value: '1000', coupon_rate: r.decimal(1, 14, 2), coupon_frequency: frequency, day_count: c, maturity_date: maturity };
        const asOf = r.date('2022-01-01', '2026-12-31');
        const coupon = lastCouponOnOrBefore(maturity, frequency, plus(asOf, -1));
        const q = String(r.int(1, 5000));
        let total = 0;
        let days = 0;
        for (let d = plus(coupon, 1); d <= asOf; d = plus(d, 1)) { total += Number(dailyInterest(bond, q, plus(d, -1), d)); days += 1; }
        const direct = Number(accruedInterestRef(bond, q, coupon, asOf));
        expect(Math.abs(total - direct), `seed ${seed} ${c} coupon ${coupon} as of ${asOf}: daily ${total} direct ${direct}`).toBeLessThanOrEqual(0.00005 * days + 1e-6);
      });
    }
  });
});

describe('regression: an amount exactly half way in the fourth decimal rounds up', () => {
  it('98,539 units of 10 at 2.67%, 462 days of 30/360 = 33,764.38835 -> 33,764.3884 (was 33,764.3883)', () => {
    expect(accruedInterest({ face_value: '10', coupon_rate: '2.67', day_count: '30/360' }, '98539', '2023-01-05', '2024-04-17')).toBe('33764.3884');
  });
});
