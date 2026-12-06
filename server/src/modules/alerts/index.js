// Alert rules, evaluation and the events they raise.

import { z } from 'zod';
import { requireRole } from '../../auth.js';
import { insert, many, one, update, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound, rule as businessRule, validate } from '../../http.js';
import { requireUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { SCOPE_KINDS, scopeLabel } from '../../lib/coverage.js';
import { addDays, isDate, today } from '../../lib/dates.js';
import { registerReport } from '../../lib/reports.js';
import { CONDITION_TYPES, normalizeCondition } from './conditions.js';
import { deliverOutbox, getMailTransport, recipientFor } from './delivery.js';
import { evaluateAlerts, evaluateRule } from './evaluate.js';
import { CLIENT_KEYS, eventVisibility, ruleAccess, visibleRuleIds } from './visibility.js';

export * from './calendar.js';
export * from './conditions.js';
export * from './evaluate.js';
export * from './delivery.js';

// Everyone but a read-only viewer may maintain rules and work the events.
const canWrite = requireRole('operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance');

export const DELIVERY_MODES = ['none', 'immediate', 'digest'];
/** The roles an unacknowledged alert can be escalated to: everyone who may work alerts. */
export const ESCALATION_ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance'];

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
  // none: nothing is mailed. immediate: each new alert at once. digest: one summary a day.
  delivery: z.enum(DELIVERY_MODES).default('none'),
  cooldown_days: z.coerce.number().int().min(0, 'Between 0 and 365').max(365, 'Between 0 and 365').default(0),
  escalate_after_days: z.coerce.number().int().min(1, 'Between 1 and 365').max(365, 'Between 1 and 365').nullish().or(z.literal('')),
  escalate_to_role: z.enum(ESCALATION_ROLES).nullish().or(z.literal('')),
});
/** The columns of alert_rule a request may set. Ids, authors, timestamps and last_evaluated_on never come from a body. */
const RULE_FIELDS = ['name', 'kind', 'scope_kind', 'scope_id', 'condition', 'frequency', 'active', 'notify_email', 'keep_open', 'delivery', 'cooldown_days', 'escalate_after_days', 'escalate_to_role'];
const pickRule = (row) => Object.fromEntries(RULE_FIELDS.map((k) => [k, row[k]]));
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

