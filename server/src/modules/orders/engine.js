// Pure dealing arithmetic: allocating a deal across the orders of a block, and systematic plan dates.

import { addDays, isWeekend, toDate } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';

/**
 * Split a deal across the orders of its block.
 *
 * Quantity goes pro-rata to each order's remaining quantity (or remaining amount for amount-based fund orders),
 * rounded down to the unit (1 for whole-unit securities, 0.000001 otherwise). Units left over go one at a time to
 * the orders with the largest remaining, ties broken by the lowest order id, never above what an order still needs.
 * Each charge is split in proportion to quantity, rounded to 4 places, and the largest allocation takes the
 * rounding difference, so the allocations always add up to the deal exactly. Every allocation carries the deal price.
 *
 * @param orders [{ id, account_id, remaining }]  remaining > 0, in quantity or (basis 'amount') in money
 * @param deal   { quantity, price, brokerage, taxes, other_charges }
 * @param opts   { whole = true, basis = 'quantity' }
 * @returns [{ trade_order_id, account_id, quantity, price, brokerage, taxes, other_charges }] decimal strings, order id ascending
 */
export function allocate(orders, deal, { whole = true, basis = 'quantity' } = {}) {
  const live = orders.map((o) => ({ ...o, remaining: D(o.remaining) })).filter((o) => o.remaining.gt(0));
  const total = live.reduce((s, o) => s.plus(o.remaining), ZERO);
  const quantity = D(deal.quantity);
  if (!live.length || !quantity.gt(0)) return [];
  if (basis === 'quantity' && quantity.gt(total)) throw new Error('The deal is larger than the open quantity of the block');

  const step = whole ? D(1) : D('0.000001');
  const units = quantity.div(step);
  if (!units.isInteger()) throw new Error(whole ? 'The deal quantity must be a whole number of units' : 'The deal quantity has too many decimals');
  for (const o of live) {
    o.cap = basis === 'quantity' ? o.remaining.div(step).floor() : null;
    o.units = units.times(o.remaining).div(total).floor();
    if (o.cap && o.units.gt(o.cap)) o.units = o.cap;
  }
  let left = units.minus(live.reduce((s, o) => s.plus(o.units), ZERO));
  const ranked = [...live].sort((a, b) => b.remaining.cmp(a.remaining) || a.id - b.id);
  while (left.gt(0)) {
    let gave = false;
    for (const o of ranked) {
      if (!left.gt(0)) break;
      if (o.cap && !o.units.lt(o.cap)) continue;
      o.units = o.units.plus(1);
      left = left.minus(1);
      gave = true;
    }
    if (!gave) throw new Error('The deal cannot be allocated within the open quantity of the orders');
  }

  const got = ranked.filter((o) => o.units.gt(0));
  const out = new Map(got.map((o) => [o.id, { trade_order_id: o.id, account_id: o.account_id, quantity: o.units.times(step), price: D(deal.price) }]));
  // Accrued interest on a bond deal is shared the same way as a charge; it appears only when the deal carries the field.
  const shared = ['brokerage', 'taxes', 'other_charges', ...(deal.accrued_interest === undefined || deal.accrued_interest === null ? [] : ['accrued_interest'])];
  for (const key of shared) {
    const charge = D(deal[key]);
    let used = ZERO;
    for (const o of got) {
      const part = charge.times(o.units).div(units).toDecimalPlaces(4);
      out.get(o.id)[key] = part;
      used = used.plus(part);
    }
    if (got.length) out.get(got[0].id)[key] = out.get(got[0].id)[key].plus(charge.minus(used));
  }
  return [...out.values()].sort((a, b) => a.trade_order_id - b.trade_order_id).map((a) => ({
    ...a, quantity: a.quantity.toFixed(6), price: a.price.toFixed(6), brokerage: a.brokerage.toFixed(4), taxes: a.taxes.toFixed(4), other_charges: a.other_charges.toFixed(4),
    ...(a.accrued_interest === undefined ? {} : { accrued_interest: a.accrued_interest.toFixed(4) }),
  }));
}

/** The date itself if it is a business day, otherwise the next one (weekends and the given holidays are skipped). */
export function businessDay(date, holidays = new Set()) {
  let d = date;
  while (isWeekend(d) || holidays.has(d)) d = addDays(d, 1);
  return d;
}

const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** The k-th scheduled (unadjusted) date of a plan, k = 0, 1, 2, ... */
function nominal(plan, k) {
  if (plan.frequency === 'weekly') return addDays(plan.start_date, 7 * k);
  const step = plan.frequency === 'quarterly' ? 3 : 1;
  const start = toDate(plan.start_date);
  const day = plan.day_of_month || start.getUTCDate();
  const first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + k * step, 1));
  const y = first.getUTCFullYear();
  const m = first.getUTCMonth();
  return new Date(Date.UTC(y, m, Math.min(day, lastDay(y, m)))).toISOString().slice(0, 10);
}

/**
 * The next run date of a systematic plan strictly after `after`.
 *
 * Monthly and quarterly plans fall on `day_of_month` (the last day of a shorter month), counted from the month of
 * `start_date`; weekly plans every 7 days from `start_date`. A date on a weekend or holiday moves forward to the
 * next business day; the following date is still counted from the schedule, not from the moved date.
 * Returns null when the schedule has passed `end_date`.
 *
 * @param plan { frequency: 'monthly' | 'quarterly' | 'weekly', day_of_month, start_date, end_date }
 */
export function nextRunDate(plan, after, holidays = new Set()) {
  for (let k = 0; k < 5000; k += 1) {
    const due = nominal(plan, k);
    if (due < plan.start_date) continue;
    if (plan.end_date && due > plan.end_date) return null;
    const run = businessDay(due, holidays);
    if (run > after) return run;
  }
  return null;
}

