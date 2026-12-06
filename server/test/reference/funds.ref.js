// Reference implementation of the fund unit arithmetic, for differential testing only.
//
// Written to be slow and obviously correct, and on purpose NOT like the production code in
// src/modules/funds/calc.js: every figure is an exact fraction on native BigInt (class Q from
// returns.ref.js) and is rounded only at the point the rule says so; the roll-forward is a running
// signed total; class allocation is written from the weighted-average fee rate.
//
// Conventions followed (production's documented rules; each is listed in the review as a
// convention needing domain confirmation):
//   - NAV per unit is rounded half up (halves away from zero) to the fund's precision, 4 places by
//     default; while no units exist the NAV is the face value;
//   - units are rounded to the fund's unit precision, half up or down (truncated) by the fund's rule;
//   - money (redemption value, loads, distributions, tax deducted) is rounded half up to 2 decimals;
//   - cost leaves a holding at average cost, rounded to 4 decimals; the last units take all the cost left;
//   - the class fee year is 365 days.
//
// Sources
//   - NAV per unit = net assets of the scheme / number of units outstanding: SEBI (Mutual Funds)
//     Regulations, 1996 (computation of net asset value). The number of decimals and the rounding
//     direction are fund policy here; this file cites no document for them.
//   - units = (amount - entry load) / NAV; redemption proceeds = units x NAV - exit load;
//     average-cost relief; unit capital roll-forward (opening + issued - cancelled = closing);
//     distribution = units x amount per unit less tax deducted at source: standard formulae.
//   - Equalisation (income equalisation on subscription and redemption, or performance-fee
//     equalisation between investors) is NOT claimed anywhere in the funds module or its README, and
//     there is no reference for it: not supported.

import { Q, q, shiftDate } from './returns.ref.js';

const ZERO = q(0);
const dir = (rounding) => (rounding === 'down' ? 'down' : 'half_up');

/** NAV per unit as a string with `precision` decimals; the face value while no units exist. */
export function refNav(netAssets, units, { precision = 4, faceValue = 10 } = {}) {
  if (q(units).lte(0)) return q(faceValue).toFixed(precision);
  return q(netAssets).div(units).toFixed(precision);
}

/** Units for a subscription: (amount - entry load) / NAV. */
export function refUnitsAllotted(amount, entryLoad, nav, { precision = 4, rounding = 'half_up' } = {}) {
  const net = q(amount).sub(entryLoad);
  if (net.lte(0) || q(nav).lte(0)) throw new Error('not defined');
  return net.div(nav).toFixed(precision, dir(rounding));
}

/** Units an amount buys or redeems at a NAV, no load. */
export function refUnitsForAmount(amount, nav, { precision = 4, rounding = 'half_up' } = {}) {
  if (q(nav).lte(0)) throw new Error('not defined');
  return q(amount).div(nav).toFixed(precision, dir(rounding));
}

/** Redemption: gross = units x NAV (2 dp); load = the amount given (2 dp), else gross x pct / 100 (2 dp). */
export function refRedemption(units, nav, { exitLoad = null, exitLoadPct = 0 } = {}) {
  const gross = q(units).mul(nav).round(2);
  const given = exitLoad !== null && exitLoad !== undefined && exitLoad !== '';
  const load = given ? q(exitLoad).round(2) : gross.mul(exitLoadPct).div(100).round(2);
  if (load.gt(gross)) throw new Error('not defined');
  return { gross: gross.toFixed(2), exit_load: load.toFixed(2), proceeds: gross.sub(load).toFixed(2) };
}

export const refHoldingValue = (units, nav) => q(units).mul(nav).toFixed(2);

const SIGN = { subscription: 1, distribution_reinvest: 1, transfer_in: 1, redemption: -1, transfer_out: -1 };
const COLUMN = { subscription: 'subscribed', distribution_reinvest: 'reinvested', transfer_in: 'transferred_in', redemption: 'redeemed', transfer_out: 'transferred_out' };

/** Unit capital: a running signed total, and the total of each kind. */
export function refRollForward(opening, txns, { precision = 4 } = {}) {
  let running = q(opening);
  const totals = { subscribed: ZERO, reinvested: ZERO, transferred_in: ZERO, redeemed: ZERO, transferred_out: ZERO };
  for (const t of txns) {
    if (!(t.kind in SIGN)) throw new Error('unknown kind');
    running = SIGN[t.kind] > 0 ? running.add(t.units) : running.sub(t.units);
    totals[COLUMN[t.kind]] = totals[COLUMN[t.kind]].add(t.units);
  }
  const out = { opening: q(opening).toFixed(precision), closing: running.toFixed(precision) };
  for (const k of Object.keys(totals)) out[k] = totals[k].toFixed(precision);
  return out;
}

