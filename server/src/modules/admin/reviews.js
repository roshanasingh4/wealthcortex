// Reviews and bulk work for administrators: who can see which clients, users who no longer sign in, access rules
// for many users at once, the history of parameter changes, the audit log as a file, and what the retention
// settings would cover. Registered by index.js. Everything that changes something is audited in its transaction.
import { stringify } from 'csv-stringify/sync';
import { z } from 'zod';
import { requireRole, revokeTokens } from '../../auth.js';
import { insert, many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, validate } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { SCOPE_KINDS, scopeLabel, visibility } from '../../lib/coverage.js';
import { paging } from '../../lib/crud.js';
import { addDays, isDate, today } from '../../lib/dates.js';
import { getParam } from '../../lib/params.js';
import { downloadHeaders, safeRows } from '../../lib/safeCell.js';

const adminOnly = requireRole('admin');
const reviewers = requireRole('admin', 'compliance');
export const MAX_BULK_USERS = 200;
export const MAX_REVIEW_USERS = 2000;
export const MAX_EXPORT_ROWS = 10000;
const DEFAULT_DORMANT_DAYS = 90;

const sendCsv = (res, name, lines) => {
  res.set(downloadHeaders(name, 'text/csv; charset=utf-8'));
  // Names, logins and audit values were typed by people: anything a spreadsheet would run as a formula is neutralised.
  res.send(stringify(safeRows(lines)));
};
const text = (v, max = 200) => String(Array.isArray(v) ? v[v.length - 1] : v).slice(0, max);
const dateParam = (v, path) => {
  if (!isDate(v)) throw badRequest('Dates must be YYYY-MM-DD', [{ path, message: 'Not a date' }]);
  return v;
};

// ---------------------------------------------------------------- access review

/** How many days without a sign-in make a user dormant: the `dormant_user_days` parameter, at least 1. */
export async function dormantDays(db, asked = null) {
  const n = Number.parseInt(asked ?? (await getParam(db, 'dormant_user_days', DEFAULT_DORMANT_DAYS)), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 3650) : DEFAULT_DORMANT_DAYS;
}

/**
 * Every user with their roles, access rules and what the rules resolve to today.
 * A user without rules (or with a firm rule) sees every client: `all_clients` is true and the counts are the firm's.
 * @returns { as_of, dormant_days, totals: { accounts, owners, family_groups }, rows: [{ id, login, name, email, roles, active, locked,
 *   last_login_at, days_since_login, dormant, two_step, rules: [{ scope_kind, scope_id, label }], all_clients, accounts, owners, family_groups }] }
 */
export async function accessReview(db, { q = null, active = null } = {}) {
  const days = await dormantDays(db);
  const users = await many(db, `
    select u.id, u.login, u.name, u.email, u.roles, u.active, u.last_login_at, u.created_at,
      (u.locked_until is not null and u.locked_until > now()) as locked,
      exists (select 1 from user_mfa m where m.user_id = u.id and m.enabled_at is not null) as two_step,
      floor(extract(epoch from now() - coalesce(u.last_login_at, u.created_at)) / 86400)::int as days_since_login
    from app_user u
    where ($1::text is null or u.login ilike $1 or u.name ilike $1) and ($2::boolean is null or u.active = $2)
    order by lower(u.login) limit ${MAX_REVIEW_USERS}`, [q ? `%${String(q).slice(0, 100).replace(/[\\%_]/g, '\\$&')}%` : null, active]);
  const rules = await many(db, 'select user_id, scope_kind, scope_id from user_scope where user_id = any($1) order by id', [users.map((u) => u.id)]);
  const totals = await one(db, `select (select count(*)::int from account) as accounts, (select count(*)::int from owner) as owners, (select count(*)::int from family_group) as family_groups`);
  const labels = new Map();
  const labelOf = async (kind, id) => {
    const key = `${kind}:${id}`;
    if (!labels.has(key)) labels.set(key, await scopeLabel(db, kind, id));
    return labels.get(key);
  };
  const rows = [];
  for (const u of users) {
    const mine = rules.filter((r) => Number(r.user_id) === Number(u.id));
    const shown = [];
    for (const r of mine) shown.push({ scope_kind: r.scope_kind, scope_id: r.scope_id, label: await labelOf(r.scope_kind, r.scope_id) });
    // The same resolution every request of that user goes through (lib/coverage.js).
    const vis = mine.length ? await visibility(db, { id: u.id }) : { restricted: false };
    rows.push({
      id: u.id, login: u.login, name: u.name, email: u.email, roles: u.roles, active: u.active, locked: u.locked, two_step: u.two_step,
      last_login_at: u.last_login_at, days_since_login: u.days_since_login, dormant: u.active && u.days_since_login >= days,
      rules: shown, all_clients: !vis.restricted,
      accounts: vis.restricted ? vis.accountIds.length : totals.accounts,
      owners: vis.restricted ? vis.ownerIds.length : totals.owners,
      family_groups: vis.restricted ? vis.familyGroupIds.length : totals.family_groups,
    });
  }
  return { as_of: today(), dormant_days: days, totals, rows };
}

