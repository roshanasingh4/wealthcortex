// The part of the home page that depends on what the user does: a short row of figures for operations, fund
// managers, relationship managers and compliance, each with a link to the screen where the work is done.
//
// Every figure is for the coverage resolved for the caller (loadContext), so a user limited to some clients counts
// only their clients. Figures about the firm's own work (processing, import batches, jobs) are left out for them,
// as on the attention list. Other modules are read the way the attention list reads them: a table that is not
// there, or a count that fails, leaves the card out instead of breaking the page.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasRole } from '../../auth.js';
import { one } from '../../db.js';
import { badRequest, forbidden } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { addDays, today } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { formatDate } from '../reports/format.js';
import { findStalePrices } from '../securities/prices.js';
import { summary } from './service.js';

export const HOME_ROLES = [
  { role: 'operations', label: 'Operations' },
  { role: 'fund_manager', label: 'Fund manager' },
  { role: 'relationship_manager', label: 'Relationship manager' },
  { role: 'compliance', label: 'Compliance' },
];
/** An account counts as off its model when the sum of its absolute drifts is above this many percent. */
export const DRIFT_ALERT_PCT = 5;
/** The drift figure runs the rebalance engine per account; above this many accounts the card only links to the report. */
export const DRIFT_MAX_ACCOUNTS = 300;
const FAILED_JOB_DAYS = 7;
const EXPIRY_DAYS = 30;
const TASK_DAYS = 7;

const f4 = (v) => D(v).toFixed(4);
const tableThere = async (db, table) => Boolean((await one(db, 'select to_regclass($1) as t', [`public.${table}`]))?.t);

/** The home views this user may ask for: the ones matching their roles (an administrator has all four). */
export function homeRolesFor(user) {
  if (!user?.roles) return [];
  return HOME_ROLES.filter((r) => hasRole(user, r.role));
}

const modulesDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Functions of other modules, by fixed name: nothing from a request reaches the path that is imported.
const OPTIONAL = {
  driftReport: { module: 'models', file: 'rebalance.js', fn: 'driftReport' },
  backdatedEntries: { module: 'processing', file: 'closing.js', fn: 'backdatedEntries' },
};
async function optionalFunction(key, ctx) {
  if (!Object.prototype.hasOwnProperty.call(OPTIONAL, key)) throw new Error(`Unknown optional function "${key}"`);
  if (ctx.optional && Object.prototype.hasOwnProperty.call(ctx.optional, key)) return ctx.optional[key];
  const spec = OPTIONAL[key];
  const only = process.env.WC_ONLY_MODULES?.split(',').map((x) => x.trim());
  if (only && !only.includes(spec.module)) return null;
  const full = path.join(modulesDir, spec.module, spec.file);
  if (!fs.existsSync(full)) return null;
  try {
    const mod = await import(pathToFileURL(full).href);
    return typeof mod[spec.fn] === 'function' ? mod[spec.fn] : null;
  } catch (err) {
    console.error(`dashboard: ${spec.module} could not be loaded: ${err.message}`);
    return null;
  }
}

/** Helpers shared by the four builders. */
async function tools(ctx) {
  const { restricted } = await visibility(ctx.db, ctx.user);
  const has = ctx.tableExists ?? ((table) => tableThere(ctx.db, table));
  const cards = [];
  /** Add a card. A null value means "cannot be told" and leaves the card out. */
  const card = (key, label, value, { format = 'count', link, hint = null, tone = null } = {}) => {
    if (value === null || value === undefined) return;
    const attention = tone ?? (format === 'count' && Number(value) > 0 ? 'warning' : null);
    cards.push({ key, label, value, format, link, hint, tone: attention });
  };
  /** Count rows of another module's table; null when the table is absent or the count fails. */
  const count = async (table, where, params = []) => {
    try {
      if (!(await has(table))) return null;
      return (await one(ctx.db, `select count(*)::int as n from ${table} t where ${where}`, params)).n;
    } catch (err) {
      console.error(`dashboard: could not count ${table}: ${err.message}`);
      return null;
    }
  };
  // Rows tied to an account: inside the coverage. Rows without one count only for users who see every client.
  const mine = (column = 'account_id') => (restricted ? `t.${column} = any($1)` : `(t.${column} is null or t.${column} = any($1))`);
  return { restricted, has, cards, card, count, mine };
}

