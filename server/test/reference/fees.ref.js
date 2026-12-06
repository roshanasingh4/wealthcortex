// Reference implementation of the fee calculations, for differential testing only.
//
// Written to be slow and obviously correct, and on purpose NOT like the production code in
// src/modules/fees/calc.js:
//   - all arithmetic is exact (BigInt rationals, class Q); rounding happens only where an amount is
//     billed (2 decimals, halves away from zero);
//   - day counts and year fractions are built by walking the calendar one day at a time;
//   - stepped slabs are charged by cutting the value at every slab boundary and looking up the rate
//     of each piece, not by clipping each slab;
//   - the unit value is kept by unit bookkeeping (units bought and sold at a price), not by chaining
//     daily returns;
//   - the performance fee is worked out in money (value of the units against a money threshold),
//     not per unit;
//   - the exit load matches withdrawals to contributions on one cumulative "money line", not by
//     running a queue of lots.
//
// Conventions followed (they are production's documented rules; each is listed in the review as a
// convention needing domain confirmation):
//   - a fee period includes both its first and its last day;
//   - day basis '365' is Actual/365 Fixed (a leap year charges 366/365 of the annual rate),
//     'actual' divides each day by the length of its own calendar year (Actual/Actual);
//   - a slab includes its lower bound and excludes its upper bound;
//   - unit value: money coming in is there from the start of the day, money going out leaves at
//     the end of the day (the performance module's TWR puts ALL flows at the start of the day);
//   - tax is rounded once, on the invoice subtotal.
//
// Sources
//   - Tiered (stepped) and banded (flat) ad-valorem fee schedules, pro-rata by days, minimum fee:
//     standard formulae; there is no single governing document.
//   - Performance fee over a hurdle and a high-water mark:
//       fee = rate x max(0, closing value - max(high-water-mark value, hurdle value)),
//     the mark moving to the value per unit after the fee once a fee is taken: standard hedge-fund /
//     portfolio-management fee convention. "catch_up" here is a SOFT hurdle (once the hurdle is beaten the
//     fee is on the whole gain above the mark), which is one of the standard variants.
//   - Exit load by holding period, first in first out: standard convention.

import { Q, q, dayNo, dateOf, leap, shiftDate } from './returns.ref.js';

const ZERO = q(0);
const open = (slab) => slab.to_value === null || slab.to_value === undefined;
const yearOf = (date) => Number(date.slice(0, 4));
const monthOf = (date) => date.slice(0, 7);

/** Every date from..to, both included. */
export function daysIn(from, to) {
  const out = [];
  for (let n = dayNo(from); n <= dayNo(to); n += 1) out.push(dateOf(n));
  return out;
}

/** Year fraction of from..to (both included), one day at a time. */
export function refDayFraction(from, to, dayBasis = '365') {
  let f = ZERO;
  for (const date of daysIn(from, to)) f = f.add(new Q(1n, String(dayBasis) === 'actual' && leap(yearOf(date)) ? 366n : 365n));
  return f;
}

/** The slab a value falls in: lower bound included, upper bound excluded. */
export function refSlabFor(value, slabs) {
  const hits = slabs.filter((s) => q(value).gte(s.from_value) && (open(s) || q(value).lt(s.to_value)));
  hits.sort((a, b) => q(a.from_value).cmp(b.from_value));
  return hits[0] ?? null;
}

/**
 * Annual amount of a slab schedule on a value (not pro-rated): value x rate / 100.
 * flat: the whole value at the rate of the slab it falls in.
 * stepped: the range 0..value is cut at every slab boundary; each piece is charged at the rate of
 * the slab its midpoint lies in (a piece that lies in no slab is not charged).
 */
