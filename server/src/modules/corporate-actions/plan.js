// Pure corporate action rules. Each kind turns an account's open lots (as of the entitlement date) into the
// transactions to post. No database access here, so every rule is unit tested with hand-checked numbers.

import { rule } from '../../http.js';
import { addDays } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';

export const KINDS = ['dividend', 'bonus', 'split', 'merger', 'demerger', 'rights', 'name_change', 'fund_dividend',
  'capital_reduction', 'cost_reduction', 'redemption', 'coupon'];

export const KIND_LABELS = {
  dividend: 'Cash dividend', bonus: 'Bonus issue', split: 'Split or consolidation', merger: 'Merger', demerger: 'Demerger (spin-off)',
  rights: 'Rights entitlement', name_change: 'Name change', fund_dividend: 'Fund dividend', capital_reduction: 'Capital reduction',
  cost_reduction: 'Cost reduction', redemption: 'Redemption or maturity', coupon: 'Coupon',
};

/** Kinds whose cash arrives on the payment date. The others take effect on the effective date. */
const PAID_KINDS = ['dividend', 'fund_dividend', 'coupon', 'redemption'];

const r2 = (v) => D(v).toDecimalPlaces(2);
const r4 = (v) => D(v).toDecimalPlaces(4);
const s2 = (v) => D(v).toFixed(2);
const s4 = (v) => D(v).toFixed(4);
const s6 = (v) => D(v).toFixed(6);
const total = (list) => list.reduce((s, v) => s.plus(v), ZERO);
const has = (v) => v !== null && v !== undefined && v !== '';

/** Holders are whoever held the security at the close of this date: the day before the ex-date, else the record date. */
export function holdingDate(ca) {
  if (ca.ex_date) return addDays(ca.ex_date, -1);
  return ca.record_date ?? null;
}

/** The date the transactions are posted on (and the date the action falls due for processing). */
export function postingDate(ca) {
  const first = PAID_KINDS.includes(ca.kind) ? (ca.payment_date ?? ca.effective_date) : ca.effective_date;
  return first ?? ca.ex_date ?? ca.record_date ?? ca.payment_date ?? null;
}

/** Funds are held in fractional units; everything else is delivered in whole units. */
export const wholeUnits = (security) => security?.family !== 'fund';

/**
 * Share out `num` new units for every `den` held across lots.
 * With whole units the entitlement is worked out on the total holding and rounded down; each lot gets its own
 * rounded-down share and the whole units left over go to the lots with the largest remainders (earliest lot on a tie).
 * @returns { parts: Decimal[], total: Decimal, fraction: Decimal }  fraction = the part of a unit not delivered
 */
export function allocate(quantities, num, den, whole = true) {
  const exact = quantities.map((q) => D(q).times(num).div(den));
  if (!whole) {
    const parts = exact.map((e) => e.toDecimalPlaces(6, Decimal.ROUND_DOWN));
    return { parts, total: total(parts), fraction: ZERO };
  }
  // Whole units and remainders are worked out on quantity x num before dividing, so they are exact: comparing
  // divided values would let rounding in the last digit decide which of two equal remainders gets the spare unit.
  const scaled = quantities.map((q) => D(q).times(num));
  const rems = scaled.map((x) => x.mod(den));
  const scaledTotal = total(scaled);
  const exactTotal = scaledTotal.div(den);
  const wholeTotal = scaledTotal.minus(scaledTotal.mod(den)).div(den);
  const parts = scaled.map((x, i) => x.minus(rems[i]).div(den));
  let left = wholeTotal.minus(total(parts));
  const order = rems.map((rem, i) => ({ i, rem })).sort((a, b) => b.rem.cmp(a.rem) || a.i - b.i);
  for (const o of order) {
    if (!left.gt(0)) break;
    parts[o.i] = parts[o.i].plus(1);
    left = left.minus(1);
  }
  return { parts, total: wholeTotal, fraction: exactTotal.minus(wholeTotal).toDecimalPlaces(6) };
}

