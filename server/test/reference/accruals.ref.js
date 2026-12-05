// Reference day-count fractions and accrued interest, written from the definitions rather than
// from src/modules/processing/accruals.js. Integer arithmetic; results are exact fractions
// { num, den } (BigInt) so that nothing is hidden by rounding.
//
// Sources
// - 2006 ISDA Definitions, section 4.16 "Day Count Fraction":
//     (b) Actual/Actual (ISDA): days of the period falling in a leap year / 366 plus days falling
//         in a non-leap year / 365.
//     (d) Actual/365 (Fixed): actual days / 365.
//     (e) Actual/360: actual days / 360.
//     (f) 30/360, 360/360, Bond Basis: [360 (Y2 - Y1) + 30 (M2 - M1) + (D2 - D1)] / 360 where
//         D1 is the first day of the period unless it is 31, in which case 30; D2 is the day after
//         the last day of the period unless it is 31 and D1 is greater than 29, in which case 30.
// - ISDA, "EMU and Market Conventions: Recent Developments" (1998), the Actual/Actual worked
//   example: 1 November 2003 to 1 May 2004 is 61/365 + 121/366 = 0.497724380567.
// - Accrued interest on a bond = face value x coupon rate x day-count fraction from the last
//   coupon date (or the issue date) to the valuation date (standard fixed-income formula; see
//   ICMA Rule 251 for the ICMA variant of Actual/Actual, which production does not implement).
// - A period runs from the close of the first date to the close of the second: the first date is
//   excluded and the second included, which is the same as counting [from, to) calendar days.

import { dayNumber } from './lots.ref.js';

const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const gcd = (a, b) => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
const frac = (num, den) => { const g = gcd(num, den) || 1n; return { num: num / g, den: den / g }; };
const add = (a, b) => frac(a.num * b.den + b.num * a.den, a.den * b.den);
const ZERO = { num: 0n, den: 1n };

export const actualDays = (from, to) => dayNumber(to) - dayNumber(from);

/** Days under 30/360 Bond Basis (ISDA 2006 4.16(f)). */
export function days30360(from, to) {
  const [y1, m1, dd1] = from.split('-').map(Number);
  const [y2, m2, dd2] = to.split('-').map(Number);
  const d1 = dd1 === 31 ? 30 : dd1;
  const d2 = dd2 === 31 && d1 > 29 ? 30 : dd2;
  return 360 * (y2 - y1) + 30 * (m2 - m1) + (d2 - d1);
}

/** Year fraction as an exact fraction. */
export function yearFractionRef(convention, from, to) {
  if (!(to > from)) return ZERO;
  if (convention === 'ACT/365') return frac(BigInt(actualDays(from, to)), 365n);
  if (convention === 'ACT/360') return frac(BigInt(actualDays(from, to)), 360n);
  if (convention === '30/360') return frac(BigInt(days30360(from, to)), 360n);
  if (convention === 'ACT/ACT') {
    // one day at a time: the day after `from` up to `to`... counted as calendar days [from, to)
    let inLeap = 0n;
    let inPlain = 0n;
    const start = dayNumber(from);
    const n = dayNumber(to) - start;
    let [y, m, d] = from.split('-').map(Number);
    const dim = (yy, mm) => (mm === 2 ? (leap(yy) ? 29 : 28) : [4, 6, 9, 11].includes(mm) ? 30 : 31);
    for (let i = 0; i < n; i += 1) {
      if (leap(y)) inLeap += 1n; else inPlain += 1n;
      d += 1;
      if (d > dim(y, m)) { d = 1; m += 1; if (m > 12) { m = 1; y += 1; } }
    }
    return add(frac(inLeap, 366n), frac(inPlain, 365n));
  }
  throw new Error(`Unknown convention ${convention}`);
}

/** Decimal string of a fraction x an integer amount (in ten-thousandths), rounded half up to 4 places. */
export function timesFraction(amountTenThousandths, f) {
  const n = amountTenThousandths * f.num;
  const q = (n * 2n + f.den) / (f.den * 2n);
  return `${q / 10000n}.${String(q % 10000n).padStart(4, '0')}`;
}

/**
 * Accrued interest = quantity x face x coupon % x fraction(from, to), clipped to issue and maturity.
 * @param s { face_value, coupon_rate, day_count, issue_date?, maturity_date? } with at most 2 decimals in face and 4 in the rate; whole quantity
 */
export function accruedInterestRef(s, quantity, fromDate, toDate) {
  let from = fromDate;
  let to = toDate;
  if (s.issue_date && from < s.issue_date) from = s.issue_date;
  if (s.maturity_date && to > s.maturity_date) to = s.maturity_date;
  if (!(to > from)) return '0.0000';
  const face = BigInt(Math.round(Number(s.face_value) * 100));
  const rate = BigInt(Math.round(Number(s.coupon_rate) * 10000));
  // quantity x face(1e2) x rate(1e4) / 100 -> ten-thousandths: divide by 1e2 * 1e4 * 100 / 1e4 = 1e4
  const f = yearFractionRef(s.day_count || 'ACT/365', from, to);
  return timesFraction(BigInt(quantity) * face * rate, frac(f.num, f.den * 10000n));
}

/** The latest coupon date on or before `date`, stepping back from maturity; null when it cannot be worked out. */
export function lastCouponOnOrBefore(maturity, frequency, date) {
  if (!maturity || !(frequency > 0) || 12 % frequency !== 0) return null;
  const step = 12 / frequency;
  const [my, mm, md] = maturity.split('-').map(Number);
  const dim = (yy, m) => (m === 2 ? (leap(yy) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
  for (let k = 0; k < 2400; k += 1) {
    const total = my * 12 + (mm - 1) - k * step;
    const y = Math.floor(total / 12);
    const m = (total % 12) + 1;
    const c = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(md, dim(y, m))).padStart(2, '0')}`;
    if (c <= date) return c;
  }
  return null;
}
