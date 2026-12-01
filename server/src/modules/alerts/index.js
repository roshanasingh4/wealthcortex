// Alert rules, evaluation and the events they raise.

import { z } from 'zod';
import { requireRole } from '../../auth.js';
import { insert, many, one, update, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound, rule as businessRule, validate } from '../../http.js';
import { requireUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { SCOPE_KINDS, resolveAccounts, scopeLabel } from '../../lib/coverage.js';
import { isDate, today } from '../../lib/dates.js';
import { registerReport } from '../../lib/reports.js';
import { CONDITION_TYPES, normalizeCondition } from './conditions.js';
import { evaluateAlerts, evaluateRule } from './evaluate.js';

export * from './calendar.js';
export * from './conditions.js';
export * from './evaluate.js';

// Everyone but a read-only viewer may maintain rules and work the events.
const canWrite = requireRole('operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance');

const ruleSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(200),
  kind: z.enum(['portfolio', 'market', 'account']),
  scope_kind: z.enum(SCOPE_KINDS).default('firm'),
  scope_id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish(),
  // Checked field by field in normalizeCondition, which keeps only the fields of the condition type.
  condition: z.record(z.string(), z.any()),
  frequency: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
  active: z.boolean().default(true),
  notify_email: z.string().trim().max(254).email('Not a valid e-mail address').nullish().or(z.literal('')),
  keep_open: z.boolean().default(false),
});
/** The columns of alert_rule a request may set. Ids, authors, timestamps and last_evaluated_on never come from a body. */
const RULE_FIELDS = ['name', 'kind', 'scope_kind', 'scope_id', 'condition', 'frequency', 'active', 'notify_email', 'keep_open'];
const pickRule = (row) => Object.fromEntries(RULE_FIELDS.map((k) => [k, row[k]]));
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

const idOf = (req) => (/^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : 0);
const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const likePattern = (value) => `%${text(value).replace(/[\\%_]/g, '\\$&')}%`;
const boundedInt = (value, fallback, min, max) => {
  const n = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// ---- per-client isolation ----
// A user limited to some clients (lib/access.js) works with a rule only when the rule's whole coverage is theirs:
// it names one of their accounts, owners or family groups and every account it resolves to is visible to them.
// Firm-level market rules (kind `market` over the firm: prices, not client data) can be read by everyone but are
// changed only by users who are not limited. Every other rule answers 404 to a limited user, like a missing one.

const CLIENT_KEYS = { account: 'accountIds', owner: 'ownerIds', family_group: 'familyGroupIds' };

/** 'write', 'read' or null: what this user may do with a rule ({ kind, scope_kind, scope_id }). */
async function ruleAccess(db, user, rule, cache = new Map()) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return 'write';
  const key = Object.prototype.hasOwnProperty.call(CLIENT_KEYS, rule.scope_kind) ? CLIENT_KEYS[rule.scope_kind] : null;
  if (!key) return rule.kind === 'market' && rule.scope_kind === 'firm' ? 'read' : null;
  if (!rule.scope_id || !vis[key].includes(Number(rule.scope_id))) return null;
  const cacheKey = `${rule.scope_kind}:${rule.scope_id}`;
  if (!cache.has(cacheKey)) {
    const all = await resolveAccounts(db, null, rule.scope_kind, rule.scope_id);
    cache.set(cacheKey, all.every((id) => vis.accountSet.has(id)));
  }
  return cache.get(cacheKey) ? 'write' : null;
}

/** Ids of the rules a limited user may at least read, or null for a user without limits. */
async function visibleRuleIds(db, user) {
  if (!(await visibility(db, user)).restricted) return null;
  const cache = new Map();
  const ids = [];
  for (const r of await many(db, 'select id, kind, scope_kind, scope_id from alert_rule order by id')) {
    if (await ruleAccess(db, user, r, cache)) ids.push(r.id);
  }
  return ids;
}