function ratioOf(ca) {
  if (!has(ca.ratio_old) || !has(ca.ratio_new) || !D(ca.ratio_old).gt(0) || !D(ca.ratio_new).gt(0)) throw rule('This corporate action needs a ratio');
  return { oldR: D(ca.ratio_old), newR: D(ca.ratio_new) };
}

/** Cash per unit: `rate`, or that percent of face value when rate_is_percent. */
function unitRate(ca, security) {
  if (!has(ca.rate)) throw rule('This corporate action needs a rate');
  if (!ca.rate_is_percent) return D(ca.rate);
  if (!has(security?.face_value)) throw rule('The rate is a percent of face value, but the security has no face value');
  return D(security.face_value).times(ca.rate).div(100);
}

const base = (ca, date) => ({ trade_date: date, source: 'corporate_action', source_ref: String(ca.id ?? '') });

function fractionStep(ca, fraction, securityId, date, steps) {
  if (ca.fraction_handling !== 'cash' || !fraction.gt(0) || !has(ca.fraction_rate)) return ZERO;
  const cash = r2(fraction.times(ca.fraction_rate));
  if (cash.gt(0)) {
    steps.push({ ...base(ca, date), role: 'fraction', type: 'CA_CASH', security_id: securityId, gross_amount: s4(cash),
      narration: `Cash for a fraction of ${s6(fraction)} at ${s4(ca.fraction_rate)}` });
  }
  return cash;
}

/**
 * The rate at which tax is deducted from one account's income on this action, as a Decimal percent.
 * - An account that is not resident is taxed at `tds_rate_non_resident` when the action gives one, with no threshold.
 * - Otherwise `tds_rate` applies, unless the account's gross amount on this action is at or below `tds_threshold`
 *   (tax is deducted on the whole amount once it is above the threshold, not only on the excess).
 * @param account { residency } or undefined (treated as resident)
 * @returns { rate: Decimal, reason: null | 'threshold' | 'non_resident' }
 */
export function tdsRateFor(ca, account, gross) {
  const nonResident = !!account?.residency && account.residency !== 'resident';
  if (nonResident && has(ca.tds_rate_non_resident)) return { rate: D(ca.tds_rate_non_resident), reason: 'non_resident' };
  if (!has(ca.tds_rate) || !D(ca.tds_rate).gt(0)) return { rate: ZERO, reason: null };
  if (has(ca.tds_threshold) && D(gross).lte(ca.tds_threshold)) return { rate: ZERO, reason: 'threshold' };
  return { rate: D(ca.tds_rate), reason: null };
}

/** Tax on `gross` for this account, rounded to paise, with a line for the result when the threshold spared it. */
function tdsOf(ca, ctx, gross, notes) {
  const { rate, reason } = tdsRateFor(ca, ctx.account, gross);
  if (reason === 'threshold') notes.push(`No tax deducted: ${s2(gross)} is not above the threshold of ${s2(ca.tds_threshold)}.`);
  return { rate, tds: rate.gt(0) ? r2(gross.times(rate).div(100)) : ZERO };
}

function tdsStep(ca, ctx, gross, securityId, date, out) {
  const { rate, tds } = tdsOf(ca, ctx, gross, out.notes);
  if (tds.gt(0)) {
    out.steps.push({ ...base(ca, date), role: 'tds', type: 'TDS', security_id: securityId, gross_amount: s4(tds),
      narration: `Tax deducted at ${rate.toString()}%` });
  }
  return tds;
}

const empty = () => ({ entitled_quantity: ZERO, cash: ZERO, tds: ZERO, fraction: ZERO, fraction_cash: ZERO, steps: [], lots: [], notes: [] });

function planDividend(ca, lots, ctx, Q, date) {
  const out = empty();
  const gross = r2(Q.times(unitRate(ca, ctx.security)));
  if (!gross.gt(0)) return out;
  out.cash = gross;
  out.steps.push({ ...base(ca, date), role: 'dividend', type: 'DIVIDEND', security_id: ca.security_id, quantity: s6(Q), gross_amount: s4(gross),
    narration: `Dividend on ${s6(Q)} held` });
  out.tds = tdsStep(ca, ctx, gross, ca.security_id, date, out);
  return out;
}

