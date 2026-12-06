// Pure unit arithmetic for funds. No database. Everything is decimal.js; results are decimal strings.

import { addDays, daysBetween } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';
import { xirr } from '../performance/returns.js';

export const NAV_PRECISION = 4;
export const UNIT_PRECISION = 4;
export const UNIT_KINDS = ['subscription', 'redemption', 'transfer_in', 'transfer_out', 'distribution_reinvest'];
/** Kinds that add units to a holder (the others take units away). */
export const UNITS_IN = ['subscription', 'transfer_in', 'distribution_reinvest'];

const mode = (rounding) => (rounding === 'down' ? Decimal.ROUND_DOWN : Decimal.ROUND_HALF_UP);

/** Round a unit quantity to the fund's precision ('half_up' or 'down'). Returns a Decimal. */
export const roundUnits = (units, { precision = UNIT_PRECISION, rounding = 'half_up' } = {}) => D(units).toDecimalPlaces(precision, mode(rounding));

/**
 * NAV per unit = net assets / units outstanding, rounded half up to `precision` places.
 * With no units outstanding (launch, or everything redeemed) the NAV is the unit face value.
 */
export function navPerUnit(netAssets, unitsOutstanding, { precision = NAV_PRECISION, faceValue = 10 } = {}) {
  const units = D(unitsOutstanding);
  if (units.lte(0)) return D(faceValue).toFixed(precision);
  return D(netAssets).div(units).toDecimalPlaces(precision).toFixed(precision);
}

/** Units allotted for a subscription = (amount - entry load) / NAV, rounded to the unit precision. */
export function unitsAllotted(amount, entryLoad, nav, opts = {}) {
  const net = D(amount).minus(D(entryLoad));
  if (net.lte(0)) throw new Error('The entry load must be less than the amount');
  if (D(nav).lte(0)) throw new Error('The NAV must be positive');
  const { precision = UNIT_PRECISION } = opts;
  return roundUnits(net.div(D(nav)), opts).toFixed(precision);
}

/** Units that an amount buys or redeems at a NAV (no load), rounded to the unit precision. */
export function unitsForAmount(amount, nav, opts = {}) {
  if (D(nav).lte(0)) throw new Error('The NAV must be positive');
  const { precision = UNIT_PRECISION } = opts;
  return roundUnits(D(amount).div(D(nav)), opts).toFixed(precision);
}

/**
 * A redemption: gross = units x NAV (2 dp), exit load = the amount given, else gross x exitLoadPct / 100 (2 dp),
 * proceeds = gross - exit load.
 */
export function redemptionProceeds(units, nav, { exitLoad = null, exitLoadPct = 0 } = {}) {
  const gross = D(units).times(D(nav)).toDecimalPlaces(2);
  const load = exitLoad !== null && exitLoad !== undefined && exitLoad !== ''
    ? D(exitLoad).toDecimalPlaces(2)
    : gross.times(D(exitLoadPct)).div(100).toDecimalPlaces(2);
  if (load.gt(gross)) throw new Error('The exit load is more than the value redeemed');
  return { gross: gross.toFixed(2), exit_load: load.toFixed(2), proceeds: gross.minus(load).toFixed(2) };
}

/** Value of a holding = units x NAV, 2 dp. */
export const holdingValue = (units, nav) => D(units).times(D(nav)).toDecimalPlaces(2).toFixed(2);

/**
 * Unit capital for a period: opening + subscribed + reinvested + transferred in - redeemed - transferred out = closing.
 * `txns` are allotted unit transactions of the period: [{ kind, units }].
 */
