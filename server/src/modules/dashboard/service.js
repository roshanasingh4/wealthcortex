// Dashboard figures. Every function takes a context from loadContext(); the context loads the
// valuation and the account hierarchy once and shares them between the sub-results of a request.

import { many, one } from '../../db.js';
import { badRequest } from '../../http.js';
import { assertScopeVisible, visibility } from '../../lib/access.js';
import { coverageSchema, resolveAccounts, scopeLabel } from '../../lib/coverage.js';
import { allResources, scopeCondition } from '../../lib/crud.js';
import { addDays, addMonths, fyStart, isDate, monthEnd, monthStart, today } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { pendingRequestCount } from '../../lib/secondApproval.js';
import { loadHolidays, previousBusinessDay } from '../alerts/calendar.js';
import { findStalePrices } from '../securities/prices.js';
import { valuationAsOf } from '../valuation/service.js';

const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const pct = (part, whole) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(4) : null);
const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);
const cmpDesc = (key) => (a, b) => D(b[key]).cmp(D(a[key]));

/** Integer query parameter within bounds. */
export function intParam(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Remember the promise of an async loader so that sub-results share one load. */
function memo(fn) {
  let p;
  return () => (p ??= fn());
}

/**
 * Resolve coverage and date once per request.
 * @param source { scope_kind?, scope_id?, as_of? } (a request query)
 * @returns context { db, user, accountIds, asOf, scope_kind, scope_id, core(), meta(), positions() }
 */
export async function loadContext(db, user, source = {}) {
  const parsed = coverageSchema.safeParse(source);
  if (!parsed.success) throw badRequest('Coverage is not valid', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  const { scope_kind, scope_id = null } = parsed.data;
  // A client named by id must be one the user may see: otherwise it is a 404, exactly as if it did not exist, and
  // its name never appears as the scope label. Coverage that spans clients is cut down to the user's own below.
  if (scope_id && ['account', 'owner', 'family_group'].includes(scope_kind)) await assertScopeVisible(db, user, scope_kind, scope_id, 'Coverage');
  const accountIds = await resolveAccounts(db, user, scope_kind, scope_id);
  let asOf = source.as_of;
  if (asOf) {
    if (!isDate(asOf)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
  } else {
    const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
    asOf = firm?.processing_date ?? today();
  }
  return makeContext(db, user, accountIds, asOf, { scope_kind, scope_id });
}

/** A context for account ids that are already resolved (reports, other modules). */
export function makeContext(db, user, accountIds, asOf, { scope_kind = 'firm', scope_id = null } = {}) {
  const ctx = { db, user, accountIds, asOf, scope_kind, scope_id };
  ctx.core = memo(() => valuationAsOf(db, accountIds, asOf));
  ctx.meta = memo(() => (accountIds.length ? many(db, `
    select a.id, a.code, a.name, a.status, a.inception_date, o.id as owner_id, o.name as owner_name,
      g.id as family_group_id, g.name as family_group_name
    from account a join owner o on o.id = a.owner_id join family_group g on g.id = o.family_group_id
    where a.id = any($1) order by a.id`, [accountIds]) : Promise.resolve([])));
  ctx.positions = memo(async () => consolidate(await ctx.core()));
  return ctx;
}

/** One row per security across the coverage, with weight of the whole and gain %. */
function consolidate(core) {
  const totalNet = sumOf(core.accounts, 'net_value');
  const merged = new Map();
  for (const h of core.holdings) {
    let m = merged.get(h.security_id);
    if (!m) {
      m = {
        security_id: h.security_id, security_code: h.security_code, security_name: h.security_name, isin: h.isin,
        security_family: h.security_family, asset_class_code: h.asset_class_code, asset_class: h.asset_class, asset_class_order: h.asset_class_order,
        price: h.price, price_date: h.price_date, priced: h.priced, accounts: 0,
        quantity: ZERO, cost: ZERO, market_value: ZERO, unrealized_gain: ZERO, accrued_income: ZERO,
      };
      merged.set(h.security_id, m);
    }
    m.accounts += 1;
    m.quantity = m.quantity.plus(D(h.quantity));
    for (const k of ['cost', 'market_value', 'unrealized_gain', 'accrued_income']) m[k] = m[k].plus(D(h[k]));
  }
  return [...merged.values()].map((m) => ({
    ...m,
    quantity: f6(m.quantity), cost: f4(m.cost), market_value: f4(m.market_value), unrealized_gain: f4(m.unrealized_gain), accrued_income: f4(m.accrued_income),
    weight_pct: pct(m.market_value.plus(m.accrued_income), totalNet),
    gain_pct: m.priced && m.cost.gt(0) ? m.unrealized_gain.times(100).div(m.cost).toFixed(4) : null,
  }));
}

/** Capital flows that still stand (a reversed pair is left out so it does not inflate both sides). */
const FLOW_FROM = `
  from capital_flow cf left join txn ft on ft.id = cf.txn_id
  where cf.account_id = any($1) and (ft.id is null or ft.status = 'posted')`;

const ACTION_REQUESTS = 'action-requests';

async function pendingApprovals(ctx) {
  // The same per-client rules as the records themselves (lib/crud.js): a user limited to some clients counts only
  // what they could open; masters that are firm-wide reference data are counted for everyone.
  const vis = await visibility(ctx.db, ctx.user);
  const out = [];
  for (const def of allResources().filter((d) => d.approval)) {
    const params = [];
    const scoped = scopeCondition(def, vis, (v) => { params.push(v); return `$${params.length}`; });
    const { n } = await one(ctx.db,
      `select count(*)::int as n from ${def.table} t where t.approval_status = 'pending'${def.baseWhere ? ` and ${def.baseWhere}` : ''}${scoped ? ` and ${scoped}` : ''}`, params);
    if (n) out.push({ resource: def.name, label: def.labelPlural || `${def.label}s`, count: n });
  }
  // Actions waiting for a second approver (lib/secondApproval.js): the same count as the approvals inbox and the
  // sidebar (GET /api/approvals/summary), so the three never disagree.
  const requests = await pendingRequestCount(ctx.db, ctx.user);
  if (requests) out.push({ resource: ACTION_REQUESTS, label: 'Actions waiting for a second approver', count: requests });
  return out;
}

/**
 * Headline figures for the coverage.
 * @returns { as_of, net_value, market_value, cost, unrealized_gain, unrealized_gain_pct, cash, cash_pct, accrued,
 *   accounts, owners, family_groups, net_flow_mtd, net_flow_fytd, fy_start, previous_month_end, previous_month_value,
 *   change_since_month_end, change_since_month_end_pct, pending_approvals, processing_date, last_business_day, processing_behind }
 */
export async function summary(ctx) {
  const { db, accountIds, asOf } = ctx;
  const [core, meta] = await Promise.all([ctx.core(), ctx.meta()]);
  const net = sumOf(core.accounts, 'net_value');
  const cash = sumOf(core.accounts, 'cash');
  const cost = sumOf(core.holdings, 'cost');
  const gain = sumOf(core.holdings, 'unrealized_gain');
  const active = meta.filter((a) => a.status === 'active');
  const prevEnd = addDays(monthStart(asOf), -1);
  const year = Number(today().slice(0, 4));
  const [flows, prev, approvals, firm, holidays] = await Promise.all([
    one(db, `select coalesce(sum(cf.amount) filter (where cf.date >= $3), 0) as mtd, coalesce(sum(cf.amount), 0) as fytd
      ${FLOW_FROM} and cf.date between $2 and $4`, [accountIds, fyStart(asOf), monthStart(asOf), asOf]),
    one(db, 'select sum(net_value) as net_value, count(*)::int as n from account_value_daily where account_id = any($1) and date = $2', [accountIds, prevEnd]),
    pendingApprovals(ctx),
    one(db, 'select processing_date from firm order by id limit 1'),
    loadHolidays(db, `${year - 1}-12-01`, `${year}-12-31`),
  ]);
  const prevValue = prev && prev.n > 0 ? D(prev.net_value) : null;
  const lastBusinessDay = previousBusinessDay(today(), holidays);
  const processingDate = firm?.processing_date ?? null;
  return {
    as_of: asOf,
    net_value: f4(net),
    market_value: f4(sumOf(core.accounts, 'market_value')),
    cost: f4(cost),
    unrealized_gain: f4(gain),
    unrealized_gain_pct: cost.gt(0) ? gain.times(100).div(cost).toFixed(4) : null,
    cash: f4(cash),
    cash_pct: pct(cash, net),
    accrued: f4(sumOf(core.accounts, 'accrued')),
    accounts: active.length,
    owners: new Set(active.map((a) => a.owner_id)).size,
    family_groups: new Set(active.map((a) => a.family_group_id)).size,
    net_flow_mtd: f4(flows.mtd),
    net_flow_fytd: f4(flows.fytd),
    fy_start: fyStart(asOf),
    previous_month_end: prevEnd,
    previous_month_value: prevValue ? f4(prevValue) : null,
    change_since_month_end: prevValue ? f4(net.minus(prevValue)) : null,
    change_since_month_end_pct: prevValue && prevValue.gt(0) ? net.minus(prevValue).times(100).div(prevValue).toFixed(4) : null,
    pending_approvals: approvals.reduce((s, a) => s + a.count, 0),
    processing_date: processingDate,
    last_business_day: lastBusinessDay,
    processing_behind: !processingDate || processingDate < lastBusinessDay,
  };
}

/**
 * Asset class weights including cash (cash, margin and application money, less payables).
 * Weights are of the net value and add up to exactly 100; null when the net value is not positive.
 * @returns { rows: [{ code, label, value, weight_pct }], total }
 */
export async function allocation(ctx) {
  const core = await ctx.core();
  const groups = new Map();
  const add = (code, label, order, amount) => {
    if (!groups.has(code)) groups.set(code, { code, label, order, value: ZERO });
    groups.get(code).value = groups.get(code).value.plus(amount);
  };
  for (const h of core.holdings) add(h.asset_class_code, h.asset_class, h.asset_class_order, D(h.market_value).plus(D(h.accrued_income)));
  // Accruals that belong to no security sit with cash so that the parts add up to the net value.
  const unassigned = sumOf(core.accounts, 'accrued').minus(sumOf(core.holdings, 'accrued_income'));
  const cashLike = sumOf(core.accounts, 'cash').plus(sumOf(core.accounts, 'other_assets')).minus(sumOf(core.accounts, 'payables')).plus(unassigned);
  if (!cashLike.isZero() || (core.accounts.length && !groups.size)) add('CASH', 'Cash and equivalents', 70, cashLike);
  const rows = [...groups.values()].filter((g) => !g.value.isZero()).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  const total = rows.reduce((s, r) => s.plus(r.value), ZERO);
  let weights = rows.map((r) => (total.gt(0) ? r.value.times(100).div(total).toDecimalPlaces(4) : null));
  if (total.gt(0) && rows.length) {
    // Put the rounding remainder on the largest class so that the column adds up to 100.
    const remainder = D(100).minus(weights.reduce((s, w) => s.plus(w), ZERO));
    let largest = 0;
    rows.forEach((r, i) => { if (r.value.gt(rows[largest].value)) largest = i; });
    weights = weights.map((w, i) => (i === largest ? w.plus(remainder) : w));
  }
  return {
    rows: rows.map((r, i) => ({ code: r.code, label: r.label, value: f4(r.value), weight_pct: weights[i] ? weights[i].toFixed(4) : null })),
    total: f4(total),
  };
}

/** Largest positions across the coverage, by market value. */
export async function topHoldings(ctx, limit = 10) {
  const rows = (await ctx.positions()).slice().sort(cmpDesc('market_value')).slice(0, limit);
  return { rows };
}

const CLIENT_LEVELS = {
  family_group: (a) => [a.family_group_id, a.family_group_name],
  owner: (a) => [a.owner_id, a.owner_name],
  account: (a) => [a.id, `${a.code} - ${a.name}`],
};

/**
 * Largest clients by net value.
 * @param by family_group | owner | account
 * @returns { by, rows: [{ id, label, accounts, net_value, weight_pct }] }
 */
export async function topClients(ctx, limit = 10, by = 'family_group') {
  if (typeof by !== 'string' || !Object.prototype.hasOwnProperty.call(CLIENT_LEVELS, by)) throw badRequest('by must be family_group, owner or account', [{ path: 'by', message: 'Unknown level' }]);
  const [core, meta] = await Promise.all([ctx.core(), ctx.meta()]);
  const values = new Map(core.accounts.map((a) => [a.account_id, D(a.net_value)]));
  const totalNet = sumOf(core.accounts, 'net_value');
  const groups = new Map();
  for (const a of meta) {
    const [id, label] = CLIENT_LEVELS[by](a);
    if (!groups.has(id)) groups.set(id, { id, label, accounts: 0, net_value: ZERO });
    const g = groups.get(id);
    g.accounts += 1;
    g.net_value = g.net_value.plus(values.get(a.id) ?? ZERO);
  }
  const rows = [...groups.values()].filter((g) => !g.net_value.isZero())
    .sort((a, b) => b.net_value.cmp(a.net_value) || a.label.localeCompare(b.label)).slice(0, limit)
    .map((g) => ({ ...g, net_value: f4(g.net_value), weight_pct: pct(g.net_value, totalNet) }));
  return { by, rows };
}

/**
 * Priced positions with the highest and the lowest unrealized gain as a percentage of cost.
 * Gains go to `best`, losses to `worst`; positions below `minValue` of market value are ignored.
 */
export async function bestWorst(ctx, limit = 5, minValue = 0) {
  const min = D(minValue || 0);
  const rows = (await ctx.positions()).filter((p) => p.gain_pct !== null && D(p.market_value).gte(min));
  const best = rows.filter((p) => D(p.gain_pct).gt(0)).sort(cmpDesc('gain_pct')).slice(0, limit);
  const worst = rows.filter((p) => D(p.gain_pct).lt(0)).sort((a, b) => D(a.gain_pct).cmp(D(b.gain_pct))).slice(0, limit);
  return { best, worst, min_value: f4(min) };
}

/** Latest posted transactions on or before the as-of date. */
export async function recentActivity(ctx, limit = 10) {
  if (!ctx.accountIds.length) return { rows: [] };
  const rows = await many(ctx.db, `
    select t.id, t.trade_date, tt.code as type_code, tt.name as type_name,
      a.id as account_id, a.code as account_code, a.name as account_name,
      s.id as security_id, s.code as security_code, s.name as security_name,
      nullif(t.quantity, 0) as quantity, nullif(t.price, 0) as price, t.gross_amount, t.net_amount, t.narration
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id
    left join security s on s.id = t.security_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date <= $2
    order by t.trade_date desc, t.id desc limit $3`, [ctx.accountIds, ctx.asOf, limit]);
  return { rows };
}

/**
 * Capital in and out by calendar month, for the `months` months ending with the as-of month.
 * `notBefore` trims the first month to start on that date (used by the report).
 * @returns { rows: [{ month: 'YYYY-MM', inflow, outflow (negative), net }], totals }
 */
export async function flows(ctx, months = 12, notBefore = null) {
  const first = addMonths(monthStart(ctx.asOf), -(months - 1));
  const from = notBefore && notBefore > first ? notBefore : first;
  const found = await many(ctx.db, `
    select to_char(cf.date, 'YYYY-MM') as month,
      coalesce(sum(cf.amount) filter (where cf.amount > 0), 0) as inflow,
      coalesce(sum(cf.amount) filter (where cf.amount < 0), 0) as outflow
    ${FLOW_FROM} and cf.date between $2 and $3 group by 1`, [ctx.accountIds, from, ctx.asOf]);
  const by = new Map(found.map((r) => [r.month, r]));
  const rows = [];
  for (let i = 0; i < months; i += 1) {
    const month = addMonths(first, i).slice(0, 7);
    const r = by.get(month);
    const inflow = D(r?.inflow);
    const outflow = D(r?.outflow);
    rows.push({ month, inflow: f4(inflow), outflow: f4(outflow), net: f4(inflow.plus(outflow)) });
  }
  return {
    from, to: ctx.asOf, rows,
    totals: { inflow: f4(sumOf(rows, 'inflow')), outflow: f4(sumOf(rows, 'outflow')), net: f4(sumOf(rows, 'net')) },
  };
}

/** Accounts whose inception date falls in the last `days` days, newest first, with their value now. */
export async function newAccounts(ctx, days = 90) {
  const [core, meta] = await Promise.all([ctx.core(), ctx.meta()]);
  const from = addDays(ctx.asOf, -days);
  const values = new Map(core.accounts.map((a) => [a.account_id, a.net_value]));
  const rows = meta.filter((a) => a.inception_date && a.inception_date > from && a.inception_date <= ctx.asOf)
    .sort((a, b) => b.inception_date.localeCompare(a.inception_date) || b.id - a.id)
    .map((a) => ({
      id: a.id, code: a.code, name: a.name, status: a.status, inception_date: a.inception_date,
      owner_name: a.owner_name, family_group_name: a.family_group_name, net_value: values.get(a.id) ?? f4(0),
    }));
  return { from: addDays(from, 1), to: ctx.asOf, rows };
}

/**
 * Month-end net value from account_value_daily for the `months` month ends before the as-of date, then the
 * as-of date itself. Empty when the daily tables have not been built for the coverage.
 */
export async function aumSeries(ctx, months = 24) {
  if (!ctx.accountIds.length) return { rows: [] };
  const dates = [];
  for (let i = months; i >= 1; i -= 1) dates.push(monthEnd(addMonths(monthStart(ctx.asOf), -i)));
  if (!dates.includes(ctx.asOf)) dates.push(ctx.asOf);
  const rows = await many(ctx.db, `
    select date, sum(net_value) as net_value from account_value_daily
    where account_id = any($1) and date = any($2::date[]) group by date order by date`, [ctx.accountIds, dates]);
  return { rows: rows.map((r) => ({ date: r.date, net_value: f4(r.net_value) })) };
}

// ---- things that need action ----

const exists = async (db, table) => Boolean((await one(db, 'select to_regclass($1) as t', [`public.${table}`]))?.t);

/**
 * Items that read another module's table. Each is counted only when its table is there (the dashboard also runs
 * without those modules), and a failing count leaves the item out instead of breaking the home page.
 * `link` is a route of the web app; `accountColumn` limits the count to the coverage (rows without an account count too).
 */
const FOREIGN_ITEMS = [
  { kind: 'constraint_breaches', table: 'constraint_breach', where: "t.status = 'open'", accountColumn: 'account_id',
    labels: ['Open constraint breach', 'Open constraint breaches'], link: '/constraints/breaches' },
  // Statement batches (custodian holdings, bank balances, custodian transactions) are for reconciliation and are
  // never posted, so they are not waiting for anything.
  { kind: 'import_batches', table: 'import_batch',
    where: `t.status in ('validated', 'pending_approval', 'approved')
      and not exists (select 1 from import_template it where it.code = t.template_code and it.target = 'statement')`,
    labels: ['Import batch waiting to be approved or posted', 'Import batches waiting to be approved or posted'], link: '/imports/batches' },
  // Approved, not applied yet, and due. The date is the corporate-actions module's postingDate(): cash kinds fall due
  // on the payment date, the others on the effective date, each falling back to the ex, record and payment dates.
  { kind: 'corporate_actions_due', table: 'corporate_action',
    where: `t.status = 'approved' and t.approval_status = 'approved' and coalesce(
      case when t.kind in ('dividend', 'fund_dividend', 'coupon', 'redemption') then t.payment_date end,
      t.effective_date, t.ex_date, t.record_date, t.payment_date) <= $asOf`,
    labels: ['Corporate action due and not applied', 'Corporate actions due and not applied'], link: '/corporate-actions' },
  { kind: 'corporate_actions_draft', table: 'corporate_action', where: "t.status = 'draft' and t.approval_status = 'pending'",
    labels: ['Corporate action awaiting approval', 'Corporate actions awaiting approval'], link: '/corporate-actions' },
  { kind: 'fee_runs', table: 'fee_run', where: "t.status = 'draft'",
    labels: ['Fee run awaiting approval', 'Fee runs awaiting approval'], link: '/fees/runs' },
  { kind: 'orders_with_errors', table: 'trade_order', accountColumn: 'account_id',
    where: "t.status = 'draft' and jsonb_array_length(coalesce(t.check_result -> 'errors', '[]'::jsonb)) > 0 and not (t.check_result ? 'overridden')",
    labels: ['Draft order with errors', 'Draft orders with errors'], link: '/orders' },
  { kind: 'orders_to_block', table: 'trade_order', where: "t.status = 'verified' and t.block_id is null", accountColumn: 'account_id',
    labels: ['Verified order not yet in a block', 'Verified orders not yet in a block'], link: '/orders' },
  { kind: 'recon_breaks', table: 'recon_break', where: "t.status = 'open'", accountColumn: 'account_id',
    labels: ['Open reconciliation break', 'Open reconciliation breaks'], link: '/reconciliation' },
];

/** Count one foreign item; null when its table is absent or the count fails. */
async function countForeign(ctx, item, hasTable, restricted = false) {
  try {
    // Work that is not tied to an account (import batches, fee runs, corporate actions) is the firm's: a user
    // limited to some clients is not told how much of it is waiting.
    if (restricted && !item.accountColumn) return null;
    if (!(await hasTable(item.table))) return null;
    const params = [];
    const add = (v) => { params.push(v); return `$${params.length}`; };
    const where = [item.where.includes('$asOf') ? item.where.replace('$asOf', add(ctx.asOf)) : item.where];
    if (item.accountColumn) {
      const mine = `t.${item.accountColumn} = any(${add(ctx.accountIds)})`;
      where.push(restricted ? mine : `(t.${item.accountColumn} is null or ${mine})`);
    }
    return (await one(ctx.db, `select count(*)::int as n from ${item.table} t where ${where.join(' and ')}`, params)).n;
  } catch (err) {
    console.error(`dashboard: could not count ${item.kind}: ${err.message}`);
    return null;
  }
}

const plural = (n, one_, many_) => (n === 1 ? one_ : many_);

/**
 * Things needing action, most urgent kinds first. Items with a zero count are left out.
 * @returns { rows: [{ kind, label, count, link }] }
 */
export async function attention(ctx) {
  const { db, accountIds, asOf } = ctx;
  const [core, meta, approvals] = await Promise.all([ctx.core(), ctx.meta(), pendingApprovals(ctx)]);
  const { restricted } = await visibility(db, ctx.user);
  const rows = [];
  const push = (kind, count, label, link) => { if (count > 0) rows.push({ kind, label, count, link }); };

  const hasTable = ctx.tableExists ?? ((table) => exists(db, table));
  // Corporate actions waiting for a checker are shown once, under their own kind and screen (see FOREIGN_ITEMS).
  for (const a of approvals) {
    if (a.resource === ACTION_REQUESTS) push(`approval:${a.resource}`, a.count, plural(a.count, 'Action waiting for a second approver', a.label), '/approvals');
    else if (a.resource !== 'corporate-actions') push(`approval:${a.resource}`, a.count, `${a.label} awaiting approval`, '/approvals');
  }

  const negative = core.accounts.filter((a) => D(a.cash).lt(0));
  push('negative_cash', negative.length, plural(negative.length, 'Account with negative cash', 'Accounts with negative cash'),
    negative.length === 1 ? `/clients/accounts/${negative[0].account_id}` : '/clients');

  const held = [...new Set(core.holdings.map((h) => h.security_id))];
  // The same rule as daily processing's verify_prices step: deposits are carried at cost and never priced.
  const priceable = [...new Set(core.holdings.filter((h) => h.security_family !== 'deposit').map((h) => h.security_id))];
  const stale = priceable.length ? await findStalePrices(db, asOf, priceable) : [];
  push('stale_prices', stale.length, plural(stale.length, 'Held security with a missing or stale price', 'Held securities with missing or stale prices'), '/securities/prices');

  const pending = meta.filter((a) => a.status === 'pending');
  push('pending_activation', pending.length, plural(pending.length, 'Account waiting to be activated', 'Accounts waiting to be activated'),
    pending.length === 1 ? `/clients/accounts/${pending[0].id}` : '/clients');

  if (held.length) {
    const maturing = await many(db, `
      select s.id from security s join security_type st on st.id = s.security_type_id
      where s.id = any($1) and st.family in ('debt', 'deposit', 'discounted') and s.maturity_date between $2 and $3`, [held, asOf, addDays(asOf, 30)]);
    push('maturing_debt', maturing.length, plural(maturing.length, 'Debt holding maturing in the next 30 days', 'Debt holdings maturing in the next 30 days'),
      maturing.length === 1 ? `/securities/${maturing[0].id}` : '/securities');
  }

  if (accountIds.length) {
    const overdue = (await one(db, `
      select count(*)::int as n from drawdown_payment p join drawdown d on d.id = p.drawdown_id
      where p.account_id = any($1) and p.amount_paid < p.amount_due and d.date < $2`, [accountIds, asOf])).n;
    push('drawdown_overdue', overdue, plural(overdue, 'Drawdown payment overdue', 'Drawdown payments overdue'), '/clients/drawdowns');
  }

  // Our own alerts and tasks, read the same defensive way so the dashboard works without those modules' tables.
  if (await hasTable('alert_event')) {
    // Alerts without an account (a coverage as a whole, a market price) are counted only for users who see every client.
    const open = (await one(db,
      `select count(*)::int as n from alert_event where status = 'open' and (${restricted ? '' : 'account_id is null or '}account_id = any($1))`, [accountIds])).n;
    push('open_alerts', open, plural(open, 'Open alert', 'Open alerts'), '/alerts');
  }
  if (ctx.user?.id && (await hasTable('task'))) {
    const late = (await one(db,
      "select count(*)::int as n from task where status = 'open' and assigned_to = $1 and due_date < $2", [ctx.user.id, today()])).n;
    push('overdue_tasks', late, plural(late, 'Task of yours past its due date', 'Tasks of yours past their due date'), '/tasks');
  }

  // Other modules, when they are installed.
  for (const item of FOREIGN_ITEMS) {
    const n = await countForeign(ctx, item, hasTable, restricted);
    if (n) push(item.kind, n, plural(n, ...item.labels), item.link);
  }

  // The daily run has fallen behind the calendar (a firm that has never been processed is a getting-started matter).
  const firm = await one(db, 'select processing_date from firm order by id limit 1');
  if (firm?.processing_date) {
    const year = Number(today().slice(0, 4));
    const lastBusinessDay = previousBusinessDay(today(), await loadHolidays(db, `${year - 1}-01-01`, `${year}-12-31`));
    if (firm.processing_date < lastBusinessDay) push('processing_behind', 1, `Daily processing is behind: last processed ${firm.processing_date}`, '/processing');
  }

  return { rows };
}

/** Which first steps have been taken (firm-wide), for the empty-database state of the home page. */
export async function gettingStarted(ctx) {
  const row = await one(ctx.db, `select
    exists (select 1 from firm) as has_firm,
    exists (select 1 from account) as has_client,
    exists (select 1 from security) as has_security,
    exists (select 1 from txn) as has_transaction,
    exists (select 1 from firm where processing_date is not null) as has_processing`);
  return { ...row, complete: Object.values(row).every(Boolean) };
}

/** The signed-in user's open tasks, soonest first (empty when the notes module's tables are absent). */
async function myTasks(ctx, limit = 10) {
  if (!ctx.user?.id || !(await exists(ctx.db, 'task'))) return { rows: [], total: 0 };
  const rows = await many(ctx.db, `
    select id, title, detail, due_date, assigned_to, entity_kind, entity_id, status, created_at
    from task where status = 'open' and assigned_to = $1 order by due_date nulls last, id limit $2`, [ctx.user.id, limit]);
  const total = (await one(ctx.db, "select count(*)::int as n from task where status = 'open' and assigned_to = $1", [ctx.user.id])).n;
  return { rows, total };
}

/** Everything the home page shows, from one valuation pass. */
export async function overview(ctx, { limit = 10 } = {}) {
  const [label, summary_, attention_, allocation_, series, holdings, flows_, clients, bw, activity, accounts, started, tasks] = await Promise.all([
    scopeLabel(ctx.db, ctx.scope_kind, ctx.scope_id),
    summary(ctx), attention(ctx), allocation(ctx), aumSeries(ctx, 24), topHoldings(ctx, limit), flows(ctx, 12),
    topClients(ctx, limit, 'family_group'), bestWorst(ctx, 5, 0), recentActivity(ctx, limit), newAccounts(ctx, 90),
    gettingStarted(ctx), myTasks(ctx, 10),
  ]);
  return {
    as_of: ctx.asOf, scope_kind: ctx.scope_kind, scope_id: ctx.scope_id, scope_label: label,
    summary: summary_, attention: attention_.rows, allocation: allocation_, aum_series: series.rows,
    top_holdings: holdings.rows, flows: flows_, top_clients: clients, best_worst: bw, recent_activity: activity.rows,
    new_accounts: accounts.rows, getting_started: started, my_tasks: tasks,
  };
}