function planFundDividend(ca, lots, ctx, Q, date) {
  const option = ca.payout_option ?? (ctx.security?.fund_option === 'reinvest' ? 'reinvest' : 'payout');
  if (option !== 'reinvest') return planDividend(ca, lots, ctx, Q, date);
  const out = empty();
  if (!has(ca.reinvest_price) || !D(ca.reinvest_price).gt(0)) throw rule('A reinvested dividend needs the reinvestment NAV');
  const gross = r2(Q.times(unitRate(ca, ctx.security)));
  const { tds } = tdsOf(ca, ctx, gross, out.notes);
  const net = gross.minus(tds);
  // Fund units are allotted to three decimals, rounded down.
  const units = net.div(ca.reinvest_price).toDecimalPlaces(3, Decimal.ROUND_DOWN);
  if (!units.gt(0)) return out;
  out.cash = gross;
  out.tds = tds;
  out.entitled_quantity = units;
  out.steps.push({ ...base(ca, date), role: 'reinvest', type: 'DIV_REINVEST', security_id: ca.security_id, quantity: s6(units), gross_amount: s4(net),
    narration: `Dividend of ${s2(net)} reinvested at ${s4(ca.reinvest_price)}` });
  if (tds.gt(0)) out.notes.push(`Tax of ${s2(tds)} was deducted before reinvestment and is not posted as a separate transaction.`);
  return out;
}

function planBonus(ca, lots, ctx, Q, date) {
  const out = empty();
  const { oldR, newR } = ratioOf(ca);
  const a = allocate(lots.map((l) => l.quantity), newR, oldR, wholeUnits(ctx.security));
  out.entitled_quantity = a.total;
  out.fraction = a.fraction;
  lots.forEach((l, i) => {
    out.lots.push({ lot_id: l.lot_id, acquired_date: l.acquired_date, quantity: s6(l.quantity), cost: s4(l.cost), new_quantity: s6(a.parts[i]), new_cost: '0.0000',
      new_acquired_date: ctx.bonusInheritsDate ? l.acquired_date : date });
    if (!a.parts[i].gt(0)) return;
    // Bonus units cost nothing and are held from the day they are allotted, not from the day the original
    // units were bought (Income-tax Act s.55(2)(aa)(iiia) and s.2(42A) Explanation 1(i)(f)). ctx.bonusInheritsDate
    // (parameter bonus_units_inherit_acquisition_date) keeps the original lot's date for books that are not kept for Indian tax.
    out.steps.push({ ...base(ca, date), role: 'in', type: 'CA_IN', security_id: ca.security_id, quantity: s6(a.parts[i]), cost_override: '0',
      acquired_date: ctx.bonusInheritsDate ? l.acquired_date : date, narration: `Bonus ${newR}:${oldR} on ${s6(l.quantity)} acquired ${l.acquired_date}` });
  });
  out.fraction_cash = fractionStep(ca, a.fraction, ca.security_id, date, out.steps);
  out.cash = out.fraction_cash;
  return out;
}

