// Pure rebalancing arithmetic: no database, no clock.
//
// portfolio: { cash, positions: [{ security_id, security_name, quantity, price?, multiplier?, security_family, lot_size?,
//              sector, asset_class_id, asset_class, security_type_id, issuer_id,
//              lots?: [{ acquired_date, open_date, quantity, cost, term: 'short' | 'long', long_term_on }] }] }
//            `lots` (open long lots, with the term each has on the trade date) let the engine estimate the gains a sale
//            realises and, with `avoid_short_term_gains`, hold a sale back to what realises no net short-term gain.
// model:     { lines: [{ line_kind: 'security' | 'asset_class' | 'sector' | 'cash', security_id?, asset_class_id?, sector?,
//              weight_pct, min_pct?, max_pct?, label?, ...the position fields above for a security that is not held }] }
// prices:    Map or object of security_id -> price; a position's own `price` is used when the map has none.

import { D, Decimal, ZERO } from '../../lib/money.js';
import { frozenQuantity, grouped, plain, restriction } from '../constraints/evaluator.js';
import { selectLots } from '../transactions/engine.js';

export const CASH_MODES = ['to_model', 'keep_current', 'fully_invest', 'specified_pct'];
export const RESTRICTED_WEIGHT_MODES = ['cash', 'spread'];

export const DEFAULT_OPTIONS = {
  cash: 'to_model', // to_model: the model's cash weight | keep_current | fully_invest | specified_pct (uses cash_pct)
  cash_pct: 0,
  drift_threshold: 0, // skip a line whose drift is smaller than this many percentage points
  drift_threshold_rel: 0, // ...or smaller than this percent of the line's own target weight (5 = within 5% of target)
  min_trade_units: 0, // skip a trade of fewer units than this (not applied to funds)
  min_cash_amount: 0, // never plan to leave less cash than this, whatever the cash target says
  restricted_weight: 'cash', // model weight that cannot be bought (no-buy list) and has no substitute: cash | spread
  min_trade_value: 0,
  min_trade_pct: 0, // minimum trade as a percent of the portfolio
  not_in_model: 'sell', // what to do with holdings the model does not name: sell | hold
  charges_pct: 0, // estimated charges, percent of trade value
  sides: 'both', // both | buys_only | sells_only
  rules: [], // constraint rules that apply to the account: no_buy, no_sell and freeze_quantity are respected
  avoid_short_term_gains: false, // limit each sale to what realises no net short-term gain (needs positions' lots)
  lot_method: 'fifo', // the account's lot method, deciding which lots a sale closes: fifo | lifo | highest_cost | average
};

const HUNDRED = new Decimal(100);
const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const lower = (s) => String(s ?? '').trim().toLowerCase();
const priceIn = (prices, id) => (prices instanceof Map ? prices.get(Number(id)) ?? prices.get(String(id)) : prices?.[id]);
const priceValue = (p) => (p && typeof p === 'object' && !(p instanceof Decimal) ? p.close : p);

/** Trading unit of a security: 0.001 for funds, otherwise its lot size (at least 1). */
function stepOf(meta) {
  if (meta.security_family === 'fund') return new Decimal('0.001');
  const lot = D(meta.lot_size);
  return lot.gte(1) ? lot : new Decimal(1);
}
// Division leaves 40-digit tails (99.999...9 for 100); snap to 10 places before rounding to a unit.
const floorTo = (q, step) => q.div(step).toDecimalPlaces(10).floor().times(step);
const ceilTo = (q, step) => q.div(step).toDecimalPlaces(10).ceil().times(step);
const nearestTo = (q, step) => q.div(step).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(step);

// ---- lots: realised gains and the quantity that can be sold without a short-term gain ----

/** The lots in the shape selectLots takes; lots of zero quantity are left out. */
function engineLots(lots) {
  return (lots || []).map((l, i) => ({
    ...l, quantity_remaining: D(l.quantity), cost_remaining: D(l.cost), open_date: l.open_date ?? l.acquired_date, open_txn_id: l.open_txn_id ?? i,
  })).filter((l) => l.quantity_remaining.gt(0));
}
const unitCost = (lot) => lot.cost_remaining.div(lot.quantity_remaining);

/**
 * Gains a sale of `quantity` at `unit` (per unit, before charges) would realise, by term, with the lots the account's
 * lot method closes. Exported for tests. @returns { short: Decimal, long: Decimal }
 */
