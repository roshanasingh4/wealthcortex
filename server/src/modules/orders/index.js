// Orders and dealing routes. Logic is in service.js (orders, blocks, deals), plans.js and engine.js (pure).

import { stringify } from 'csv-stringify/sync';
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound } from '../../http.js';
import { accountsFromRequest, resolveAccounts } from '../../lib/coverage.js';
import { isDate, today } from '../../lib/dates.js';
import { registerReport } from '../../lib/reports.js';
import { businessDate } from '../constraints/service.js';
import { generatePlanOrders, listPlans, planBeforeSave } from './plans.js';
import {
  OPEN_STATUSES, allocateDeal, blockExport, blockOrders, cancelBlock, cancelDeal, cancelOrders, createOrders, enterDeal, getBlock, getDeal, getOrder,
  listBlocks, listOrders, overrideOrder, postDeal, previewAllocation, previewOrders, recheckOrders, sendBlock, updateOrder, verifyOrders,
} from './service.js';
import { dealTicketPdf } from './ticket.js';

export * from './service.js';
export * from './plans.js';
export { allocate, businessDay, nextRunDate } from './engine.js';

const ORDER_ROLES = ['fund_manager', 'dealer', 'operations', 'relationship_manager'];
const VERIFY_ROLES = ['fund_manager', 'operations', 'checker'];
const DEAL_ROLES = ['dealer', 'operations'];
const opt = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));