/** Split, consolidation and merger: every lot leaves at cost and comes back (in the target security) with the same cost and date. */
function planExchange(ca, lots, ctx, Q, date, target, word) {
  const out = empty();
  const { oldR, newR } = ratioOf(ca);
  const a = allocate(lots.map((l) => l.quantity), newR, oldR, wholeUnits(target));
  out.entitled_quantity = a.total;
  out.fraction = a.fraction;
  if (!a.total.gt(0)) {
    // Nothing whole is delivered: the position ends here, for the fraction cash or for nothing.
    const cash = ca.fraction_handling === 'cash' && has(ca.fraction_rate) ? r2(a.fraction.times(ca.fraction_rate)) : ZERO;
    out.steps.push({ ...base(ca, date), role: 'out', type: 'CA_RETURN', security_id: ca.security_id, quantity: s6(Q), gross_amount: s4(cash), price: cash.isZero() ? '0' : undefined,
      narration: `${word} ${oldR}:${newR}: holding too small for a whole unit` });
    out.fraction_cash = cash;
    out.cash = cash;
    lots.forEach((l) => out.lots.push({ lot_id: l.lot_id, acquired_date: l.acquired_date, quantity: s6(l.quantity), cost: s4(l.cost), new_quantity: s6(0), new_cost: s4(0) }));
    return out;
  }
  // A lot too small to receive a unit hands its cost to the first lot that does.
  const costs = lots.map((l) => D(l.cost));
  const receiver = a.parts.findIndex((p) => p.gt(0));
  a.parts.forEach((p, i) => {
    if (p.gt(0) || i === receiver) return;
    costs[receiver] = costs[receiver].plus(costs[i]);
    costs[i] = ZERO;
  });
  out.steps.push({ ...base(ca, date), role: 'out', type: 'CA_OUT', security_id: ca.security_id, quantity: s6(Q), narration: `${word} ${oldR}:${newR}: old holding out at cost` });
  lots.forEach((l, i) => {
    out.lots.push({ lot_id: l.lot_id, acquired_date: l.acquired_date, quantity: s6(l.quantity), cost: s4(l.cost), new_quantity: s6(a.parts[i]), new_cost: s4(costs[i]) });
    if (!a.parts[i].gt(0)) return;
    out.steps.push({ ...base(ca, date), role: 'in', type: 'CA_IN', security_id: target.id, quantity: s6(a.parts[i]), cost_override: s4(costs[i]),
      acquired_date: l.acquired_date, narration: `${word} ${oldR}:${newR} for ${s6(l.quantity)} acquired ${l.acquired_date}` });
  });
  out.fraction_cash = fractionStep(ca, a.fraction, target.id, date, out.steps);
  out.cash = out.fraction_cash;
  return out;
}

function planDemerger(ca, lots, ctx, Q, date) {
  const out = empty();
  const { oldR, newR } = ratioOf(ca);
  if (!ctx.newSecurity) throw rule('A demerger needs the new security');
  const pct = D(ca.cost_split_pct);
  const a = allocate(lots.map((l) => l.quantity), newR, oldR, wholeUnits(ctx.newSecurity));
  out.entitled_quantity = a.total;
  out.fraction = a.fraction;
  if (a.total.gt(0)) {
    // A lot that receives no new unit keeps all of its cost.
    const moved = lots.map((l, i) => (a.parts[i].gt(0) ? r4(D(l.cost).times(pct).div(100)) : ZERO));
    out.steps.push({ ...base(ca, date), role: 'out', type: 'CA_OUT', security_id: ca.security_id, quantity: s6(Q), narration: 'Demerger: holding out at cost' });
    lots.forEach((l, i) => {
      const keep = D(l.cost).minus(moved[i]);
      out.lots.push({ lot_id: l.lot_id, acquired_date: l.acquired_date, quantity: s6(l.quantity), cost: s4(l.cost), remaining_cost: s4(keep), new_quantity: s6(a.parts[i]), new_cost: s4(moved[i]) });
      out.steps.push({ ...base(ca, date), role: 'in', type: 'CA_IN', security_id: ca.security_id, quantity: s6(l.quantity), cost_override: s4(keep),
        acquired_date: l.acquired_date, narration: `Demerger: holding back with ${D(100).minus(pct).toString()}% of cost` });
    });
    lots.forEach((l, i) => {
      if (!a.parts[i].gt(0)) return;
      out.steps.push({ ...base(ca, date), role: 'in_new', type: 'CA_IN', security_id: ctx.newSecurity.id, quantity: s6(a.parts[i]), cost_override: s4(moved[i]),
        acquired_date: l.acquired_date, narration: `Demerger ${newR}:${oldR} with ${pct.toString()}% of cost, acquired ${l.acquired_date}` });
    });
  }
  out.fraction_cash = fractionStep(ca, a.fraction, ctx.newSecurity.id, date, out.steps);
  out.cash = out.fraction_cash;
  return out;
}

function planRights(ca, lots, ctx, Q) {
  const out = empty();
  const { oldR, newR } = ratioOf(ca);
  const a = allocate([Q], newR, oldR, wholeUnits(ctx.security));
  out.entitled_quantity = a.total;
  out.fraction = a.fraction;
  out.notes.push('Entitlement only. Enter the subscription as an IPO or rights application and allotment.');
  return out;
}