/**
 * Units and cost of each holder (investor and class), in the order given.
 * Units coming in bring what was paid (a transfer in brings the cost on the row). Units going out take
 * cost x units out / units held, rounded to 4 decimals; when everything (or more) leaves, all the cost.
 * @returns Map key `${investor}:${class || 0}` -> { units: Q, cost: Q }
 */
export function refPositions(txns) {
  const book = new Map();
  for (const t of txns) {
    const key = `${t.investor_account_id}:${t.fund_class_id ?? 0}`;
    const p = book.get(key) ?? { units: ZERO, cost: ZERO };
    if (SIGN[t.kind] > 0) {
      p.units = p.units.add(t.units);
      p.cost = p.cost.add(t.kind === 'transfer_in' ? t.cost ?? 0 : t.amount ?? 0);
    } else {
      let relieved = ZERO;
      if (p.units.gt(0)) relieved = q(t.units).gte(p.units) ? p.cost : p.cost.mul(t.units).div(p.units).round(4);
      p.units = p.units.sub(t.units);
      p.cost = p.cost.sub(relieved);
    }
    book.set(key, p);
  }
  return book;
}

/** Distribution to one holder: gross = units x amount per unit, tax deducted = gross x rate / 100, both 2 dp. */
export function refDistribution(units, perUnit, tdsRatePct = 0) {
  const gross = q(units).mul(perUnit).round(2);
  const tds = gross.mul(tdsRatePct).div(100).round(2);
  return { gross: gross.toFixed(2), tds: tds.toFixed(2), net: gross.sub(tds).toFixed(2) };
}

/**
 * Net assets split between unit classes.
 * share        = net assets x base / total base
 * average rate = sum(base x fee %) / sum(base) over the classes charged a class fee (base > 0)
 * a charged class gives up base x (its fee % - average rate) / 100 x days / 365 (it gains when its rate is lower)
 * Every class is rounded to 4 decimals except the last class with a base, which takes what is left,
 * so the parts add up to the net assets exactly.
 * @returns [{ id, net_assets }]
 */
export function refAllocate(netAssets, classes, days) {
  const withBase = classes.filter((c) => q(c.base).gt(0));
  const total = Q.sum(classes.map((c) => q(c.base)));
  if (total.lte(0)) return classes.map((c) => ({ id: c.id, net_assets: '0.0000' }));
  const charged = withBase.filter((c) => (c.expense_treatment ?? 'class_fee') === 'class_fee');
  const chargedBase = Q.sum(charged.map((c) => q(c.base)));
  const averageRate = chargedBase.gt(0) ? Q.sum(charged.map((c) => q(c.base).mul(c.fee_pct))).div(chargedBase) : ZERO;
  let given = ZERO;
  return classes.map((c) => {
    if (q(c.base).lte(0)) return { id: c.id, net_assets: '0.0000' };
    let net;
    if (c === withBase[withBase.length - 1]) net = q(netAssets).sub(given);
    else {
      const shift = charged.includes(c) ? q(c.base).mul(q(c.fee_pct).sub(averageRate)).div(100).mul(days).div(365) : ZERO;
      net = q(netAssets).mul(c.base).div(total).sub(shift).round(4);
      given = given.add(net);
    }
    return { id: c.id, net_assets: net.toFixed(4) };
  });
}

/**
 * A fund expense accrued up to a date, asked day by day: for every calendar day from the first day to the earlier of
 * the end date and `upTo` (both included), add a 365th of the annual amount, or a 365th of rate % of the base of the
 * day, the base being the latest one dated strictly before the day (none: nothing that day). Exact fractions,
 * rounded half up to 2 decimals at the end.
 */
export function refExpenseAccrued(expense, upTo, bases = []) {
  let total = ZERO;
  let days = 0;
  let without = 0;
  for (let d = expense.accrue_from; d <= upTo && (!expense.accrue_to || d <= expense.accrue_to); d = shiftDate(d, 1)) {
    days += 1;
    if (expense.basis === 'fixed') {
      total = total.add(q(expense.annual_amount).div(365));
      continue;
    }
    const before = bases.filter((b) => b.date < d).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    if (!before) { without += 1; continue; }
    total = total.add(q(before.net_assets).mul(expense.rate_pct).div(100).div(365));
  }
  return { accrued: total.toFixed(2), days, days_without_base: without };
}
