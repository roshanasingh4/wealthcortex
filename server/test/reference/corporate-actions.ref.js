// Reference implementation of what a corporate action does to a holding's lots: quantity, cost per
// lot and acquisition date. Written independently of src/modules/corporate-actions/plan.js, in
// exact integer arithmetic (BigInt; quantity in millionths, money in ten-thousandths).
//
// Rules and sources
// - Bonus (n new for every m held): new units come at nil cost (Income-tax Act s.55(2)(aa)(iiia));
//   the original lots keep their cost and date. The holding period of the bonus units runs from
//   their DATE OF ALLOTMENT, not from the date the original shares were bought (s.2(42A),
//   Explanation 1(i)(f): a financial asset allotted without payment on the basis of holding
//   another financial asset). Quantity effect as in the exchange adjustment methodology for a
//   bonus A:B, adjustment factor (A + B) / B (SEBI/NSE corporate-action adjustment framework for
//   derivatives): a 1:1 bonus doubles the quantity and halves the cost per share.
// - Split and consolidation (m old become n new): cost and acquisition date carry over lot by lot;
//   only the number of units changes (adjustment factor n / m).
// - Merger (amalgamation): the new shares take the cost of the old ones (s.49(2)) and the holding
//   period includes the period the old shares were held (s.2(42A), Explanation 1(i)(c)).
// - Demerger: the cost of the original shares is split between the two companies in the ratio the
//   company announces (net book value of assets transferred over net worth, s.49(2C) and (2D)),
//   here `cost_split_pct` to the new company; holding period carries over (Explanation 1(i)(g)).
// - Rights: an entitlement of n for every m, rounded down on the whole holding; shares taken up
//   cost what was paid and are held from allotment (s.55(2)(aa)(iii), s.2(42A) Explanation 1(i)(d)).
// - Whole units: the entitlement is worked out on the account's total holding and rounded down
//   (registrars credit whole shares per demat account); a fund keeps fractions to six places.
//   Sharing the whole units between lots is bookkeeping: each lot gets its rounded-down share and
//   spare units go to the lots with the largest fractional remainders, earliest first.
// - Cash dividend = units held x rate, to the paisa; tax deducted = dividend x rate %, to the paisa.
// - Coupon = units x face value x coupon % / payments a year. Redemption = units x redemption price.

import { money, qty, showMoney, showQty, mulDivHalfUp } from './lots.ref.js';

const Q = 1000000n;
const ratio = (text) => qty(text); // ratios scaled like quantities so 2.5 : 1 works

/** Whole-unit (or six-place) share of n-for-m across lot quantities. Returns { parts: BigInt[], total, fraction }. */
export function entitlement(quantities, num, den, whole) {
  const n = ratio(num);
  const d = ratio(den);
  const qs = quantities.map(qty);
  if (!whole) {
    const parts = qs.map((q) => (q * n) / d);
    return { parts, total: parts.reduce((a, b) => a + b, 0n), fraction: 0n };
  }
  // exact entitlement of lot i in units = q_i * n / (d * Q); work in numerators over the common denominator d * Q
  const denom = d * Q;
  const nums = qs.map((q) => q * n);
  const totalUnits = nums.reduce((a, b) => a + b, 0n) / denom;
  const floors = nums.map((x) => x / denom);
  const rems = nums.map((x, i) => ({ i, rem: x % denom }));
  let spare = totalUnits - floors.reduce((a, b) => a + b, 0n);
  rems.sort((a, b) => (a.rem > b.rem ? -1 : a.rem < b.rem ? 1 : a.i - b.i));
  for (const r of rems) {
    if (spare <= 0n) break;
    floors[r.i] += 1n;
    spare -= 1n;
  }
  const exactTotalMicro = mulDivHalfUp(nums.reduce((a, b) => a + b, 0n), 1n, d); // total entitlement in millionths, 6 places
  return { parts: floors.map((u) => u * Q), total: totalUnits * Q, fraction: exactTotalMicro - totalUnits * Q };
}

const lotOut = (security, q, c, acquired) => ({ security, quantity: showQty(q), cost: showMoney(c), acquired });
const sorted = (lots) => [...lots].sort((a, b) => (a.security - b.security) || (a.acquired < b.acquired ? -1 : a.acquired > b.acquired ? 1 : 0)
  || (a.quantity < b.quantity ? -1 : a.quantity > b.quantity ? 1 : 0) || (a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : 0));

/**
 * The lots an account holds after the action.
 * @param action { kind, ratio_old, ratio_new, cost_split_pct, date (allotment / effective date) }
 * @param lots   [{ quantity, cost, acquired }] in security 1, oldest first
 * @param opts   { whole (old security), wholeNew (new security) }; the new security is 2
 * @returns { lots: [{ security, quantity, cost, acquired }] sorted, entitled, fraction }
 */