async function operationsHome(ctx) {
  const t = await tools(ctx);
  const { db, accountIds, asOf } = ctx;
  if (!t.restricted) {
    const s = await summary(ctx);
    t.card('processing', 'Processed up to', s.processing_date ?? 'Not started', { format: s.processing_date ? 'date' : 'text', link: '/processing',
      hint: s.processing_behind ? `Behind: the last business day was ${s.last_business_day}` : 'Up to date', tone: s.processing_behind ? 'warning' : 'positive' });
    const late = await optionalFunction('backdatedEntries', ctx);
    if (late) {
      const found = await late(db).catch(() => null);
      if (found) t.card('needs_recalculation', 'Closed days needing recalculation', found.dates.length, { link: '/processing', hint: found.earliest_date ? `From ${formatDate(found.earliest_date)}` : 'None' });
    }
    t.card('pending_imports', 'Import batches to approve or post', await t.count('import_batch',
      "t.status in ('validated', 'pending_approval', 'approved') and not exists (select 1 from import_template it where it.code = t.template_code and it.target = 'statement')"),
    { link: '/imports/batches' });
    t.card('failed_jobs', `Failed jobs in the last ${FAILED_JOB_DAYS} days`, await t.count('job_run', `t.status = 'failed' and t.started_at >= now() - interval '${FAILED_JOB_DAYS} days'`), { link: '/admin/jobs' });
    t.card('corporate_actions_due', 'Corporate actions due and not applied', await t.count('corporate_action', `t.status = 'approved' and t.approval_status = 'approved' and coalesce(
      case when t.kind in ('dividend', 'fund_dividend', 'coupon', 'redemption') then t.payment_date end, t.effective_date, t.ex_date, t.record_date, t.payment_date) <= $1`, [asOf]),
    { link: '/corporate-actions' });
  }
  t.card('recon_breaks', 'Open reconciliation breaks', await t.count('recon_break', `t.status = 'open' and ${t.mine()}`, [accountIds]), { link: '/reconciliation' });
  const core = await ctx.core();
  const priceable = [...new Set(core.holdings.filter((h) => h.security_family !== 'deposit').map((h) => h.security_id))];
  const stale = priceable.length ? await findStalePrices(db, asOf, priceable) : [];
  t.card('stale_prices', 'Held securities with a missing or stale price', stale.length, { link: '/securities/prices' });
  return t.cards;
}

async function fundManagerHome(ctx) {
  const t = await tools(ctx);
  const { db, accountIds, asOf } = ctx;
  const core = await ctx.core();
  const net = core.accounts.reduce((s, a) => s.plus(D(a.net_value)), ZERO);
  t.card('aum', 'Assets under management', f4(net), { format: 'money', link: '/portfolio/holdings', hint: `${core.accounts.length} ${core.accounts.length === 1 ? 'account' : 'accounts'}` });
  // Cash that could be invested: the positive balances only (an overdrawn account does not reduce another's cash).
  const deployable = core.accounts.reduce((s, a) => (D(a.cash).gt(0) ? s.plus(D(a.cash)) : s), ZERO);
  t.card('cash_to_deploy', 'Cash to deploy', f4(deployable), { format: 'money', link: '/portfolio/holdings',
    hint: net.gt(0) ? `${deployable.times(100).div(net).toFixed(1)}% of assets` : null });
  const drift = accountIds.length && accountIds.length <= DRIFT_MAX_ACCOUNTS ? await optionalFunction('driftReport', ctx) : null;
  if (drift) {
    try {
      const rows = (await drift(db, accountIds, asOf)).filter((r) => r.model_id !== null);
      const off = rows.filter((r) => D(r.total_abs_drift_pct).gt(DRIFT_ALERT_PCT));
      t.card('drift', `Accounts more than ${DRIFT_ALERT_PCT}% off their model`, off.length, { link: '/rebalance/drift', hint: `${rows.length} ${rows.length === 1 ? 'account follows' : 'accounts follow'} a model` });
    } catch (err) {
      console.error(`dashboard: could not work out drift: ${err.message}`);
    }
  } else if (accountIds.length > DRIFT_MAX_ACCOUNTS && (await t.has('model_assignment'))) {
    t.card('drift', 'Drift from model', 'Open the report', { format: 'text', link: '/rebalance/drift', hint: 'Too many accounts to work out here' });
  }
  t.card('open_orders', 'Open orders', await t.count('trade_order', "t.status in ('draft', 'verified', 'blocked', 'sent', 'part_filled') and t.account_id = any($1)", [accountIds]), { link: '/orders', tone: 'info' });
  t.card('breaches', 'Open constraint breaches', await t.count('constraint_breach', "t.status = 'open' and t.account_id = any($1)", [accountIds]), { link: '/constraints/breaches' });
  return t.cards;
}