export function saleGains(lots, quantity, unit, method = 'fifo') {
  const out = { short: ZERO, long: ZERO };
  for (const { lot, quantity: q } of selectLots(engineLots(lots), D(quantity), method)) {
    const key = lot.term === 'long' ? 'long' : 'short';
    out[key] = out[key].plus(q.times(D(unit).minus(unitCost(lot))));
  }
  return out;
}

/**
 * The most that can be sold at `unit` without realising a net short-term gain. Lots are closed in the order of the
 * account's lot method; short-term losses on lots closed earlier make room for short-term gains on later ones, and
 * long-term lots are free. With the average method every sale takes a share of every lot, so it is all or nothing.
 * Exported for tests. @returns { quantity: Decimal, blocking: lot | null } (blocking: the first lot that stops it)
 */
export function shortGainFreeQuantity(lots, unit, method = 'fifo') {
  const open = engineLots(lots);
  const total = open.reduce((s, l) => s.plus(l.quantity_remaining), ZERO);
  const gainOf = (lot) => D(unit).minus(unitCost(lot));
  if (method === 'average') {
    const shortGain = open.filter((l) => l.term !== 'long').reduce((s, l) => s.plus(l.quantity_remaining.times(gainOf(l))), ZERO);
    const blocking = open.find((l) => l.term !== 'long' && gainOf(l).gt(0)) ?? null;
    return shortGain.gt(0) ? { quantity: ZERO, blocking } : { quantity: total, blocking: null };
  }
  let free = ZERO;
  let net = ZERO; // net short-term gain so far (zero or negative)
  for (const { lot, quantity: q } of selectLots(open, total, method)) {
    const g = gainOf(lot);
    if (lot.term === 'long' || !g.gt(0)) {
      free = free.plus(q);
      if (lot.term !== 'long') net = net.plus(q.times(g));
      continue;
    }
    const room = net.lt(0) ? Decimal.min(q, net.neg().div(g)) : ZERO;
    free = free.plus(room);
    net = net.plus(room.times(g));
    if (room.lt(q)) return { quantity: free, blocking: lot };
  }
  return { quantity: free, blocking: null };
}

function buildRows(portfolio, prices) {
  const rows = new Map();
  for (const p of portfolio.positions) {
    const raw = priceValue(priceIn(prices, p.security_id)) ?? p.price ?? null;
    const price = raw === null || raw === undefined || raw === '' ? null : D(raw);
    const unit = price ? price.times(D(p.multiplier ?? 1).isZero() ? 1 : D(p.multiplier ?? 1)) : null;
    const quantity = D(p.quantity);
    rows.set(Number(p.security_id), {
      meta: p, security_id: Number(p.security_id), quantity, price, unit, value: unit ? quantity.times(unit) : D(p.market_value),
      weight: ZERO, in_model: false, min_pct: null, max_pct: null,
    });
  }
  return rows;
}

/**
 * Rebalance one portfolio to a model.
 *
 * - The portfolio value is cash plus positions at the given prices. Target cash follows `options.cash`; the model's
 *   security weights are scaled so that securities plus target cash make 100%.
 * - A model line by asset class or sector is spread over the securities already held in it, in proportion to their
 *   value. If nothing is held there, the line is reported with a reason and its weight stays in cash.
 * - A line is skipped, with the reason in `skipped_reason`, when its drift is below `drift_threshold`, when it is
 *   inside its own min/max band, when the trade is below `min_trade_value` or `min_trade_pct`, when it has no price,
 *   or when a no-buy, no-sell or freeze rule stops it (a freeze limits a sale to the unfrozen quantity).
 * - Quantities are whole lots for everything but funds (funds: 3 decimals). Sells round to the nearest unit and
 *   never exceed the holding; a holding with a zero target is sold in full. Buys round down.
 * - Sells come first. Buys may spend the cash on hand plus sale proceeds net of estimated charges, less the target
 *   cash; if they would need more, every buy is scaled down by the same factor.
 *
 * @returns { lines: [{ security_id, security_name, label, in_model, current_qty, price, current_value, current_pct,
 *   target_pct, target_value, drift_pct, trade_side, trade_qty, trade_value, post_qty, post_value, post_pct, note, skipped_reason }],
 *   cash: { current_value, current_pct, target_pct, target_value, post_value, post_pct },
 *   totals: { total_value, sell_value, buy_value, est_charges, turnover_pct, cash_before, cash_after, cash_before_pct,
 *   cash_after_pct, target_cash_pct, trades, skipped, total_abs_drift_pct } }
 *   Percentages are of the portfolio value before trading. turnover_pct = (buys + sells) / portfolio value.
 *   Decimal strings throughout: quantities 6 dp, values 4 dp, percentages 4 dp.
 */