export function refSlabAmount(value, slabs, mode = 'stepped') {
  const v = q(value);
  if (v.lte(0)) return ZERO;
  if (mode === 'flat') {
    const slab = refSlabFor(v, slabs);
    return slab ? v.mul(slab.rate_pct).div(100) : ZERO;
  }
  const cuts = [ZERO, v];
  for (const s of slabs) {
    for (const edge of [s.from_value, s.to_value]) if (edge !== null && edge !== undefined && q(edge).gt(0) && q(edge).lt(v)) cuts.push(q(edge));
  }
  cuts.sort((a, b) => a.cmp(b));
  let amount = ZERO;
  for (let i = 1; i < cuts.length; i += 1) {
    const piece = cuts[i].sub(cuts[i - 1]);
    if (piece.isZero()) continue;
    const slab = refSlabFor(cuts[i].add(cuts[i - 1]).div(2), slabs);
    if (slab) amount = amount.add(piece.mul(slab.rate_pct).div(100));
  }
  return amount;
}

/**
 * The value a management fee is charged on, from one row per day.
 * average_daily: mean of the days charged. period_end: the last day charged.
 * period_start: the close of the day before the first day charged when it is above zero, else the first day charged.
 * average_month_end: mean of the last calendar day of each month in the days charged plus the last day charged.
 */
export function refBasis(values, basis, from, to) {
  const byDate = new Map(values.map((r) => [r.date, q(r.value)]));
  const present = daysIn(from, to).filter((d) => byDate.has(d));
  const mean = (dates) => (dates.length ? Q.sum(dates.map((d) => byDate.get(d))).div(dates.length) : ZERO);
  if (basis === 'period_end') return mean(present.slice(-1));
  if (basis === 'period_start') {
    const before = byDate.get(shiftDate(from, -1));
    return before && before.gt(0) ? before : mean(present.slice(0, 1));
  }
  if (basis === 'average_month_end') return mean(present.filter((d) => d === to || monthOf(shiftDate(d, 1)) !== monthOf(d)));
  return mean(present);
}

/**
 * Management fee of one account for one period.
 * Days charged: every day of the period on or after inception and on or before closure.
 * fee = slab amount on the basis x year fraction, per portfolio or per asset class (2 decimals a line),
 * then a top-up to the pro-rated minimum, then the pro-rated fixed charge.
 * @returns { charge_from, charge_to, days, day_fraction: Q, basis: Q, lines: [[kind, amount]], subtotal }
 */
export function refManagementFee(input) {
  const { template } = input;
  const charged = daysIn(input.period_from, input.period_to)
    .filter((d) => (!input.inception_date || d >= input.inception_date) && (!input.closed_date || d <= input.closed_date));
  if (!charged.length) return { days: 0, day_fraction: ZERO, basis: ZERO, lines: [], subtotal: '0.00' };
  const from = charged[0];
  const to = charged[charged.length - 1];
  const fraction = refDayFraction(from, to, template.day_basis);
  const kind = template.charge_at === 'begin' ? 'period_start' : template.valuation_basis;
  const lines = [];
  let slabFee = ZERO;
  let totalBasis = ZERO;
  const general = (input.slabs ?? []).filter((s) => s.asset_class_id === null || s.asset_class_id === undefined);
  const charge = (values, slabs) => {
    const basis = refBasis(values, kind, from, to);
    totalBasis = totalBasis.add(basis);
    if (basis.lte(0)) return;
    if (template.slab_mode === 'flat' ? !refSlabFor(basis, slabs) : !slabs.some((s) => q(s.from_value).lt(basis))) return;
    const amount = refSlabAmount(basis, slabs, template.slab_mode).mul(fraction).round(2);
    slabFee = slabFee.add(amount);
    lines.push(['slab_fee', amount.toFixed(2)]);
  };
  if (template.rate_level === 'asset_class') {
    const ids = new Set();
    for (const v of input.values) for (const id of Object.keys(v.by_asset_class ?? {})) ids.add(String(id));
    for (const id of [...ids].sort((a, b) => Number(a) - Number(b))) {
      const own = (input.slabs ?? []).filter((s) => String(s.asset_class_id) === id);
      charge(input.values.map((v) => ({ date: v.date, value: v.by_asset_class?.[id] ?? 0 })), own.length ? own : general);
    }
  } else charge(input.values, general);
  const minimum = q(template.min_annual).mul(fraction).round(2);
  if (minimum.gt(slabFee)) lines.push(['minimum', minimum.sub(slabFee).toFixed(2)]);
  const fixed = q(template.fixed_annual).mul(fraction).round(2);
  if (fixed.gt(0)) lines.push(['fixed', fixed.toFixed(2)]);
  return {
    charge_from: from, charge_to: to, days: charged.length, day_fraction: fraction, basis: totalBasis, lines,
    subtotal: Q.sum(lines.map((l) => q(l[1]))).toFixed(2),
  };
}