export function afterAction(action, lots, { whole = true, wholeNew = true } = {}) {
  const out = [];
  const qs = lots.map((l) => l.quantity);
  if (action.kind === 'bonus') {
    const e = entitlement(qs, action.ratio_new, action.ratio_old, whole);
    lots.forEach((l, i) => {
      out.push(lotOut(1, qty(l.quantity), money(l.cost), l.acquired));
      if (e.parts[i] > 0n) out.push(lotOut(1, e.parts[i], 0n, action.date));
    });
    return { lots: sorted(out), entitled: showQty(e.total), fraction: showQty(e.fraction) };
  }
  if (action.kind === 'split' || action.kind === 'merger') {
    const target = action.kind === 'merger' ? 2 : 1;
    const e = entitlement(qs, action.ratio_new, action.ratio_old, action.kind === 'merger' ? wholeNew : whole);
    if (e.total === 0n) return { lots: [], entitled: showQty(0n), fraction: showQty(e.fraction) };
    const costs = lots.map((l) => money(l.cost));
    const first = e.parts.findIndex((p) => p > 0n);
    let orphan = 0n;
    e.parts.forEach((p, i) => { if (p === 0n) { orphan += costs[i]; costs[i] = 0n; } });
    costs[first] += orphan;
    lots.forEach((l, i) => { if (e.parts[i] > 0n) out.push(lotOut(target, e.parts[i], costs[i], l.acquired)); });
    return { lots: sorted(out), entitled: showQty(e.total), fraction: showQty(e.fraction) };
  }
  if (action.kind === 'demerger') {
    const e = entitlement(qs, action.ratio_new, action.ratio_old, wholeNew);
    const pct = money(action.cost_split_pct); // percent with four places
    lots.forEach((l, i) => {
      const cost = money(l.cost);
      const moved = e.total > 0n && e.parts[i] > 0n ? mulDivHalfUp(cost, pct, 100n * 10000n) : 0n;
      out.push(lotOut(1, qty(l.quantity), cost - moved, l.acquired));
      if (e.parts[i] > 0n) out.push(lotOut(2, e.parts[i], moved, l.acquired));
    });
    return { lots: sorted(out), entitled: showQty(e.total), fraction: showQty(e.fraction) };
  }
  if (action.kind === 'rights') {
    const total = lots.reduce((s, l) => s + qty(l.quantity), 0n);
    const e = entitlement([showQty(total)], action.ratio_new, action.ratio_old, whole);
    return { lots: sorted(lots.map((l) => lotOut(1, qty(l.quantity), money(l.cost), l.acquired))), entitled: showQty(e.total), fraction: showQty(e.fraction) };
  }
  throw new Error(`No reference for ${action.kind}`);
}

/** units x rate rounded to the paisa, and the tax deducted on it. Strings with four places. */
export function cashOnHolding(units, ratePerUnit, tdsPct = '0') {
  // rate may have six places: scale rate by 1e6, result in ten-thousandths rounded to 2 places (hundreds of ten-thousandths)
  const paise = mulDivHalfUp(qty(units), qty(ratePerUnit), Q * Q / 100n);
  const tds = mulDivHalfUp(paise, qty(tdsPct), 100n * Q);
  return { gross: showMoney(paise * 100n), tds: showMoney(tds * 100n) };
}

/**
 * Income on a holding and the tax deducted from it for one account. Strings with four places.
 * Rules: an account that is not resident is taxed at `nonResidentPct` when one is given, whatever the amount
 * (Income-tax Act s.195: no threshold for non-residents). A resident is taxed at `pct` on the whole amount once it
 * is ABOVE `threshold`, and not at all at or below it (s.194: no deduction where the dividend paid to a resident
 * individual in the year does not exceed the limit; the limit is applied here per payment).
 */
export function incomeWithTax(units, ratePerUnit, { pct = '0', nonResidentPct = null, threshold = null, resident = true } = {}) {
  const paise = mulDivHalfUp(qty(units), qty(ratePerUnit), Q * Q / 100n);
  let rate = qty(pct);
  if (!resident && nonResidentPct !== null) rate = qty(nonResidentPct);
  else if (threshold !== null && paise * 100n <= money(threshold)) rate = 0n;
  const tds = mulDivHalfUp(paise, rate, 100n * Q);
  return { gross: showMoney(paise * 100n), tds: showMoney(tds * 100n), net: showMoney((paise - tds) * 100n) };
}