const resources = [{
  name: 'systematic-plans', table: 'systematic_plan', label: 'Systematic plan', group: 'Trading', hidden: true, labelSql: "t.kind || ' #' || t.id", defaultSort: 'id',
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
const rangeParams = [
  { name: 'from', label: 'From', type: 'date', required: true, default: 'month_start' },
  { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
];

registerReport({
  code: 'order-log', name: 'Order log', category: 'Operations', description: 'Every order raised in the period with its status and fill', params: rangeParams,
  async run(db, { accountIds, params }) {
    const { rows } = await listOrders(db, accountIds, { from: params?.from, to: params?.to, pageSize: 500 });
    return { title: 'Order log', subtitle: `${params?.from ?? ''} to ${params?.to ?? ''}`, columns: ORDER_COLUMNS, rows: rows.reverse() };
  },
});

registerReport({
  code: 'open-orders', name: 'Open orders', category: 'Operations', description: 'Orders that are not yet filled or cancelled',
  async run(db, { accountIds }) {
    const { rows } = await listOrders(db, accountIds, { status: OPEN_STATUSES.join(','), pageSize: 500 });
    return { title: 'Open orders', columns: ORDER_COLUMNS, rows: rows.reverse() };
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

/** 403 unless every account is inside the user's coverage. */
async function assertCovered(db, user, accountIds) {
  const allowed = new Set(await resolveAccounts(db, user, 'firm'));
  if (accountIds.some((id) => id && !allowed.has(Number(id)))) throw forbidden('You do not have access to one of these accounts');
}

async function assertOrdersCovered(db, user, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean);
  const rows = await many(db, 'select account_id from trade_order where id = any($1)', [list]);
  await assertCovered(db, user, rows.map((r) => r.account_id));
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
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean);
  const rows = value || !list.length ? [] : await many(db, 'select distinct security_id from trade_order where id = any($1)', [list]);
  return checkDate(db, value, rows.map((r) => r.security_id));
}
const idOf = (req) => Number(req.params.id) || 0;
const numeric = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : next('route'));

function register(router) {
  router.get('/orders/reasons', asyncHandler(async (req, res) => {
    res.json(await many(req.db, 'select id, code, name from order_reason where active order by sort_order, id'));
  }));

  // ---- systematic plans ----
  router.get('/orders/plans', asyncHandler(async (req, res) => {
    res.json(await listPlans(req.db, await accountsFromRequest(req.db, req), req.query));
  }));
  router.post('/orders/plans/run-due', requireRole('operations', 'fund_manager'), asyncHandler(async (req, res) => {
    const date = await businessDate(req.db, req.body?.date, 'date');
    res.json(await withTx((tx) => generatePlanOrders(tx, date, req.user)));
  }));

  // ---- blocks ----
  router.get('/orders/blocks', asyncHandler(async (req, res) => res.json(await listBlocks(req.db, req.query))));
  router.post('/orders/blocks', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const blocks = await withTx((tx) => blockOrders(tx, body.order_ids, { broker_id: body.broker_id || null, exchange_id: body.exchange_id || null }, req.user));
    res.status(201).json({ blocks });
  }));
  router.get('/orders/blocks/:id', numeric, asyncHandler(async (req, res) => res.json(await getBlock(req.db, idOf(req)))));
  router.post('/orders/blocks/:id/send', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => sendBlock(tx, idOf(req), req.user)));
  }));
  router.post('/orders/blocks/:id/cancel', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => cancelBlock(tx, idOf(req), req.body?.reason, req.user)));
  }));
  router.get('/orders/blocks/:id/export.csv', asyncHandler(async (req, res) => {
    const file = await blockExport(req.db, idOf(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(stringify([file.columns, file.row]));
  }));
  router.post('/orders/blocks/:id/deals', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.status(201).json(await withTx((tx) => enterDeal(tx, idOf(req), req.body, req.user)));
  }));

  // ---- deals ----
  router.get('/orders/deals/:id', asyncHandler(async (req, res) => res.json(await getDeal(req.db, idOf(req)))));
  router.get('/orders/deals/:id/allocation', asyncHandler(async (req, res) => res.json(await previewAllocation(req.db, idOf(req)))));
  router.post('/orders/deals/:id/allocate', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => allocateDeal(tx, idOf(req), req.user)));
  }));
  router.post('/orders/deals/:id/post', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => postDeal(tx, idOf(req), req.user)));
  }));
  router.post('/orders/deals/:id/cancel', requireRole(...DEAL_ROLES), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => cancelDeal(tx, idOf(req), req.body?.reason, req.user)));
  }));
  router.get('/orders/deals/:id/ticket.pdf', asyncHandler(async (req, res) => {
    const deal = await getDeal(req.db, idOf(req));
    const firm = await one(req.db, 'select name from firm order by id limit 1');
    const pdf = await dealTicketPdf(deal, firm?.name ?? '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="deal-${deal.id}.pdf"`);
    res.send(pdf);
  }));

  // ---- orders ----
  router.get('/orders', asyncHandler(async (req, res) => {
    res.json(await listOrders(req.db, await accountsFromRequest(req.db, req), req.query));
  }));

  router.post('/orders', requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const many_ = Array.isArray(body.orders);
    const inputs = (many_ ? body.orders : [body]).map((o) => ({ ...o, source: 'manual', source_ref: null }));
    await assertCovered(req.db, req.user, inputs.map((o) => o?.account_id));
    const asOf = await checkDate(req.db, body.as_of, inputs.map((o) => o?.security_id));
    const rows = await withTx((tx) => createOrders(tx, inputs, req.user, { asOf }));
    res.status(201).json(many_ ? { orders: rows, batch_id: rows[0]?.batch_id ?? null } : rows[0]);
  }));

  // The checks an order would get, without saving it (the new order dialog calls this as the user types).
  router.post('/orders/check', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const inputs = Array.isArray(body.orders) ? body.orders : [body];
    await assertCovered(req.db, req.user, inputs.map((o) => o?.account_id));
    const out = await previewOrders(req.db, inputs, { asOf: await checkDate(req.db, body.as_of, inputs.map((o) => o?.security_id)) });
    res.json(Array.isArray(body.orders) ? { checks: out } : out[0]);
  }));

  router.post('/orders/verify', requireRole(...VERIFY_ROLES), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, req.body?.ids);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, req.body?.ids);
    res.json(await withTx((tx) => verifyOrders(tx, req.body?.ids, req.user, { asOf })));
  }));
  router.post('/orders/recheck', requireRole(...ORDER_ROLES, 'checker'), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, req.body?.ids);
    const asOf = await checkDateForOrders(req.db, req.body?.as_of, req.body?.ids);
    res.json({ orders: await withTx((tx) => recheckOrders(tx, req.body?.ids, req.user, { asOf })) });
  }));
  router.post('/orders/cancel', requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, req.body?.ids);
    res.json({ orders: await withTx((tx) => cancelOrders(tx, req.body?.ids, req.body?.reason, req.user)) });
  }));

  router.get('/orders/:id', numeric, asyncHandler(async (req, res) => {
    const order = await getOrder(req.db, idOf(req));
    if (!(await resolveAccounts(req.db, req.user, 'account', order.account_id)).length) throw notFound('Order');
    res.json(order);
  }));
  router.put('/orders/:id', numeric, requireRole(...ORDER_ROLES), asyncHandler(async (req, res) => {
    await assertOrdersCovered(req.db, req.user, [idOf(req)]);
    const { as_of: asOfGiven, ...patch } = req.body || {};
    const asOf = await checkDateForOrders(req.db, asOfGiven, [idOf(req)]);
    res.json(await withTx((tx) => updateOrder(tx, idOf(req), patch, req.user, { asOf })));
  }));
  router.post('/orders/:id/override', numeric, requireRole('compliance'), asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => overrideOrder(tx, idOf(req), req.body?.reason, req.user)));
  }));
}

export default { name: 'orders', resources, register };