function planCostReduction(ca, lots, ctx, Q, date) {
  const out = empty();
  const cash = r2(Q.times(unitRate(ca, ctx.security)));
  if (!cash.gt(0)) return out;
  out.cash = cash;
  const settle = ca.payment_date && ca.payment_date > date ? ca.payment_date : undefined;
  let given = ZERO;
  const shares = lots.map((l, i) => {
    const share = i === lots.length - 1 ? cash.minus(given) : r4(cash.times(l.quantity).div(Q));
    given = given.plus(share);
    return share;
  });
  out.steps.push({ ...base(ca, date), role: 'out', type: 'CA_OUT', security_id: ca.security_id, quantity: s6(Q), narration: 'Capital returned: holding out at cost' });
  const back = [];
  lots.forEach((l, i) => {
    const reduction = Decimal.min(shares[i], D(l.cost));
    const keep = D(l.cost).minus(reduction);
    out.lots.push({ lot_id: l.lot_id, acquired_date: l.acquired_date, quantity: s6(l.quantity), cost: s4(l.cost), cash: s4(shares[i]), cost_reduction: s4(reduction),
      gain: s4(shares[i].minus(reduction)), new_quantity: s6(l.quantity), new_cost: s4(keep) });
    // The cost being returned sits on a lot of its own for a moment, so that the cash closes exactly that cost.
    out.steps.push({ ...base(ca, date), role: 'returned_cost', type: 'CA_IN', security_id: ca.security_id, quantity: s6(l.quantity), cost_override: s4(reduction),
      acquired_date: l.acquired_date, narration: 'Capital returned: cost being repaid' });
    out.steps.push({ ...base(ca, date), role: 'cash', type: 'CA_RETURN', security_id: ca.security_id, quantity: s6(l.quantity), gross_amount: s4(shares[i]), settle_date: settle,
      narration: `Capital returned on ${s6(l.quantity)} acquired ${l.acquired_date}` });
    back.push({ ...base(ca, date), role: 'in', type: 'CA_IN', security_id: ca.security_id, quantity: s6(l.quantity), cost_override: s4(keep),
      acquired_date: l.acquired_date, narration: 'Capital returned: holding back at reduced cost' });
  });
  out.steps.push(...back);
  return out;
}

function planRedemption(ca, lots, ctx, Q, date) {
  const out = empty();
  const security = ctx.security;
  const pct = has(ca.redemption_pct) ? D(ca.redemption_pct) : D(100);
  let qty = pct.gte(100) ? Q : Q.times(pct).div(100);
  if (!pct.gte(100)) qty = wholeUnits(security) ? qty.floor() : qty.toDecimalPlaces(6, Decimal.ROUND_DOWN);
  if (!qty.gt(0)) return out;
  let price = null;
  if (has(ca.rate)) price = unitRate(ca, security);
  else if (has(security?.redemption_value)) price = D(security.redemption_value);
  else if (has(security?.face_value)) price = D(security.face_value);
  const step = { ...base(ca, date), role: 'redemption', type: security?.family === 'deposit' ? 'DEPOSIT_MATURE' : 'REDEMPTION', security_id: ca.security_id, quantity: s6(qty) };
  let proceeds;
  if (price) {
    step.price = s6(price);
    proceeds = r4(qty.times(price));
    step.narration = `Redemption of ${s6(qty)} at ${s4(price)}`;
  } else {
    // No redemption price anywhere: repaid at what it cost (a deposit placed for its principal).
    if (!qty.eq(Q)) throw rule('A partial redemption needs a redemption price');
    proceeds = r4(total(lots.map((l) => D(l.cost))));
    step.gross_amount = s4(proceeds);
    step.narration = `Redemption of ${s6(qty)} at cost`;
  }
  const accrued = ca.include_accrued ? r4(D(ctx.accrued).times(qty).div(Q)) : ZERO;
  if (accrued.gt(0)) step.accrued_interest = s4(accrued);
  out.steps.push(step);
  out.entitled_quantity = qty;
  out.cash = proceeds.plus(accrued);
  out.accrued_interest = accrued;
  return out;
}