async function relationshipManagerHome(ctx) {
  const t = await tools(ctx);
  const { db, accountIds } = ctx;
  const s = await summary(ctx);
  t.card('aum', 'Your clients\' assets', s.net_value, { format: 'money', link: '/clients', hint: `${s.family_groups} ${s.family_groups === 1 ? 'family' : 'families'}, ${s.accounts} ${s.accounts === 1 ? 'account' : 'accounts'}` });
  t.card('net_flow_mtd', 'Net flow this month', s.net_flow_mtd, { format: 'money', link: '/reports', hint: `${f4(s.net_flow_fytd)} since ${s.fy_start}`, tone: D(s.net_flow_mtd).lt(0) ? 'negative' : D(s.net_flow_mtd).gt(0) ? 'positive' : null });
  if (ctx.user?.id) {
    const due = await t.count('task', "t.status = 'open' and t.assigned_to = $1 and t.due_date <= $2", [ctx.user.id, addDays(today(), TASK_DAYS)]);
    const late = due ? await t.count('task', "t.status = 'open' and t.assigned_to = $1 and t.due_date < $2", [ctx.user.id, today()]) : 0;
    t.card('tasks_due', `Tasks due within ${TASK_DAYS} days`, due, { link: '/tasks', hint: late ? `${late} past ${late === 1 ? 'its' : 'their'} due date` : null });
  }
  const pending = (await one(db, "select count(*)::int as n from account where id = any($1) and status = 'pending'", [accountIds])).n;
  t.card('pending_accounts', 'Accounts waiting to be activated', pending, { link: '/clients' });
  t.card('open_alerts', 'Open alerts on your clients', await t.count('alert_event', "t.status = 'open' and t.account_id = any($1)", [accountIds]), { link: '/alerts' });
  t.card('complaints', 'Open complaints', await t.count('complaint', "t.status = 'open' and t.account_id = any($1)", [accountIds]), { link: '/regulatory/complaints' });
  return t.cards;
}

async function complianceHome(ctx) {
  const t = await tools(ctx);
  const { accountIds, asOf } = ctx;
  t.card('breaches', 'Open constraint breaches', await t.count('constraint_breach', "t.status = 'open' and t.account_id = any($1)", [accountIds]), { link: '/constraints/breaches' });
  const s = await summary(ctx);
  t.card('pending_approvals', 'Waiting for approval', s.pending_approvals, { link: '/approvals' });
  // Rules that stop applying soon. A rule on one account counts when the account is in the coverage; rules on a
  // family, a strategy or the firm are the firm's and count only for users who see every client.
  const scope = t.restricted ? "t.scope_kind = 'account' and t.scope_id = any($3)" : "(t.scope_kind <> 'account' or t.scope_id = any($3))";
  t.card('expiring_rules', `Constraint rules ending within ${EXPIRY_DAYS} days`,
    await t.count('constraint_rule', `t.valid_to between $1 and $2 and ${scope}`, [asOf, addDays(asOf, EXPIRY_DAYS), accountIds]), { link: '/constraints' });
  t.card('complaints', 'Open complaints', await t.count('complaint', `t.status = 'open' and ${t.mine()}`, [accountIds]), { link: '/regulatory/complaints' });
  t.card('open_alerts', 'Open alerts', await t.count('alert_event', `t.status = 'open' and ${t.mine()}`, [accountIds]), { link: '/alerts' });
  if (!t.restricted) {
    t.card('security_events', 'Refused actions and failed sign-ins today', await t.count('security_event', "t.at >= current_date and t.kind in ('login_failed', 'login_locked', 'permission_denied', 'mfa_failed')"),
      { link: '/admin/security-events' });
  }
  return t.cards;
}

const BUILDERS = { operations: operationsHome, fund_manager: fundManagerHome, relationship_manager: relationshipManagerHome, compliance: complianceHome };

/**
 * The role part of the home page.
 * @param role one of HOME_ROLES; when not given, the first of the user's own
 * @returns { roles: [{ role, label }] (the views this user may ask for), role, label, cards: [{ key, label, value, format: 'count' | 'money' | 'date' | 'text', link, hint, tone }] }
 * `cards` is empty, and `role` null, for a user who holds none of the four roles.
 * @throws 400 for an unknown role; 403 for a role the user does not hold
 */
export async function roleHome(ctx, role = null) {
  const roles = homeRolesFor(ctx.user);
  if (role !== null && role !== undefined && role !== '') {
    if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(BUILDERS, role)) throw badRequest('Unknown role', [{ path: 'role', message: `One of: ${HOME_ROLES.map((r) => r.role).join(', ')}` }]);
    if (!roles.some((r) => r.role === role)) throw forbidden('You do not hold this role');
  }
  const chosen = role || roles[0]?.role || null;
  if (!chosen) return { roles, role: null, label: null, cards: [] };
  return { roles, role: chosen, label: HOME_ROLES.find((r) => r.role === chosen).label, cards: await BUILDERS[chosen](ctx) };
}
