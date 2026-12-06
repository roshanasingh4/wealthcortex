// Orders and dealing routes. Logic is in service.js (orders, blocks, deals), plans.js and engine.js (pure).

import { stringify } from 'csv-stringify/sync';
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { accountFilter, assertAccountsVisible, requireUnrestricted, visibility } from '../../lib/access.js';
import { accountsFromRequest, resolveAccounts } from '../../lib/coverage.js';
import { downloadHeaders, safeRow, safeRows } from '../../lib/safeCell.js';
import { isDate, today } from '../../lib/dates.js';
import { registerReport } from '../../lib/reports.js';
import { businessDate } from '../constraints/service.js';
import { generatePlanOrders, listPlans, planBeforeSave } from './plans.js';
import {
  OPEN_STATUSES, allocateDeal, blockAccountIds, blockExport, blockOrders, blocksExport, cancelBlock, cancelDeal, cancelOrders, createOrders, enterDeal, expireOrders, fitOrders,
  getBlock, getDeal, getOrder, listBlocks, listOrders, overrideOrder, postDeal, previewAllocation, previewOrders, recheckOrders, sendBlock, updateOrder, verifyOrders,
} from './service.js';
import { dealTicketPdf } from './ticket.js';
// The executions import template (broker fills against sent blocks) registers itself with the import framework.
import './executions.js';

export * from './service.js';
export * from './plans.js';
export { allocate, businessDay, nextRunDate } from './engine.js';

const ORDER_ROLES = ['fund_manager', 'dealer', 'operations', 'relationship_manager'];
const VERIFY_ROLES = ['fund_manager', 'operations', 'checker'];
const DEAL_ROLES = ['dealer', 'operations'];
const opt = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));

// How a plan is named wherever a record is referred to (audit trail, lookups): what it does, for whom, in which fund.
// 'SIP, ACC001, Sample Equity Fund' - never the stored code with a row number.
const PLAN_LABEL_SQL = "upper(t.kind)"
  + " || coalesce(', ' || (select acc.code from account acc where acc.id = t.account_id), '')"
  + " || coalesce(', ' || (select sec.name from security sec where sec.id = t.security_id), '')";