function planCoupon(ca, lots, ctx, Q, date) {
  const out = empty();
  const security = ctx.security;
  let perUnit;
  if (has(ca.rate)) perUnit = unitRate(ca, security);
  else {
    if (!has(security?.face_value) || !has(security?.coupon_rate)) throw rule('The security needs a face value and a coupon rate, or give the coupon per unit as the rate');
    const frequency = Number(security.coupon_frequency) > 0 ? Number(security.coupon_frequency) : 1;
    perUnit = D(security.face_value).times(security.coupon_rate).div(100).div(frequency);
  }
  const gross = r2(Q.times(perUnit));
  if (!gross.gt(0)) return out;
  out.cash = gross;
  out.steps.push({ ...base(ca, date), role: 'interest', type: 'INTEREST', security_id: ca.security_id, quantity: s6(Q), gross_amount: s4(gross),
    narration: `Coupon on ${s6(Q)} held` });
  out.tds = tdsStep(ca, ctx, gross, ca.security_id, date, out);
  return out;
}

/**
 * Work out what a corporate action does to one account.
 *
 * @param ca    corporate_action row
 * @param lots  the account's open long lots in the security at the close of holdingDate(ca), oldest first:
 *              [{ lot_id, quantity, cost, acquired_date }] (decimal strings)
 * @param ctx   { security: { id, family, face_value, coupon_rate, coupon_frequency, redemption_value, fund_option },
 *                newSecurity: { id, family } | null, accrued: unsettled accrued interest of the account in the security,
 *                account: { residency } - decides the rate of tax deducted (see tdsRateFor); a resident when absent,
 *                bonusInheritsDate: true to date bonus units from the original lot instead of from allotment }
 * @returns { kind, date, holding, entitled_quantity, cash, tds, net_cash, fraction, fraction_cash, steps, lots, notes }
 *          `steps` are postTransaction inputs (plus `role`) in posting order; decimals are strings.
 * @throws 422 when the action lacks something the kind needs
 */
export function planCorporateAction(ca, lots, ctx = {}) {
  const date = postingDate(ca);
  const open = lots.filter((l) => D(l.quantity).gt(0));
  const Q = total(open.map((l) => D(l.quantity)));
  let out = empty();
  if (Q.gt(0)) {
    switch (ca.kind) {
      case 'dividend': out = planDividend(ca, open, ctx, Q, date); break;
      case 'fund_dividend': out = planFundDividend(ca, open, ctx, Q, date); break;
      case 'bonus': out = planBonus(ca, open, ctx, Q, date); break;
      case 'split': out = planExchange(ca, open, ctx, Q, date, ctx.security ?? { id: ca.security_id }, 'Split'); break;
      case 'merger':
        if (!ctx.newSecurity) throw rule('A merger needs the new security');
        out = planExchange(ca, open, ctx, Q, date, ctx.newSecurity, 'Merger');
        break;
      case 'demerger': out = planDemerger(ca, open, ctx, Q, date); break;
      case 'rights': out = planRights(ca, open, ctx, Q); break;
      case 'capital_reduction':
      case 'cost_reduction': out = planCostReduction(ca, open, ctx, Q, date); break;
      case 'redemption': out = planRedemption(ca, open, ctx, Q, date); break;
      case 'coupon': out = planCoupon(ca, open, ctx, Q, date); break;
      case 'name_change': break;
      default: throw rule(`Unknown corporate action kind "${ca.kind}"`);
    }
  }
  const steps = out.steps.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)));
  return {
    kind: ca.kind,
    date,
    holding: s6(Q),
    entitled_quantity: s6(out.entitled_quantity),
    cash: s4(out.cash),
    tds: s4(out.tds),
    net_cash: s4(D(out.cash).minus(out.tds)),
    fraction: s6(out.fraction),
    fraction_cash: s4(out.fraction_cash),
    ...(out.accrued_interest ? { accrued_interest: s4(out.accrued_interest) } : {}),
    steps,
    lots: out.lots,
    notes: out.notes,
  };
}