export function rebalance(portfolio, model, prices = {}, options = {}) {
  const opt = { ...DEFAULT_OPTIONS, ...options };
  const charges = D(opt.charges_pct).div(100);
  const rows = buildRows(portfolio, prices);
  const cash = D(portfolio.cash);

  // 1. model weights per security
  let modelCash = ZERO;
  const unresolved = [];
  const explicit = new Set((model.lines || []).filter((l) => (l.line_kind || 'security') === 'security').map((l) => Number(l.security_id)));
  for (const line of model.lines || []) {
    const kind = line.line_kind || (line.security_id ? 'security' : 'cash');
    const weight = D(line.weight_pct);
    if (kind === 'cash') modelCash = modelCash.plus(weight);
    else if (kind === 'security') {
      const id = Number(line.security_id);
      if (!rows.has(id)) {
        const raw = priceValue(priceIn(prices, id)) ?? line.price ?? null;
        const price = raw === null || raw === undefined || raw === '' ? null : D(raw);
        rows.set(id, { meta: line, security_id: id, quantity: ZERO, price, unit: price ? price.times(D(line.multiplier ?? 1).isZero() ? 1 : D(line.multiplier ?? 1)) : null, value: ZERO, weight: ZERO, in_model: false, min_pct: null, max_pct: null });
      }
      const row = rows.get(id);
      row.weight = row.weight.plus(weight);
      row.in_model = true;
      row.min_pct = line.min_pct ?? null;
      row.max_pct = line.max_pct ?? null;
      row.substitute = line.substitute && line.substitute.security_id ? line.substitute : null;
    } else {
      const match = kind === 'asset_class'
        ? (r) => r.meta.asset_class_id != null && Number(r.meta.asset_class_id) === Number(line.asset_class_id)
        : (r) => lower(r.meta.sector) !== '' && lower(r.meta.sector) === lower(line.sector);
      const members = [...rows.values()].filter((r) => !explicit.has(r.security_id) && r.quantity.gt(0) && r.value.gt(0) && match(r));
      const groupValue = members.reduce((s, r) => s.plus(r.value), ZERO);
      const label = line.label || (kind === 'sector' ? `${line.sector} sector` : line.asset_class || 'this asset class');
      if (!groupValue.gt(0)) unresolved.push({ label, weight });
      else for (const r of members) { r.weight = r.weight.plus(weight.times(r.value).div(groupValue)); r.in_model = true; r.via = label; }
    }
  }

  const invested = [...rows.values()].reduce((s, r) => s.plus(r.value), ZERO);
  const total = invested.plus(cash);
  const pct = (v) => (total.gt(0) ? D(v).times(100).div(total) : ZERO);
  const currentCashPct = pct(cash);
  const securitySum = [...rows.values()].reduce((s, r) => s.plus(r.weight), ZERO).plus(unresolved.reduce((s, u) => s.plus(u.weight), ZERO));
  let cashTargetPct;
  switch (opt.cash) {
    case 'keep_current': cashTargetPct = Decimal.max(ZERO, Decimal.min(HUNDRED, currentCashPct)); break;
    case 'fully_invest': cashTargetPct = ZERO; break;
    case 'specified_pct': cashTargetPct = D(opt.cash_pct); break;
    default: cashTargetPct = modelCash;
  }
  // A floor under the cash target: the amount asked for, and the account's own minimum-cash rules. Without it the
  // plan would propose buys that the pre-trade check then refuses.
  let cashFloor = D(opt.min_cash_amount);
  for (const r of opt.rules || []) {
    if (r.kind === 'min_cash_amount' && D(r.limit_value).gt(cashFloor)) cashFloor = D(r.limit_value);
    if (r.kind === 'min_cash_pct' && total.gt(0) && total.times(D(r.limit_value)).div(100).gt(cashFloor)) cashFloor = total.times(D(r.limit_value)).div(100);
  }
  let cashFloorApplied = false;
  if (total.gt(0) && cashFloor.gt(total.times(cashTargetPct).div(100))) {
    cashTargetPct = Decimal.min(HUNDRED, cashFloor.times(100).div(total));
    cashFloorApplied = true;
  }
  // Holdings outside the model that are being kept take up room: the model shares what is left after them and cash.
  const keptOutside = opt.not_in_model === 'hold'
    ? [...rows.values()].filter((r) => !r.in_model).reduce((s, r) => s.plus(pct(r.value)), ZERO)
    : ZERO;
  const room = Decimal.max(ZERO, HUNDRED.minus(cashTargetPct).minus(keptOutside));
  const factor = securitySum.gt(0) ? room.div(securitySum) : ZERO;

  // Model weight the account may not buy (no-buy list). What it already holds stays; the part it would have to buy
  // goes to the line's substitute security when there is one that may be bought, else stays in cash, or with
  // `restricted_weight: 'spread'` is shared over the other model securities in proportion to their targets.
  const targets = new Map();
  for (const r of rows.values()) if (r.in_model) targets.set(r.security_id, r.weight.times(factor));
  const blocked = [];
  for (const r of [...rows.values()]) {
    if (!r.in_model || !restriction(opt.rules, r.meta, 'buy')) continue;
    const target = targets.get(r.security_id);
    const current = pct(r.value);
    if (!target.gt(current)) continue;
    const excess = target.minus(current);
    const sub = r.substitute;
    if (sub && !restriction(opt.rules, sub, 'buy')) {
      const id = Number(sub.security_id);
      if (!rows.has(id)) {
        const raw = priceValue(priceIn(prices, id)) ?? sub.price ?? null;
        const price = raw === null || raw === undefined || raw === '' ? null : D(raw);
        rows.set(id, { meta: sub, security_id: id, quantity: ZERO, price, unit: price ? price.times(D(sub.multiplier ?? 1).isZero() ? 1 : D(sub.multiplier ?? 1)) : null, value: ZERO, weight: ZERO, in_model: false, min_pct: null, max_pct: null });
      }
      const subRow = rows.get(id);
      subRow.in_model = true;
      subRow.sub_for = r.meta.security_name ?? `security ${r.security_id}`;
      targets.set(id, (targets.get(id) ?? ZERO).plus(excess));
      targets.set(r.security_id, current);
      r.blocked_note = `On the no-buy list; ${sub.security_name ?? 'its substitute'} is bought in its place`;
    } else if (opt.restricted_weight === 'spread') {
      blocked.push({ r, excess, current });
    }
  }
  if (blocked.length) {
    const blockedIds = new Set(blocked.map((b) => b.r.security_id));
    const takers = [...targets.entries()].filter(([id, t]) => !blockedIds.has(id) && t.gt(0) && !restriction(opt.rules, rows.get(id).meta, 'buy'));
    const takersTotal = takers.reduce((s, [, t]) => s.plus(t), ZERO);
    if (takersTotal.gt(0)) {
      const spread = blocked.reduce((s, b) => s.plus(b.excess), ZERO);
      for (const [id, t] of takers) targets.set(id, t.plus(spread.times(t).div(takersTotal)));
      for (const b of blocked) { targets.set(b.r.security_id, b.current); b.r.blocked_note = 'On the no-buy list; its weight is shared over the other model securities'; }
    }
  }

  // 2. the trade each line would like
  const lines = [];
  for (const r of rows.values()) {
    const line = {
      row: r, current_pct: pct(r.value), target_pct: ZERO, qty: ZERO, side: null, value: ZERO, note: null, skipped: null,
    };
    line.target_pct = r.in_model ? targets.get(r.security_id) ?? r.weight.times(factor) : opt.not_in_model === 'hold' ? line.current_pct : ZERO;
    line.target_value = total.times(line.target_pct).div(100);
    line.drift = line.current_pct.minus(line.target_pct);
    lines.push(line);
    if (!total.gt(0)) { line.skipped = 'The account has no value to rebalance'; continue; }
    if (!r.in_model && opt.not_in_model === 'hold') { if (r.quantity.gt(0)) line.skipped = 'Not in the model; left as it is'; continue; }
    const diff = line.target_value.minus(r.value);
    if (diff.isZero()) { if (r.blocked_note) line.skipped = r.blocked_note; continue; }
    const side = diff.gt(0) ? 'buy' : 'sell';
    if (!r.unit || !r.unit.gt(0)) { line.skipped = 'No price, so no trade can be sized'; continue; }
    if (r.in_model && (r.min_pct !== null || r.max_pct !== null)) {
      const lo = r.min_pct === null ? r.weight : D(r.min_pct);
      const hi = r.max_pct === null ? r.weight : D(r.max_pct);
      if (line.current_pct.gte(lo) && line.current_pct.lte(hi)) { line.skipped = `Inside its band of ${plain(lo)}% to ${plain(hi)}%`; continue; }
    }
    if (line.drift.abs().lt(D(opt.drift_threshold))) { line.skipped = `Drift of ${plain(line.drift.abs())} points is below the threshold of ${plain(opt.drift_threshold)}`; continue; }
    if (D(opt.drift_threshold_rel).gt(0) && line.target_pct.gt(0) && line.drift.abs().times(100).div(line.target_pct).lt(D(opt.drift_threshold_rel))) {
      line.skipped = `Within ${plain(opt.drift_threshold_rel)}% of its target weight (off by ${plain(line.drift.abs().times(100).div(line.target_pct))}%)`;
      continue;
    }
    if ((opt.sides === 'buys_only' && side === 'sell') || (opt.sides === 'sells_only' && side === 'buy')) continue;
    const stop = restriction(opt.rules, r.meta, side);
    if (stop) { line.skipped = `On the no-${side} list${stop.note ? ` (${stop.note})` : ''}`; continue; }
    const step = stepOf(r.meta);
    let qty;
    if (side === 'sell') {
      const frozen = frozenQuantity(opt.rules, r.security_id);
      const saleable = Decimal.max(ZERO, r.quantity.minus(frozen));
      qty = line.target_pct.isZero() ? r.quantity : Decimal.min(nearestTo(diff.abs().div(r.unit), step), r.quantity);
      if (qty.gt(saleable)) {
        qty = floorTo(saleable, step);
        if (!qty.gt(0)) { line.skipped = `${plain(frozen, 6)} are frozen and may not be sold`; continue; }
        line.note = `Limited to ${plain(qty, 6)}: ${plain(frozen, 6)} are frozen`;
      }
      if (opt.avoid_short_term_gains && Array.isArray(r.meta.lots) && r.meta.lots.length) {
        const { quantity: room, blocking } = shortGainFreeQuantity(r.meta.lots, r.unit, opt.lot_method);
        const free = floorTo(room, step);
        if (qty.gt(free)) {
          const when = blocking ? ` on units bought on ${blocking.acquired_date}${blocking.long_term_on ? ` (long term from ${blocking.long_term_on})` : ''}` : '';
          if (!free.gt(0)) { line.skipped = `Selling would realise a short-term gain${when}`; continue; }
          qty = free;
          line.note = [line.note, `Limited to ${plain(qty, 6)}: selling more would realise a short-term gain${when}`].filter(Boolean).join('. ');
        }
      }
    } else qty = floorTo(diff.div(r.unit), step);
    if (!qty.gt(0)) { line.skipped = step.eq(1) || step.lt(1) ? 'Smaller than one unit' : `Smaller than one lot of ${plain(step, 6)}`; continue; }
    line.side = side;
    line.qty = qty;
    line.value = qty.times(r.unit);
    if (r.sub_for && side === 'buy') line.note = `Substitute for ${r.sub_for}, which is on the no-buy list`;
  }

  const tooSmall = (line) => {
    // A sale of the whole holding is never "too small": leaving a few units behind helps nobody.
    const closing = line.side === 'sell' && line.qty.gte(line.row.quantity);
    if (!closing && line.row.meta.security_family !== 'fund' && line.qty.lt(D(opt.min_trade_units))) return `Trade of ${plain(line.qty, 6)} units is below the minimum of ${plain(opt.min_trade_units, 6)}`;
    if (line.value.lt(D(opt.min_trade_value))) return `Trade of ${grouped(line.value)} is below the minimum of ${grouped(opt.min_trade_value)}`;
    if (total.gt(0) && pct(line.value).lt(D(opt.min_trade_pct))) return `Trade of ${plain(pct(line.value))}% of the portfolio is below the minimum of ${plain(opt.min_trade_pct)}%`;
    return null;
  };
  const drop = (line, reason) => Object.assign(line, { side: null, qty: ZERO, value: ZERO, skipped: reason, note: null });
  for (const line of lines) if (line.side) { const why = tooSmall(line); if (why) drop(line, why); }

  // 3. sells fund buys; scale buys down to the cash there will be
  const sellValue = lines.filter((l) => l.side === 'sell').reduce((s, l) => s.plus(l.value), ZERO);
  const proceeds = sellValue.times(D(1).minus(charges));
  const spendable = cash.plus(proceeds).minus(total.times(cashTargetPct).div(100));
  const buys = lines.filter((l) => l.side === 'buy');
  const buysCost = buys.reduce((s, l) => s.plus(l.value), ZERO).times(charges.plus(1));
  if (buysCost.gt(spendable)) {
    if (!spendable.gt(0)) for (const l of buys) drop(l, `No cash is available for buys after keeping ${plain(cashTargetPct)}% in cash`);
    else {
      for (const l of buys) {
        const qty = floorTo(l.qty.times(spendable).div(buysCost), stepOf(l.row.meta));
        if (!qty.gt(0)) { drop(l, 'No cash left for this buy once the others are scaled down'); continue; }
        if (!qty.eq(l.qty)) l.note = l.note ? `${l.note}. Scaled down to the cash available` : 'Scaled down to the cash available';
        l.qty = qty;
        l.value = qty.times(l.row.unit);
        const why = tooSmall(l);
        if (why) drop(l, why);
      }
    }
  }

  // 4. results
  const buyValue = lines.filter((l) => l.side === 'buy').reduce((s, l) => s.plus(l.value), ZERO);
  const estCharges = sellValue.plus(buyValue).times(charges);
  const cashAfter = cash.plus(sellValue).minus(buyValue).minus(estCharges);
  let absDrift = currentCashPct.minus(cashTargetPct).abs();
  let gainShort = ZERO;
  let gainLong = ZERO;
  const out = lines
    .sort((a, b) => Number(b.row.in_model) - Number(a.row.in_model) || b.target_pct.cmp(a.target_pct) || b.row.value.cmp(a.row.value) || a.row.security_id - b.row.security_id)
    .map((l) => {
      const r = l.row;
      const sign = l.side === 'sell' ? -1 : 1;
      const postQty = r.quantity.plus(l.qty.times(sign));
      const postValue = r.value.plus(l.value.times(sign));
      absDrift = absDrift.plus(l.drift.abs());
      const gains = l.side === 'sell' && Array.isArray(r.meta.lots) && r.meta.lots.length ? saleGains(r.meta.lots, l.qty, r.unit, opt.lot_method) : null;
      if (gains) { gainShort = gainShort.plus(gains.short); gainLong = gainLong.plus(gains.long); }
      return {
        security_id: r.security_id, security_name: r.meta.security_name ?? null, security_code: r.meta.security_code ?? null, label: r.via ?? null, in_model: r.in_model,
        current_qty: f6(r.quantity), price: r.price ? f6(r.price) : null, current_value: f4(r.value), current_pct: f4(l.current_pct),
        target_pct: f4(l.target_pct), target_value: f4(l.target_value), drift_pct: f4(l.drift),
        trade_side: l.side, trade_qty: l.side ? f6(l.qty) : null, trade_value: l.side ? f4(l.value) : null,
        post_qty: f6(postQty), post_value: f4(postValue), post_pct: f4(pct(postValue)), note: l.note, skipped_reason: l.skipped,
        est_gain_short: gains ? f4(gains.short) : null, est_gain_long: gains ? f4(gains.long) : null,
      };
    });
  for (const u of unresolved) {
    const target = u.weight.times(factor);
    absDrift = absDrift.plus(target);
    out.push({
      security_id: null, security_name: null, security_code: null, label: u.label, in_model: true, current_qty: null, price: null, current_value: f4(0), current_pct: f4(0),
      target_pct: f4(target), target_value: f4(total.times(target).div(100)), drift_pct: f4(target.neg()), trade_side: null, trade_qty: null, trade_value: null,
      post_qty: null, post_value: f4(0), post_pct: f4(0), note: null, skipped_reason: `Nothing is held in ${u.label}; choose securities for this part of the model`,
    });
  }
  return {
    lines: out,
    cash: {
      current_value: f4(cash), current_pct: f4(currentCashPct), target_pct: f4(cashTargetPct), target_value: f4(total.times(cashTargetPct).div(100)),
      post_value: f4(cashAfter), post_pct: f4(pct(cashAfter)),
    },
    totals: {
      total_value: f4(total), sell_value: f4(sellValue), buy_value: f4(buyValue), est_charges: f4(estCharges), turnover_pct: f4(pct(sellValue.plus(buyValue))),
      cash_before: f4(cash), cash_after: f4(cashAfter), cash_before_pct: f4(currentCashPct), cash_after_pct: f4(pct(cashAfter)), target_cash_pct: f4(cashTargetPct),
      trades: out.filter((l) => l.trade_side).length, skipped: out.filter((l) => l.skipped_reason).length, total_abs_drift_pct: f4(absDrift),
      cash_floor: cashFloorApplied ? f4(cashFloor) : null,
      est_gain_short: f4(gainShort), est_gain_long: f4(gainLong),
    },
  };
}

