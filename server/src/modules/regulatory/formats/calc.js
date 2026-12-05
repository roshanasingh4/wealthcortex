// Calculation rules the regulator's formats impose. Pure functions on decimals, no database.
// Each rule names the paragraph or annexure it comes from; where a format is silent, the choice made here is said so.

import { addDays, addMonths, daysBetween } from '../../../lib/dates.js';
import { D, Decimal, ZERO } from '../../../lib/money.js';

const UNIT_DIVISOR = { rupee: 1, lakh: 100000, crore: 10000000 };
export const UNIT_LABEL = { rupee: 'Rs.', lakh: 'Rs. lakh', crore: 'Rs. crore' };

/**
 * A rupee amount in the unit of a format, rounded half up to `dp` decimals. None of the formats states a rounding
 * rule; two decimals of a crore is what the industry association publishes.
 */
export function toUnit(rupees, unit = 'crore', dp = 2) {
  if (rupees === null || rupees === undefined || rupees === '') return null;
  if (!UNIT_DIVISOR[unit]) throw new Error(`Unknown unit "${unit}"`);
  return D(rupees).div(UNIT_DIVISOR[unit]).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);
}

/** Average of daily assets over a period: the sum of the daily values divided by the calendar days in the period. */
export function dailyAverage(dailyValues, days) {
  if (!(days > 0)) return ZERO;
  return dailyValues.reduce((s, v) => s.plus(D(v)), ZERO).div(days);
}

/**
 * Portfolio turnover ratio of the portfolio manager monthly report: the HIGHER of purchases and sales in the period
 * divided by the daily average assets (Annexure 5A, D.3 and its note). A ratio, not a percentage. Null without assets.
 */
export function turnoverRatio(purchases, sales, averageAum, dp = 4) {
  if (D(averageAum).lte(0)) return null;
  return Decimal.max(D(purchases), D(sales)).div(D(averageAum)).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);
}

/**
 * Time-weighted rate of return from sub-periods, each valued whenever capital moves:
 *   sub-period return = (ending value - beginning value - contribution + withdrawal) / (beginning value + contribution - withdrawal)
 * linked geometrically. Values are after all fees and expenses and include cash and liquid funds, so the result is
 * net of fees. A sub-period with no capital at its start counts as a zero return.
 * @param subPeriods [{ begin, end, contribution, withdrawal }]
 * @returns Decimal fraction (0.1 = 10%)
 */
export function twrr(subPeriods) {
  let index = D(1);
  for (const p of subPeriods) {
    const base = D(p.begin).plus(D(p.contribution ?? 0)).minus(D(p.withdrawal ?? 0));
    if (base.lte(0)) continue;
    const r = D(p.end).minus(D(p.begin)).minus(D(p.contribution ?? 0)).plus(D(p.withdrawal ?? 0)).div(base);
    index = index.times(r.plus(1));
  }
  return index.minus(1);
}

/**
 * The figure to report for a period: the cumulative return up to one year (365 days), compounded annually beyond it.
 * The formats do not state this; it is the convention the industry association's published tables follow.
 */
export function annualise(fraction, days) {
  if (fraction === null || fraction === undefined) return null;
  if (!(days > 365)) return D(fraction);
  const growth = D(fraction).plus(1);
  if (growth.lte(0)) return D(-1);
  return growth.pow(D(365).div(days)).minus(1);
}

export const pct2 = (fraction) => (fraction === null || fraction === undefined ? null : D(fraction).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));

/** Financial year (1 April to 31 March) of a date: { from, to, label: '2024-25' }. */
export function financialYear(date) {
  const y = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 4 ? 1 : 0);
  return { from: `${y}-04-01`, to: `${y + 1}-03-31`, label: `${y}-${String((y + 1) % 100).padStart(2, '0')}` };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthLabel = (date) => `${MONTHS[Number(date.slice(5, 7)) - 1]}, ${date.slice(0, 4)}`;
export const lastOfMonth = (date) => addDays(addMonths(`${date.slice(0, 8)}01`, 1), -1);
/** The months of a range as [{ from, to, label }], the last one cut at `to`. */
export function monthsBetween(from, to) {
  const out = [];
  for (let start = `${from.slice(0, 8)}01`; start <= to; start = addMonths(start, 1)) {
    const end = lastOfMonth(start);
    out.push({ from: start < from ? from : start, to: end > to ? to : end, label: monthLabel(start) });
  }
  return out;
}

/**
 * The complaints table of a period (complaint data formats of the portfolio manager, fund and adviser circulars):
 *   pending at the start + received - resolved = pending at the end
 *   resolved counts complaints resolved in the period, whenever received
 *   pending over 3 months: still pending at the end and received more than three calendar months before it
 *   average resolution time: total days taken by the complaints resolved in the period / their number
 * @param complaints [{ received_date, resolved_date }]
 */
export function complaintTally(complaints, from, to) {
  const t = { opening: 0, received: 0, resolved: 0, closing: 0, over_3_months: 0, days: 0, average_days: null };
  const cutoff = addMonths(to, -3);
  for (const c of complaints) {
    if (c.received_date > to) continue;
    const resolved = c.resolved_date && c.resolved_date <= to ? c.resolved_date : null;
    if (c.received_date < from && (!resolved || resolved >= from)) t.opening += 1;
    if (c.received_date >= from) t.received += 1;
    if (resolved && resolved >= from) { t.resolved += 1; t.days += daysBetween(c.received_date, resolved); }
    if (!resolved) { t.closing += 1; if (c.received_date < cutoff) t.over_3_months += 1; }
  }
  t.average_days = t.resolved ? D(t.days).div(t.resolved).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1) : null;
  return t;
}

/** Ageing of complaints pending on a date into the adviser report's bands: up to 21 days, 22 to 90, more than 90. */
export function complaintAgeing(complaints, asOf) {
  const out = { up_to_21: 0, d22_90: 0, over_90: 0, total: 0 };
  for (const c of complaints) {
    if (c.received_date > asOf || (c.resolved_date && c.resolved_date <= asOf)) continue;
    const days = daysBetween(c.received_date, asOf);
    out[days <= 21 ? 'up_to_21' : days <= 90 ? 'd22_90' : 'over_90'] += 1;
    out.total += 1;
  }
  return out;
}

/**
 * Does a column of rounded cells add up to its rounded total? Each cell is rounded on its own, so a small difference
 * is expected; it is reported, never hidden by adjusting a cell.
 * @returns { sum, total, difference, foots }
 */
export function footing(cells, total, dp = 2) {
  const sum = cells.reduce((s, v) => s.plus(D(v ?? 0)), ZERO);
  const difference = sum.minus(D(total ?? 0));
  return { sum: sum.toFixed(dp), total: D(total ?? 0).toFixed(dp), difference: difference.toFixed(dp), foots: difference.isZero() };
}