const kindWords = (kind) => kind.replaceAll('_', ' ');
const ruleText = (r) => (r.scope_kind === 'firm' ? 'Every client' : `${kindWords(r.scope_kind)}: ${r.label}`);

function accessReviewLines(review) {
  const lines = [['Login', 'Name', 'Email', 'Roles', 'Active', 'Locked', 'Two-step sign-in', 'Last sign-in', 'Days since sign-in', 'Dormant', 'Sees', 'Access rules', 'Accounts', 'Owners', 'Family groups']];
  for (const r of review.rows) {
    lines.push([
      r.login, r.name, r.email ?? '', r.roles.join(', '), r.active ? 'Yes' : 'No', r.locked ? 'Yes' : 'No', r.two_step ? 'Yes' : 'No',
      r.last_login_at ? new Date(r.last_login_at).toISOString() : 'Never', r.days_since_login, r.dormant ? 'Yes' : 'No',
      r.all_clients ? 'Every client' : 'Some clients', r.rules.map(ruleText).join('; '), r.accounts, r.owners, r.family_groups,
    ]);
  }
  return lines;
}

/** Active users who have not signed in for `days` days (or never, since they were created), longest first. */
export async function dormantUsers(db, days) {
  const n = await dormantDays(db, days);
  const rows = await many(db, `
    select u.id, u.login, u.name, u.email, u.roles, u.last_login_at, u.created_at,
      floor(extract(epoch from now() - coalesce(u.last_login_at, u.created_at)) / 86400)::int as days_since_login
    from app_user u
    where u.active and coalesce(u.last_login_at, u.created_at) < now() - make_interval(days => $1)
    order by coalesce(u.last_login_at, u.created_at), u.id limit ${MAX_REVIEW_USERS}`, [n]);
  return { days: n, rows };
}

/**
 * Deactivate several users in one transaction. A user is skipped, with the reason, when it is the caller, is
 * inactive already, or is the last active administrator. Each deactivation ends that user's sessions and is audited.
 * @returns { deactivated: [{ id, login }], skipped: [{ id, login, reason }] }
 */
export async function deactivateUsers(tx, userIds, reason, actor) {
  const ids = [...new Set(userIds.map(Number))].sort((a, b) => a - b);
  const users = await many(tx, 'select id, login, name, email, roles, staff_id, active from app_user where id = any($1) order by id for update', [ids]);
  const found = new Map(users.map((u) => [Number(u.id), u]));
  const deactivated = [];
  const skipped = [];
  for (const id of ids) {
    const u = found.get(id);
    if (!u) { skipped.push({ id, login: null, reason: 'This user does not exist' }); continue; }
    if (id === Number(actor.id)) { skipped.push({ id, login: u.login, reason: 'You cannot deactivate yourself' }); continue; }
    if (!u.active) { skipped.push({ id, login: u.login, reason: 'Already inactive' }); continue; }
    if (u.roles.includes('admin')) {
      const others = await one(tx, "select count(*)::int as n from app_user where active and 'admin' = any(roles) and id <> $1", [id]);
      if (!others.n) { skipped.push({ id, login: u.login, reason: 'This is the last active administrator' }); continue; }
    }
    await tx.query('update app_user set active = false, updated_at = now(), updated_by = $2 where id = $1', [id, actor.id]);
    await revokeTokens(tx, id, 'deactivated');
    const shown = ({ login, name, email, roles, staff_id: staffId }) => ({ login, name, email, roles, staff_id: staffId });
    await audit(tx, actor, 'app_user', id, 'update', { ...shown(u), active: true }, { ...shown(u), active: false, reason });
    deactivated.push({ id, login: u.login });
  }
  return { deactivated, skipped };
}