const resources = [{
  name: 'systematic-plans', table: 'systematic_plan', label: 'Systematic plan', group: 'Trading', hidden: true, labelSql: PLAN_LABEL_SQL, labelField: 'kind', defaultSort: 'id',
  writeRoles: ['admin', 'operations', 'fund_manager', 'relationship_manager'],
  fields: [
    { name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts', required: true },
    { name: 'kind', label: 'Kind', type: 'select', required: true, options: opt({ sip: 'SIP (invest regularly)', swp: 'SWP (withdraw regularly)', stp: 'STP (move between funds)' }) },
    { name: 'security_id', label: 'Fund', type: 'ref', resource: 'securities', required: true },
    { name: 'target_security_id', label: 'Fund to move into', type: 'ref', resource: 'securities' },
    { name: 'amount', label: 'Amount', type: 'decimal', required: true },
    { name: 'frequency', label: 'Frequency', type: 'select', default: 'monthly', options: opt({ monthly: 'Monthly', quarterly: 'Quarterly', weekly: 'Weekly' }) },
    { name: 'day_of_month', label: 'Day of month', type: 'integer' },
    { name: 'start_date', label: 'Start date', type: 'date', required: true },
    { name: 'end_date', label: 'End date', type: 'date' },
    { name: 'max_installments', label: 'Number of instalments', type: 'integer', help: 'The plan completes after this many instalments. Leave empty to run until the end date' },
    { name: 'skip_installments', label: 'Instalments to skip', type: 'integer', default: 0, help: 'The next instalments that should not be ordered, for example 1 to skip the coming one' },
    { name: 'installments_done', label: 'Instalments done', type: 'integer', readOnly: true },
    { name: 'skipped_count', label: 'Instalments skipped', type: 'integer', readOnly: true, list: false },
    { name: 'status', label: 'Status', type: 'select', default: 'active', options: opt({ active: 'Active', paused: 'Paused', completed: 'Completed' }) },
    { name: 'next_run_date', label: 'Next run', type: 'date', readOnly: true },
    { name: 'last_run_date', label: 'Last run', type: 'date', readOnly: true },
    { name: 'note', label: 'Note', type: 'textarea', list: false },
  ],
  beforeSave: planBeforeSave,
}];

const ORDER_COLUMNS = [
  { key: 'id', label: 'Order', type: 'integer' }, { key: 'order_date', label: 'Date', type: 'date' }, { key: 'account_code', label: 'Account', type: 'text' },
  { key: 'account_name', label: 'Name', type: 'text' }, { key: 'security_code', label: 'Security', type: 'text' }, { key: 'security_name', label: 'Security name', type: 'text' },
  { key: 'side', label: 'Side', type: 'text' }, { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'amount', label: 'Amount', type: 'money' },
  { key: 'order_type', label: 'Type', type: 'text' }, { key: 'limit_price', label: 'Limit', type: 'price' }, { key: 'est_value', label: 'Estimated value', type: 'money' },
  { key: 'filled_quantity', label: 'Filled', type: 'quantity' }, { key: 'avg_price', label: 'Average price', type: 'price' }, { key: 'status', label: 'Status', type: 'text' },
  { key: 'reason_name', label: 'Reason', type: 'text' }, { key: 'source', label: 'Source', type: 'text' }, { key: 'batch_id', label: 'Batch', type: 'integer' },
  { key: 'block_id', label: 'Block', type: 'integer' }, { key: 'created_by_name', label: 'Created by', type: 'text' }, { key: 'verified_by_name', label: 'Verified by', type: 'text' },
];
// Reports show words, not the stored codes.
const ORDER_WORDS = {
  side: { buy: 'Buy', sell: 'Sell' },
  order_type: { market: 'Market', limit: 'Limit' },
  status: { draft: 'Draft', verified: 'Verified', blocked: 'In a block', sent: 'Sent to broker', part_filled: 'Part filled', filled: 'Filled', cancelled: 'Cancelled', rejected: 'Rejected' },
  source: { manual: 'Entered by hand', rebalance: 'Rebalance', plan: 'Systematic plan' },
};
const orderReportRow = (row) => ({ ...row, ...Object.fromEntries(Object.entries(ORDER_WORDS).map(([key, words]) => [key, words[row[key]] ?? row[key]])) });
const rangeParams = [
  { name: 'from', label: 'From', type: 'date', required: true, default: 'month_start' },
  { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
];

registerReport({
  code: 'order-log', name: 'Order log', category: 'Operations', description: 'Every order raised in the period with its status and fill', params: rangeParams,
  async run(db, { accountIds, params }) {
    const { rows } = await listOrders(db, accountIds, { from: params?.from, to: params?.to, pageSize: 500 });
    return { title: 'Order log', subtitle: `${params?.from ?? ''} to ${params?.to ?? ''}`, columns: ORDER_COLUMNS, rows: rows.reverse().map(orderReportRow) };
  },
});

registerReport({
  code: 'open-orders', name: 'Open orders', category: 'Operations', description: 'Orders that are not yet filled or cancelled',
  async run(db, { accountIds }) {
    const { rows } = await listOrders(db, accountIds, { status: OPEN_STATUSES.join(','), pageSize: 500 });
    return { title: 'Open orders', columns: ORDER_COLUMNS, rows: rows.reverse().map(orderReportRow) };
  },
});

registerReport({
  code: 'trade-allocation-log', name: 'Trade allocation log', category: 'Operations', params: rangeParams,
  description: 'How each deal was split across accounts, with charges and the transaction posted',
  async run(db, { accountIds, params }) {
    const { rows } = await db.query(`
      select d.id as deal_id, d.trade_date, d.deal_ref, d.status as deal_status, b.id as block_id, b.side, br.name as broker_name,
        s.code as security_code, s.name as security_name, a.code as account_code, a.name as account_name, da.trade_order_id,
        da.quantity, da.price, (da.quantity * da.price)::numeric(20,4) as gross_amount, da.brokerage, da.taxes, da.other_charges, da.txn_id
      from deal_allocation da join deal d on d.id = da.deal_id join order_block b on b.id = d.order_block_id
      join security s on s.id = b.security_id join account a on a.id = da.account_id left join broker br on br.id = b.broker_id
      where da.account_id = any($1) and d.trade_date >= $2 and d.trade_date <= $3 order by d.trade_date, d.id, da.trade_order_id`,
    [accountIds, params?.from ?? '0001-01-01', params?.to ?? '9999-12-31']);
    return {
      title: 'Trade allocation log', subtitle: `${params?.from ?? ''} to ${params?.to ?? ''}`,
      columns: [
        { key: 'trade_date', label: 'Trade date', type: 'date' }, { key: 'deal_id', label: 'Deal', type: 'integer' }, { key: 'deal_ref', label: 'Reference', type: 'text' },
        { key: 'deal_status', label: 'Deal status', type: 'text' }, { key: 'block_id', label: 'Block', type: 'integer' }, { key: 'broker_name', label: 'Broker', type: 'text' },
        { key: 'security_code', label: 'Security', type: 'text' }, { key: 'security_name', label: 'Security name', type: 'text' }, { key: 'side', label: 'Side', type: 'text' },
        { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' }, { key: 'trade_order_id', label: 'Order', type: 'integer' },
        { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'price', label: 'Price', type: 'price' }, { key: 'gross_amount', label: 'Gross', type: 'money' },
        { key: 'brokerage', label: 'Brokerage', type: 'money' }, { key: 'taxes', label: 'Taxes', type: 'money' }, { key: 'other_charges', label: 'Other charges', type: 'money' },
        { key: 'txn_id', label: 'Transaction', type: 'integer' },
      ],
      rows,
    };
  },
});

/** Most orders one request may create or check, and most ids one request may act on. */
const MAX_ORDERS = 500;
const MAX_IDS = 1000;
/** The only fields of an order a caller may set. Status, batch, source, checks, estimates and the people columns are the server's. */
const ORDER_INPUT = ['account_id', 'security_id', 'side', 'quantity', 'amount', 'order_type', 'limit_price', 'reason_id', 'reason', 'note', 'valid_until'];
const ORDER_PATCH = ['quantity', 'amount', 'order_type', 'limit_price', 'reason_id', 'note', 'valid_until'];
const pick = (source, keys) => {
  const out = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return out;
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(source, k)) out[k] = source[k];
  return out;
};

/** Order inputs of a request body ({ orders: [...] } or one order), cut down to the fields a caller may set. */
function orderInputs(body) {
  const list = Array.isArray(body.orders) ? body.orders : [body];
  if (list.length > MAX_ORDERS) throw badRequest(`Send at most ${MAX_ORDERS} orders at a time`, [{ path: 'orders', message: `At most ${MAX_ORDERS}` }]);
  return list.map((o) => pick(o, ORDER_INPUT));
}

/** A list of ids from a request body: positive whole numbers, at most MAX_IDS. */
function idList(value, path = 'ids') {
  if (!Array.isArray(value) || !value.length) throw badRequest('Choose at least one order', [{ path, message: 'Required' }]);
  if (value.length > MAX_IDS) throw badRequest(`Choose at most ${MAX_IDS} at a time`, [{ path, message: `At most ${MAX_IDS}` }]);
  const ids = value.map(Number);
  if (ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw badRequest('Ids must be whole numbers', [{ path, message: 'Not valid' }]);
  return [...new Set(ids)];
}

const optionalId = (value, path) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw badRequest('Some fields are not valid', [{ path, message: 'Not valid' }]);
  return n;
};

/** 404 unless every account is inside the user's coverage (the same answer as an account that does not exist). */
const assertCovered = (db, user, accountIds) => assertAccountsVisible(db, user, accountIds.filter((id) => id !== undefined && id !== null && id !== ''), 'Account');

/** 404 unless every one of these orders belongs to an account inside the user's coverage. */
async function assertOrdersCovered(db, user, ids) {
  const rows = await many(db, 'select account_id from trade_order where id = any($1)', [ids]);
  await assertAccountsVisible(db, user, rows.map((r) => r.account_id), 'Order');
}

/**
 * A block (and each deal on it) belongs to every account with an order in it or an allocation from it. A user
 * limited to some clients gets it only when all of those accounts are theirs; anything else is a 404.
 */
async function assertBlockVisible(db, user, blockId, what = 'Block') {
  if (!(await visibility(db, user)).restricted) return;
  const accountIds = await blockAccountIds(db, blockId);
  if (!accountIds.length) throw notFound(what);
  await assertAccountsVisible(db, user, accountIds, what);
}

async function assertDealVisible(db, user, dealId) {
  if (!(await visibility(db, user)).restricted) return;
  const deal = await one(db, 'select order_block_id from deal where id = $1', [dealId]);
  if (!deal) throw notFound('Deal');
  await assertBlockVisible(db, user, deal.order_block_id, 'Deal');
}

/**
 * The date orders are checked as of. `as_of` when the caller gives one. Otherwise today, except that the firm's
 * processing date is used when it is later than today, or when none of the securities concerned has a price on or
 * before today (books kept ahead of the calendar, as in a demonstration database).
 * @param securityIds securities of the orders being checked (empty = any security)
 */
export async function checkDate(db, value, securityIds = []) {
  if (value) {
    if (!isDate(value)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
    return value;
  }
  const now = today();
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  const processed = firm?.processing_date ?? null;
  if (!processed) return now;
  if (processed > now) return processed;
  const ids = [...new Set(securityIds.map(Number).filter(Boolean))];
  const priced = await one(db, 'select 1 as ok from price where date <= $1 and ($2::bigint[] is null or security_id = any($2)) limit 1', [now, ids.length ? ids : null]);
  return priced ? now : processed;
}
/** checkDate for stored orders: looks up their securities. */
async function checkDateForOrders(db, value, ids) {
  const rows = value || !ids.length ? [] : await many(db, 'select distinct security_id from trade_order where id = any($1)', [ids]);
  return checkDate(db, value, rows.map((r) => r.security_id));
}
const idOf = (req) => Number(req.params.id) || 0;
const numeric = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

function register(router) {
  const blockGuard = asyncHandler(async (req, res, next) => { await assertBlockVisible(req.db, req.user, idOf(req)); next(); });
  const dealGuard = asyncHandler(async (req, res, next) => { await assertDealVisible(req.db, req.user, idOf(req)); next(); });

  router.get('/orders/reasons', asyncHandler(async (req, res) => {
    res.json(await many(req.db, 'select id, code, name from order_reason where active order by sort_order, id'));
  }));

  // ---- systematic plans ----
  router.get('/orders/plans', asyncHandler(async (req, res) => {
    res.json(await listPlans(req.db, await accountsFromRequest(req.db, req), req.query));
  }));
  // Every due plan of the firm: not for users limited to some clients.
  router.post('/orders/plans/run-due', requireRole('operations', 'fund_manager'), requireUnrestricted, asyncHandler(async (req, res) => {
    const date = await businessDate(req.db, req.body?.date, 'date');
    res.json(await withTx((tx) => generatePlanOrders(tx, date, req.user)));
  }));

  // ---- blocks ----
  router.get('/orders/blocks', asyncHandler(async (req, res) => {
    res.json(await listBlocks(req.db, req.query, accountFilter(await visibility(req.db, req.user))));
  }));
  router.post('/orders/blocks', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const ids = idList(body.order_ids, 'order_ids');
    await assertOrdersCovered(req.db, req.user, ids);
    const options = { broker_id: optionalId(body.broker_id, 'broker_id'), exchange_id: optionalId(body.exchange_id, 'exchange_id') };
    const blocks = await withTx((tx) => blockOrders(tx, ids, options, req.user));
    res.status(201).json({ blocks });
  }));
  // One file of blocks for a broker (open ones unless `status` says otherwise). Declared before /blocks/:id.
  router.get('/orders/blocks/export.csv', asyncHandler(async (req, res) => {
    const file = await blocksExport(req.db, req.query, accountFilter(await visibility(req.db, req.user)));
    res.set(downloadHeaders(file.filename, 'text/csv; charset=utf-8'));
    res.send(stringify([file.columns, ...safeRows(file.rows)]));
  }));
  router.get('/orders/blocks/:id', numeric, blockGuard, asyncHandler(async (req, res) => res.json(await getBlock(req.db, idOf(req)))));
  router.post('/orders/blocks/:id/send', requireRole(...DEAL_ROLES), blockGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => sendBlock(tx, idOf(req), req.user)));
  }));
  router.post('/orders/blocks/:id/cancel', requireRole(...DEAL_ROLES), blockGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => cancelBlock(tx, idOf(req), req.body?.reason, req.user)));
  }));
  router.get('/orders/blocks/:id/export.csv', blockGuard, asyncHandler(async (req, res) => {
    const file = await blockExport(req.db, idOf(req));
    res.set(downloadHeaders(file.filename, 'text/csv; charset=utf-8'));
    res.send(stringify([file.columns, safeRow(file.row)]));
  }));
  router.post('/orders/blocks/:id/deals', requireRole(...DEAL_ROLES), blockGuard, asyncHandler(async (req, res) => {
    res.status(201).json(await withTx((tx) => enterDeal(tx, idOf(req), req.body, req.user)));
  }));

  // ---- deals ----
  router.get('/orders/deals/:id', dealGuard, asyncHandler(async (req, res) => res.json(await getDeal(req.db, idOf(req)))));
  router.get('/orders/deals/:id/allocation', dealGuard, asyncHandler(async (req, res) => res.json(await previewAllocation(req.db, idOf(req)))));
  router.post('/orders/deals/:id/allocate', requireRole(...DEAL_ROLES), dealGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => allocateDeal(tx, idOf(req), req.user)));
  }));
  router.post('/orders/deals/:id/post', requireRole(...DEAL_ROLES), dealGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => postDeal(tx, idOf(req), req.user)));
  }));
  router.post('/orders/deals/:id/cancel', requireRole(...DEAL_ROLES), dealGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => cancelDeal(tx, idOf(req), req.body?.reason, req.user)));
  }));
  router.get('/orders/deals/:id/ticket.pdf', dealGuard, asyncHandler(async (req, res) => {
    const deal = await getDeal(req.db, idOf(req));
    const firm = await one(req.db, 'select name from firm order by id limit 1');
    const pdf = await dealTicketPdf(deal, firm?.name ?? '');
    res.set(downloadHeaders(`deal-${deal.id}.pdf`, 'application/pdf'));
    res.send(pdf);
  }));

  // ---- orders ----
  router.get('/orders', asyncHandler(async (req, res) => {
    res.json(await listOrders(req.db, await accountsFromRequest(req.db, req), req.query));
  }));

  router.post('/orders', requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const many_ = Array.isArray(body.orders);
    const inputs = orderInputs(body).map((o) => ({ ...o, source: 'manual', source_ref: null }));
    await assertCovered(req.db, req.user, inputs.map((o) => o.account_id));
    const asOf = await checkDate(req.db, body.as_of, inputs.map((o) => o.security_id));
    const rows = await withTx((tx) => createOrders(tx, inputs, req.user, { asOf }));
    res.status(201).json(many_ ? { orders: rows, batch_id: rows[0]?.batch_id ?? null } : rows[0]);
  }));

  // The checks an order would get, without saving it (the new order dialog calls this as the user types).
  router.post('/orders/check', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const inputs = orderInputs(body);
    await assertCovered(req.db, req.user, inputs.map((o) => o.account_id));
    const out = await previewOrders(req.db, inputs, { asOf: await checkDate(req.db, body.as_of, inputs.map((o) => o.security_id)) });
    res.json(Array.isArray(body.orders) ? { checks: out } : out[0]);
  }));

  router.post('/orders/verify', requireRole(...VERIFY_ROLES), asyncHandler(async (req, res) => {
    const ids = idList(req.body?.ids);
    await assertOrdersCovered(req.db, req.user, ids);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, ids);
    res.json(await withTx((tx) => verifyOrders(tx, ids, req.user, { asOf })));
  }));
  router.post('/orders/recheck', requireRole(...ORDER_ROLES, 'checker'), asyncHandler(async (req, res) => {
    const ids = idList(req.body?.ids);
    await assertOrdersCovered(req.db, req.user, ids);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, ids);
    res.json({ orders: await withTx((tx) => recheckOrders(tx, ids, req.user, { asOf })) });
  }));
  router.post('/orders/cancel', requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    const ids = idList(req.body?.ids);
    await assertOrdersCovered(req.db, req.user, ids);
    res.json({ orders: await withTx((tx) => cancelOrders(tx, ids, req.body?.reason, req.user)) });
  }));

  // Cut draft orders down to the cash or the holding the account has.
  router.post('/orders/fit', requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    const ids = idList(req.body?.ids);
    await assertOrdersCovered(req.db, req.user, ids);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, ids);
    res.json(await withTx((tx) => fitOrders(tx, ids, req.user, { asOf })));
  }));
  // Cancel every order of the firm that is past its validity date: not for users limited to some clients.
  router.post('/orders/expire', requireRole('operations', 'dealer'), requireUnrestricted, asyncHandler(async (req, res) => {
    const date = await businessDate(req.db, req.body?.date, 'date');
    res.json(await withTx((tx) => expireOrders(tx, date, req.user)));
  }));

  router.get('/orders/:id', numeric, asyncHandler(async (req, res) => {
    const order = await getOrder(req.db, idOf(req));
    if (!(await resolveAccounts(req.db, req.user, 'account', order.account_id)).length) throw notFound('Order');
    res.json(order);
  }));
  router.put('/orders/:id', numeric, requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, [idOf(req)]);
    const patch = pick(req.body, ORDER_PATCH);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, [idOf(req)]);
    res.json(await withTx((tx) => updateOrder(tx, idOf(req), patch, req.user, { asOf })));
  }));
  // Compliance lets an order through its constraint errors: never the person who raised or changed the order.
  router.post('/orders/:id/override', numeric, requireRole('compliance'), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, [idOf(req)]);
    res.json(await withTx((tx) => overrideOrder(tx, idOf(req), req.body?.reason, req.user)));
  }));
}

export default { name: 'orders', resources, register };
