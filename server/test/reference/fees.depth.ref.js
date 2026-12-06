// Reference implementation of the management-fee options added on top of fees.ref.js: fee holidays, the
// maximum fee, values left out of the fee basis and slabs on a family's combined basis. For differential
// testing only.
//
// Like fees.ref.js it is written to be slow and obviously correct and NOT like the production code in
// src/modules/fees/calc.js: exact fractions (class Q), one calendar day at a time. Production cuts the
// charge window into ranges and adds a year fraction per range; here every day is asked "is this day
// charged?" and adds 1/365 (or 1/366) on its own.
//
// Conventions followed (production's documented rules, each needing confirmation against fee agreements):
//   - a day inside a fee holiday is not charged: it adds nothing to the year fraction and is left out of
//     an average of daily values; the other bases (period end, period start, month-end average) are
//     values on fixed dates of the charge window and are read as if there were no holiday;
//   - the maximum is pro-rated on the days charged and compared with the fee from the slabs only, like
//     the minimum; zero or empty means there is none;
//   - with slabs on family assets the annual fee is found on the sum of the accounts' own bases and
//     shared out by basis; each share is pro-rated on the account's own days and rounded to 2 decimals;
//     the rounded shares are made to add up to the rounded total, the difference going on the account
//     with the largest basis (the first of them when equal);
//   - "excluding cash" takes cash, margin and application money off whatever their sign.
//
// Sources: standard fee-agreement practice (fee caps, fee waivers for a period, householding of
// assets for breakpoints, excluded assets). There is no single governing document.

import { daysIn, refBasis, refSlabAmount } from './fees.ref.js';
import { Q, q, leap, shiftDate } from './returns.ref.js';

const ZERO = q(0);
const inHoliday = (date, holidays) => (holidays ?? []).some((h) => date >= h.from && date <= h.to);

/** Daily values after cash and excluded holdings are taken off. @returns [{ date, value: Q }] */
export function refBasisValues(rows, { excludeCash = false } = {}) {
  return rows.map((row) => {
    let value = q(row.value);
    if (excludeCash) value = value.sub(row.cash ?? 0);
    for (const x of row.excluded ?? []) value = value.sub(x.value);
    return { date: row.date, value };
  });
}

/** The open days of the period, the days charged among them, the year fraction and the basis of one account. */
function refTerms(input) {
  const { template } = input;
  const open = daysIn(input.period_from, input.period_to)
    .filter((d) => (!input.inception_date || d >= input.inception_date) && (!input.closed_date || d <= input.closed_date));
  const charged = open.filter((d) => !inHoliday(d, input.holidays));
  let fraction = ZERO;
  for (const d of charged) fraction = fraction.add(new Q(1n, String(template.day_basis) === 'actual' && leap(Number(d.slice(0, 4))) ? 366n : 365n));
  const kind = template.charge_at === 'begin' ? 'period_start' : template.valuation_basis;
  let basis = ZERO;
  if (charged.length) {
    if (kind === 'average_daily') {
      const byDate = new Map(input.values.map((r) => [r.date, q(r.value)]));
      const present = charged.filter((d) => byDate.has(d));
      basis = present.length ? Q.sum(present.map((d) => byDate.get(d))).div(present.length) : ZERO;
    } else basis = refBasis(input.values, kind, open[0], open[open.length - 1]);
  }
  return { open, charged, fraction, basis };
}

/** Lines of one account from its annual slab fee: [[kind, amount]] with the minimum, the maximum and the fixed charge. */
function refLines(template, annual, fraction, adjustment = ZERO) {
  const lines = [];
  let slabFee = ZERO;
  if (annual !== null) {
    slabFee = annual.mul(fraction).round(2).add(adjustment);
    lines.push(['slab_fee', slabFee.toFixed(2)]);
  }
  const minimum = q(template.min_annual ?? 0).mul(fraction).round(2);
  if (minimum.gt(slabFee)) lines.push(['minimum', minimum.sub(slabFee).toFixed(2)]);
  if (template.max_annual !== null && template.max_annual !== undefined && q(template.max_annual).gt(0)) {
    const maximum = q(template.max_annual).mul(fraction).round(2);
    if (slabFee.gt(maximum)) lines.push(['cap', maximum.sub(slabFee).toFixed(2)]);
  }
  const fixed = q(template.fixed_annual ?? 0).mul(fraction).round(2);
  if (fixed.gt(0)) lines.push(['fixed', fixed.toFixed(2)]);
  return lines;
}

const total = (lines) => Q.sum(lines.map((l) => q(l[1]))).toFixed(2);
const general = (slabs) => (slabs ?? []).filter((s) => s.asset_class_id === null || s.asset_class_id === undefined);
/** Whether a slab schedule charges anything on a value (production writes no line otherwise). */
const charges = (value, slabs, mode) => (mode === 'flat'
  ? slabs.some((s) => q(value).gte(s.from_value) && (s.to_value === null || s.to_value === undefined || q(value).lt(s.to_value)))
  : slabs.some((s) => q(s.from_value).lt(value)));

/**
 * Management fee of one account (portfolio rate level) with fee holidays and a maximum.
 * @returns { days, day_fraction: Q, basis: Q, lines: [[kind, amount]], subtotal }
 */
export function refManagementFeeDepth(input) {
  const { template } = input;
  const { charged, fraction, basis } = refTerms(input);
  if (!charged.length) return { days: 0, day_fraction: ZERO, basis: ZERO, lines: [], subtotal: '0.00' };
  const slabs = general(input.slabs);
  const annual = basis.gt(0) && charges(basis, slabs, template.slab_mode) ? refSlabAmount(basis, slabs, template.slab_mode) : null;
  const lines = refLines(template, annual, fraction);
  return { days: charged.length, day_fraction: fraction, basis, lines, subtotal: total(lines) };
}

/**
 * Management fees of the accounts of one family on one template with slabs on the family's combined basis.
 * @returns one { days, basis: Q, lines, subtotal } per input
 */
export function refFamilyFees(inputs) {
  const template = inputs[0].template;
  const slabs = general(inputs[0].slabs);
  const terms = inputs.map(refTerms);
  const bases = terms.map((t) => (t.charged.length && t.basis.gt(0) ? t.basis : ZERO));
  const combined = Q.sum(bases);
  if (combined.lte(0)) return inputs.map((input) => refManagementFeeDepth(input));
  const charged = charges(combined, slabs, template.slab_mode);
  const whole = charged ? refSlabAmount(combined, slabs, template.slab_mode) : ZERO;
  // What each account owes before rounding, and the paise needed to make the rounded shares add up.
  const exact = bases.map((b, i) => whole.mul(b).div(combined).mul(terms[i].fraction));
  const missing = Q.sum(exact).round(2).sub(Q.sum(exact.map((e) => e.round(2))));
  let largest = 0;
  bases.forEach((b, i) => { if (b.gt(bases[largest])) largest = i; });
  return inputs.map((input, i) => {
    if (!terms[i].charged.length) return { days: 0, basis: ZERO, lines: [], subtotal: '0.00' };
    const annual = charged && bases[i].gt(0) ? whole.mul(bases[i]).div(combined) : null;
    const lines = refLines(template, annual, terms[i].fraction, i === largest ? missing : ZERO);
    return { days: terms[i].charged.length, basis: terms[i].basis, lines, subtotal: total(lines) };
  });
}

export { shiftDate };