// ---------------------------------------------------------------- access rules for many users

const sameRule = (a, b) => a.scope_kind === b.scope_kind && Number(a.scope_id ?? 0) === Number(b.scope_id ?? 0);

/**
 * Add one access rule to several users, or remove it from them, in one transaction.
 *
 * Two things are refused per user rather than done silently, because of what rules mean (a user without rules sees
 * every client):
 * - removing a user's only rule would open every client to them: skipped unless `allow_unrestricted` is true;
 * - adding a rule to a user who has none narrows them from every client to that rule: done, and reported under
 *   `newly_limited` so the administrator sees it.
 * @returns { changed: [{ id, login }], unchanged: [...], skipped: [{ id, login, reason }], newly_limited: [...], now_unrestricted: [...] }
 */
export async function bulkScopes(tx, { user_ids: userIds, action, scope_kind: kind, scope_id: scopeId = null, allow_unrestricted: allowAll = false }, actor) {
  const rule = { scope_kind: kind, scope_id: kind === 'firm' ? null : scopeId };
  if (kind !== 'firm' && !rule.scope_id) throw badRequest('Choose which one this access rule covers', [{ path: 'scope_id', message: 'Required' }]);
  if (kind !== 'firm' && (await scopeLabel(tx, kind, rule.scope_id)) === 'Unknown') throw badRequest('That record does not exist', [{ path: 'scope_id', message: 'Not found' }]);
  const ids = [...new Set(userIds.map(Number))].sort((a, b) => a - b);
  const users = await many(tx, 'select id, login from app_user where id = any($1) order by id for update', [ids]);
  const found = new Map(users.map((u) => [Number(u.id), u]));
  const out = { changed: [], unchanged: [], skipped: [], newly_limited: [], now_unrestricted: [] };
  for (const id of ids) {
    const u = found.get(id);
    if (!u) { out.skipped.push({ id, login: null, reason: 'This user does not exist' }); continue; }
    const who = { id, login: u.login };
    const before = await many(tx, 'select id, scope_kind, scope_id from user_scope where user_id = $1 order by id', [id]);
    const has = before.filter((r) => sameRule(r, rule));
    if (action === 'add') {
      if (has.length) { out.unchanged.push(who); continue; }
      await insert(tx, 'user_scope', { user_id: id, ...rule, created_by: actor.id, updated_by: actor.id });
      if (!before.length && kind !== 'firm') out.newly_limited.push(who);
    } else {
      if (!has.length) { out.unchanged.push(who); continue; }
      if (has.length === before.length && !allowAll) {
        out.skipped.push({ ...who, reason: 'This is the only access rule of this user. Removing it would let them see every client' });
        continue;
      }
      await tx.query('delete from user_scope where id = any($1)', [has.map((r) => r.id)]);
      if (has.length === before.length) out.now_unrestricted.push(who);
    }
    const plain = (rows) => rows.map((r) => ({ scope_kind: r.scope_kind, scope_id: r.scope_id ?? null }));
    const after = await many(tx, 'select scope_kind, scope_id from user_scope where user_id = $1 order by id', [id]);
    await audit(tx, actor, 'app_user', id, 'set_scopes', { scopes: plain(before) }, { scopes: plain(after), bulk: action });
    out.changed.push(who);
  }
  return out;
}

// ---------------------------------------------------------------- parameter changes

/**
 * Changes to parameter values from the audit log, newest first: which parameter, the old and the new value, who and when.
 * Filters: key (exact), q (part of the key, area or description), user_id, from, to.
 */
