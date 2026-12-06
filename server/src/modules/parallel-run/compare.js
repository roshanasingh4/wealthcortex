// Compare what WealthCortex computes in a run's workspace with what the other system reported, figure by
// figure, and say why a figure differs when the data shows why. A cause is only named when a recomputation
// or an exact match of amounts supports it; otherwise the difference is left as 'unexplained'.

import { many } from '../../db.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';
import { realizedGains } from '../accounting/books.js';
import { dayFraction, valuationBasis } from '../fees/calc.js';
import { navPerUnit } from '../funds/calc.js';
import { computeReturns } from '../performance/service.js';
import { accruedInterest, DAY_COUNTS, lastCouponDate } from '../processing/accruals.js';
import { holdingRule, replay } from '../transactions/engine.js';
import { HOLDING_COLS, termThresholds } from '../transactions/service.js';
import { valuationAsOf, valueSeries } from '../valuation/service.js';

export const METRICS = {
  quantity: { label: 'Quantity', abs: '0.0005', rel: '0' },
  cost: { label: 'Cost', abs: '1', rel: '0.00001' },
  market_value: { label: 'Market value', abs: '1', rel: '0.00001' },
  unrealised_gain: { label: 'Unrealised gain', abs: '1', rel: '0.00001' },
  accrued_income: { label: 'Accrued income', abs: '1', rel: '0.0001' },
  cash: { label: 'Cash balance', abs: '1', rel: '0' },
  realised_total: { label: 'Realised gain', abs: '1', rel: '0.00001' },
  realised_short: { label: 'Short-term realised gain', abs: '1', rel: '0.00001' },
  realised_long: { label: 'Long-term realised gain', abs: '1', rel: '0.00001' },
  twr: { label: 'Time-weighted return (%)', abs: '0.01', rel: '0' },
  xirr: { label: 'Money-weighted return, XIRR (%)', abs: '0.01', rel: '0' },
  fees: { label: 'Fees charged', abs: '1', rel: '0.00001' },
  net_assets: { label: 'Net assets', abs: '1', rel: '0.00001' },
  nav_per_unit: { label: 'NAV per unit', abs: '0.0001', rel: '0' },
};

export const CAUSES = {
  rounding: 'Rounding',
  price_difference: 'Price difference',
  price_missing: 'No price loaded',
  missing_transaction: 'Missing transaction',
  lot_method_differs: 'Lot-matching method differs',
  corporate_action_not_applied: 'Corporate action not applied',
  day_count_convention: 'Accrual day-count convention',
  accrual_day_boundary: 'Accrual counted to a different day',
  accrued_in_market_value: 'Accrued income inside market value',
  fee_basis: 'Fee basis',
  fee_tax_basis: 'Tax on fees',
  trade_vs_settlement_date: 'Trade date against settlement date',
  charges_in_cost: 'Charges in cost',
  holding_period_rule: 'Holding-period rule',
  grandfathering_not_applied: 'Cost step-up of 31 January 2018 not applied',
  return_method: 'Return method or convention',
  follows_quantity: 'Follows the quantity difference',
  follows_cost: 'Follows the cost difference',
  follows_market_value: 'Follows the market value difference',
  follows_valuation: 'Follows a valuation difference',
  missing_cost_data: 'No cost in the opening positions',
  unexplained: 'Not explained',
};

/** Tolerances of a run: the defaults with the run's own on top. { metric: { abs: Decimal, rel: Decimal } } */
export function tolerancesOf(run) {
  const out = {};
  for (const [m, def] of Object.entries(METRICS)) {
    const own = run?.tolerances?.[m] ?? {};
    const pick = (v, fallback) => (v !== undefined && v !== null && v !== '' && /^\d+(\.\d+)?$/.test(String(v)) ? D(v) : D(fallback));
    out[m] = { abs: pick(own.abs, def.abs), rel: pick(own.rel, def.rel) };
  }
  return out;
}

/** Within tolerance when |difference| <= abs, or <= rel x |reference|. */
export function within(reference, computed, tol) {
  const diff = D(computed).minus(D(reference)).abs();
  return diff.lte(tol.abs) || diff.lte(tol.rel.times(D(reference).abs()));
}

const f = (v, dp = 2) => D(v).toDecimalPlaces(dp).toFixed(dp);
const has = (v) => v !== null && v !== undefined && v !== '';
const sum = (list, fn) => list.reduce((s, x) => s.plus(D(fn(x))), ZERO);
const describeTxn = (t) => `${t.type_code}${t.security_name ? ` ${t.security_name}` : ''} ${t.quantity && !D(t.quantity).isZero() ? `${D(t.quantity).toString()} ` : ''}on ${t.trade_date}${t.source_ref ? ` (${t.source_ref.replace(':', ' row ')})` : ''}`;

// ---- pure cause inference (exported for unit tests) ----

const RATIOS = (() => {
  const out = [];
  const gcd = (x, y) => (y ? gcd(y, x % y) : x);
  for (let a = 1; a <= 10; a += 1) for (let b = 1; b <= 10; b += 1) if (gcd(a, b) === 1) out.push({ value: new Decimal(a + b).div(b), text: `a ${a}:${b} bonus` });
  for (const n of [2, 3, 4, 5, 10, 20, 100]) {
    out.push({ value: new Decimal(n), text: `a 1-into-${n} split` });
    out.push({ value: new Decimal(1).div(n), text: `a ${n}-into-1 consolidation` });
  }
  return out;
})();

/** A simple corporate-action ratio that turns `computed` into exactly `reference`, or null. */
export function corporateActionRatio(reference, computed) {
  const r = D(reference);
  const c = D(computed);
  if (c.isZero() || r.isZero() || r.eq(c)) return null;
  const hits = RATIOS.filter((x) => c.times(x.value).minus(r).abs().lte('0.000001') || c.times(x.value).floor().eq(r));
  if (!hits.length) return null;
  return { ratio: r.div(c).toDecimalPlaces(6).toString(), text: [...new Set(hits.map((h) => h.text))].slice(0, 3).join(' or ') };
}

/** Quantity of a pair by settlement date instead of trade date. */
export const quantityBySettlement = (txns, asOf) => sum(txns.filter((t) => t.qty_effect !== 0 && (t.settle_date ?? t.trade_date) <= asOf), (t) => D(t.quantity).times(t.qty_effect));
const unsettled = (txns, asOf) => txns.filter((t) => t.trade_date <= asOf && (t.settle_date ?? t.trade_date) > asOf);