/**
 * Unit value by unit bookkeeping.
 * Each day the holding is restated in units at the previous price. Money coming in buys units at the
 * previous price before the day's return; money going out is paid at the end of the day, so the day's
 * price is (closing value + money paid out) / units. A day with nothing invested leaves the price alone.
 * With beforeExpenses the day's expenses are added to the closing value.
 * @param rows [{ date, value, flow, expenses }]
 * @returns [{ date, unit_value: Q }]
 */
export function refUnitValues(rows, { beforeExpenses = false, base = 100 } = {}) {
  let price = q(base);
  let held = ZERO; // value at the previous close
  return rows.map((row) => {
    const flow = q(row.flow);
    const closing = q(row.value).add(beforeExpenses ? row.expenses ?? 0 : 0);
    const invested = flow.gte(0) ? held.add(flow) : held;
    if (invested.gt(0) && !price.isZero()) {
      const units = invested.div(price);
      const paidOut = flow.lt(0) ? flow.neg() : ZERO;
      price = closing.add(paidOut).div(units);
    } else if (invested.gt(0)) price = ZERO;
    held = q(row.value);
    return { date: row.date, unit_value: price };
  });
}

/** s plus n calendar months, the day clipped to the length of the month. */
export function refAddMonths(date, n) {
  const months = yearOf(date) * 12 + Number(date.slice(5, 7)) - 1 + n;
  const y = Math.floor(months / 12);
  const m = (months % 12) + 1;
  const length = [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(Number(date.slice(8, 10)), length)).padStart(2, '0')}`;
}

/**
 * Performance fee of one account for one period, in money.
 *
 * units U = closing value / closing unit value. Every level per unit becomes money by x U:
 *   mark value   = high-water mark x U
 *   hurdle value = opening unit value x (1 + hurdle for the days so far) x U
 *                  fixed: annual rate x year fraction from the first day charged; benchmark: its return, spread evenly over the days
 *   threshold    = max(mark value, hurdle value) (whichever of the two applies; the opening value when neither does)
 *   fee          = slabs(excess % over the base) x base, when the value is above the threshold, where
 *                  base = threshold, or with catch_up the larger of the mark value and the opening value
 * The value charged on is the closing value less the pending deduction (not when before_expenses).
 * hwm_reset 'never': the mark stays, so every charge is the fee on the whole gain above it less what the
 *   same holding has already paid. "Already paid" is carried per unit (hwm.fees_charged_per_unit), so in
 *   money it is that figure x the units in question: units that came in by a deposit count as paid up to
 *   the level already billed, units that left took their payment with them. Afterwards the per-unit
 *   figure is the larger of the old one and the period-end fee per unit (only when something was billed
 *   at the period end). hwm.fees_charged is a running total in money, for display only.
 * Crystallization: the same fee on the money withdrawn, at the unit value and hurdle of that day, less
 *   what those units had already paid.
 * @returns { lines: [amount], subtotal, hwm_after: { value_per_unit: Q, fees_charged: Q, fees_charged_per_unit: Q, moved } | null }
 */
export function refPerformanceFee(input) {
  const { terms } = input;
  const slabs = input.slabs ?? [];
  const mode = input.slab_mode ?? 'stepped';
  const none = { lines: [], subtotal: '0.00', hwm_after: null };
  if (!slabs.length) return none;
  if (input.inception_date && terms.first_charge_after_months > 0
    && input.period_to < shiftDate(refAddMonths(input.inception_date, terms.first_charge_after_months), -1)) return none;
  const closing = q(input.closing_value);
  const openUnit = q(input.opening_unit_value);
  if (closing.lte(0) || q(input.closing_unit_value).lte(0) || openUnit.lte(0)) return none;

  const units = closing.div(input.closing_unit_value);
  const pending = terms.before_expenses || q(input.pending_deduction).lte(0) ? ZERO : q(input.pending_deduction);
  const endValue = closing.sub(pending);
  const useMark = !!terms.high_water_mark;
  const mark = useMark ? q(input.hwm?.value_per_unit ?? 100) : null;
  const never = useMark && terms.hwm_reset === 'never';
  const paidTotal = never ? q(input.hwm?.fees_charged ?? 0) : ZERO;
  const paidPerUnit = never ? Q.max(0, q(input.hwm?.fees_charged_per_unit ?? 0)) : ZERO;
  /** What is still to pay of a fee `owed` on `n` units, given what those units have paid already. */
  const stillToPay = (owed, n) => owed.sub(Q.min(owed, paidPerUnit.mul(n)));
  const first = input.inception_date && input.inception_date > input.period_from ? input.inception_date : input.period_from;

  const hurdleGrowth = (date) => {
    if (terms.hurdle_type === 'fixed') return q(terms.hurdle_rate_pct).div(100).mul(refDayFraction(first, date, input.day_basis));
    if (terms.hurdle_type === 'benchmark' && input.benchmark_return !== null && input.benchmark_return !== undefined) {
      return q(input.benchmark_return).mul(daysIn(first, date).length).div(daysIn(first, input.period_to).length);
    }
    return ZERO;
  };
  /** Fee on a holding worth `value` that is `n` units, on `date`. */
  const feeOn = (date, value, n) => {
    const hurdleValue = terms.hurdle_type === 'none' && useMark ? null : openUnit.mul(q(1).add(hurdleGrowth(date))).mul(n);
    const markValue = useMark ? mark.mul(n) : null;
    let threshold;
    if (markValue && hurdleValue) threshold = Q.max(markValue, hurdleValue);
    else threshold = markValue ?? hurdleValue;
    if (value.lte(threshold)) return ZERO;
    let base = threshold;
    if (terms.catch_up) {
      if (!useMark) base = openUnit.mul(n);
      else base = terms.hurdle_type === 'none' ? markValue : Q.max(markValue, openUnit.mul(n));
    }
    const excessPct = value.sub(base).div(base).mul(100);
    return refSlabAmount(excessPct, slabs, mode).div(100).mul(base);
  };

  const lines = [];
  if (terms.partial_withdrawal === 'crystallize_proportionally') {
    for (const w of input.withdrawals ?? []) {
      if (w.date < first || w.date > input.period_to || q(w.amount).lte(0) || q(w.unit_value).lte(0)) continue;
      const leaving = q(w.amount).div(w.unit_value);
      const fee = stillToPay(feeOn(w.date, q(w.amount), leaving), leaving).round(2);
      if (fee.gt(0)) lines.push(fee.toFixed(2));
    }
  }
  const gross = endValue.gt(0) ? feeOn(input.period_to, endValue, units) : ZERO;
  const amount = stillToPay(gross, endValue.gt(0) ? units : ZERO).round(2);
  if (amount.gt(0)) lines.push(amount.toFixed(2));
  const subtotal = Q.sum(lines.map((l) => q(l)));

  let after = null;
  if (useMark) {
    if (never) {
      after = { value_per_unit: mark, fees_charged: paidTotal.add(subtotal), fees_charged_per_unit: amount.gt(0) ? Q.max(paidPerUnit, gross.div(units)) : paidPerUnit, moved: false };
    }
    else if (amount.gt(0)) {
      // the unit value once the fee and its tax have been paid out of the account
      const leaving = terms.before_expenses ? ZERO : amount.add(amount.mul(input.tax_rate_pct ?? 0).div(100).round(2));
      after = { value_per_unit: Q.max(mark, endValue.sub(leaving).div(units)), fees_charged: ZERO, fees_charged_per_unit: ZERO, moved: true };
    } else after = { value_per_unit: mark, fees_charged: ZERO, fees_charged_per_unit: ZERO, moved: false };
  }
  return { lines, subtotal: subtotal.toFixed(2), hwm_after: after };
}

/** Entry load: each deposit of the period x the rate of the slab its amount falls in, 2 decimals. */
export function refEntryLoad(input) {
  const lines = [];
  for (const d of input.deposits ?? []) {
    if (d.date < input.period_from || d.date > input.period_to || q(d.amount).lte(0)) continue;
    const slab = refSlabFor(d.amount, input.slabs ?? []);
    const amount = slab ? q(d.amount).mul(slab.rate_pct).div(100).round(2) : ZERO;
    if (amount.gt(0)) lines.push(amount.toFixed(2));
  }
  return { lines, subtotal: Q.sum(lines.map((l) => q(l))).toFixed(2) };
}

/**
 * Exit load, first in first out, on a cumulative money line.
 * Contributions in date order occupy consecutive stretches of the line. A pointer marks how much has been
 * withdrawn. A withdrawal takes the next stretch after the pointer, but only money contributed on or before
 * its date; what is left over (gains) counts as held since the first contribution. Each piece is charged at
 * the rate for the days between its contribution and the withdrawal; the load of a withdrawal is rounded once.
 * Withdrawals before the period move the pointer and are not charged; withdrawals after it are ignored.
 */
export function refExitLoad(input) {
  const contributions = (input.contributions ?? []).filter((c) => q(c.amount).gt(0))
    .map((c, i) => ({ ...c, i })).sort((a, b) => dayNo(a.date) - dayNo(b.date) || a.i - b.i);
  const stretches = [];
  let end = ZERO;
  for (const c of contributions) {
    stretches.push({ date: c.date, from: end, to: end.add(c.amount) });
    end = end.add(c.amount);
  }
  const withdrawals = (input.withdrawals ?? []).filter((w) => q(w.amount).gt(0))
    .map((w, i) => ({ ...w, i })).sort((a, b) => dayNo(a.date) - dayNo(b.date) || a.i - b.i);
  const rateFor = (days) => q(refSlabFor(days, input.slabs ?? [])?.rate_pct ?? 0);
  let pointer = ZERO;
  const lines = [];
  for (const w of withdrawals) {
    if (w.date > input.period_to) break;
    const available = Q.sum(stretches.filter((s) => s.date <= w.date).map((s) => s.to.sub(s.from)));
    const matched = Q.min(w.amount, Q.max(0, available.sub(pointer)));
    let load = ZERO;
    for (const s of stretches) {
      const piece = Q.min(s.to, pointer.add(matched)).sub(Q.max(s.from, pointer));
      if (piece.gt(0)) load = load.add(piece.mul(rateFor(dayNo(w.date) - dayNo(s.date))).div(100));
    }
    const beyond = q(w.amount).sub(matched);
    if (beyond.gt(0)) load = load.add(beyond.mul(rateFor(contributions.length ? dayNo(w.date) - dayNo(contributions[0].date) : 0)).div(100));
    pointer = pointer.add(matched);
    if (w.date >= input.period_from && load.round(2).gt(0)) lines.push(load.toFixed(2));
  }
  return { lines, subtotal: Q.sum(lines.map((l) => q(l))).toFixed(2) };
}

/** Tax on a subtotal, rounded once to 2 decimals. */
export const refTax = (subtotal, ratePct) => q(subtotal).mul(ratePct).div(100).round(2);

/** Invoice totals: the tax is worked out on the sum of the lines, not line by line. */
export function refInvoiceTotals(amounts, ratePct) {
  const subtotal = Q.sum(amounts.map((a) => q(a)));
  const tax = refTax(subtotal, ratePct);
  return { subtotal: subtotal.toFixed(2), tax: tax.toFixed(2), total: subtotal.add(tax).toFixed(2) };
}