/**
 * Suggest sells that raise a cash amount.
 *
 * `pro_rata` sells every saleable holding in proportion to its value. `overweight_first` sells the holdings furthest
 * above their model target first (each down to its target at most; a holding with no target counts as wholly
 * overweight), and only if that is not enough sells the rest pro-rata. The amount is what should arrive after
 * estimated charges, so slightly more is sold. Quantities round up to the trading unit and never exceed what may be
 * sold (holding less frozen quantity; no-sell securities are left out with a reason).
 *
 * @param targets Map(security_id -> target value) for overweight_first
 * @returns { lines (same shape as rebalance), totals: { requested, sale_value, est_charges, raised, shortfall, cash_before, cash_after } }
 */
export function raiseCashPlan(portfolio, amount, prices = {}, { method = 'pro_rata', targets = new Map(), rules = [], charges_pct = 0 } = {}) {
  const charges = D(charges_pct).div(100);
  const rows = [...buildRows(portfolio, prices).values()].filter((r) => r.quantity.gt(0));
  const cash = D(portfolio.cash);
  const total = rows.reduce((s, r) => s.plus(r.value), ZERO).plus(cash);
  const pct = (v) => (total.gt(0) ? D(v).times(100).div(total) : ZERO);
  const need = D(amount).div(D(1).minus(charges));
  for (const r of rows) {
    r.step = stepOf(r.meta);
    r.sell = ZERO;
    const stop = restriction(rules, r.meta, 'sell');
    const frozen = frozenQuantity(rules, r.security_id);
    if (!r.unit || !r.unit.gt(0)) { r.skipped = 'No price, so no sale can be sized'; r.saleable = ZERO; continue; }
    if (stop) { r.skipped = `On the no-sell list${stop.note ? ` (${stop.note})` : ''}`; r.saleable = ZERO; continue; }
    r.saleable = Decimal.max(ZERO, r.quantity.minus(frozen));
    if (frozen.gt(0)) r.note = `${plain(frozen, 6)} are frozen`;
    if (!r.saleable.gt(0)) r.skipped = `${plain(frozen, 6)} are frozen and may not be sold`;
  }
  const left = (r) => r.saleable.minus(r.sell);
  /** Sell `value` worth of r (rounded up to its unit, capped at what is left); returns the value actually sold. */
  const take = (r, value) => {
    const capped = Decimal.min(ceilTo(value.div(r.unit), r.step), left(r));
    r.sell = r.sell.plus(capped);
    return capped.times(r.unit);
  };
  let remaining = need;
  if (method === 'overweight_first') {
    const over = rows.filter((r) => r.saleable.gt(0)).map((r) => ({ r, over: r.value.minus(D(targets.get(r.security_id) ?? 0)) })).filter((x) => x.over.gt(0))
      .sort((a, b) => b.over.cmp(a.over) || a.r.security_id - b.r.security_id);
    for (const { r, over: o } of over) {
      if (!remaining.gt(0)) break;
      remaining = remaining.minus(take(r, Decimal.min(o, remaining)));
    }
  }
  if (remaining.gt(0)) {
    const pool = rows.filter((r) => left(r).gt(0));
    const poolValue = pool.reduce((s, r) => s.plus(left(r).times(r.unit)), ZERO);
    const want = Decimal.min(remaining, poolValue);
    for (const r of pool) {
      if (!poolValue.gt(0)) break;
      remaining = remaining.minus(take(r, want.times(left(r).times(r.unit)).div(poolValue)));
    }
  }
  const saleValue = rows.reduce((s, r) => s.plus(r.sell.times(r.unit ?? 0)), ZERO);
  const raised = saleValue.times(D(1).minus(charges));
  const lines = rows.sort((a, b) => b.value.cmp(a.value) || a.security_id - b.security_id).map((r) => {
    const value = r.sell.times(r.unit ?? 0);
    const target = targets.has(r.security_id) ? D(targets.get(r.security_id)) : null;
    return {
      security_id: r.security_id, security_name: r.meta.security_name ?? null, security_code: r.meta.security_code ?? null, label: null, in_model: target !== null,
      current_qty: f6(r.quantity), price: r.price ? f6(r.price) : null, current_value: f4(r.value), current_pct: f4(pct(r.value)),
      target_pct: target === null ? null : f4(pct(target)), target_value: target === null ? null : f4(target), drift_pct: target === null ? null : f4(pct(r.value.minus(target))),
      trade_side: r.sell.gt(0) ? 'sell' : null, trade_qty: r.sell.gt(0) ? f6(r.sell) : null, trade_value: r.sell.gt(0) ? f4(value) : null,
      post_qty: f6(r.quantity.minus(r.sell)), post_value: f4(r.value.minus(value)), post_pct: f4(pct(r.value.minus(value))),
      note: r.sell.gt(0) ? r.note ?? null : null, skipped_reason: r.sell.gt(0) ? null : r.skipped ?? null,
    };
  });
  const shortfall = Decimal.max(ZERO, D(amount).minus(raised));
  return {
    lines,
    cash: { current_value: f4(cash), current_pct: f4(pct(cash)), target_pct: null, target_value: null, post_value: f4(cash.plus(raised)), post_pct: f4(pct(cash.plus(raised))) },
    totals: {
      total_value: f4(total), requested: f4(amount), sale_value: f4(saleValue), sell_value: f4(saleValue), buy_value: f4(0), est_charges: f4(saleValue.minus(raised)), raised: f4(raised),
      shortfall: f4(shortfall), turnover_pct: f4(pct(saleValue)), cash_before: f4(cash), cash_after: f4(cash.plus(raised)), cash_before_pct: f4(pct(cash)), cash_after_pct: f4(pct(cash.plus(raised))),
      target_cash_pct: null, trades: lines.filter((l) => l.trade_side).length, skipped: lines.filter((l) => l.skipped_reason).length,
    },
  };
}

