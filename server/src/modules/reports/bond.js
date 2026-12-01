// Pure fixed-income arithmetic for plain fixed-coupon instruments: coupon dates, yield to maturity and
// projected cash flows. Yields are rates, not money, and are solved with ordinary floating point;
// cash-flow amounts use decimal.js.

import { addMonths, daysBetween, isDate } from '../../lib/dates.js';
import { D } from '../../lib/money.js';

/**
 * Coupon dates of a bond, counted back from maturity in steps of 12 / frequency months.
 * @returns dates d with after < d <= until, ascending
 */
export function couponDates({ maturity, frequency, after, until = maturity }) {
  if (!isDate(maturity) || ![1, 2, 4, 12].includes(Number(frequency))) return [];
  const step = 12 / Number(frequency);
  const out = [];
  for (let k = 0; k < 1200; k += 1) {
    const d = addMonths(maturity, -k * step);
    if (d <= after) break;
    if (d <= until) out.push(d);
  }
  return out.reverse();
}

/**
 * Yield to maturity, in percent per year, of a plain fixed-coupon bond bought at a clean price.
 *
 * Coupon bonds (frequency 1, 2, 4, 12), street convention: with f coupons a year, w the fraction of the current
 * coupon period still to run (days from settlement to the next coupon / days in the period) and n coupons left,
 *   clean price + accrued = sum over k = 0..n-1 of C / (1 + y/f)^(w + k)  +  R / (1 + y/f)^(w + n - 1)
 * where C = face x coupon / f, accrued = C x (1 - w) and R the redemption value. Solved for y by bisection.
 *
 * Frequency 0 (interest paid at maturity) and zero-coupon or discounted paper: one payment at maturity,
 * annual compounding on actual/365: y = (payment / price)^(365 / days) - 1. For frequency 0 the payment is
 * the redemption value plus simple interest on the face from `issue` (settlement when no issue date is given).
 *
 * @param price clean price per unit, in the same terms as face
 * @returns percent as a string with 4 decimals ('8.0000'), or null when it cannot be computed
 */
export function yieldToMaturity({ price, face = 100, couponRate = 0, frequency = 1, settle, maturity, redemption = null, issue = null }) {
  const p = Number(price);
  const fv = Number(face);
  const rate = Number(couponRate || 0);
  const red = redemption === null || redemption === undefined || redemption === '' ? fv : Number(redemption);
  if (!isDate(settle) || !isDate(maturity) || settle >= maturity) return null;
  if (!(p > 0) || !(fv > 0) || !(red > 0) || !(rate >= 0)) return null;
  const f = Number(frequency || 0);
  const days = daysBetween(settle, maturity);

  if (f === 0 || rate === 0) {
    const start = f === 0 && isDate(issue) && issue < maturity ? issue : settle;
    const payment = red + (f === 0 ? (fv * rate / 100) * (daysBetween(start, maturity) / 365) : 0);
    return (((payment / p) ** (365 / days) - 1) * 100).toFixed(4);
  }
  if (![1, 2, 4, 12].includes(f)) return null;

  const dates = couponDates({ maturity, frequency: f, after: settle });
  const n = dates.length;
  if (!n) return null;
  const previous = addMonths(maturity, -n * (12 / f));
  const w = daysBetween(settle, dates[0]) / daysBetween(previous, dates[0]);
  const coupon = (fv * rate) / 100 / f;
  const dirty = p + coupon * (1 - w);
  const pv = (y) => {
    const base = 1 + y / f;
    let total = red / base ** (w + n - 1);
    for (let k = 0; k < n; k += 1) total += coupon / base ** (w + k);
    return total;
  };
  let lo = -0.95 * f;
  let hi = 10;
  if (pv(lo) < dirty || pv(hi) > dirty) return null;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > dirty) lo = mid; else hi = mid;
  }
  return (((lo + hi) / 2) * 100).toFixed(4);
}

/**
 * Cash a holding is due to receive in a window.
 * @param security { face_value, coupon_rate, coupon_frequency, maturity_date, issue_date, redemption_value }
 * @param quantity units held
 * @param schedule debt_schedule rows of the security ({ date, kind, amount, rate }); when there are any coupon or
 *   principal rows they replace the generated dates. `amount` is per unit; a coupon row without an amount pays
 *   face x (rate or the coupon rate) / frequency.
 * @param unitPrincipal principal per unit when the security has no face value (for example cost per unit of a deposit)
 * @returns [{ date, kind: 'coupon' | 'principal', amount }] with after < date <= until, in date order
 */
export function projectCashFlows({ security, quantity, schedule = [], after, until, unitPrincipal = null }) {
  const qty = D(quantity);
  const face = D(security.face_value ?? unitPrincipal ?? 0);
  if (qty.lte(0) || face.lte(0)) return [];
  const rate = D(security.coupon_rate ?? 0);
  const freq = Number(security.coupon_frequency || 0);
  const redemption = D(security.redemption_value ?? face);
  const perCoupon = (r) => face.times(r).div(100).div(freq || 1);
  const inWindow = (d) => d > after && d <= until;
  const flows = [];
  const scheduled = schedule.filter((s) => s.kind === 'coupon' || s.kind === 'principal');
  if (scheduled.length) {
    for (const s of scheduled) {
      if (!inWindow(s.date)) continue;
      const blank = s.amount === null || s.amount === undefined || s.amount === '';
      const unit = !blank ? D(s.amount) : s.kind === 'coupon' ? perCoupon(D(s.rate ?? rate)) : redemption;
      flows.push({ date: s.date, kind: s.kind, amount: unit.times(qty).toFixed(4) });
    }
  } else {
    const maturity = security.maturity_date;
    if (freq > 0 && rate.gt(0)) {
      for (const d of couponDates({ maturity, frequency: freq, after, until })) flows.push({ date: d, kind: 'coupon', amount: perCoupon(rate).times(qty).toFixed(4) });
    }
    if (isDate(maturity) && inWindow(maturity)) {
      if (freq === 0 && rate.gt(0) && isDate(security.issue_date) && security.issue_date < maturity) {
        const interest = face.times(rate).div(100).times(daysBetween(security.issue_date, maturity)).div(365);
        flows.push({ date: maturity, kind: 'coupon', amount: interest.times(qty).toFixed(4) });
      }
      flows.push({ date: maturity, kind: 'principal', amount: redemption.times(qty).toFixed(4) });
    }
  }
  const order = { coupon: 0, principal: 1 };
  return flows.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind]);
}