const idOf = (req) => (/^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : 0);
const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const likePattern = (value) => `%${text(value).replace(/[\\%_]/g, '\\$&')}%`;
const boundedInt = (value, fallback, min, max) => {
  const n = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Validate a rule body and return the columns to store. */
async function cleanRule(db, user, body) {
  const data = validate(ruleSchema, body);
  if (data.scope_kind === 'firm') data.scope_id = null;
  else if (!data.scope_id) throw badRequest('Choose what the alert covers', [{ path: 'scope_id', message: 'Required' }]);
  data.condition = normalizeCondition(data.kind, data.condition);
  data.notify_email = data.notify_email || null;
  data.escalate_after_days = data.escalate_after_days || null;
  data.escalate_to_role = data.escalate_to_role || null;
  if (Boolean(data.escalate_after_days) !== Boolean(data.escalate_to_role)) {
    throw badRequest('Escalation needs both a number of days and a role', [{ path: data.escalate_after_days ? 'escalate_to_role' : 'escalate_after_days', message: 'Required for escalation' }]);
  }
  // Alerts are mailed to people who sign in here and to nobody else: the address must be an active user's, and each
  // message is cut down to what that user may see (delivery.js).
  if (data.delivery !== 'none') {
    if (!data.notify_email) throw badRequest('Give the e-mail address the alerts go to', [{ path: 'notify_email', message: 'Required when alerts are e-mailed' }]);
    if (!(await recipientFor(db, data.notify_email))) {
      throw badRequest('Alerts can only be e-mailed to a user of this system', [{ path: 'notify_email', message: 'Not the e-mail address of an active user' }]);
    }
  }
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

const EVENT_SELECT = `
  select e.*, (e.status = 'open' and e.snoozed_until is not null and e.snoozed_until > current_date) as snoozed,
    r.name as rule_name, r.kind as rule_kind, r.frequency as rule_frequency,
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
  if (filters.snoozed === true) where.push("(e.status = 'open' and e.snoozed_until > current_date)");
  if (filters.snoozed === false) where.push("not (e.status = 'open' and e.snoozed_until is not null and e.snoozed_until > current_date)");
  if (filters.escalated === true) where.push('e.escalated_at is not null');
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
  for (const k of ['snoozed', 'escalated']) {
    if (query[k] === undefined || query[k] === '') continue;
    if (!['0', '1', 'true', 'false'].includes(String(query[k]))) throw badRequest(`${k} must be 1 or 0`, [{ path: k, message: 'Must be 1 or 0' }]);
    out[k] = ['1', 'true'].includes(String(query[k]));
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

/**
 * Put an open alert aside until a date (`until` null brings it back now). A snoozed alert stays open, is left out
 * of the open count and is not escalated; on the date it returns by itself. Returns the updated row.
 */
async function snooze(db, user, id, until, note) {
  const params = [[id]];
  const visible = await eventVisibility(db, user, params);
  const e = await one(db,
    `select e.id, e.status, e.snoozed_until from alert_event e join alert_rule r on r.id = e.alert_rule_id where e.id = any($1)${visible ? ` and ${visible}` : ''} for update of e`, params);
  if (!e) throw notFound('Alert');
  if (e.status !== 'open') throw businessRule(until ? 'Only an open alert can be snoozed' : 'This alert is not snoozed');
  if (!until && !e.snoozed_until) throw businessRule('This alert is not snoozed');
  const set = { snoozed_until: until, snoozed_by: until ? user.id : null, updated_by: user.id };
  if (note) set.note = note;
  const row = await update(db, 'alert_event', e.id, set);
  await audit(db, user, 'alert_event', e.id, until ? 'snooze' : 'unsnooze', { snoozed_until: e.snoozed_until }, { snoozed_until: until, note: note || null });
  return row;
}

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
    // A snoozed alert is still open but is not counted as waiting until its date comes.
    const rows = await many(req.db, `
      select r.kind, e.status, (e.status = 'open' and e.snoozed_until is not null and e.snoozed_until > current_date) as snoozed,
        count(*)::int as n, count(*) filter (where e.escalated_at is not null)::int as escalated
      from alert_event e join alert_rule r on r.id = e.alert_rule_id
      where e.status <> 'closed'${visible ? ` and ${visible}` : ''} group by r.kind, e.status, 3`, params);
    const by_kind = { portfolio: 0, market: 0, account: 0 };
    let acknowledged = 0;
    let snoozed = 0;
    let escalated = 0;
    for (const r of rows) {
      if (r.snoozed) snoozed += r.n;
      else if (r.status === 'open') { by_kind[r.kind] += r.n; escalated += r.escalated; } else acknowledged += r.n;
    }
    res.json({ open: by_kind.portfolio + by_kind.market + by_kind.account, by_kind, acknowledged, snoozed, escalated });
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

  router.post('/alerts/:id/snooze', canWrite, asyncHandler(async (req, res) => {
    const body = validate(noteSchema.extend({ until: z.string().refine(isDate, 'Not a date (YYYY-MM-DD)') }), bodyOf(req));
    const now = today();
    if (body.until <= now || body.until > addDays(now, 366)) throw badRequest('Choose a date after today and within a year', [{ path: 'until', message: 'Must be after today and within a year' }]);
    res.json(await withTx((tx) => snooze(tx, req.user, idOf(req), body.until, body.note)));
  }));
  router.post('/alerts/:id/unsnooze', canWrite, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => snooze(tx, req.user, idOf(req), null, null)));
  }));

  // ---- e-mail queue ----
  // The queue holds messages for many people: for operations and compliance who see every client, never a limited user.
  router.get('/alerts/outbox', requireRole('operations', 'compliance'), requireUnrestricted, asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' && ['queued', 'sent', 'failed', 'cancelled'].includes(req.query.status) ? req.query.status : null;
    const page = boundedInt(req.query.page, 1, 1, 100000);
    const pageSize = boundedInt(req.query.pageSize, 100, 1, 500);
    const total = (await one(req.db, 'select count(*)::int as n from alert_outbox o where ($1::text is null or o.status = $1)', [status])).n;
    // The text of a message is not listed: it is on the Alerts page for whoever may see those alerts.
    const rows = await many(req.db, `
      select o.id, o.kind, o.to_user_id, u.name as to_user_name, o.subject, cardinality(o.event_ids) as alerts, o.business_date, o.status, o.attempts, o.last_error, o.sent_at, o.created_at
      from alert_outbox o left join app_user u on u.id = o.to_user_id where ($1::text is null or o.status = $1)
      order by o.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, [status]);
    res.json({ rows, total, page, pageSize, configured: Boolean(getMailTransport()) });
  }));
  router.post('/alerts/outbox/deliver', requireRole('operations'), requireUnrestricted, asyncHandler(async (req, res) => {
    const result = await deliverOutbox(req.db);
    await audit(req.db, req.user, 'alert_outbox', null, 'deliver', null, result);
    res.json(result);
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