export function unitRollForward(openingUnits, txns, { precision = UNIT_PRECISION } = {}) {
  const t = { subscription: ZERO, redemption: ZERO, transfer_in: ZERO, transfer_out: ZERO, distribution_reinvest: ZERO };
  for (const x of txns) {
    if (!(x.kind in t)) throw new Error(`Unknown unit transaction kind "${x.kind}"`);
    t[x.kind] = t[x.kind].plus(D(x.units));
  }
  const closing = D(openingUnits).plus(t.subscription).plus(t.distribution_reinvest).plus(t.transfer_in).minus(t.redemption).minus(t.transfer_out);
  const f = (v) => D(v).toFixed(precision);
  return {
    opening: f(openingUnits), subscribed: f(t.subscription), reinvested: f(t.distribution_reinvest), transferred_in: f(t.transfer_in),
    redeemed: f(t.redemption), transferred_out: f(t.transfer_out), closing: f(closing),
  };
}

/**
 * Units and cost per holder from allotted unit transactions, in the order given (date, then id).
 * Cost is what the holder paid in; units leaving take their share of it (average cost). A transfer in brings the
 * cost given on the row (the cost that left the other holder).
 * @param txns [{ investor_account_id, fund_class_id, kind, units, amount, cost }]
 * @returns Map key `${investor}:${class || 0}` -> { investor_account_id, fund_class_id, units: Decimal, cost: Decimal }
 */
export function positions(txns) {
  const map = new Map();
  for (const x of txns) {
    const key = `${x.investor_account_id}:${x.fund_class_id ?? 0}`;
    if (!map.has(key)) map.set(key, { investor_account_id: x.investor_account_id, fund_class_id: x.fund_class_id ?? null, units: ZERO, cost: ZERO });
    const p = map.get(key);
    const units = D(x.units);
    if (x.kind === 'subscription' || x.kind === 'distribution_reinvest') {
      p.units = p.units.plus(units);
      p.cost = p.cost.plus(D(x.amount));
    } else if (x.kind === 'transfer_in') {
      p.units = p.units.plus(units);
      p.cost = p.cost.plus(D(x.cost));
    } else {
      const out = costOfUnits(p.units, p.cost, units);
      p.units = p.units.minus(units);
      p.cost = p.cost.minus(out);
    }
  }
  return map;
}

/** Average cost of `units` leaving a holding of `heldUnits` that cost `heldCost` (4 dp; everything when all leave). */
export function costOfUnits(heldUnits, heldCost, units) {
  if (D(heldUnits).lte(0)) return ZERO;
  if (D(units).gte(D(heldUnits))) return D(heldCost);
  return D(heldCost).times(D(units)).div(D(heldUnits)).toDecimalPlaces(4);
}

/** A distribution to one holder: gross = units x amount per unit, tax deducted = gross x rate / 100, both 2 dp. */
export function distributionPayout(units, amountPerUnit, tdsRatePct = 0) {
  const gross = D(units).times(D(amountPerUnit)).toDecimalPlaces(2);
  const tds = gross.times(D(tdsRatePct)).div(100).toDecimalPlaces(2);
  return { gross: gross.toFixed(2), tds: tds.toFixed(2), net: gross.minus(tds).toFixed(2) };
}

/**
 * Split a fund's net assets between unit classes.
 * Each class takes net assets in proportion to its base (its last NAV x its units). A class with treatment
 * 'class_fee' is then charged the difference between its own fee (base x fee % x days / 365) and the average fee of
 * the classes charged that way, so the class with the higher rate ends with the lower NAV and the parts still add up.
 * @param classes [{ id, base, fee_pct, expense_treatment }]
 * @returns [{ id, net_assets }] (4 dp, the last class with a base takes the rounding difference)
 */