/** One transaction whose own figure equals the difference exactly, or null. */
export function singleMatch(txns, difference, valueOf, tol = '0.005') {
  const d = D(difference).abs();
  if (d.isZero()) return null;
  const hits = txns.filter((t) => D(valueOf(t)).abs().minus(d).abs().lte(tol));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Replay one account + security up to a date under a lot method, optionally leaving charges out of cost.
 * @returns { cost: Decimal (open lots), lots: n, closures: [...] } or null when the replay is not possible
 */
export function replayPair(txns, asOf, method, { without = null, longTermDays = 365, rule = null } = {}) {
  const rows = txns.filter((t) => t.trade_date <= asOf && (t.lot_action !== 'none' || t.income_kind === 'interest')).map((t) => {
    if (!without) return t;
    const strip = { ...t };
    if (without === 'all' || without === 'brokerage') { strip.brokerage = '0'; strip.other_charges = '0'; }
    if (without === 'all' || without === 'taxes') strip.taxes = '0';
    return strip;
  });
  try {
    const { state, steps } = replay(rows, { lotMethod: method, longTermDays, holdingRule: rule ?? undefined });
    const open = state.lots.filter((l) => l.quantity_remaining.gt(0));
    return { cost: sum(open, (l) => (l.side === 'short' ? l.cost_remaining.neg() : l.cost_remaining)), lots: open.length, closures: steps.flatMap((s) => s.closures) };
  } catch {
    return null;
  }
}

const METHOD_NAMES = { fifo: 'first in, first out', lifo: 'last in, first out', average: 'average cost', highest_cost: 'highest cost first' };
const WITHOUT_TEXT = { all: 'brokerage, taxes and other charges', taxes: 'taxes (for example securities transaction tax)', brokerage: 'brokerage and other charges' };

/** Why a cost differs although the quantity agrees. */
export function inferCostCause({ reference, computed, txns, asOf, method, tol, nilCostWarning }) {
  for (const other of Object.keys(METHOD_NAMES).filter((m) => m !== method)) {
    const alt = replayPair(txns, asOf, other);
    if (alt && within(reference, alt.cost, tol) && !within(computed, alt.cost, tol)) {
      return { cause: 'lot_method_differs', detail: `The cost of the lots still held under ${METHOD_NAMES[other]} is ${f(alt.cost)}, which is the reference figure; this run used ${METHOD_NAMES[method]} (${f(computed)}).`, evidence: { method_used: method, method_matching: other, cost_under_method: f(alt.cost, 4) } };
    }
  }
  for (const without of ['all', 'taxes', 'brokerage']) {
    const alt = replayPair(txns, asOf, method, { without });
    if (alt && within(reference, alt.cost, tol)) {
      return { cause: 'charges_in_cost', detail: `Quantity agrees and the cost differs by ${f(D(computed).minus(reference))}, exactly the ${WITHOUT_TEXT[without]} on the purchases still held: the reference cost leaves them out.`, evidence: { excluded: without, cost_without: f(alt.cost, 4) } };
    }
  }
  if (nilCostWarning) return { cause: 'missing_cost_data', detail: 'An opening position of this security was loaded without a cost, so its lots stand at nil cost here.', evidence: {} };
  const base = replayPair(txns, asOf, method);
  const lots = base?.lots ?? 1;
  if (D(computed).minus(reference).abs().lte(Decimal.max('0.05', new Decimal('0.01').times(lots)))) {
    return { cause: 'rounding', detail: `The difference of ${f(D(computed).minus(reference), 4)} is within a paisa per lot over ${lots} lot${lots === 1 ? '' : 's'}.`, evidence: { lots } };
  }
  return { cause: 'unexplained', detail: 'Quantity agrees but no lot method or treatment of charges tried here reproduces the reference cost. Compare the lots on both sides.', evidence: {} };
}

/** Why a quantity differs. */
export function inferQuantityCause({ reference, computed, txns, asOf, tol, rejected }) {
  if (rejected.length) {
    return { cause: 'missing_transaction', detail: `${rejected.length} row${rejected.length === 1 ? '' : 's'} for this security could not be posted when the book was loaded (row ${rejected.slice(0, 5).map((r) => r.row_no).join(', ')}): ${rejected[0].message}`, evidence: { rejected_rows: rejected.slice(0, 20) } };
  }
  const bySettle = quantityBySettlement(txns, asOf);
  const open = unsettled(txns.filter((t) => t.qty_effect !== 0), asOf);
  if (open.length && within(reference, bySettle, tol)) {
    return { cause: 'trade_vs_settlement_date', detail: `Counting only what had settled by ${asOf} gives ${bySettle.toString()}, the reference quantity. ${open.length} trade${open.length === 1 ? ' was' : 's were'} dealt on or before that date and settled after it: ${open.slice(0, 3).map(describeTxn).join('; ')}.`, evidence: { quantity_by_settlement_date: bySettle.toString(), txn_ids: open.map((t) => t.id) } };
  }
  const ratio = corporateActionRatio(reference, computed);
  const actions = txns.filter((t) => t.type_family === 'corporate_action' && t.trade_date <= asOf);
  if (ratio && !actions.length) {
    return { cause: 'corporate_action_not_applied', detail: `The reference quantity is exactly ${ratio.ratio} times the quantity computed from the transactions loaded, as after ${ratio.text}; no corporate action for this security is in the transactions.`, evidence: { ratio: ratio.ratio } };
  }
  const inverse = corporateActionRatio(computed, reference);
  if (inverse && actions.length) {
    return { cause: 'corporate_action_not_applied', detail: `The quantity computed here is exactly ${inverse.ratio} times the reference quantity, as after ${inverse.text}: the transactions loaded include a corporate action (${describeTxn(actions[actions.length - 1])}) that the reference holding does not reflect.`, evidence: { ratio: inverse.ratio, txn_ids: actions.map((t) => t.id) } };
  }
  const diff = D(computed).minus(reference);
  const one = singleMatch(txns.filter((t) => t.qty_effect !== 0 && t.trade_date <= asOf), diff, (t) => t.quantity, '0.0005');
  if (one && D(one.quantity).times(one.qty_effect).isNeg() === diff.isNeg()) {
    return { cause: 'missing_transaction', detail: `The difference of ${diff.toString()} is exactly one transaction: ${describeTxn(one)}. The reference holding does not include it.`, evidence: { txn_ids: [one.id] } };
  }
  const later = singleMatch(txns.filter((t) => t.qty_effect !== 0 && t.trade_date > asOf), diff, (t) => t.quantity, '0.0005');
  if (later && D(later.quantity).times(later.qty_effect).isNeg() !== diff.isNeg()) {
    return { cause: 'trade_vs_settlement_date', detail: `The difference of ${diff.neg().toString()} is exactly ${describeTxn(later)}, dated after ${asOf}: the reference already counts it.`, evidence: { txn_ids: [later.id] } };
  }
  return { cause: 'unexplained', detail: 'No single transaction, settlement timing or corporate-action ratio accounts for the difference. Compare the transaction lists on both sides.', evidence: {} };
}

/** Why a market value differs although quantity agrees. */
export function inferMarketValueCause({ ref, holding, prices, asOf, tol }) {
  if (!holding.priced) return { cause: 'price_missing', detail: `No price is loaded for this security on or before ${asOf}, so it is carried at cost here.`, evidence: {} };
  const q = D(holding.quantity);
  const refPrice = has(ref.price) ? D(ref.price) : (has(ref.quantity) && !D(ref.quantity).isZero() ? D(ref.market_value).div(ref.quantity) : (q.isZero() ? null : D(ref.market_value).div(q)));
  const used = D(holding.price);
  const accrued = D(holding.accrued_income);
  if (accrued.gt(0) && within(ref.market_value, D(holding.market_value).plus(accrued), tol)) {
    return { cause: 'accrued_in_market_value', detail: `The reference market value includes accrued income of ${f(accrued)}; here it is shown separately.`, evidence: { accrued_income: f(accrued, 4) } };
  }
  if (refPrice && refPrice.minus(used).abs().gt('0.000001')) {
    if (refPrice.toDecimalPlaces(2).eq(used.toDecimalPlaces(2)) || refPrice.minus(used).abs().times(q.abs()).lte(Decimal.max(tol.abs, '1'))) {
      return { cause: 'rounding', detail: `The prices agree to two decimals (${refPrice.toDecimalPlaces(6).toString()} against ${used.toString()}); the difference is the rounding of the price.`, evidence: {} };
    }
    const same = prices.filter((p) => D(p.close).minus(refPrice).abs().lte('0.005') && p.date !== holding.price_date);
    const stale = holding.price_date < asOf ? ` (${daysBetween(holding.price_date, asOf)} day${daysBetween(holding.price_date, asOf) === 1 ? '' : 's'} before the valuation date: no later price is loaded)` : '';
    if (same.length) {
      return { cause: 'price_difference', detail: `The reference values the holding at ${refPrice.toDecimalPlaces(4).toString()}, which is the price loaded for ${same[same.length - 1].date}; this run used ${used.toString()} dated ${holding.price_date}${stale}.`, evidence: { reference_price: refPrice.toDecimalPlaces(6).toString(), price_used: used.toString(), price_date: holding.price_date, matching_price_date: same[same.length - 1].date } };
    }
    return { cause: 'price_difference', detail: `The reference values the holding at ${refPrice.toDecimalPlaces(4).toString()}; this run used ${used.toString()} dated ${holding.price_date}${stale}. Quantity ${q.toString()} x the price difference = ${f(refPrice.minus(used).times(q))}.`, evidence: { reference_price: refPrice.toDecimalPlaces(6).toString(), price_used: used.toString(), price_date: holding.price_date } };
  }
  return { cause: 'unexplained', detail: 'Quantity and price agree but the market value does not. Check for a contract multiplier or a face-value factor in the reference.', evidence: {} };
}

/** Why accrued income differs: another day-count convention, or a day more or less. */
export function inferAccruedCause({ reference, computed, security, quantity, asOf, tol, firstHeld }) {
  if (!security || !D(security.coupon_rate ?? 0).gt(0)) return { cause: 'unexplained', detail: 'The security has no coupon terms loaded, so nothing accrues here. Add its face value, coupon rate and day count to the securities file.', evidence: {} };
  let anchor = lastCouponDate(security, addDays(asOf, -1)) ?? firstHeld;
  if (firstHeld && (!anchor || firstHeld > anchor) && !security.maturity_date) anchor = firstHeld;
  if (!anchor) return { cause: 'unexplained', detail: 'The last coupon date could not be worked out (no maturity date or coupon frequency).', evidence: {} };
  const used = security.day_count || 'ACT/365';
  for (const dc of DAY_COUNTS) {
    const v = accruedInterest({ ...security, day_count: dc }, quantity, anchor, asOf);
    if (dc !== used && within(reference, v, tol) && !within(computed, v, tol)) {
      return { cause: 'day_count_convention', detail: `Interest from ${anchor} to ${asOf} is ${f(v)} on ${dc}, the reference figure; this security accrues on ${used} here (${f(computed)}).`, evidence: { convention_used: used, convention_matching: dc, from: anchor } };
    }
  }
  for (const shift of [1, -1]) {
    const v = accruedInterest(security, quantity, anchor, addDays(asOf, shift));
    if (within(reference, v, tol)) {
      return { cause: 'accrual_day_boundary', detail: `The reference figure is the interest to ${addDays(asOf, shift)} (${f(v)}), one day ${shift > 0 ? 'more' : 'less'} than is counted here: it ${shift > 0 ? 'includes' : 'excludes'} a day at one end of the period.`, evidence: { from: anchor, to: addDays(asOf, shift) } };
    }
  }
  return { cause: 'unexplained', detail: `No supported day-count convention gives the reference figure for interest from ${anchor}. Check the coupon rate, face value and last coupon date.`, evidence: { from: anchor } };
}

/** Why a cash balance differs. */
export function inferCashCause({ reference, computed, txns, asOf, tol, rejected }) {
  const diff = D(computed).minus(reference);
  const bySettle = sum(txns.filter((t) => (t.settle_date ?? t.trade_date) <= asOf), (t) => t.net_amount);
  const open = unsettled(txns.filter((t) => !D(t.net_amount).isZero()), asOf);
  if (open.length && within(reference, bySettle, tol)) {
    return { cause: 'trade_vs_settlement_date', detail: `Cash by settlement date is ${f(bySettle)}, the reference balance: ${open.length} transaction${open.length === 1 ? '' : 's'} dealt by ${asOf} settled later (${open.slice(0, 3).map(describeTxn).join('; ')}).`, evidence: { cash_by_settlement_date: f(bySettle, 4), txn_ids: open.map((t) => t.id) } };
  }
  if (rejected.length) {
    return { cause: 'missing_transaction', detail: `${rejected.length} row${rejected.length === 1 ? '' : 's'} of this account could not be posted when the book was loaded (row ${rejected.slice(0, 5).map((r) => r.row_no).join(', ')}): ${rejected[0].message}`, evidence: { rejected_rows: rejected.slice(0, 20) } };
  }
  const one = singleMatch(txns.filter((t) => t.trade_date <= asOf), diff, (t) => t.net_amount);
  if (one && D(one.net_amount).isNeg() === diff.isNeg()) {
    return { cause: 'missing_transaction', detail: `The difference of ${f(diff)} is exactly the cash of one transaction: ${describeTxn(one)}. The reference balance does not include it.`, evidence: { txn_ids: [one.id] } };
  }
  const later = singleMatch(txns.filter((t) => t.trade_date > asOf), diff, (t) => t.net_amount);
  if (later && D(later.net_amount).isNeg() !== diff.isNeg()) {
    return { cause: 'trade_vs_settlement_date', detail: `The difference of ${f(diff.neg())} is exactly the cash of ${describeTxn(later)}, dated after ${asOf}: the reference already counts it.`, evidence: { txn_ids: [later.id] } };
  }
  return { cause: 'unexplained', detail: 'No single transaction or settlement timing accounts for the difference. Compare the bank book with the reference cash statement.', evidence: {} };
}

// ---- the comparison ----

const TXN_SQL = `
  select t.id, t.account_id, t.security_id, t.trade_date, t.settle_date, t.quantity, t.price, t.gross_amount, t.brokerage, t.taxes, t.other_charges,
         t.accrued_interest, t.net_amount, t.cost_override, t.acquired_date, t.capital_treatment, t.source_ref, t.narration,
         tt.code as type_code, tt.family as type_family, tt.qty_effect, tt.cash_effect, tt.lot_action, tt.income_kind, tt.expense_kind,
         tt.capital_treatment as native_treatment, s.name as security_name
  from txn t join txn_type tt on tt.id = t.txn_type_id left join security s on s.id = t.security_id
  where t.status = 'posted' order by t.trade_date, t.id`;

/**
 * Compare a loaded book with the reference datasets.
 * @param ws    workspace client
 * @param run   parallel_run row
 * @param files { dataset: [records] }
 * @param book  what loadBook returned
 * @returns [{ metric, account, security, as_of, period_from, reference, computed, difference, status, cause, cause_detail, evidence, source }]
 */
export async function compareBook(ws, run, files, book) {
  const tol = tolerancesOf(run);
  const settings = run.settings ?? {};
  const results = [];
  const accountOf = (r) => (has(r.account) ? String(r.account).trim() : settings.default_account || 'BOOK');
  const allTxns = await many(ws, TXN_SQL);
  const txnsOfAccount = (id) => allTxns.filter((t) => t.account_id === id);
  const txnsOfPair = (id, sid) => allTxns.filter((t) => t.account_id === id && t.security_id === sid);
  const prices = await many(ws, 'select security_id, date, close from price order by date');
  const securityRows = new Map((await many(ws, `
    select s.id, s.name, s.face_value, s.coupon_rate, s.coupon_frequency, s.day_count, s.issue_date, s.maturity_date, st.family, ${HOLDING_COLS}
    from security s join security_type st on st.id = s.security_type_id left join security_subtype ss on ss.id = s.security_subtype_id`)).map((s) => [s.id, s]));
  const thresholds = await termThresholds(ws);
  const rejectedFor = (account, securityName = null) => book.issues.filter((i) => i.severity === 'rejected' && i.account === account && (securityName === null || (i.security && String(i.security).trim().toLowerCase() === String(securityName).trim().toLowerCase())));
  const lastDate = book.last_date;
  const rowsOf = (list) => list.slice(0, 50).map((r) => ({ row_no: r.row_no, raw: r._raw }));

  const push = (metric, key, reference, computed, source, infer) => {
    const row = { metric, account: key.account, security: key.security ?? null, as_of: key.as_of ?? null, period_from: key.period_from ?? null, source, cause: null, cause_detail: null, evidence: null };
    if (!has(reference)) Object.assign(row, { reference: null, computed: D(computed).toString(), difference: null, status: 'not_in_reference' });
    else if (!has(computed)) Object.assign(row, { reference: D(reference).toString(), computed: null, difference: null, status: 'not_computed' });
    else {
      const ok = within(reference, computed, tol[metric]);
      Object.assign(row, { reference: D(reference).toString(), computed: D(computed).toString(), difference: D(computed).minus(reference).toString(), status: ok ? 'match' : 'break' });
    }
    if (row.status !== 'match' && infer) {
      let c;
      try { c = infer(row); } catch (err) { c = { cause: 'unexplained', detail: `The cause could not be worked out (${String(err.message).slice(0, 120)}).`, evidence: {} }; }
      if (c) Object.assign(row, { cause: c.cause, cause_detail: c.detail, evidence: c.evidence ?? {} });
    }
    results.push(row);
    return row;
  };

  // ---- holdings ----
  const refHoldings = (files.ref_holdings ?? []).filter((r) => !r._bad);
  const holdingBreaks = new Set(); // `${account}|${as_of}` with any holding or cash break, for "follows" causes
  const byDate = new Map();
  for (const r of refHoldings) {
    const asOf = r.as_of ?? settings.as_of ?? lastDate;
    if (!byDate.has(asOf)) byDate.set(asOf, []);
    byDate.get(asOf).push(r);
  }
  const valuations = new Map();
  const valuation = async (asOf) => {
    if (!valuations.has(asOf)) valuations.set(asOf, await valuationAsOf(ws, [...book.accounts.values()], asOf));
    return valuations.get(asOf);
  };
  for (const [asOf, rows] of byDate) {
    const val = await valuation(asOf);
    const groups = new Map();
    for (const r of rows) {
      const account = accountOf(r);
      const sec = book.securities.get(book.resolveKey(r));
      const k = `${account}|${sec?.id ?? `?${r.security}`}`;
      if (!groups.has(k)) groups.set(k, { account, sec, name: sec?.name ?? r.security, rows: [] });
      groups.get(k).rows.push(r);
    }
    const seen = new Set();
    for (const g of groups.values()) {
      const accountId = book.accounts.get(g.account);
      const h = g.sec ? val.holdings.find((x) => x.account_id === accountId && x.security_id === g.sec.id) : null;
      if (h) seen.add(`${accountId}:${g.sec.id}`);
      const total = (field) => (g.rows.some((r) => has(r[field])) ? sum(g.rows.filter((r) => has(r[field])), (r) => r[field]).toString() : null);
      const ref = { quantity: total('quantity'), cost: total('cost'), market_value: total('market_value'), unrealised_gain: total('unrealised_gain'), accrued_income: total('accrued_income'), price: g.rows.find((r) => has(r.price))?.price ?? null };
      const key = { account: g.account, security: g.name, as_of: asOf };
      const source = { dataset: 'ref_holdings', rows: rowsOf(g.rows), account_id: accountId ?? null, security_id: g.sec?.id ?? null };
      const txns = g.sec && accountId ? txnsOfPair(accountId, g.sec.id) : [];
      const comp = h ?? { quantity: '0', cost: '0', market_value: '0', unrealized_gain: '0', accrued_income: '0', priced: true, price: null };
      let qRow = null; let cRow = null; let mRow = null;
      if (ref.quantity !== null) {
        qRow = push('quantity', key, ref.quantity, comp.quantity, source, () => inferQuantityCause({ reference: ref.quantity, computed: comp.quantity, txns, asOf, tol: tol.quantity, rejected: rejectedFor(g.account, g.name) }));
      }
      const qBroke = qRow?.status === 'break';
      const follows = (row) => ({ cause: 'follows_quantity', detail: `The quantity differs (${qRow.cause_detail})`, evidence: { ...(qRow.evidence ?? {}), follows: 'quantity', quantity_cause: qRow.cause } });
      if (ref.cost !== null) {
        const nil = book.issues.some((i) => i.dataset === 'positions' && i.severity === 'warning' && i.account === g.account && /No cost/.test(i.message) && String(i.security).toLowerCase() === String(g.rows[0].security ?? '').toLowerCase());
        cRow = push('cost', key, ref.cost, comp.cost, source, (row) => (qBroke ? follows(row) : inferCostCause({ reference: ref.cost, computed: comp.cost, txns, asOf, method: run.lot_method, tol: tol.cost, nilCostWarning: nil })));
      }
      if (ref.market_value !== null) {
        mRow = push('market_value', key, ref.market_value, comp.market_value, source, (row) => (qBroke ? follows(row) : (h ? inferMarketValueCause({ ref, holding: h, prices: prices.filter((p) => p.security_id === g.sec.id), asOf, tol: tol.market_value }) : { cause: 'unexplained', detail: 'Nothing is held here on this date.', evidence: {} })));
      }
      if (ref.unrealised_gain !== null) {
        push('unrealised_gain', key, ref.unrealised_gain, comp.unrealized_gain, source, (row) => {
          if (qBroke) return follows(row);
          const parent = cRow?.status === 'break' ? ['follows_cost', cRow] : mRow?.status === 'break' ? ['follows_market_value', mRow] : null;
          if (parent) return { cause: parent[0], detail: `Gain = market value - cost, and the ${parent[0] === 'follows_cost' ? 'cost' : 'market value'} differs: ${parent[1].cause_detail}`, evidence: { follows: parent[0] === 'follows_cost' ? 'cost' : 'market_value', parent_cause: parent[1].cause } };
          if (D(row.difference).abs().lte('0.05')) return { cause: 'rounding', detail: 'Cost and market value agree; the gain differs by rounding only.', evidence: {} };
          return { cause: 'unexplained', detail: 'Cost and market value agree within tolerance but the gain does not: the reference may compute it from unrounded figures or include accrued income.', evidence: {} };
        });
      }
      if (ref.accrued_income !== null) {
        const firstHeld = txns.find((t) => t.qty_effect > 0)?.trade_date ?? null;
        push('accrued_income', key, ref.accrued_income, comp.accrued_income, source, () => inferAccruedCause({ reference: ref.accrued_income, computed: comp.accrued_income, security: g.sec ? securityRows.get(g.sec.id) : null, quantity: comp.quantity, asOf, tol: tol.accrued_income, firstHeld }));
      }
      if ([qRow, cRow, mRow].some((r) => r && r.status !== 'match')) holdingBreaks.add(`${g.account}|${asOf}`);
    }
    // Held here, absent from the reference statement of an account that the statement covers.
    const covered = new Set([...groups.values()].map((g) => book.accounts.get(g.account)));
    for (const h of val.holdings) {
      if (!covered.has(h.account_id) || seen.has(`${h.account_id}:${h.security_id}`)) continue;
      const account = [...book.accounts.entries()].find(([, id]) => id === h.account_id)[0];
      const txns = txnsOfPair(h.account_id, h.security_id);
      push('quantity', { account, security: h.security_name, as_of: asOf }, null, h.quantity, { dataset: 'ref_holdings', rows: [], account_id: h.account_id, security_id: h.security_id }, () => {
        const c = inferQuantityCause({ reference: '0', computed: h.quantity, txns, asOf, tol: tol.quantity, rejected: rejectedFor(account, h.security_name) });
        return c.cause === 'unexplained' ? { cause: 'unexplained', detail: 'Held here on this date but not in the reference statement. A sale, transfer out or redemption may be missing from the transactions loaded.', evidence: {} } : c;
      });
      holdingBreaks.add(`${account}|${asOf}`);
    }
  }

  // ---- cash ----
  for (const r of (files.ref_cash ?? []).filter((x) => !x._bad && has(x.balance))) {
    const account = accountOf(r);
    const accountId = book.accounts.get(account);
    const asOf = r.as_of ?? settings.as_of ?? lastDate;
    const val = await valuation(asOf);
    const mine = val.accounts.find((a) => a.account_id === accountId);
    const row = push('cash', { account, as_of: asOf }, r.balance, mine?.cash ?? '0', { dataset: 'ref_cash', rows: rowsOf([r]), account_id: accountId },
      () => inferCashCause({ reference: r.balance, computed: mine?.cash ?? '0', txns: txnsOfAccount(accountId), asOf, tol: tol.cash, rejected: rejectedFor(account) }));
    if (row.status !== 'match') holdingBreaks.add(`${account}|${asOf}`);
  }

  // ---- realised gains ----
  const realised = (files.ref_realised ?? []).filter((r) => !r._bad);
  if (realised.length) {
    const saleDates = realised.map((r) => r.sale_date).filter(has).sort();
    const groups = new Map();
    for (const r of realised) {
      const account = accountOf(r);
      const from = r.period_from ?? settings.realised_from ?? (saleDates[0] ?? book.first_date);
      const to = r.period_to ?? settings.realised_to ?? (saleDates[saleDates.length - 1] ?? lastDate);
      const perSecurity = settings.realised_by_security !== false && has(r.security ?? r.isin);
      const sec = perSecurity ? book.securities.get(book.resolveKey(r)) : null;
      const k = `${account}|${from}|${to}|${perSecurity ? (sec?.id ?? `?${r.security}`) : '*'}`;
      if (!groups.has(k)) groups.set(k, { account, from, to, sec, name: perSecurity ? (sec?.name ?? r.security) : null, rows: [] });
      groups.get(k).rows.push(r);
    }
    for (const g of groups.values()) {
      const accountId = book.accounts.get(g.account);
      const ref = { short: null, long: null, total: null };
      const addTo = (k, v) => { ref[k] = (ref[k] ?? ZERO).plus(D(v)); };
      for (const r of g.rows) {
        if (has(r.short_term_gain)) addTo('short', r.short_term_gain);
        if (has(r.long_term_gain)) addTo('long', r.long_term_gain);
        if (has(r.gain)) {
          addTo('total', r.gain);
          if (has(r.term) && !has(r.short_term_gain) && !has(r.long_term_gain)) addTo(/long|lt/i.test(r.term) ? 'long' : 'short', r.gain);
        }
      }
      if (ref.total === null && (ref.short !== null || ref.long !== null)) ref.total = (ref.short ?? ZERO).plus(ref.long ?? ZERO);
      const mine = await realizedGains(ws, [accountId], g.from, g.to, { securityId: g.sec?.id ?? null });
      const key = { account: g.account, security: g.name, as_of: g.to, period_from: g.from };
      const source = { dataset: 'ref_realised', rows: rowsOf(g.rows), account_id: accountId ?? null, security_id: g.sec?.id ?? null, period_to: g.to };
      const pairs = [...new Set(mine.rows.map((c) => c.security_id))];
      const gainUnder = (method, opts = {}) => {
        let total = ZERO; let short = ZERO; let long = ZERO;
        for (const sid of pairs) {
          const s = securityRows.get(sid);
          // A rule being tried overrides the security's own; otherwise the same rule the books were kept under.
          const own = holdingRule(s, thresholds);
          const days = opts.thresholdFor ? opts.thresholdFor(s) : (own.days ?? Infinity);
          const term = opts.thresholdFor ? { longTermDays: days } : { rule: own };
          const alt = replayPair(txnsOfPair(accountId, sid), g.to, method, { without: opts.without ?? null, ...term });
          if (!alt) return null;
          for (const c of alt.closures.filter((x) => x.close_date >= g.from && x.close_date <= g.to)) {
            total = total.plus(c.gain);
            const isLong = opts.byDays ? c.holding_days > days : c.term === 'long';
            if (isLong) long = long.plus(c.gain); else short = short.plus(c.gain);
          }
        }
        return { total, short, long };
      };
      let totalRow = null;
      if (ref.total !== null) {
        totalRow = push('realised_total', key, ref.total, mine.totals.gain, source, () => {
          for (const other of Object.keys(METHOD_NAMES).filter((m) => m !== run.lot_method)) {
            const alt = gainUnder(other);
            if (alt && within(ref.total, alt.total, tol.realised_total) && !within(mine.totals.gain, alt.total, tol.realised_total)) {
              return { cause: 'lot_method_differs', detail: `Matching the sales of the period against lots ${METHOD_NAMES[other]} gives a gain of ${f(alt.total)}, the reference figure; this run used ${METHOD_NAMES[run.lot_method]} (${f(mine.totals.gain)}).`, evidence: { method_used: run.lot_method, method_matching: other } };
            }
          }
          for (const without of ['all', 'taxes', 'brokerage']) {
            const alt = gainUnder(run.lot_method, { without });
            if (alt && within(ref.total, alt.total, tol.realised_total)) {
              return { cause: 'charges_in_cost', detail: `Leaving ${WITHOUT_TEXT[without]} out of cost and proceeds gives a gain of ${f(alt.total)}, the reference figure: the reference gain is ${f(D(ref.total).minus(mine.totals.gain))} higher by exactly those charges.`, evidence: { excluded: without } };
            }
          }
          const old = mine.rows.filter((c) => c.buy_date < '2018-02-01' && securityRows.get(c.security_id)?.equity_oriented);
          if (old.length) {
            return { cause: 'grandfathering_not_applied', detail: `${old.length} of the lots sold were equity acquired before 1 February 2018 (gain here ${f(sum(old, (c) => c.gain))}). For those the tax cost is stepped up to the fair market value of 31 January 2018 (Income-tax Act s.55(2)(ac)), which WealthCortex does not apply; a reference that does will show a lower gain.`, evidence: { closure_ids: old.map((c) => c.closure_id), gain_on_those_lots: f(sum(old, (c) => c.gain), 4) } };
          }
          const rej = rejectedFor(g.account, g.name);
          if (rej.length) return { cause: 'missing_transaction', detail: `${rej.length} row${rej.length === 1 ? '' : 's'} could not be posted when the book was loaded (row ${rej.slice(0, 5).map((r) => r.row_no).join(', ')}): ${rej[0].message}`, evidence: { rejected_rows: rej.slice(0, 20) } };
          return { cause: 'unexplained', detail: 'No lot method or treatment of charges tried here reproduces the reference gain. Compare the sales lot by lot.', evidence: {} };
        });
      }
      const splitCause = (row) => {
        if (totalRow?.status === 'break') return { cause: totalRow.cause, detail: `The total gain differs: ${totalRow.cause_detail}`, evidence: { follows: 'realised_total' } };
        const target = { short: ref.short, long: ref.long };
        const fits = (alt) => alt && (target.short === null || within(target.short, alt.short, tol.realised_short)) && (target.long === null || within(target.long, alt.long, tol.realised_long));
        const tries = [
          ['a count of days (more than 365 days is long term) instead of calendar months', { byDays: true }],
          ['12 months for every security', { thresholdFor: () => 365 }],
          ['24 months for securities that are not equity oriented', { thresholdFor: (s) => (s.equity_oriented ? thresholds.equity : 730) }],
          ['36 months for securities that are not equity oriented', { thresholdFor: (s) => (s.equity_oriented ? thresholds.equity : 1095) }],
        ];
        for (const [text, opts] of tries) {
          if (fits(gainUnder(run.lot_method, opts))) return { cause: 'holding_period_rule', detail: `The total gain agrees; the split agrees when the long-term test is ${text}. Here it is ${thresholds.equity / 365 * 12} months for equity and equity-oriented funds, ${Math.round(thresholds.listed / 365 * 12)} months for other listed securities and ${Math.round(thresholds.other / 365 * 12)} months for the rest, with debt fund units, market linked debentures and unlisted bonds always short term.`, evidence: { rule_matching: text } };
        }
        const near = mine.rows.filter((c) => { const t = holdingRule(securityRows.get(c.security_id) ?? {}, thresholds).days; return t !== null && Math.abs(c.holding_days - t) <= 7; });
        const nil = mine.rows.filter((c) => D(c.cost).isZero());
        if (nil.length) return { cause: 'holding_period_rule', detail: `The total gain agrees but the split does not. ${nil.length} of the lots sold have nil cost (bonus or split units): the reference may date them from the original purchase, where this run dates them as loaded.`, evidence: { closure_ids: nil.map((c) => c.closure_id) } };
        if (near.length) return { cause: 'holding_period_rule', detail: `The total gain agrees but the split does not. ${near.length} of the lots sold were held within a week of the long-term threshold (for example ${near[0].security_name}: bought ${near[0].buy_date}, sold ${near[0].sell_date}, ${near[0].holding_days} days).`, evidence: { closure_ids: near.map((c) => c.closure_id) } };
        return { cause: 'unexplained', detail: 'The total gain agrees but the short and long term split does not, and no holding-period rule tried here reproduces it. Check the acquisition dates of the lots sold.', evidence: {} };
      };
      if (ref.short !== null) push('realised_short', key, ref.short, mine.totals.short_term_gain, source, splitCause);
      if (ref.long !== null) push('realised_long', key, ref.long, mine.totals.long_term_gain, source, splitCause);
    }
  }

  // ---- returns ----
  for (const r of (files.ref_returns ?? []).filter((x) => !x._bad)) {
    const account = accountOf(r);
    const accountId = book.accounts.get(account);
    const shift = settings.returns_from_is_close ? 0 : -1;
    const from = addDays(r.period_from, shift);
    const key = { account, as_of: r.period_to, period_from: r.period_from };
    const source = { dataset: 'ref_returns', rows: rowsOf([r]), account_id: accountId, period_to: r.period_to };
    const calc = async (method, opts = {}) => (await computeReturns(ws, [accountId], { from: opts.from ?? from, to: r.period_to, method, beforeExpenses: !!opts.gross })).rows[0];
    const pct = (v) => (v === null || v === undefined ? null : D(v).times(100));
    const followsValuation = () => {
      const hit = [...holdingBreaks].find((k) => k.startsWith(`${account}|`) && k.split('|')[1] >= r.period_from && k.split('|')[1] <= r.period_to);
      return hit ? { cause: 'follows_valuation', detail: `Holdings or cash of this account differ on ${hit.split('|')[1]}, inside the period; the return follows from the values.`, evidence: { as_of: hit.split('|')[1] } } : null;
    };
    for (const [metric, method] of [['twr', 'twr_daily'], ['xirr', 'xirr']]) {
      if (!has(r[metric])) continue;
      const base = await calc(method);
      const alternatives = [];
      alternatives.push(['the cumulative return for the period, not annualised', pct(base.return)]);
      if (base.days > 0 && base.return !== null) {
        const b = D(base.return).plus(1);
        if (b.gt(0)) alternatives.push(['the return annualised on a 365-day year whatever the length of the period', b.pow(new Decimal(365).div(base.days)).minus(1).times(100)]);
        alternatives.push(['the return annualised simply (return x 365 / days)', D(base.return).times(365).div(base.days).times(100)]);
      }
      const add = async (text, m, opts) => { try { const x = await calc(m, opts); alternatives.push([text, D(x.return_pct)]); alternatives.push([`${text}, cumulative`, pct(x.return)]); } catch { /* not defined for this period */ } };
      // eslint-disable-next-line no-await-in-loop
      await add('a return before fees and expenses', method, { gross: true });
      await add(`a period starting at the close of ${r.period_from} (that day's movements left out)`, method, { from: addDays(from, 1) });
      if (metric === 'twr') { await add('modified Dietz instead of daily time weighting', 'modified_dietz'); await add('XIRR (money weighted) instead of time weighted', 'xirr'); } else await add('a time-weighted return instead of XIRR', 'twr_daily');
      push(metric, key, r[metric], base.return_pct, source, () => {
        for (const [text, value] of alternatives) {
          if (value !== null && within(r[metric], value, tol[metric]) && !within(base.return_pct, value, tol[metric])) {
            return { cause: 'return_method', detail: `The reference figure of ${f(r[metric], 4)}% is ${text} (${f(value, 4)}%). Shown here: ${f(base.return_pct, 4)}%${base.annualized ? ', annualised' : ''}.`, evidence: { variant: text, value: f(value, 6) } };
          }
        }
        const v = followsValuation();
        if (v) return v;
        if (base.flagged_days > 0) return { cause: 'return_method', detail: `${base.flagged_days} day${base.flagged_days === 1 ? '' : 's'} in the period started with no capital in the account, so no return could be computed for them here (they count as zero).`, evidence: { flagged_days: base.flagged_days } };
        return { cause: 'unexplained', detail: 'None of the conventions tried here (annualisation, before expenses, period boundary, another method) reproduces the reference return. Compare the daily values and flows.', evidence: { begin_value: base.begin_value, end_value: base.end_value, net_flow: base.net_flow } };
      });
    }
  }

  // ---- fees ----
  for (const r of (files.ref_fees ?? []).filter((x) => !x._bad)) {
    const account = accountOf(r);
    const accountId = book.accounts.get(account);
    const fees = txnsOfAccount(accountId).filter((t) => ['management_fee', 'performance_fee', 'custody'].includes(t.expense_kind) && t.trade_date >= r.period_from && t.trade_date <= r.period_to);
    const total = sum(fees, (t) => D(t.gross_amount).plus(t.taxes).plus(t.brokerage).plus(t.other_charges));
    const net = sum(fees, (t) => t.gross_amount);
    const series = has(settings.fee_rate_pct) ? await (async () => {
      await computeReturns(ws, [accountId], { from: addDays(r.period_from, -1), to: r.period_to, method: 'twr_daily' }); // fills the daily values
      return (await valueSeries(ws, [accountId], addDays(r.period_from, -1), r.period_to)).map((v) => ({ date: v.date, value: v.net_value }));
    })() : null;
    push('fees', { account, as_of: r.period_to, period_from: r.period_from }, r.fee, total, { dataset: 'ref_fees', rows: rowsOf([r]), account_id: accountId, period_to: r.period_to }, () => {
      if (!net.eq(total) && within(r.fee, net, tol.fees)) return { cause: 'fee_tax_basis', detail: `The reference figure is the fee before tax (${f(net)}); the fee transactions loaded carry tax of ${f(total.minus(net))} on top.`, evidence: { fee_before_tax: f(net, 4), tax: f(total.minus(net), 4) } };
      if (series) {
        const fraction = dayFraction(r.period_from, r.period_to, '365');
        const taxRate = has(settings.fee_tax_pct) ? D(settings.fee_tax_pct) : ZERO;
        const names = { average_daily: 'the average daily value', period_end: 'the value at the period end', period_start: 'the value at the start of the period', average_month_end: 'the average of the month-end values' };
        const found = [];
        for (const [basis, text] of Object.entries(names)) {
          const b = valuationBasis(series, basis, r.period_from, r.period_to).basis;
          const fee = b.times(settings.fee_rate_pct).div(100).times(fraction);
          for (const [gross, label] of [[fee, ''], [fee.times(taxRate.div(100).plus(1)), ' with tax']]) {
            if (within(r.fee, gross, { abs: Decimal.max(tol.fees.abs, '1'), rel: tol.fees.rel })) found.push({ basis, text: `${text}${label}`, fee: f(gross), value: f(b) });
          }
        }
        if (found.length) return { cause: 'fee_basis', detail: `${D(settings.fee_rate_pct).toString()}% a year on ${found[0].text} (${found[0].value}) for the period is ${found[0].fee}, the reference figure. The fee transactions loaded for the period come to ${f(total)}.`, evidence: { bases_matching: found } };
      }
      if (!fees.length) return { cause: 'missing_transaction', detail: 'No fee transaction is in the transactions loaded for this period.', evidence: {} };
      return { cause: 'unexplained', detail: `The fee transactions loaded for the period come to ${f(total)} (${f(net)} before tax). ${series ? 'No valuation basis tried at the rate given reproduces the reference figure.' : 'Give the fee rate in the run\'s settings to test the average, period-end and opening value bases.'}`, evidence: { txn_ids: fees.map((t) => t.id) } };
    });
  }

  // ---- net assets and NAV per unit ----
  for (const r of (files.ref_nav ?? []).filter((x) => !x._bad)) {
    const account = accountOf(r);
    const accountId = book.accounts.get(account);
    const asOf = r.as_of ?? settings.as_of ?? lastDate;
    const mine = (await valuation(asOf)).accounts.find((a) => a.account_id === accountId);
    const net = mine?.net_value ?? '0';
    const source = { dataset: 'ref_nav', rows: rowsOf([r]), account_id: accountId };
    const follows = () => (holdingBreaks.has(`${account}|${asOf}`) ? { cause: 'follows_valuation', detail: `Holdings or cash of this account differ on ${asOf}; net assets follow from them.`, evidence: { as_of: asOf } } : null);
    let netRow = null;
    if (has(r.net_assets)) {
      netRow = push('net_assets', { account, as_of: asOf }, r.net_assets, net, source, () => follows() ?? (() => {
        const parts = mine ? { market_value: mine.market_value, cash: mine.cash, accrued: mine.accrued, other_assets: mine.other_assets, payables: mine.payables } : {};
        if (mine && within(r.net_assets, D(net).minus(mine.accrued), tol.net_assets)) return { cause: 'accrued_in_market_value', detail: `The reference net assets leave out accrued income of ${f(mine.accrued)}.`, evidence: parts };
        return { cause: 'unexplained', detail: 'Compare the parts: market value, cash, accrued income, other assets and payables.', evidence: parts };
      })());
    }
    if (has(r.nav_per_unit) && has(r.units)) {
      const nav = navPerUnit(net, r.units, { precision: 4 });
      push('nav_per_unit', { account, as_of: asOf }, r.nav_per_unit, nav, source, (row) => {
        if (netRow?.status === 'break') return { cause: netRow.cause, detail: `Net assets differ: ${netRow.cause_detail}`, evidence: { follows: 'net_assets' } };
        const v = follows();
        if (v) return v;
        if (D(row.difference).abs().lte('0.01')) return { cause: 'rounding', detail: `Net assets agree; NAV per unit differs in the ${D(row.difference).abs().lte('0.001') ? 'fourth' : 'third'} decimal, which is the rounding of the NAV (here: half up to four places).`, evidence: {} };
        return { cause: 'unexplained', detail: 'Net assets agree but NAV per unit does not: check the units outstanding.', evidence: { units: r.units } };
      });
    }
  }
  return results;
}

/** Summary of a set of results: counts, matched %, breaks by metric and by cause. */
export function summarise(results) {
  const total = results.length;
  const matched = results.filter((r) => r.status === 'match').length;
  const count = (list, keyOf) => { const m = {}; for (const r of list) m[keyOf(r)] = (m[keyOf(r)] ?? 0) + 1; return m; };
  const breaks = results.filter((r) => r.status !== 'match');
  const byMetric = {};
  for (const r of results) {
    byMetric[r.metric] ??= { total: 0, matched: 0, breaks: 0 };
    byMetric[r.metric].total += 1;
    if (r.status === 'match') byMetric[r.metric].matched += 1; else byMetric[r.metric].breaks += 1;
  }
  return {
    total, matched, breaks: breaks.length, matched_pct: total ? new Decimal(matched).times(100).div(total).toFixed(2) : null,
    by_metric: byMetric, by_cause: count(breaks, (r) => r.cause ?? 'unexplained'), by_status: count(results, (r) => r.status),
    accounts: new Set(results.map((r) => r.account)).size,
  };
}