/** Validate a rule body and return the columns to store. */
async function cleanRule(db, user, body) {
  const data = validate(ruleSchema, body);
  if (data.scope_kind === 'firm') data.scope_id = null;
  else if (!data.scope_id) throw badRequest('Choose what the alert covers', [{ path: 'scope_id', message: 'Required' }]);
  data.condition = normalizeCondition(data.kind, data.condition);
  data.notify_email = data.notify_email || null;
  // A user limited to some clients cannot set up monitoring over accounts they may not see. A client record outside
  // their coverage answers like one that does not exist; coverage that spans clients (the firm, a strategy...) is refused.
  if ((await visibility(db, user)).restricted && (await ruleAccess(db, user, data)) !== 'write') {
    if (Object.prototype.hasOwnProperty.call(CLIENT_KEYS, data.scope_kind)) throw notFound('Coverage');
    throw forbidden('This coverage includes accounts you do not have access to');
  }
  return data;
}

const RULE_SELECT = `
  select r.*, u.name as created_by_name,
    (select count(*)::int from alert_event e where e.alert_rule_id = r.id and e.status = 'open') as open_events
  from alert_rule r left join app_user u on u.id = r.created_by`;

/** One rule the user may read (or, with `write`, change): 404 when it is missing or outside their coverage. */
async function getRule(db, user, id, { write = false } = {}) {
  const row = await one(db, `${RULE_SELECT} where r.id = $1`, [id]);
  const access = row ? await ruleAccess(db, user, row) : null;
  if (!access) throw notFound('Alert rule');
  if (write && access !== 'write') throw forbidden('This rule covers the whole firm, and your access is limited to some clients');
  row.scope_label = await scopeLabel(db, row.scope_kind, row.scope_id);
  return row;
}

/**
 * SQL condition limiting alert events (alias e, rule alias r) to what the user may see, or null for everyone.
 * A user limited to some clients sees events on their accounts, and events without an account (a coverage as a
 * whole, a market price) only when the rule itself is visible to them.
 */
async function eventVisibility(db, user, params) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return null;
  params.push(vis.accountIds);
  const accounts = `$${params.length}`;
  params.push(await visibleRuleIds(db, user));
  return `(e.account_id = any(${accounts}::bigint[]) or (e.account_id is null and e.alert_rule_id = any($${params.length}::bigint[])))`;
}

const EVENT_SELECT = `
  select e.*, r.name as rule_name, r.kind as rule_kind, r.frequency as rule_frequency,
    a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name,
    au.name as acknowledged_by_name, cu.name as closed_by_name
  from alert_event e join alert_rule r on r.id = e.alert_rule_id
  left join account a on a.id = e.account_id left join security s on s.id = e.security_id
  left join app_user au on au.id = e.acknowledged_by left join app_user cu on cu.id = e.closed_by`;

/**
 * Alert events for a period, newest first.
 * @param filters { status?, kind?, rule_id?, account_id?, security_id?, from?, to?, accountIds? (limit to these accounts) }
 */