export async function parameterHistory(db, filters = {}, { page = 1, pageSize = 50 } = {}) {
  const where = ["l.entity = 'parameter'", "l.action = 'update'", "(l.before ->> 'value') is distinct from (l.after ->> 'value')"];
  const params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (filters.key) add("coalesce(p.key, l.after ->> 'key') = ?", text(filters.key));
  if (filters.q) {
    params.push(`%${text(filters.q, 100).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(coalesce(p.key, l.after ->> 'key') ilike $${params.length} or p.category ilike $${params.length} or p.description ilike $${params.length})`);
  }
  if (filters.user_id) add('l.user_id = ?', Number(filters.user_id) || 0);
  if (filters.from) add('l.at >= ?::date', dateParam(filters.from, 'from'));
  if (filters.to) add("l.at < (?::date + interval '1 day')", dateParam(filters.to, 'to'));
  const from = `from audit_log l left join parameter p on p.id = l.entity_id left join app_user u on u.id = l.user_id where ${where.join(' and ')}`;
  const total = (await one(db, `select count(*)::int as n ${from}`, params)).n;
  const rows = await many(db, `
    select l.id, l.at, l.user_id, u.name as user_name, u.login as user_login, l.entity_id as parameter_id,
      coalesce(p.key, l.after ->> 'key') as key, coalesce(p.category, l.after ->> 'category') as category, p.description, p.data_type,
      l.before ->> 'value' as old_value, l.after ->> 'value' as new_value
    ${from} order by l.at desc, l.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

// ---------------------------------------------------------------- data retention (a report: nothing is deleted)

const RETENTION = [
  { key: 'retention_audit_log_days', label: 'Audit log entries', table: 'audit_log', column: 'at', where: 'true', fallback: 2920 },
  { key: 'retention_security_event_days', label: 'Security events', table: 'security_event', column: 'at', where: 'true', fallback: 730 },
  { key: 'retention_import_row_days', label: 'Rows of uploaded files in finished batches', table: 'import_row', column: 'b.updated_at', fallback: 730,
    from: 'import_row t join import_batch b on b.id = t.batch_id', where: "b.status in ('posted', 'deleted', 'rejected')" },
  { key: 'retention_job_run_days', label: 'Job history', table: 'job_run', column: 'started_at', where: "status <> 'running'", fallback: 730 },
  { key: 'retention_session_days', label: 'Ended sign-in sessions', table: 'user_session', column: 'coalesce(revoked_at, expires_at)', fallback: 90,
    where: '(revoked_at is not null or expires_at < now())' },
];

/**
 * What each retention setting would cover today: how many rows are older than the period, and the oldest of them.
 * A report only. The application has no route that deletes any of this, and its database role cannot change or
 * delete audit log entries and security events at all.
 * @returns { as_of, rows: [{ key, label, days, keep_forever, cutoff, total, older, oldest }] }
 */
export async function retentionReport(db) {
  const rows = [];
  for (const item of RETENTION) {
    if (!(await one(db, 'select to_regclass($1) as t', [`public.${item.table}`]))?.t) continue;
    const raw = Number.parseInt(await getParam(db, item.key, item.fallback), 10);
    const days = Number.isFinite(raw) && raw > 0 ? raw : 0;
    const cutoff = days ? addDays(today(), -days) : null;
    const from = item.from ?? `${item.table} t`;
    const col = item.column.includes('(') || item.column.includes('.') ? item.column : `t.${item.column}`;
    const counted = await one(db, `
      select count(*)::int as total, count(*) filter (where $1::date is not null and ${col} < $1::date)::int as older, min(${col}) as oldest
      from ${from} where ${item.where}`, [cutoff]);
    rows.push({ key: item.key, label: item.label, days, keep_forever: !days, cutoff, total: counted.total, older: counted.older, oldest: counted.oldest });
  }
  return { as_of: today(), rows };
}

// ---------------------------------------------------------------- routes

const idList = z.array(z.number().int().positive()).min(1, 'Choose at least one user').max(MAX_BULK_USERS, `Choose at most ${MAX_BULK_USERS} users at a time`);

export function registerReviewRoutes(router) {
  // Who can see which clients. It names every user and what they reach: administrators and compliance, and only
  // those who see the whole firm themselves.
  const reviewFilters = (req) => ({
    q: req.query.q ? text(req.query.q, 100) : null,
    active: req.query.active === 'true' ? true : req.query.active === 'false' ? false : null,
  });
  router.get('/admin/access-review', reviewers, requireUnrestricted, asyncHandler(async (req, res) => res.json(await accessReview(req.db, reviewFilters(req)))));
  router.get('/admin/access-review.csv', reviewers, requireUnrestricted, asyncHandler(async (req, res) => {
    const review = await accessReview(req.db, reviewFilters(req));
    await audit(req.db, req.user, 'app_user', null, 'export_access_review', null, { users: review.rows.length });
    sendCsv(res, `access-review-${review.as_of}.csv`, accessReviewLines(review));
  }));

  router.get('/admin/dormant-users', adminOnly, asyncHandler(async (req, res) => {
    const days = req.query.days === undefined || req.query.days === '' ? null : text(req.query.days, 10);
    if (days !== null && !/^\d{1,4}$/.test(days)) throw badRequest('days must be a whole number', [{ path: 'days', message: 'Not a number' }]);
    res.json(await dormantUsers(req.db, days));
  }));

  router.post('/admin/users/deactivate', adminOnly, asyncHandler(async (req, res) => {
    const body = validate(z.object({ user_ids: idList, reason: z.string().trim().min(1, 'Give a reason').max(500, 'Use at most 500 characters') }), req.body);
    res.json(await withTx((tx) => deactivateUsers(tx, body.user_ids, body.reason, req.user)));
  }));

  router.post('/admin/users/scopes/bulk', adminOnly, asyncHandler(async (req, res) => {
    const body = validate(z.object({
      user_ids: idList, action: z.enum(['add', 'remove']), scope_kind: z.enum(SCOPE_KINDS), scope_id: z.number().int().positive().nullish(),
      allow_unrestricted: z.boolean().optional(),
    }), req.body);
    res.json(await withTx((tx) => bulkScopes(tx, body, req.user)));
  }));

  router.get('/admin/parameter-history', reviewers, requireUnrestricted, asyncHandler(async (req, res) => {
    res.json(await parameterHistory(req.db, req.query, paging(req.query, { maxPageSize: 200 })));
  }));

  // The audit log as a file, with the filters of the screen. Capped; the header says when the cap was reached.
  router.get('/admin/audit-log.csv', reviewers, requireUnrestricted, asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (req.query.entity) add('l.entity = ?', text(req.query.entity));
    if (req.query.entity_id) add('l.entity_id = ?', Number(req.query.entity_id) || 0);
    if (req.query.user_id) add('l.user_id = ?', Number(req.query.user_id) || 0);
    if (req.query.action) add('l.action = ?', text(req.query.action));
    if (req.query.from) add('l.at >= ?::date', dateParam(req.query.from, 'from'));
    if (req.query.to) add("l.at < (?::date + interval '1 day')", dateParam(req.query.to, 'to'));
    const rows = await many(req.db, `
      select l.id, l.at, l.entity, l.entity_id, l.action, l.before, l.after, u.name as user_name, u.login as user_login
      from audit_log l left join app_user u on u.id = l.user_id ${where.length ? `where ${where.join(' and ')}` : ''}
      order by l.at desc, l.id desc limit ${MAX_EXPORT_ROWS + 1}`, params);
    const more = rows.length > MAX_EXPORT_ROWS;
    const json = (v) => (v === null || v === undefined ? '' : JSON.stringify(v).slice(0, 5000));
    const lines = [['When', 'User', 'Login', 'Action', 'Record type', 'Record', 'Before', 'After']];
    for (const r of rows.slice(0, MAX_EXPORT_ROWS)) lines.push([new Date(r.at).toISOString(), r.user_name ?? 'System', r.user_login ?? '', r.action, r.entity, r.entity_id ?? '', json(r.before), json(r.after)]);
    if (more) lines.push([`Only the latest ${MAX_EXPORT_ROWS} entries are in this file. Narrow the dates to export the rest.`]);
    await audit(req.db, req.user, 'audit_log', null, 'export', null, { rows: Math.min(rows.length, MAX_EXPORT_ROWS), truncated: more });
    sendCsv(res, `audit-log-${today()}.csv`, lines);
  }));

  router.get('/admin/retention', reviewers, requireUnrestricted, asyncHandler(async (req, res) => res.json(await retentionReport(req.db))));
}
