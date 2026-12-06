// Orders, blocks, deals and allocations. Positions and cash change only when a deal is posted, through postTransaction.

import { insert, many, one, update } from '../../db.js';
import { badRequest, forbidden, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { daysBetween, isDate, today } from '../../lib/dates.js';
import { formatInr, D, ZERO } from '../../lib/money.js';
import { getParam, mayDecideOn } from '../../lib/params.js';
import { evaluate, frozenQuantity, plain, simulate } from '../constraints/evaluator.js';
import { accountContexts, recordPreTradeException, securityMeta } from '../constraints/service.js';
import { getPrices } from '../securities/prices.js';
import { postTransaction, reverseTransaction } from '../transactions/service.js';
import { allocate } from './engine.js';

export const OPEN_STATUSES = ['draft', 'verified', 'blocked', 'sent', 'part_filled'];
/** Security families an order can be placed in (those a BUY or SELL transaction accepts). */
export const ORDER_FAMILIES = ['equity', 'fund', 'debt', 'discounted', 'other'];
/** An amount-based order counts as filled when less than this is left unspent. */
const AMOUNT_TOLERANCE = D(1);

const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const isAmountOrder = (o) => o.quantity === null || o.quantity === undefined;
const wholeUnits = (family) => family !== 'fund';

/** Part of an order still to be executed, as a fraction 0..1. */
function openFraction(o) {
  if (isAmountOrder(o)) return D(o.amount).gt(0) ? nonNeg(D(o.amount).minus(D(o.filled_amount)).div(D(o.amount))) : ZERO;
  return D(o.quantity).gt(0) ? nonNeg(D(o.quantity).minus(D(o.filled_quantity)).div(D(o.quantity))) : ZERO;
}
const nonNeg = (d) => (d.lt(0) ? ZERO : d);
const openValue = (o) => D(o.est_value).times(openFraction(o));
function openQuantity(o) {
  if (!isAmountOrder(o)) return nonNeg(D(o.quantity).minus(D(o.filled_quantity)));
  return D(o.est_price).gt(0) ? nonNeg(D(o.amount).minus(D(o.filled_amount))).div(D(o.est_price)) : ZERO;
}

/** Errors that still stop an order: everything except constraint errors that compliance has overridden. */
export function blockingErrors(order) {
  const result = order.check_result || {};
  return (result.errors || []).filter((e) => !(e.overridable && result.overridden));
}

/**
 * The open orders of some accounts as trades a portfolio can be simulated with (see `simulate` in the constraints
 * evaluator): what is still to be executed of each order, at its estimated price. Drafts that still have errors
 * are left out, as everywhere else. Map(account_id -> [{ security_id, side, quantity, value, price, ...classification }]).
 */
export async function openOrderTrades(db, accountIds) {
  const out = new Map();
  if (!accountIds.length) return out;
  const rows = (await many(db, 'select * from trade_order where account_id = any($1) and status = any($2) order by id', [accountIds, OPEN_STATUSES]))
    .filter((o) => !blockingErrors(o).length && o.est_value !== null && D(o.est_price).gt(0));
  const meta = await securityMeta(db, rows.map((o) => o.security_id));
  for (const o of rows) {
    const quantity = openQuantity(o);
    if (!quantity.gt(0)) continue;
    if (!out.has(o.account_id)) out.set(o.account_id, []);
    out.get(o.account_id).push({ ...meta.get(o.security_id), side: o.side, quantity: f6(quantity), value: f4(openValue(o)), price: o.est_price });
  }
  return out;
}

// ---- pre-trade checks ----

/**
 * A checker bound to a date. It loads each account's portfolio, rules and open orders once and keeps the open
 * orders up to date as orders are added, so a batch is checked order by order against what came before it.
 */
async function makeChecker(db, asOf) {
  const chargesPct = D(await getParam(db, 'order_est_charges_pct', '0.25')).div(100);
  const bandPct = decimalParam(await getParam(db, 'order_limit_price_band_pct', '20'));
  const staleDays = Number(await getParam(db, 'order_stale_price_days', 7)) || 0;
  const contexts = new Map();
  const meta = new Map();
  const prices = new Map();
  const priceDates = new Map();

  async function loadSecurities(ids) {
    const missing = [...new Set(ids.map(Number))].filter((id) => !meta.has(id));
    if (!missing.length) return;
    for (const [id, m] of await securityMeta(db, missing)) meta.set(id, m);
    for (const [id, p] of await getPrices(db, missing, asOf)) { prices.set(id, p.close); priceDates.set(id, p.date); }
  }

  async function contextOf(accountId) {
    if (!contexts.has(accountId)) {
      const ctx = (await accountContexts(db, [accountId], asOf)).get(accountId);
      if (ctx) {
        ctx.open = await many(db, 'select * from trade_order where account_id = $1 and status = any($2) order by id', [accountId, OPEN_STATUSES]);
        await loadSecurities(ctx.open.map((o) => o.security_id));
      }
      contexts.set(accountId, ctx ?? null);
    }
    return contexts.get(accountId);
  }

  /** Check one order (a row or a row-to-be). Returns { est_price, est_value, check_result }. */
  async function check(order) {
    await loadSecurities([order.security_id]);
    const ctx = await contextOf(Number(order.account_id));
    const sec = meta.get(Number(order.security_id));
    const errors = [];
    const warnings = [];
    // A draft that still has errors cannot be verified, so it reserves neither cash nor quantity.
    const others = (ctx?.open ?? []).filter((o) => o.id !== order.id && !blockingErrors(o).length);
    const amountBased = isAmountOrder(order);

    if (ctx.account.status !== 'active') errors.push({ code: 'account_inactive', message: `The account is ${ctx.account.status}; orders can only be placed for active accounts` });
    if (!sec.active || sec.approval_status !== 'approved') errors.push({ code: 'security_inactive', message: `${sec.security_name} is not an active, approved security` });

    if (order.valid_until && order.valid_until < asOf) {
      errors.push({ code: 'expired', message: `This order was valid until ${order.valid_until}. Cancel it, or change the date if the instruction still stands` });
    }

    const market = prices.get(sec.security_id) ?? null;
    const price = order.order_type === 'limit' ? order.limit_price : market;
    // A limit far from the last price is usually a slip of the keyboard. On the side that would pay too much or
    // sell too cheaply it stops the order; on the other side the order simply may not trade, so it is a warning.
    if (order.order_type === 'limit' && market !== null && D(market).gt(0) && bandPct.gt(0)) {
      const away = D(order.limit_price).minus(D(market)).times(100).div(D(market));
      if (away.abs().gt(bandPct)) {
        const text = `The limit of ${plain(order.limit_price, 4)} is ${plain(away.abs())}% ${away.gt(0) ? 'above' : 'below'} the last price of ${plain(market, 4)}; more than ${plain(bandPct)}% away is questioned`;
        const costly = (order.side === 'buy' && away.gt(0)) || (order.side === 'sell' && away.lt(0));
        if (costly) errors.push({ code: 'limit_price_band', message: `${text}. Correct the limit price` });
        else warnings.push({ code: 'limit_price_band', message: `${text}. The order may not trade` });
      }
    }
    const pricedOn = priceDates.get(sec.security_id) ?? null;
    if (order.order_type !== 'limit' && market !== null && pricedOn && staleDays > 0 && daysBetween(pricedOn, asOf) > staleDays) {
      warnings.push({ code: 'stale_price', message: `${sec.security_name} was last priced on ${pricedOn}, ${daysBetween(pricedOn, asOf)} days before ${asOf}; the value of this order is an estimate from that price` });
    }
    const unit = price === null || price === undefined ? null : D(price).times(D(sec.multiplier));
    let estValue = null;
    let estQuantity = null;
    if (amountBased) {
      estValue = D(order.amount);
      estQuantity = unit && unit.gt(0) ? estValue.div(unit) : null;
    } else {
      estQuantity = D(order.quantity);
      estValue = unit ? estQuantity.times(unit) : null;
    }
    if (estValue === null || (order.side === 'sell' && estQuantity === null)) {
      errors.push({ code: 'no_price', message: `${sec.security_name} has no price on or before ${asOf}, so the order cannot be checked. Load a price or place a limit order` });
    }
    const charges = estValue ? estValue.times(chargesPct) : ZERO;

    let spendable = null;
    let saleableQty = null;
    if (estValue && order.side === 'buy') {
      const cash = D(ctx.portfolio.cash);
      const committed = others.filter((o) => o.side === 'buy').reduce((s, o) => s.plus(openValue(o).times(chargesPct.plus(1))), ZERO);
      const incoming = others.filter((o) => o.side === 'sell').reduce((s, o) => s.plus(openValue(o).times(D(1).minus(chargesPct))), ZERO);
      const need = estValue.plus(charges);
      const available = cash.minus(committed);
      spendable = available.plus(incoming);
      if (need.gt(available.plus(incoming))) {
        const afterBuys = committed.gt(0) ? ' after other open buy orders' : '';
        const withSells = incoming.gt(0) ? `, and ${formatInr(incoming)} more is expected from open sell orders` : '';
        errors.push({ code: 'insufficient_cash', message: `This buy needs ${formatInr(need)} including estimated charges; ${formatInr(available)} is available${afterBuys}${withSells}` });
      } else if (need.gt(available)) {
        warnings.push({ code: 'cash_depends_on_sells', message: `Cash covers this buy only once open sell orders are executed: ${formatInr(need)} is needed and ${formatInr(available)} is available now` });
      }
    }

    if (estQuantity && order.side === 'sell') {
      const heldQty = D(ctx.portfolio.positions.find((p) => p.security_id === sec.security_id)?.quantity);
      const inOrders = others.filter((o) => o.side === 'sell' && o.security_id === sec.security_id).reduce((s, o) => s.plus(openQuantity(o)), ZERO);
      const frozen = frozenQuantity(ctx.rules, sec.security_id);
      const saleable = nonNeg(heldQty.minus(inOrders).minus(frozen));
      saleableQty = saleable;
      if (estQuantity.gt(saleable)) {
        const parts = [`${plain(heldQty, 6)} held`];
        if (inOrders.gt(0)) parts.push(`${plain(inOrders, 6)} in open sell orders`);
        if (frozen.gt(0)) parts.push(`${plain(frozen, 6)} frozen`);
        errors.push({ code: 'insufficient_quantity', message: `Only ${plain(saleable, 6)} ${sec.security_name} can be sold: ${parts.join(', ')}` });
      }
    }

    if (estValue) {
      const asTrade = (o, value, quantity) => ({ ...meta.get(Number(o.security_id)), side: o.side, value: f4(value), quantity: quantity === null ? undefined : f6(quantity), price: undefined });
      const before = simulate(ctx.portfolio, others.map((o) => asTrade(o, openValue(o), openQuantity(o))));
      const found = evaluate(ctx.rules, before, [asTrade(order, estValue, estQuantity)]).filter((v) => v.kind !== 'freeze_quantity');
      for (const v of found) {
        const item = { code: 'constraint', message: v.message, rule_id: v.rule_id, kind: v.kind, actual: v.actual, limit: v.limit };
        if (v.severity === 'warning') warnings.push(item);
        else errors.push({ ...item, overridable: true });
      }
    }

    // Other orders in the same security: a repeat on the same side, the opposite side in this account, and the
    // opposite side in another account of the same family (one would be buying what the other sells).
    const sameSecurity = others.filter((o) => Number(o.security_id) === sec.security_id);
    const repeat = sameSecurity.filter((o) => o.side === order.side);
    if (repeat.length) warnings.push({ code: 'duplicate_order', message: `This account already has ${repeat.length === 1 ? `an open ${order.side} order` : `${repeat.length} open ${order.side} orders`} in ${sec.security_name} (order ${repeat.map((o) => o.id).join(', ')})` });
    const against = sameSecurity.filter((o) => o.side !== order.side);
    if (against.length) warnings.push({ code: 'opposite_order', message: `This account also has an open ${against[0].side} order in ${sec.security_name} (order ${against.map((o) => o.id).join(', ')}); the two would trade against each other` });
    if (ctx.account.family_group_id) {
      const cross = await many(db, `
        select o.id, a.code from trade_order o join account a on a.id = o.account_id join owner w on w.id = a.owner_id
        where w.family_group_id = $1 and o.account_id <> $2 and o.security_id = $3 and o.side = $4 and o.status = any($5) and o.id <> $6 order by o.id limit 5`,
      [ctx.account.family_group_id, ctx.account.id, sec.security_id, order.side === 'buy' ? 'sell' : 'buy', OPEN_STATUSES, order.id ?? 0]);
      if (cross.length) {
        warnings.push({ code: 'cross_trade', message: `Another account of the same family (${[...new Set(cross.map((c) => c.code))].join(', ')}) has an open ${order.side === 'buy' ? 'sell' : 'buy'} order in ${sec.security_name}. Check that the family is not trading with itself` });
      }
    }

    return {
      est_price: price === null || price === undefined ? null : f6(price),
      est_value: estValue ? f4(estValue) : null,
      check_result: {
        checked_at: new Date().toISOString(), as_of: asOf, price: price === null || price === undefined ? null : f6(price), price_date: order.order_type === 'limit' ? null : pricedOn,
        est_value: estValue ? f4(estValue) : null, est_quantity: estQuantity ? f6(estQuantity) : null, est_charges: f4(charges),
        available_cash: spendable === null ? null : f4(spendable), saleable_quantity: saleableQty === null ? null : f6(saleableQty), errors, warnings,
      },
      // What fitOrders needs to bring an order inside the cash or the holding there is.
      room: { spendable, saleable: saleableQty, unit, chargesPct },
    };
  }

  return {
    check, contextOf, loadSecurities, meta,
    /** Tell the checker about an order that now exists (or changed), so later checks see it. */
    async remember(row) {
      const ctx = await contextOf(row.account_id);
      ctx.open = ctx.open.filter((o) => o.id !== row.id);
      if (OPEN_STATUSES.includes(row.status)) ctx.open.push(row);
    },
  };
}

/** A parameter that should be a non-negative number; anything else reads as zero (the check is off). */
function decimalParam(v) {
  return /^\d{1,9}(\.\d{1,6})?$/.test(String(v ?? '').trim()) ? D(String(v).trim()) : ZERO;
}

const isNum = (v) => (typeof v === 'string' || typeof v === 'number') && v !== '' && /^-?\d{1,18}(\.\d{1,10})?$/.test(String(v).trim());
const MAX_NOTE = 1000;
const MAX_REASON = 1000;
const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
/** Query filters with repeated parameters cut down to their last value, so every filter is one plain value. */
const flat = (filters) => Object.fromEntries(Object.entries(filters ?? {}).map(([k, v]) => [k, single(v)]));
const escapeLike = (q) => String(q).slice(0, 200).replace(/[\\%_]/g, '\\$&');

/** A reason typed by a person: required text, trimmed and kept to a sensible length. */
function reasonText(reason, message) {
  if (typeof reason !== 'string' || !reason.trim()) throw badRequest(message, [{ path: 'reason', message: 'Required' }]);
  return reason.trim().slice(0, MAX_REASON);
}

/** Validate order inputs (shape only). Returns cleaned rows; throws 400 with a path per problem. */
async function normalizeOrders(db, inputs, checker, notBefore = null) {
  const details = [];
  const fail = (i, path, message) => details.push({ path: inputs.length > 1 ? `orders.${i}.${path}` : path, message, row: i + 1 });
  const reasons = await many(db, 'select id, code from order_reason');
  const accountIds = [...new Set(inputs.map((o) => Number(o?.account_id)).filter(Boolean))];
  const known = new Set((await many(db, 'select id from account where id = any($1)', [accountIds])).map((r) => r.id));
  await checker.loadSecurities(inputs.map((o) => o?.security_id).filter(Boolean));
  const out = inputs.map((raw, i) => {
    const o = raw ?? {};
    const sec = checker.meta.get(Number(o.security_id));
    if (!known.has(Number(o.account_id))) fail(i, 'account_id', 'Choose an account');
    if (!sec) fail(i, 'security_id', 'Choose a security');
    else if (!ORDER_FAMILIES.includes(sec.security_family)) fail(i, 'security_id', `Orders cannot be placed in ${sec.security_family} securities`);
    if (!['buy', 'sell'].includes(o.side)) fail(i, 'side', 'Must be buy or sell');
    const hasQty = o.quantity !== null && o.quantity !== undefined && o.quantity !== '';
    const hasAmount = o.amount !== null && o.amount !== undefined && o.amount !== '';
    if (hasQty === hasAmount) fail(i, 'quantity', 'Give a quantity or an amount, not both');
    if (hasQty && (!isNum(o.quantity) || !D(o.quantity).gt(0))) fail(i, 'quantity', 'Must be more than zero');
    else if (hasQty && sec && wholeUnits(sec.security_family) && !D(o.quantity).isInteger()) fail(i, 'quantity', 'Must be a whole number of units');
    if (hasAmount && (!isNum(o.amount) || !D(o.amount).gt(0))) fail(i, 'amount', 'Must be more than zero');
    else if (hasAmount && sec && sec.security_family !== 'fund') fail(i, 'amount', 'Only fund orders can be placed for an amount');
    const orderType = o.order_type || 'market';
    if (!['market', 'limit'].includes(orderType)) fail(i, 'order_type', 'Must be market or limit');
    if (orderType === 'limit' && (!isNum(o.limit_price) || !D(o.limit_price).gt(0))) fail(i, 'limit_price', 'A limit order needs a limit price');
    let reasonId = o.reason_id ? Number(o.reason_id) : null;
    if (!reasonId && o.reason) reasonId = reasons.find((r) => r.code === String(o.reason).toUpperCase())?.id ?? null;
    if ((o.reason_id || o.reason) && !reasons.some((r) => r.id === reasonId)) fail(i, 'reason_id', 'Unknown reason');
    if (o.source && !['manual', 'rebalance', 'plan'].includes(o.source)) fail(i, 'source', 'Unknown source');
    if (o.note !== null && o.note !== undefined && (typeof o.note !== 'string' || o.note.length > MAX_NOTE)) fail(i, 'note', `Must be text of at most ${MAX_NOTE} characters`);
    const validUntil = o.valid_until === undefined || o.valid_until === null || o.valid_until === '' ? null : o.valid_until;
    if (validUntil !== null && !isDate(validUntil)) fail(i, 'valid_until', 'Must be a date (YYYY-MM-DD)');
    else if (validUntil !== null && notBefore && validUntil < notBefore) fail(i, 'valid_until', `Cannot be before ${notBefore}`);
    return {
      valid_until: validUntil,
      account_id: Number(o.account_id), security_id: Number(o.security_id), side: o.side,
      quantity: hasQty && isNum(o.quantity) ? f6(o.quantity) : null, amount: hasAmount && isNum(o.amount) ? f4(o.amount) : null,
      order_type: orderType, limit_price: orderType === 'limit' && isNum(o.limit_price) ? f6(o.limit_price) : null,
      reason_id: reasonId, note: typeof o.note === 'string' ? o.note : null, source: o.source || 'manual', source_ref: o.source_ref == null ? null : String(o.source_ref),
      batch_id: o.batch_id ?? null,
    };
  });
  if (details.length) throw badRequest(inputs.length > 1 ? `Row ${details[0].row}: ${details[0].message}` : 'Some fields are not valid', details);
  return out;
}

/**
 * Create orders, each with its pre-trade checks stored in `check_result`.
 *
 * Checks, at the latest prices on or before `asOf`:
 * - cash for a buy, including estimated charges (parameter `order_est_charges_pct`) and the account's other open
 *   buy orders. If the cash is there only once open sell orders are executed, that is a warning, not an error.
 *   "Other open orders" are those not yet filled or cancelled, leaving out drafts that still have errors;
 * - saleable quantity for a sell: held, less open sell orders, less frozen quantity (`freeze_quantity` rules);
 * - the account's constraints with this order applied on top of its other open orders. A rule of severity
 *   `error` gives an error marked `overridable`; a `warning` rule gives a warning.
 * Sells are checked before buys, so a batch that sells to fund its buys passes. Every order is created as `draft`;
 * one with errors cannot be verified until it is changed, or its constraint errors are overridden.
 *
 * @param db      a transaction client (several rows are written)
 * @param orders  [{ account_id, security_id, side: 'buy'|'sell', quantity | amount, order_type?: 'market'|'limit',
 *                   limit_price?, reason_id? | reason? (order_reason code), note?, source?: 'manual'|'rebalance'|'plan',
 *                   source_ref?, batch_id? }]  amount is for fund orders only; other securities need whole units
 * @param options { asOf = today, batchId = a new batch number when more than one order is given }
 * @returns the created trade_order rows in input order (see getOrder for the shape), all sharing `batch_id`
 * @throws 400 validation (paths `orders.N.field`) before anything is written
 */
export async function createOrders(db, orders, user, { asOf = today(), batchId = null } = {}) {
  if (!Array.isArray(orders) || !orders.length) throw badRequest('Give at least one order', [{ path: 'orders', message: 'Required' }]);
  const checker = await makeChecker(db, asOf);
  const rows = await normalizeOrders(db, orders, checker, asOf);
  let batch = batchId ?? rows.find((r) => r.batch_id)?.batch_id ?? null;
  if (!batch && rows.length > 1) batch = (await one(db, "select nextval('trade_order_batch_seq')::bigint as id")).id;
  const ids = new Array(rows.length);
  const order = rows.map((r, i) => i).sort((a, b) => (rows[a].side === rows[b].side ? a - b : rows[a].side === 'sell' ? -1 : 1));
  for (const i of order) {
    const r = rows[i];
    const checked = await checker.check(r);
    const row = await insert(db, 'trade_order', {
      ...r, batch_id: r.batch_id ?? batch, order_date: asOf, status: 'draft', est_price: checked.est_price, est_value: checked.est_value,
      check_result: JSON.stringify(checked.check_result), created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await checker.remember(row);
    await audit(db, user, 'trade_order', row.id, 'create', null, { account_id: row.account_id, security_id: row.security_id, side: row.side, quantity: row.quantity, amount: row.amount, source: row.source, batch_id: row.batch_id });
    ids[i] = row.id;
  }
  const created = await getOrders(db, ids);
  return ids.map((id) => created.find((o) => o.id === id));
}

/** The pre-trade checks for orders that are not saved: [{ est_price, est_value, check_result }] in input order. */
export async function previewOrders(db, orders, { asOf = today() } = {}) {
  const checker = await makeChecker(db, asOf);
  const rows = await normalizeOrders(db, orders, checker);
  const out = [];
  for (const r of rows) { const { room, ...checked } = await checker.check(r); out.push(checked); }
  return out;
}

const ORDER_SQL = `
  select o.*, a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name, s.isin,
    st.family as security_family, r.code as reason_code, r.name as reason_name, cu.name as created_by_name, vu.name as verified_by_name
  from trade_order o join account a on a.id = o.account_id join security s on s.id = o.security_id
  join security_type st on st.id = s.security_type_id left join order_reason r on r.id = o.reason_id
  left join app_user cu on cu.id = o.created_by left join app_user vu on vu.id = o.verified_by`;

const shapeOrder = (o) => ({
  ...o, basis: isAmountOrder(o) ? 'amount' : 'quantity', has_errors: blockingErrors(o).length > 0,
  error_count: blockingErrors(o).length, warning_count: (o.check_result?.warnings || []).length,
});

/** Orders by id, with account, security and reason names, `basis`, `has_errors`, `error_count`, `warning_count`. */
export async function getOrders(db, ids) {
  return (await many(db, `${ORDER_SQL} where o.id = any($1) order by o.id`, [ids])).map(shapeOrder);
}

export async function getOrder(db, id) {
  const row = (await getOrders(db, [id]))[0];
  if (!row) throw notFound('Order');
  return row;
}

/**
 * Orders of a set of accounts. Filters: status (one or a comma list), account_id, security_id, batch_id, block_id,
 * side, source, from, to (order date), q (account or security code/name), page, pageSize.
 * @returns { rows, total, page, pageSize, counts: { <status>: n } } - counts ignore the status filter
 */
export async function listOrders(db, accountIds, rawFilters = {}) {
  const filters = flat(rawFilters);
  const where = ['o.account_id = any($1)'];
  const params = [accountIds];
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  for (const k of ['account_id', 'security_id', 'batch_id', 'block_id']) if (filters[k]) add(`o.${k} = ?`, Number(filters[k]));
  for (const k of ['side', 'source']) if (filters[k]) add(`o.${k} = ?`, filters[k]);
  if (filters.from) add('o.order_date >= ?', filters.from);
  if (filters.to) add('o.order_date <= ?', filters.to);
  if (filters.q) add('(a.code ilike ? or a.name ilike ? or s.code ilike ? or s.name ilike ?)', `%${escapeLike(filters.q)}%`);
  const base = `where ${where.join(' and ')}`;
  const counts = await many(db, `select o.status, count(*)::int as n from trade_order o join account a on a.id = o.account_id join security s on s.id = o.security_id ${base} group by o.status`, params);
  if (filters.status) add('o.status = any(?)', String(filters.status).split(',').map((s) => s.trim()));
  const w = `where ${where.join(' and ')}`;
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from trade_order o join account a on a.id = o.account_id join security s on s.id = o.security_id ${w}`, params)).n;
  const rows = await many(db, `${ORDER_SQL} ${w} order by o.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows: rows.map(shapeOrder), total, page, pageSize, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
}

async function lockOrders(db, ids) {
  const list = [...new Set((ids || []).map(Number))].filter(Boolean);
  if (!list.length) throw badRequest('Choose at least one order', [{ path: 'ids', message: 'Required' }]);
  const rows = await many(db, 'select * from trade_order where id = any($1) order by id for update', [list]);
  if (rows.length !== list.length) throw notFound('Order');
  return rows;
}

/** Re-run the checks on a stored order and save the result. Keeps an override while only overridable errors remain. */
async function recheckRow(db, checker, row, user) {
  const checked = await checker.check(row);
  const result = checked.check_result;
  const stillOverridden = row.check_result?.overridden && result.errors.length > 0 && result.errors.every((e) => e.overridable);
  if (stillOverridden) result.overridden = row.check_result.overridden;
  const patch = { est_price: checked.est_price, est_value: checked.est_value, check_result: JSON.stringify(result), updated_by: user?.id ?? null };
  if (!stillOverridden) Object.assign(patch, { override_by: null, override_at: null, override_reason: null });
  const next = await update(db, 'trade_order', row.id, patch);
  await checker.remember(next);
  return next;
}

/**
 * Run the pre-trade checks again on draft or verified orders (prices, cash and holdings may have moved).
 * A verified order that now has errors goes back to draft. Returns the orders.
 */
export async function recheckOrders(db, ids, user, { asOf = today() } = {}) {
  const rows = await lockOrders(db, ids);
  const bad = rows.find((r) => !['draft', 'verified'].includes(r.status));
  if (bad) throw rule(`Order ${bad.id} is ${bad.status}; only draft and verified orders can be re-checked`);
  const checker = await makeChecker(db, asOf);
  for (const row of rows) {
    const next = await recheckRow(db, checker, row, user);
    if (next.status === 'verified' && blockingErrors(next).length) {
      await checker.remember(await update(db, 'trade_order', row.id, { status: 'draft', verified_by: null, verified_at: null }));
      await audit(db, user, 'trade_order', row.id, 'unverify', { status: 'verified' }, { status: 'draft', errors: blockingErrors(next).length });
    }
  }
  return getOrders(db, rows.map((r) => r.id));
}

/**
 * Verify draft orders. Each is re-checked first; one that still has errors stays a draft.
 * @returns { verified: [order], failed: [{ id, message, errors }] }
 */
export async function verifyOrders(db, ids, user, { asOf = today() } = {}) {
  const rows = await lockOrders(db, ids);
  const bad = rows.find((r) => r.status !== 'draft');
  if (bad) throw rule(`Order ${bad.id} is ${bad.status}; only draft orders can be verified`);
  const checker = await makeChecker(db, asOf);
  const verified = [];
  const failed = [];
  const fourEyes = (await getParam(db, 'order_verify_four_eyes', false)) === true;
  for (const row of rows) {
    const next = await recheckRow(db, checker, row, user);
    const errors = blockingErrors(next);
    // Four eyes, when the firm asks for it: whoever raised or changed the order cannot also verify it.
    if (!errors.length && fourEyes && !(await mayDecideOn(db, user, await orderMakers(db, row)))) {
      const message = 'You raised or changed this order, so someone else has to verify it';
      failed.push({ id: row.id, message, errors: [{ code: 'four_eyes', message }] });
      continue;
    }
    if (errors.length) failed.push({ id: row.id, message: errors[0].message, errors });
    else {
      await checker.remember(await update(db, 'trade_order', row.id, { status: 'verified', verified_by: user?.id ?? null, verified_at: new Date() }));
      await audit(db, user, 'trade_order', row.id, 'verify', { status: 'draft' }, { status: 'verified' });
      verified.push(row.id);
    }
  }
  return { verified: verified.length ? await getOrders(db, verified) : [], failed };
}

/**
 * Let a draft order through its constraint errors. Only for orders whose every error is a constraint error;
 * cash and quantity errors cannot be overridden. Records an approved pre-trade exception per rule.
 */
export async function overrideOrder(db, id, reason, user) {
  const text = reasonText(reason, 'Give the reason for the override');
  const [row] = await lockOrders(db, [id]);
  if (row.status !== 'draft') throw rule(`Order ${row.id} is ${row.status}; only a draft order can be overridden`);
  const errors = row.check_result?.errors || [];
  if (!errors.length) throw rule('This order has no errors to override');
  if (errors.some((e) => !e.overridable)) throw rule('Only constraint errors can be overridden. Fix the other errors first');
  if (row.check_result?.overridden) throw rule('This order has already been overridden');
  // Four eyes: whoever raised the order, or changed it, cannot also wave it through its constraints.
  if (!(await mayDecideOn(db, user, await orderMakers(db, row)))) throw forbidden('You cannot override an order you created or changed');
  const result = { ...row.check_result, overridden: { by: user?.id ?? null, by_name: user?.name ?? null, reason: text, at: new Date().toISOString() } };
  await update(db, 'trade_order', id, { check_result: JSON.stringify(result), override_by: user?.id ?? null, override_at: new Date(), override_reason: text, updated_by: user?.id ?? null });
  for (const e of errors.filter((x) => x.rule_id)) {
    await recordPreTradeException(db, {
      rule_id: e.rule_id, account_id: row.account_id, date: row.order_date, actual: e.actual, limit: e.limit,
      detail: { message: e.message, trade_order_id: row.id }, note: `Order ${row.id}: ${text}`,
    }, user);
  }
  await audit(db, user, 'trade_order', id, 'override', row.check_result, result);
  return getOrder(db, id);
}

/** Everyone who raised or changed an order: its creator and every user with a create or update entry in the audit trail. */
async function orderMakers(db, row) {
  const rows = await many(db, "select distinct user_id from audit_log where entity = 'trade_order' and entity_id = $1 and action in ('create', 'update') and user_id is not null", [row.id]);
  return [row.created_by, ...rows.map((r) => r.user_id)];
}

/** Change a draft order (quantity, amount, order_type, limit_price, reason_id, note) and check it again. */
export async function updateOrder(db, id, patch, user, { asOf = today() } = {}) {
  const [row] = await lockOrders(db, [id]);
  if (row.status !== 'draft') throw rule(`Order ${row.id} is ${row.status}; only a draft order can be changed`);
  const checker = await makeChecker(db, asOf);
  const merged = { ...row };
  patch = patch ?? {};
  for (const k of ['quantity', 'amount', 'order_type', 'limit_price', 'reason_id', 'note', 'valid_until']) if (Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined) merged[k] = patch[k];
  if (patch.quantity != null && patch.quantity !== '' && patch.amount === undefined) merged.amount = null;
  if (patch.amount != null && patch.amount !== '' && patch.quantity === undefined) merged.quantity = null;
  const [clean] = await normalizeOrders(db, [merged], checker, Object.prototype.hasOwnProperty.call(patch, 'valid_until') ? row.order_date : null);
  const saved = await update(db, 'trade_order', id, {
    valid_until: clean.valid_until, quantity: clean.quantity, amount: clean.amount, order_type: clean.order_type, limit_price: clean.limit_price, reason_id: clean.reason_id, note: clean.note,
    check_result: JSON.stringify({ ...row.check_result, overridden: undefined }),
  });
  await recheckRow(db, checker, { ...saved, check_result: { ...saved.check_result, overridden: undefined } }, user);
  const changed = (r) => ({ quantity: r.quantity, amount: r.amount, order_type: r.order_type, limit_price: r.limit_price, reason_id: r.reason_id, note: r.note, valid_until: r.valid_until });
  await audit(db, user, 'trade_order', id, 'update', changed(row), changed(saved));
  return getOrder(db, id);
}

/**
 * Cancel draft, verified or blocked orders (a blocked order leaves its block, which must not have been sent).
 * A reason is required. All or nothing.
 */
export async function cancelOrders(db, ids, reason, user) {
  const text = reasonText(reason, 'Give the reason for cancelling');
  const rows = await lockOrders(db, ids);
  const bad = rows.find((r) => !['draft', 'verified', 'blocked'].includes(r.status));
  if (bad) throw rule(`Order ${bad.id} is ${bad.status} and cannot be cancelled here${['sent', 'part_filled'].includes(bad.status) ? '. Cancel its block instead' : ''}`);
  const blocks = new Set();
  for (const row of rows) {
    if (row.block_id) blocks.add(row.block_id);
    await update(db, 'trade_order', row.id, { status: 'cancelled', cancel_reason: text, block_id: null, updated_by: user?.id ?? null });
    await audit(db, user, 'trade_order', row.id, 'cancel', { status: row.status }, { status: 'cancelled', reason: text });
  }
  for (const blockId of blocks) await refreshBlockTotals(db, blockId, user);
  return getOrders(db, rows.map((r) => r.id));
}

/**
 * Cancel draft and verified orders whose validity date is before `date` (an order is good through its `valid_until`).
 * Orders already with the dealer (blocked, sent, part filled) are left for the dealer to withdraw. Idempotent.
 * Daily processing calls this at the start of the day. Run inside a transaction.
 * @returns { date, expired, order_ids }
 */
export async function expireOrders(db, date, user = null) {
  if (!isDate(date)) throw badRequest('Give the date to expire orders as of', [{ path: 'date', message: 'Must be a date (YYYY-MM-DD)' }]);
  const rows = await many(db, "select id, status, valid_until from trade_order where status in ('draft','verified') and valid_until is not null and valid_until < $1 order by id for update", [date]);
  for (const row of rows) {
    const reason = `Validity ended on ${row.valid_until}`;
    await update(db, 'trade_order', row.id, { status: 'cancelled', cancel_reason: reason, expired_at: new Date(), updated_by: user?.id ?? null });
    await audit(db, user, 'trade_order', row.id, 'expire', { status: row.status }, { status: 'cancelled', reason });
  }
  return { date, expired: rows.length, order_ids: rows.map((r) => r.id) };
}

/**
 * Bring draft orders inside what the account can do: a buy that fails for cash is cut to the cash there is (after
 * other open buys, counting open sell proceeds, and leaving room for estimated charges); a sell that fails for
 * quantity is cut to what can be sold (held, less open sells and frozen quantity). Quantities round down to the
 * unit (whole units; funds 3 decimals) and fund amounts to whole rupees. An order with other errors, or with
 * nothing left once cut, is left as it is and listed with the reason. Sells are fitted before buys.
 * @returns { fitted: [{ id, field, from, to }], unchanged: [{ id, message }], orders }
 */
export async function fitOrders(db, ids, user, { asOf = today() } = {}) {
  const rows = await lockOrders(db, ids);
  const bad = rows.find((r) => r.status !== 'draft');
  if (bad) throw rule(`Order ${bad.id} is ${bad.status}; only draft orders can be adjusted`);
  const checker = await makeChecker(db, asOf);
  const fitted = [];
  const unchanged = [];
  const ordered = [...rows].sort((a, b) => (a.side === b.side ? a.id - b.id : a.side === 'sell' ? -1 : 1));
  for (const row of ordered) {
    await checker.loadSecurities([row.security_id]);
    const family = checker.meta.get(Number(row.security_id)).security_family;
    const first = await checker.check(row);
    const codes = first.check_result.errors.map((e) => e.code);
    const wanted = row.side === 'buy' ? 'insufficient_cash' : 'insufficient_quantity';
    if (!codes.includes(wanted)) { unchanged.push({ id: row.id, message: codes.length ? first.check_result.errors[0].message : 'Nothing to adjust: the order passes its checks' }); continue; }
    const { spendable, saleable, unit, chargesPct } = first.room;
    const step = wholeUnits(family) ? D(1) : D('0.001');
    const down = (q) => q.div(step).toDecimalPlaces(8).floor().times(step);
    let field; let to;
    if (row.side === 'buy') {
      const maxValue = nonNeg(spendable).div(chargesPct.plus(1));
      if (isAmountOrder(row)) { field = 'amount'; to = maxValue.floor(); } else { field = 'quantity'; to = unit && unit.gt(0) ? down(maxValue.div(unit)) : ZERO; }
    } else if (isAmountOrder(row)) { field = 'amount'; to = unit ? saleable.times(unit).floor() : ZERO; } else { field = 'quantity'; to = down(saleable); }
    if (!to.gt(0)) { unchanged.push({ id: row.id, message: row.side === 'buy' ? 'No cash is available for this buy. Cancel it or raise cash first' : 'Nothing can be sold. Cancel this order' }); continue; }
    const from = row[field];
    const value = field === 'amount' ? f4(to) : f6(to);
    const saved = await update(db, 'trade_order', row.id, { [field]: value, check_result: JSON.stringify({ ...row.check_result, overridden: undefined }), updated_by: user?.id ?? null });
    await recheckRow(db, checker, { ...saved, check_result: { ...saved.check_result, overridden: undefined } }, user);
    await audit(db, user, 'trade_order', row.id, 'update', { [field]: from }, { [field]: value, fitted_to: wanted === 'insufficient_cash' ? 'cash' : 'holding' });
    fitted.push({ id: row.id, field, from, to: value });
  }
  return { fitted, unchanged, orders: await getOrders(db, rows.map((r) => r.id)) };
}

// ---- blocks ----

async function refreshBlockTotals(db, blockId, user) {
  const t = await one(db, `select count(*)::int as n, coalesce(sum(quantity), 0) as quantity, coalesce(sum(amount), 0) as amount
    from trade_order where block_id = $1`, [blockId]);
  await update(db, 'order_block', blockId, t.n
    ? { total_quantity: t.quantity, total_amount: t.amount, updated_by: user?.id ?? null }
    : { total_quantity: 0, total_amount: 0, status: 'cancelled', note: 'Every order was cancelled', updated_by: user?.id ?? null });
}

/**
 * Put verified orders into blocks for a broker. Orders are grouped by security, side, order type, limit price and
 * whether they are for a quantity or an amount; each group becomes one block.
 * @returns the new blocks (see getBlock), in id order
 */
export async function blockOrders(db, orderIds, { broker_id = null, exchange_id = null } = {}, user) {
  const rows = await lockOrders(db, orderIds);
  const bad = rows.find((r) => r.status !== 'verified');
  if (bad) throw rule(`Order ${bad.id} is ${bad.status}; only verified orders can be put in a block`);
  const lapsed = rows.find((r) => r.valid_until && r.valid_until < today());
  if (lapsed) throw rule(`Order ${lapsed.id} was valid until ${lapsed.valid_until}. Cancel it, or have its date changed, before blocking`);
  if (broker_id && !(await one(db, 'select id from broker where id = $1', [broker_id]))) throw badRequest('Choose a broker', [{ path: 'broker_id', message: 'Not found' }]);
  if (exchange_id && !(await one(db, 'select id from exchange where id = $1', [exchange_id]))) throw badRequest('Choose an exchange', [{ path: 'exchange_id', message: 'Not found' }]);
  const groups = new Map();
  for (const r of rows) {
    const key = [r.security_id, r.side, r.order_type, r.limit_price ?? '', isAmountOrder(r) ? 'amount' : 'quantity'].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const ids = [];
  for (const list of groups.values()) {
    const first = list[0];
    const block = await insert(db, 'order_block', {
      security_id: first.security_id, side: first.side, broker_id, exchange_id, order_type: first.order_type, limit_price: first.limit_price,
      basis: isAmountOrder(first) ? 'amount' : 'quantity',
      total_quantity: f6(list.reduce((s, r) => s.plus(D(r.quantity)), ZERO)), total_amount: f4(list.reduce((s, r) => s.plus(D(r.amount)), ZERO)),
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await db.query("update trade_order set status = 'blocked', block_id = $2, updated_at = now(), updated_by = $3 where id = any($1)", [list.map((r) => r.id), block.id, user?.id ?? null]);
    await audit(db, user, 'order_block', block.id, 'create', null, { security_id: block.security_id, side: block.side, broker_id, exchange_id, order_ids: list.map((r) => r.id) });
    ids.push(block.id);
  }
  const out = [];
  for (const id of ids) out.push(await getBlock(db, id));
  return out;
}

const BLOCK_SQL = `
  select b.*, s.code as security_code, s.name as security_name, s.isin, st.family as security_family, br.code as broker_code, br.name as broker_name,
    ex.code as exchange_code, ex.name as exchange_name, su.name as sent_by_name,
    (select count(*)::int from trade_order o where o.block_id = b.id) as order_count
  from order_block b join security s on s.id = b.security_id join security_type st on st.id = s.security_type_id
  left join broker br on br.id = b.broker_id left join exchange ex on ex.id = b.exchange_id left join app_user su on su.id = b.sent_by`;

const shapeBlock = (b) => ({
  ...b,
  open_quantity: b.basis === 'quantity' ? f6(D(b.total_quantity).minus(D(b.filled_quantity))) : null,
  open_amount: b.basis === 'amount' ? f4(D(b.total_amount).minus(D(b.filled_amount))) : null,
});

/** Accounts a block touches: those with an order in it, and those a deal on it was allocated to. */
export async function blockAccountIds(db, blockId) {
  const rows = await many(db, `
    select account_id from trade_order where block_id = $1
    union select da.account_id from deal_allocation da join deal d on d.id = da.deal_id where d.order_block_id = $1`, [blockId]);
  return rows.map((r) => r.account_id);
}

// A block is inside a set of accounts when it touches at least one account and none outside the set.
const BLOCK_INSIDE = `(
  (exists (select 1 from trade_order o where o.block_id = b.id)
    or exists (select 1 from deal_allocation da join deal d on d.id = da.deal_id where d.order_block_id = b.id))
  and not exists (select 1 from trade_order o where o.block_id = b.id and o.account_id <> all(?))
  and not exists (select 1 from deal_allocation da join deal d on d.id = da.deal_id where d.order_block_id = b.id and da.account_id <> all(?)))`;

/**
 * Blocks, newest first. Filters: status (comma list), security_id, broker_id, side, page, pageSize.
 * `accountIds` (the accounts a user limited to some clients may see, or null for no limit) keeps only the blocks
 * whose every account is in that list.
 */
export async function listBlocks(db, rawFilters = {}, accountIds = null) {
  const filters = flat(rawFilters);
  const where = [];
  const params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  if (accountIds) add(BLOCK_INSIDE, accountIds);
  if (filters.status) add('b.status = any(?)', String(filters.status).split(',').map((s) => s.trim()));
  for (const k of ['security_id', 'broker_id']) if (filters[k]) add(`b.${k} = ?`, Number(filters[k]));
  if (filters.side) add('b.side = ?', filters.side);
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from order_block b ${w}`, params)).n;
  const rows = await many(db, `${BLOCK_SQL} ${w} order by b.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows: rows.map(shapeBlock), total, page, pageSize };
}

const DEAL_SQL = `
  select d.*, (d.quantity * d.price)::numeric(20,4) as gross_amount, pu.name as posted_by_name
  from deal d left join app_user pu on pu.id = d.posted_by`;
const ALLOCATION_SQL = `
  select da.*, a.code as account_code, a.name as account_name, (da.quantity * da.price)::numeric(20,4) as gross_amount
  from deal_allocation da join account a on a.id = da.account_id`;

/** One block with its `orders` and `deals` (each deal with `allocations`). */
export async function getBlock(db, id) {
  const block = await one(db, `${BLOCK_SQL} where b.id = $1`, [id]);
  if (!block) throw notFound('Block');
  const orders = (await many(db, `${ORDER_SQL} where o.block_id = $1 order by o.id`, [id])).map(shapeOrder);
  const deals = await many(db, `${DEAL_SQL} where d.order_block_id = $1 order by d.id`, [id]);
  const allocations = await many(db, `${ALLOCATION_SQL} where da.deal_id = any($1) order by da.trade_order_id`, [deals.map((d) => d.id)]);
  return { ...shapeBlock(block), orders, deals: deals.map((d) => ({ ...d, allocations: allocations.filter((a) => a.deal_id === d.id) })) };
}

async function lockBlock(db, id) {
  const block = await one(db, 'select * from order_block where id = $1 for update', [id]);
  if (!block) throw notFound('Block');
  return block;
}

/** Mark an open block as sent to the broker; its orders become `sent`. */
export async function sendBlock(db, blockId, user) {
  const block = await lockBlock(db, blockId);
  if (block.status !== 'open') throw rule(`This block is ${block.status.replace('_', ' ')}; only an open block can be sent`);
  await update(db, 'order_block', blockId, { status: 'sent', sent_at: new Date(), sent_by: user?.id ?? null, updated_by: user?.id ?? null });
  await db.query("update trade_order set status = 'sent', updated_at = now() where block_id = $1 and status = 'blocked'", [blockId]);
  await audit(db, user, 'order_block', blockId, 'send');
  return getBlock(db, blockId);
}

/**
 * Withdraw a block. With nothing filled the block is cancelled and its orders return to `verified`. After a partial
 * fill the block is closed at what was filled: filled orders stay as they are, part-filled orders are closed as
 * `filled` at their filled quantity, and untouched orders return to `verified`. Not allowed while a deal is unposted.
 */
export async function cancelBlock(db, blockId, reason, user) {
  reason = reasonText(reason, 'Give the reason for cancelling');
  const block = await lockBlock(db, blockId);
  if (['filled', 'cancelled'].includes(block.status)) throw rule(`This block is already ${block.status}`);
  const pending = await one(db, "select id from deal where order_block_id = $1 and status in ('entered','allocated') limit 1", [blockId]);
  if (pending) throw rule(`Deal ${pending.id} on this block has not been posted. Post or cancel it first`);
  const orders = await many(db, 'select * from trade_order where block_id = $1 for update', [blockId]);
  const partial = D(block.filled_quantity).gt(0);
  for (const o of orders) {
    if (o.status === 'filled') continue;
    if (D(o.filled_quantity).gt(0)) {
      await update(db, 'trade_order', o.id, { status: 'filled', note: [o.note, `Closed at ${plain(o.filled_quantity, 6)} filled: ${String(reason).trim()}`].filter(Boolean).join(' | '), updated_by: user?.id ?? null });
    } else await update(db, 'trade_order', o.id, { status: 'verified', block_id: null, updated_by: user?.id ?? null });
  }
  await update(db, 'order_block', blockId, partial
    ? { status: 'filled', total_quantity: block.filled_quantity, total_amount: block.basis === 'amount' ? block.filled_amount : block.total_amount, note: `Closed after a partial fill: ${String(reason).trim()}`, updated_by: user?.id ?? null }
    : { status: 'cancelled', note: String(reason).trim(), updated_by: user?.id ?? null });
  await audit(db, user, 'order_block', blockId, 'cancel', { status: block.status }, { reason });
  return getBlock(db, blockId);
}

/** The broker file for a block: a header row and one line. Returns { filename, columns, row }. */
export async function blockExport(db, blockId) {
  const b = await getBlock(db, blockId);
  const columns = ['block_id', 'broker_code', 'exchange_code', 'security_code', 'isin', 'security_name', 'side', 'order_type', 'limit_price', 'quantity', 'amount', 'accounts'];
  const row = [b.id, b.broker_code ?? '', b.exchange_code ?? '', b.security_code, b.isin ?? '', b.security_name, b.side.toUpperCase(), b.order_type.toUpperCase(),
    b.limit_price === null ? '' : plain(b.limit_price, 6), b.basis === 'quantity' ? plain(b.total_quantity, 6) : '', b.basis === 'amount' ? plain(b.total_amount, 4) : '', b.order_count];
  return { filename: `block-${b.id}-${b.security_code}-${b.side}.csv`, columns, row };
}

const EXPORT_COLUMNS = ['block_id', 'broker_code', 'exchange_code', 'security_code', 'isin', 'security_name', 'side', 'order_type', 'limit_price', 'quantity', 'amount', 'open_quantity', 'open_amount', 'accounts', 'status'];

/**
 * One file of blocks for a broker: every open block (or the statuses asked for), a line each. With `broker_id`
 * 'none' the blocks that name no broker. `accountIds` limits it the way listBlocks does.
 * @returns { filename, columns, rows }
 */
export async function blocksExport(db, rawFilters = {}, accountIds = null) {
  const filters = flat(rawFilters);
  const noBroker = filters.broker_id === 'none';
  const brokerId = noBroker ? null : Number(filters.broker_id) || null;
  if (!noBroker && !brokerId) throw badRequest('Choose the broker to export for', [{ path: 'broker_id', message: 'Required' }]);
  const broker = brokerId ? await one(db, 'select id, code from broker where id = $1', [brokerId]) : null;
  if (brokerId && !broker) throw badRequest('Choose the broker to export for', [{ path: 'broker_id', message: 'Not found' }]);
  const statuses = String(filters.status || 'open').split(',').map((x) => x.trim()).filter((x) => ['open', 'sent', 'part_filled'].includes(x));
  if (!statuses.length) throw badRequest('Choose open, sent or part filled blocks', [{ path: 'status', message: 'Must be open, sent or part_filled' }]);
  const where = ['b.status = any($1)', brokerId ? 'b.broker_id = $2' : 'b.broker_id is null and $2::bigint is null'];
  const params = [statuses, brokerId];
  if (accountIds) { params.push(accountIds); where.push(BLOCK_INSIDE.replace(/\?/g, `$${params.length}`)); }
  const blocks = (await many(db, `${BLOCK_SQL} where ${where.join(' and ')} order by b.id limit 5000`, params)).map(shapeBlock);
  const rows = blocks.map((b) => [b.id, b.broker_code ?? '', b.exchange_code ?? '', b.security_code, b.isin ?? '', b.security_name, b.side.toUpperCase(), b.order_type.toUpperCase(),
    b.limit_price === null ? '' : plain(b.limit_price, 6), b.basis === 'quantity' ? plain(b.total_quantity, 6) : '', b.basis === 'amount' ? plain(b.total_amount, 4) : '',
    b.open_quantity === null ? '' : plain(b.open_quantity, 6), b.open_amount === null ? '' : plain(b.open_amount, 4), b.order_count, b.status]);
  return { filename: `blocks-${broker?.code ?? 'no-broker'}-${today()}.csv`, columns: EXPORT_COLUMNS, rows };
}

// ---- deals ----

function normalizeDeal(input, block, family) {
  const d = input ?? {};
  const details = [];
  const fail = (path, message) => details.push({ path, message });
  if (!isDate(d.trade_date)) fail('trade_date', 'Required date (YYYY-MM-DD)');
  if (d.settle_date && !isDate(d.settle_date)) fail('settle_date', 'Must be a date (YYYY-MM-DD)');
  else if (d.settle_date && isDate(d.trade_date) && d.settle_date < d.trade_date) fail('settle_date', 'Cannot be before the trade date');
  if (!isNum(d.quantity) || !D(d.quantity).gt(0)) fail('quantity', 'Must be more than zero');
  else if (wholeUnits(family) && !D(d.quantity).isInteger()) fail('quantity', 'Must be a whole number of units');
  if (!isNum(d.price) || !D(d.price).gt(0)) fail('price', 'Must be more than zero');
  for (const k of ['brokerage', 'taxes', 'other_charges', 'accrued_interest']) if (d[k] !== undefined && d[k] !== null && d[k] !== '' && (!isNum(d[k]) || D(d[k]).lt(0))) fail(k, 'Cannot be negative');
  if (isNum(d.accrued_interest) && D(d.accrued_interest).gt(0) && !['debt', 'discounted'].includes(family)) fail('accrued_interest', 'Only for bonds and other interest-bearing securities');
  if (d.outside_limit_reason !== undefined && d.outside_limit_reason !== null && (typeof d.outside_limit_reason !== 'string' || d.outside_limit_reason.length > MAX_REASON)) fail('outside_limit_reason', `Must be text of at most ${MAX_REASON} characters`);
  if (details.length) throw badRequest('Some fields are not valid', details);
  return {
    order_block_id: block.id, trade_date: d.trade_date, settle_date: d.settle_date || null, quantity: f6(d.quantity), price: f6(d.price),
    brokerage: f4(d.brokerage), taxes: f4(d.taxes), other_charges: f4(d.other_charges), accrued_interest: f4(d.accrued_interest),
    outside_limit_reason: typeof d.outside_limit_reason === 'string' && d.outside_limit_reason.trim() ? d.outside_limit_reason.trim() : null, deal_ref: typeof d.deal_ref === 'string' || typeof d.deal_ref === 'number' ? String(d.deal_ref).trim().slice(0, 100) || null : null,
  };
}

/**
 * Record an execution against a sent block.
 * @param deal { trade_date, settle_date?, quantity, price, brokerage?, taxes?, other_charges?, deal_ref? }
 * The quantity cannot exceed the block's open quantity (for an amount block, quantity x price cannot exceed the open
 * amount). One unposted deal per block at a time. Returns the deal row.
 */
export async function enterDeal(db, blockId, deal, user) {
  const block = await lockBlock(db, blockId);
  if (!['sent', 'part_filled'].includes(block.status)) throw rule(block.status === 'open' ? 'Send the block to the broker before entering a deal' : `This block is ${block.status}; no more deals can be entered`);
  const pending = await one(db, "select id from deal where order_block_id = $1 and status in ('entered','allocated') limit 1", [blockId]);
  if (pending) throw rule(`Deal ${pending.id} on this block has not been posted. Post or cancel it before entering another`);
  const family = (await one(db, 'select st.family from security s join security_type st on st.id = s.security_type_id where s.id = $1', [block.security_id])).family;
  const clean = normalizeDeal(deal, block, family);
  if (block.basis === 'quantity') {
    const open = D(block.total_quantity).minus(D(block.filled_quantity));
    if (D(clean.quantity).gt(open)) throw rule(`The deal is for ${plain(clean.quantity, 6)} but only ${plain(open, 6)} of the block is open`, [{ path: 'quantity', message: `At most ${plain(open, 6)}` }]);
  } else {
    const open = D(block.total_amount).minus(D(block.filled_amount));
    const gross = D(clean.quantity).times(D(clean.price));
    if (gross.gt(open.plus('0.01'))) throw rule(`The deal is worth ${formatInr(gross)} but only ${formatInr(open)} of the block is open`, [{ path: 'quantity', message: `At most ${formatInr(open)} in value` }]);
  }
  // A limit block was sent with a price the client or the manager agreed: a fill on the wrong side of it is
  // either a typing slip or a broker's error, so it needs a reason on record before it can go any further.
  if (block.order_type === 'limit' && block.limit_price !== null && (await getParam(db, 'deal_limit_price_check', true)) !== false) {
    const worse = block.side === 'buy' ? D(clean.price).gt(D(block.limit_price)) : D(clean.price).lt(D(block.limit_price));
    if (worse && !clean.outside_limit_reason) {
      throw rule(`The deal price of ${plain(clean.price, 4)} is ${block.side === 'buy' ? 'above' : 'below'} the block's limit of ${plain(block.limit_price, 4)}. Check the price; if it is right, say why it was accepted`,
        [{ path: 'outside_limit_reason', message: 'Required when the price is outside the limit' }]);
    }
    if (!worse) clean.outside_limit_reason = null;
  } else clean.outside_limit_reason = null;
  const row = await insert(db, 'deal', { ...clean, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  await audit(db, user, 'deal', row.id, 'create', null, row);
  return row;
}

async function loadDeal(db, dealId, lock = false) {
  const deal = await one(db, `select * from deal where id = $1${lock ? ' for update' : ''}`, [dealId]);
  if (!deal) throw notFound('Deal');
  return deal;
}

async function computeAllocation(db, deal) {
  const block = await one(db, `select b.*, st.family from order_block b join security s on s.id = b.security_id join security_type st on st.id = s.security_type_id where b.id = $1`, [deal.order_block_id]);
  const orders = await many(db, "select * from trade_order where block_id = $1 and status in ('sent','part_filled') order by id", [block.id]);
  const remaining = (o) => (block.basis === 'amount' ? D(o.amount).minus(D(o.filled_amount)) : D(o.quantity).minus(D(o.filled_quantity)));
  try {
    return allocate(orders.map((o) => ({ id: o.id, account_id: o.account_id, remaining: remaining(o) })), deal, { whole: wholeUnits(block.family), basis: block.basis });
  } catch (err) {
    throw rule(err.message);
  }
}

async function decorateAllocations(db, rows) {
  const accounts = new Map((await many(db, 'select id, code, name from account where id = any($1)', [rows.map((r) => r.account_id)])).map((a) => [a.id, a]));
  return rows.map((r) => ({ ...r, account_code: accounts.get(r.account_id)?.code, account_name: accounts.get(r.account_id)?.name, gross_amount: f4(D(r.quantity).times(D(r.price))) }));
}

/** What allocating the deal would give, without saving: { deal, allocations, totals }. For a posted or allocated deal, the stored rows. */
export async function previewAllocation(db, dealId) {
  const deal = await loadDeal(db, dealId);
  const stored = await many(db, `${ALLOCATION_SQL} where da.deal_id = $1 order by da.trade_order_id`, [dealId]);
  const allocations = stored.length || deal.status === 'cancelled' ? stored : await decorateAllocations(db, await computeAllocation(db, deal));
  const sum = (k) => allocations.reduce((s, a) => s.plus(D(a[k])), ZERO);
  return { deal, allocations, totals: { quantity: f6(sum('quantity')), gross_amount: f4(sum('gross_amount')), brokerage: f4(sum('brokerage')), taxes: f4(sum('taxes')), other_charges: f4(sum('other_charges')), accrued_interest: f4(sum('accrued_interest')) } };
}

/**
 * Allocate a deal to the orders of its block (see `allocate` in engine.js for the rule) and store the rows.
 * Can be repeated until the deal is posted. Returns { deal, allocations, totals }.
 */
export async function allocateDeal(db, dealId, user) {
  const deal = await loadDeal(db, dealId, true);
  if (!['entered', 'allocated'].includes(deal.status)) throw rule(`This deal is ${deal.status}; it cannot be allocated again`);
  await db.query('delete from deal_allocation where deal_id = $1', [dealId]);
  for (const a of await computeAllocation(db, deal)) await insert(db, 'deal_allocation', { deal_id: dealId, ...a, created_by: user?.id ?? null });
  await update(db, 'deal', dealId, { status: 'allocated', updated_by: user?.id ?? null });
  await audit(db, user, 'deal', dealId, 'allocate', { status: deal.status }, { status: 'allocated' });
  return previewAllocation(db, dealId);
}

async function refreshFills(db, blockId, user) {
  const block = await lockBlock(db, blockId);
  const orders = await many(db, 'select * from trade_order where block_id = $1 for update', [blockId]);
  const fills = await many(db, `
    select da.trade_order_id, sum(da.quantity) as quantity, sum(da.quantity * da.price) as amount
    from deal_allocation da join deal d on d.id = da.deal_id where d.order_block_id = $1 and d.status = 'posted' group by da.trade_order_id`, [blockId]);
  const byOrder = new Map(fills.map((f) => [f.trade_order_id, f]));
  let allFilled = orders.length > 0;
  let quantity = ZERO;
  let amount = ZERO;
  for (const o of orders) {
    const f = byOrder.get(o.id);
    const q = D(f?.quantity);
    const a = D(f?.amount);
    quantity = quantity.plus(q);
    amount = amount.plus(a);
    const done = isAmountOrder(o) ? D(o.amount).minus(a).lte(AMOUNT_TOLERANCE) : q.gte(D(o.quantity));
    if (!done) allFilled = false;
    const status = done ? 'filled' : q.gt(0) ? 'part_filled' : 'sent';
    await update(db, 'trade_order', o.id, { filled_quantity: f6(q), filled_amount: f4(a), avg_price: q.gt(0) ? f6(a.div(q)) : null, status, updated_by: user?.id ?? null });
  }
  const status = allFilled ? 'filled' : quantity.gt(0) ? 'part_filled' : 'sent';
  await update(db, 'order_block', block.id, { filled_quantity: f6(quantity), filled_amount: f4(amount), status, updated_by: user?.id ?? null });
}

/**
 * Post a deal: one BUY or SELL per allocation through postTransaction (source 'order', source_ref
 * `deal_allocation:<id>`), the transaction id stored on the allocation, then fills, average prices and statuses
 * brought up to date on the orders and the block. Allocates first if that has not been done. All or nothing.
 * @returns { deal, allocations, totals, block }
 */
export async function postDeal(db, dealId, user) {
  let deal = await loadDeal(db, dealId, true);
  if (deal.status === 'entered') { await allocateDeal(db, dealId, user); deal = await loadDeal(db, dealId); }
  if (deal.status !== 'allocated') throw rule(`This deal is ${deal.status}; it cannot be posted`);
  const block = await lockBlock(db, deal.order_block_id);
  const allocations = await many(db, 'select * from deal_allocation where deal_id = $1 order by trade_order_id', [dealId]);
  if (!allocations.length) throw rule('This deal has no allocations to post');
  for (const a of allocations) {
    const { txn } = await postTransaction(db, {
      account_id: a.account_id, type: block.side === 'buy' ? 'BUY' : 'SELL', security_id: block.security_id, trade_date: deal.trade_date, settle_date: deal.settle_date ?? undefined,
      quantity: a.quantity, price: a.price, brokerage: a.brokerage, taxes: a.taxes, other_charges: a.other_charges,
      accrued_interest: D(a.accrued_interest).gt(0) ? a.accrued_interest : undefined,
      broker_id: block.broker_id ?? undefined, exchange_id: block.exchange_id ?? undefined,
      source: 'order', source_ref: `deal_allocation:${a.id}`, narration: `Order ${a.trade_order_id}, deal ${deal.id}${deal.deal_ref ? ` (${deal.deal_ref})` : ''}`,
    }, user);
    await db.query('update deal_allocation set txn_id = $2, updated_at = now() where id = $1', [a.id, txn.id]);
  }
  await update(db, 'deal', dealId, { status: 'posted', posted_at: new Date(), posted_by: user?.id ?? null, updated_by: user?.id ?? null });
  await refreshFills(db, block.id, user);
  await audit(db, user, 'deal', dealId, 'post');
  return { ...(await previewAllocation(db, dealId)), block: await getBlock(db, block.id) };
}

/**
 * Cancel a deal. A posted deal has each of its transactions reversed (reverseTransaction) and the fills taken back
 * off the orders and the block; an unposted deal is simply dropped. A reason is required.
 */
export async function cancelDeal(db, dealId, reason, user) {
  reason = reasonText(reason, 'Give the reason for cancelling');
  const deal = await loadDeal(db, dealId, true);
  if (deal.status === 'cancelled') throw rule('This deal is already cancelled');
  if (deal.status === 'posted') {
    const block = await lockBlock(db, deal.order_block_id);
    if (block.status === 'cancelled') throw rule('The block of this deal was cancelled');
    for (const a of await many(db, 'select * from deal_allocation where deal_id = $1 and txn_id is not null order by id', [dealId])) {
      await reverseTransaction(db, a.txn_id, user, `Deal ${dealId} cancelled: ${String(reason).trim()}`);
    }
  }
  await update(db, 'deal', dealId, { status: 'cancelled', cancel_reason: String(reason).trim(), updated_by: user?.id ?? null });
  if (deal.status === 'posted') await refreshFills(db, deal.order_block_id, user);
  await audit(db, user, 'deal', dealId, 'cancel', { status: deal.status }, { reason });
  return { ...(await previewAllocation(db, dealId)), block: await getBlock(db, deal.order_block_id) };
}

/** A deal with its block and allocations, for the ticket. */
export async function getDeal(db, dealId) {
  const deal = await one(db, `${DEAL_SQL} where d.id = $1`, [dealId]);
  if (!deal) throw notFound('Deal');
  const block = await one(db, `${BLOCK_SQL} where b.id = $1`, [deal.order_block_id]);
  const allocations = await many(db, `${ALLOCATION_SQL} where da.deal_id = $1 order by da.trade_order_id`, [dealId]);
  return { ...deal, block: shapeBlock(block), allocations };
}