/**
 * Check the lines of a model version: weights between 0 and 100, min <= weight <= max, no security twice, and a
 * total of exactly 100 including the cash line. Returns [{ path, message }] (empty when valid).
 */
export function validateLines(lines, kind = 'static', path = 'lines') {
  const errors = [];
  const seen = new Set();
  let total = ZERO;
  if (!Array.isArray(lines) || !lines.length) return [{ path, message: 'Add at least one line' }];
  lines.forEach((l, i) => {
    const at = `${path}.${i}`;
    const lineKind = l.line_kind || (l.security_id ? 'security' : l.asset_class_id ? 'asset_class' : l.sector ? 'sector' : 'cash');
    const ok = (v) => v !== null && v !== undefined && v !== '' && /^-?\d+(\.\d+)?$/.test(String(v).trim());
    if (!ok(l.weight_pct) || D(l.weight_pct).lt(0) || D(l.weight_pct).gt(100)) { errors.push({ path: `${at}.weight_pct`, message: 'Must be between 0 and 100' }); return; }
    total = total.plus(D(l.weight_pct));
    if (kind === 'static' && !['security', 'cash'].includes(lineKind)) errors.push({ path: `${at}.line_kind`, message: 'A model by security can only have security lines and a cash line' });
    if (lineKind === 'security' && !l.security_id) errors.push({ path: `${at}.security_id`, message: 'Choose a security' });
    if (lineKind === 'asset_class' && !l.asset_class_id) errors.push({ path: `${at}.asset_class_id`, message: 'Choose an asset class' });
    if (lineKind === 'sector' && !String(l.sector ?? '').trim()) errors.push({ path: `${at}.sector`, message: 'Enter a sector' });
    const key = lineKind === 'security' ? `s${l.security_id}` : lineKind === 'asset_class' ? `c${l.asset_class_id}` : lineKind === 'sector' ? `x${lower(l.sector)}` : 'cash';
    if (seen.has(key)) errors.push({ path: `${at}.${lineKind === 'security' ? 'security_id' : 'line_kind'}`, message: lineKind === 'cash' ? 'Only one cash line' : 'Already in this version' });
    seen.add(key);
    for (const k of ['min_pct', 'max_pct']) {
      if (l[k] === null || l[k] === undefined || l[k] === '') continue;
      if (!ok(l[k]) || D(l[k]).lt(0) || D(l[k]).gt(100)) errors.push({ path: `${at}.${k}`, message: 'Must be between 0 and 100' });
      else if (k === 'min_pct' && D(l[k]).gt(D(l.weight_pct))) errors.push({ path: `${at}.${k}`, message: 'Cannot be above the weight' });
      else if (k === 'max_pct' && D(l[k]).lt(D(l.weight_pct))) errors.push({ path: `${at}.${k}`, message: 'Cannot be below the weight' });
    }
  });
  if (!errors.length && !total.eq(100)) errors.push({ path, message: `Weights total ${plain(total, 6)}%; they must total 100%` });
  return errors;
}