export async function listAlertEvents(db, filters = {}, { page = 1, pageSize = 100, visibility = null, params = [] } = {}) {
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (visibility) where.push(visibility);
  if (filters.status) add('e.status = any(?)', String(filters.status).split(','));
  if (filters.kind) add('r.kind = ?', filters.kind);
  if (filters.rule_id) add('e.alert_rule_id = ?', Number(filters.rule_id));
  if (filters.account_id) add('e.account_id = ?', Number(filters.account_id));
  if (filters.security_id) add('e.security_id = ?', Number(filters.security_id));
  if (filters.from) add('e.triggered_on >= ?', filters.from);
  if (filters.to) add('e.triggered_on <= ?', filters.to);
  if (filters.accountIds) add('(e.account_id is null or e.account_id = any(?))', filters.accountIds);
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const total = (await one(db, `select count(*)::int as n from alert_event e join alert_rule r on r.id = e.alert_rule_id ${w}`, params)).n;
  const rows = await many(db, `${EVENT_SELECT} ${w} order by e.triggered_on desc, e.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

const EVENT_STATUSES = ['open', 'acknowledged', 'closed'];
const RULE_KINDS = ['portfolio', 'market', 'account'];

/** Check the filters of an event list: dates, statuses, the rule kind and record ids. Anything else is ignored. */
function dateFilters(query) {
  const out = {};
  for (const k of ['from', 'to']) {
    if (!query[k]) continue;
    if (!isDate(query[k])) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
    out[k] = query[k];
  }
  if (query.status) {
    if (typeof query.status !== 'string' || !query.status.split(',').every((x) => EVENT_STATUSES.includes(x))) {
      throw badRequest('status must be open, acknowledged or closed', [{ path: 'status', message: 'Unknown status' }]);
    }
    out.status = query.status;
  }
  if (query.kind) {
    if (!RULE_KINDS.includes(query.kind)) throw badRequest('kind must be portfolio, market or account', [{ path: 'kind', message: 'Unknown kind' }]);
    out.kind = query.kind;
  }
  for (const k of ['rule_id', 'account_id', 'security_id']) {
    if (query[k] === undefined || query[k] === '') continue;
    if (!/^\d{1,15}$/.test(String(query[k]))) throw badRequest(`${k} is not valid`, [{ path: k, message: 'Must be a record id' }]);
    out[k] = Number(query[k]);
  }
  return out;
}

/** Move events to acknowledged or closed. Returns the updated rows. */
async function decide(db, user, ids, action, note) {
  const params = [ids];
  const visibility = await eventVisibility(db, user, params);
  const found = await many(db,
    `select e.id, e.status from alert_event e join alert_rule r on r.id = e.alert_rule_id where e.id = any($1)${visibility ? ` and ${visibility}` : ''} for update of e`, params);
  if (found.length !== ids.length) throw notFound('Alert');
  const out = [];
  for (const e of found) {
    if (e.status === 'closed') throw businessRule('This alert is already closed');
    if (action === 'acknowledge' && e.status !== 'open') throw businessRule('This alert has already been acknowledged');
    const set = action === 'acknowledge'
      ? { status: 'acknowledged', acknowledged_by: user.id, acknowledged_at: new Date() }
      : { status: 'closed', closed_by: user.id, closed_at: new Date(), ...(e.status === 'open' ? { acknowledged_by: user.id, acknowledged_at: new Date() } : {}) };
    if (note) set.note = note;
    out.push(await update(db, 'alert_event', e.id, { ...set, updated_by: user.id }));
    await audit(db, user, 'alert_event', e.id, action, { status: e.status }, { status: set.status, note: note || null });
  }
  return out;
}

const noteSchema = z.object({ note: z.string().trim().max(2000).nullish() });

registerReport({
  code: 'alert-events',
  name: 'Alert events',
  category: 'Operations',
  description: 'Alerts raised in a period with their status and who dealt with them',
  params: [
    { name: 'from', label: 'From', type: 'date', required: true, default: 'month_start' },
    { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
    { name: 'status', label: 'Status', type: 'select', options: [
      { value: 'open', label: 'Open' }, { value: 'acknowledged', label: 'Acknowledged' }, { value: 'closed', label: 'Closed' },
    ] },
  ],
  async run(db, { accountIds, params, user }) {
    // The coverage picks the accounts; events without an account (a coverage as a whole, a market price) follow
    // the same visibility as the alerts list, so a user limited to some clients never reads another client's rule here.
    const bound = [];
    const visible = user ? await eventVisibility(db, user, bound) : null;
    const filters = dateFilters({ from: params.from, to: params.to, status: params.status || undefined });
    const { rows } = await listAlertEvents(db, { ...filters, accountIds }, { pageSize: 5000, visibility: visible, params: bound });
    return {
      title: 'Alert events',
      subtitle: `${params.from} to ${params.to}`,
      columns: [
        { key: 'triggered_on', label: 'Date', type: 'date' }, { key: 'rule_name', label: 'Rule', type: 'text' }, { key: 'rule_kind', label: 'Kind', type: 'text' },
        { key: 'account_code', label: 'Account', type: 'text' }, { key: 'security_name', label: 'Security', type: 'text' },
        { key: 'message', label: 'What happened', type: 'text' }, { key: 'status', label: 'Status', type: 'text' },
        { key: 'acknowledged_by_name', label: 'Acknowledged by', type: 'text' }, { key: 'note', label: 'Note', type: 'text' },
      ],
      rows,
      notes: [`${rows.length} ${rows.length === 1 ? 'alert' : 'alerts'} in the period.`],
    };
  },
});

function register(router) {
  // ---- rules ----
  router.get('/alert-rules', asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
    if (req.query.q) add('r.name ilike ?', likePattern(req.query.q));
    if (req.query.kind) {
      if (!RULE_KINDS.includes(req.query.kind)) throw badRequest('kind must be portfolio, market or account', [{ path: 'kind', message: 'Unknown kind' }]);
      add('r.kind = ?', req.query.kind);
    }
    if (req.query.active !== undefined && req.query.active !== '') add('r.active = ?', ['true', '1'].includes(String(req.query.active)));
    const visible = await visibleRuleIds(req.db, req.user);
    if (visible) add('r.id = any(?::bigint[])', visible);
    const rows = await many(req.db, `${RULE_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''} order by r.name, r.id`, params);
    if (req.query.lookup) return res.json(rows.map((r) => ({ id: r.id, label: r.name })));
    for (const r of rows) r.scope_label = await scopeLabel(req.db, r.scope_kind, r.scope_id);
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));

  router.get('/alert-rules/condition-types', (req, res) => {
    res.json(Object.entries(CONDITION_TYPES).map(([type, def]) => ({
      type, kind: def.kind, fields: Object.entries(def.fields).map(([name, f]) => ({ name, required: f.required, default: f.fallback ?? null })),
    })));
  });

  const testDate = async (req) => {
    const date = bodyOf(req).date;
    if (date && !isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
    return date || (await one(req.db, 'select processing_date from firm where processing_date is not null order by id limit 1'))?.processing_date || today();
  };

  // Try a rule that has not been saved yet: same body as a create.
  router.post('/alert-rules/test', canWrite, asyncHandler(async (req, res) => {
    const on = await testDate(req);
    const { date: _ignored, ...body } = bodyOf(req);
    const data = await cleanRule(req.db, req.user, { name: 'Untitled', ...body });
    const would_fire = await evaluateRule(req.db, data, on, { user: req.user });
    res.json({ date: on, count: would_fire.length, would_fire });
  }));

  router.get('/alert-rules/:id', asyncHandler(async (req, res) => res.json(await getRule(req.db, req.user, idOf(req)))));

  router.post('/alert-rules', canWrite, asyncHandler(async (req, res) => {
    const data = await cleanRule(req.db, req.user, bodyOf(req));
    const row = await withTx(async (tx) => {
      const created = await insert(tx, 'alert_rule', { ...pickRule(data), condition: JSON.stringify(data.condition), created_by: req.user.id, updated_by: req.user.id });
      await audit(tx, req.user, 'alert_rule', created.id, 'create', null, data);
      return created;
    });
    res.status(201).json(await getRule(req.db, req.user, row.id));
  }));

  router.put('/alert-rules/:id', canWrite, asyncHandler(async (req, res) => {
    const id = idOf(req);
    const existing = await getRule(req.db, req.user, id, { write: true });
    // Start from the stored rule's own fields; the body can replace those and nothing else.
    const data = await cleanRule(req.db, req.user, { ...pickRule(existing), ...bodyOf(req) });
    await withTx(async (tx) => {
      await update(tx, 'alert_rule', id, { ...pickRule(data), condition: JSON.stringify(data.condition), updated_by: req.user.id });
      await audit(tx, req.user, 'alert_rule', id, 'update', pickRule(existing), data);
    });
    res.json(await getRule(req.db, req.user, id));
  }));

  router.delete('/alert-rules/:id', canWrite, asyncHandler(async (req, res) => {
    const id = idOf(req);
    const existing = await getRule(req.db, req.user, id, { write: true });
    await withTx(async (tx) => {
      await tx.query('delete from alert_rule where id = $1', [id]);
      await audit(tx, req.user, 'alert_rule', id, 'delete', pickRule(existing), null);
    });
    res.status(204).end();
  }));

  // What would this rule raise right now? Nothing is stored, and only the accounts the user may see are looked at.
  router.post('/alert-rules/:id/test', asyncHandler(async (req, res) => {
    const found = await getRule(req.db, req.user, idOf(req));
    const on = await testDate(req);
    const would_fire = await evaluateRule(req.db, found, on, { user: req.user });
    res.json({ rule_id: found.id, date: on, count: would_fire.length, would_fire });
  }));

  // ---- evaluation ----
  // The job runs every rule over its whole coverage and writes events for the firm: operations (and administrators)
  // only, and never a user whose access is limited to some clients.
  router.post('/alerts/evaluate', requireRole('operations'), requireUnrestricted, asyncHandler(async (req, res) => {
    const body = validate(z.object({
      date: z.string().refine(isDate, 'Not a date').nullish(),
      rule_ids: z.array(z.number().int().positive()).max(1000).nullish(),
      force: z.boolean().default(false),
    }), bodyOf(req));
    const result = await evaluateAlerts(req.db, body.date || null, req.user, { ruleIds: body.rule_ids?.length ? body.rule_ids : null, force: body.force });
    await audit(req.db, req.user, 'job_run', result.job_run_id, 'alerts_evaluate', null,
      { date: result.date, rule_ids: body.rule_ids ?? null, force: body.force, rules_evaluated: result.rules_evaluated, events_created: result.events_created });
    res.json(result);
  }));

  // ---- events ----
  router.get('/alerts/summary', asyncHandler(async (req, res) => {
    const params = [];
    const visible = await eventVisibility(req.db, req.user, params);
    const rows = await many(req.db, `
      select r.kind, e.status, count(*)::int as n from alert_event e join alert_rule r on r.id = e.alert_rule_id
      where e.status <> 'closed'${visible ? ` and ${visible}` : ''} group by r.kind, e.status`, params);
    const by_kind = { portfolio: 0, market: 0, account: 0 };
    let acknowledged = 0;
    for (const r of rows) {
      if (r.status === 'open') by_kind[r.kind] += r.n; else acknowledged += r.n;
    }
    res.json({ open: by_kind.portfolio + by_kind.market + by_kind.account, by_kind, acknowledged });
  }));

  router.get('/alerts', asyncHandler(async (req, res) => {
    const filters = dateFilters(req.query);
    const params = [];
    const visible = await eventVisibility(req.db, req.user, params);
    const page = boundedInt(req.query.page, 1, 1, 100000);
    const pageSize = boundedInt(req.query.pageSize, 100, 1, 500);
    res.json(await listAlertEvents(req.db, filters, { page, pageSize, visibility: visible, params }));
  }));

  router.post('/alerts/acknowledge', canWrite, asyncHandler(async (req, res) => {
    const body = validate(noteSchema.extend({ ids: z.array(z.number().int().positive()).min(1, 'Choose at least one alert').max(500, 'Acknowledge at most 500 alerts at a time') }), bodyOf(req));
    const rows = await withTx((tx) => decide(tx, req.user, [...new Set(body.ids)], 'acknowledge', body.note));
    res.json({ rows, acknowledged: rows.length });
  }));

  for (const action of ['acknowledge', 'close']) {
    router.post(`/alerts/:id/${action}`, canWrite, asyncHandler(async (req, res) => {
      const body = validate(noteSchema, bodyOf(req));
      const [row] = await withTx((tx) => decide(tx, req.user, [idOf(req)], action, body.note));
      res.json(row);
    }));
  }
}

export default { name: 'alerts', register };