export function allocateClasses(netAssets, classes, days) {
  const total = classes.reduce((s, c) => s.plus(D(c.base)), ZERO);
  if (total.lte(0)) return classes.map((c) => ({ id: c.id, net_assets: '0.0000' }));
  const charged = classes.filter((c) => (c.expense_treatment ?? 'class_fee') === 'class_fee' && D(c.base).gt(0));
  const fee = (c) => D(c.base).times(D(c.fee_pct)).div(100).times(days).div(365);
  const chargedBase = charged.reduce((s, c) => s.plus(D(c.base)), ZERO);
  const averageRate = chargedBase.gt(0) ? charged.reduce((s, c) => s.plus(fee(c)), ZERO).div(chargedBase) : ZERO;
  let left = D(netAssets);
  const withBase = classes.filter((c) => D(c.base).gt(0));
  return classes.map((c) => {
    if (D(c.base).lte(0)) return { id: c.id, net_assets: '0.0000' };
    let net;
    if (c === withBase[withBase.length - 1]) net = left;
    else {
      const gross = D(netAssets).times(D(c.base)).div(total);
      const adjust = charged.includes(c) ? fee(c).minus(D(c.base).times(averageRate)) : ZERO;
      net = gross.minus(adjust).toDecimalPlaces(4);
      left = left.minus(net);
    }
    return { id: c.id, net_assets: net.toFixed(4) };
  });
}

/**
 * Money-weighted return of one investor: XIRR of what they paid in (negative) and received (positive) against
 * the value they still hold on `endDate`.
 * @param flows [{ date, amount }] signed from the investor's side
 * @returns { rate: '0.12345678' (a year) | null, rate_pct: '12.3457' | null }
 */
export function investorXirr(flows, endDate, endValue) {
  const all = flows.filter((f) => !D(f.amount).isZero()).map((f) => ({ date: f.date, amount: D(f.amount) }));
  if (D(endValue).gt(0)) all.push({ date: endDate, amount: D(endValue) });
  const r = all.length >= 2 ? xirr(all) : null;
  return r === null ? { rate: null, rate_pct: null } : { rate: r.toFixed(8), rate_pct: r.times(100).toFixed(4) };
}

export const EXPENSE_BASES = ['fixed', 'pct_net_assets'];

/**
 * A fund expense (audit, trustee, administration, ...) accrued from its first day up to `upTo`, both days included.
 * Each calendar day carries 1/365 of a year (a leap year is charged 366/365, as for class fees):
 *   basis 'fixed':          annual_amount / 365 a day
 *   basis 'pct_net_assets': rate_pct / 100 x the base of the day / 365, where the base of a day is the fund's net
 *                           assets in the latest published NAV dated before that day; a day with no earlier NAV
 *                           carries nothing (counted in days_without_base)
 * The total is worked out exactly and rounded half up to 2 decimals once, so the figure on a date never depends on
 * which earlier dates had a NAV computed.
 * @param expense { basis, annual_amount, rate_pct, accrue_from, accrue_to? }
 * @param upTo 'YYYY-MM-DD'
 * @param bases [{ date, net_assets }] published fund net assets, any order
 * @returns { accrued: '0.00', days, days_without_base }
 */
export function expenseAccrued(expense, upTo, bases = []) {
  const last = expense.accrue_to && expense.accrue_to < upTo ? expense.accrue_to : upTo;
  if (!expense.accrue_from || last < expense.accrue_from) return { accrued: '0.00', days: 0, days_without_base: 0 };
  const days = daysBetween(expense.accrue_from, last) + 1;
  if (expense.basis === 'fixed') {
    return { accrued: D(expense.annual_amount).times(days).div(365).toDecimalPlaces(2).toFixed(2), days, days_without_base: 0 };
  }
  // Base k (dated b_k) applies to the days after b_k up to and including the next base date; sum base x days, divide once.
  const sorted = [...bases].filter((b) => b.date < last).sort((a, b) => a.date.localeCompare(b.date));
  let weighted = ZERO;
  let covered = 0;
  sorted.forEach((b, i) => {
    const next = sorted[i + 1]?.date ?? last;
    const from = addDays(b.date, 1) > expense.accrue_from ? addDays(b.date, 1) : expense.accrue_from;
    const to = next < last ? next : last;
    if (to < from) return;
    const n = daysBetween(from, to) + 1;
    weighted = weighted.plus(D(b.net_assets).times(n));
    covered += n;
  });
  return {
    accrued: weighted.times(D(expense.rate_pct)).div(36500).toDecimalPlaces(2).toFixed(2), days, days_without_base: days - covered,
  };
}
