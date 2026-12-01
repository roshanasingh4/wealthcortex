// Alert rules, evaluation and the events they raise.

import { z } from 'zod';
import { requireRole } from '../../auth.js';
import { insert, many, one, update, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound, rule as businessRule, validate } from '../../http.js';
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
  name: z.string().trim().min(1, 'Required'),
  kind: z.enum(['portfolio', 'market', 'account']),
  scope_kind: z.enum(SCOPE_KINDS).default('firm'),
  scope_id: z.coerce.number().int().positive().nullish(),
  condition: z.record(z.string(), z.any()),
  frequency: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
  active: z.boolean().default(true),
  notify_email: z.string().trim().email('Not a valid e-mail address').nullish().or(z.literal('')),
  keep_open: z.boolean().default(false),
});

const idOf = (req) => Number(req.params.id) || 0;

async function isScoped(db, user) {
  return (await one(db, 'select count(*)::int as n from user_scope where user_id = $1', [user.id])).n > 0;
}

/** Validate a rule body and return the columns to store. */
async function cleanRule(db, user, body) {
  const data = validate(ruleSchema, body);
  if (data.scope_kind === 'firm') data.scope_id = null;
  else if (!data.scope_id) throw badRequest('Choose what the alert covers', [{ path: 'scope_id', message: 'Required' }]);
  data.condition = normalizeCondition(data.kind, data.condition);
  data.notify_email = data.notify_email || null;
  // A user limited to some clients cannot set up monitoring over accounts they may not see.
  if (await isScoped(db, user)) {
    const all = await resolveAccounts(db, null, data.scope_kind, data.scope_id);
    const mine = await resolveAccounts(db, user, data.scope_kind, data.scope_id);
    if (mine.length !== all.length) throw forbidden('This coverage includes accounts you do not have access to');
  }
  return data;
}

const RULE_SELECT = `
  select r.*, u.name as created_by_name,
    (select count(*)::int from alert_event e where e.alert_rule_id = r.id and e.status = 'open') as open_events
  from alert_rule r left join app_user u on u.id = r.created_by`;

async function getRule(db, id) {
  const row = await one(db, `${RULE_SELECT} where r.id = $1`, [id]);
  if (!row) throw notFound('Alert rule');
  row.scope_label = await scopeLabel(db, row.scope_kind, row.scope_id);
  return row;
}

/**
 * SQL condition limiting alert events (alias e, rule alias r) to what the user may see, or null for everyone.
 * A scoped user sees events on their accounts, market events, and coverage-level events of rules they created.
 */
async function eventVisibility(db, user, params) {
  if (!(await isScoped(db, user))) return null;
  params.push(await resolveAccounts(db, user, 'firm'));
  const accounts = `$${params.length}`;
  params.push(user.id);
  return `(e.account_id = any(${accounts}) or (e.account_id is null and (r.kind = 'market' or r.created_by = $${params.length})))`;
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

function dateFilters(query) {
  for (const k of ['from', 'to']) {
    if (query[k] && !isDate(query[k])) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
  }
  if (query.status && !String(query.status).split(',').every((s) => ['open', 'acknowledged', 'closed'].includes(s))) {
    throw badRequest('status must be open, acknowledged or closed', [{ path: 'status', message: 'Unknown status' }]);
  }
  return query;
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
  async run(db, { accountIds, params }) {
    const { rows } = await listAlertEvents(db, { from: params.from, to: params.to, status: params.status || null, accountIds }, { pageSize: 5000 });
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
    if (req.query.q) add('r.name ilike ?', `%${req.query.q}%`);
    if (req.query.kind) add('r.kind = ?', req.query.kind);
    if (req.query.active !== undefined && req.query.active !== '') add('r.active = ?', ['true', '1'].includes(String(req.query.active)));
    const rows = await many(req.db, `${RULE_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''} order by r.name, r.id`, params);
    for (const r of rows) r.scope_label = await scopeLabel(req.db, r.scope_kind, r.scope_id);
    if (req.query.lookup) return res.json(rows.map((r) => ({ id: r.id, label: r.name })));
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));

  router.get('/alert-rules/condition-types', (req, res) => {
    res.json(Object.entries(CONDITION_TYPES).map(([type, def]) => ({
      type, kind: def.kind, fields: Object.entries(def.fields).map(([name, f]) => ({ name, required: f.required, default: f.fallback ?? null })),
    })));
  });

  // Try a rule that has not been saved yet: same body as a create.
  router.post('/alert-rules/test', canWrite, asyncHandler(async (req, res) => {
    const date = req.body?.date;
    if (date && !isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
    const { date: _ignored, ...body } = req.body || {};
    const data = await cleanRule(req.db, req.user, { name: 'Untitled', ...body });
    const on = date || (await one(req.db, 'select processing_date from firm where processing_date is not null order by id limit 1'))?.processing_date || today();
    const would_fire = await evaluateRule(req.db, data, on, { user: req.user });
    res.json({ date: on, count: would_fire.length, would_fire });
  }));

  router.get('/alert-rules/:id', asyncHandler(async (req, res) => res.json(await getRule(req.db, idOf(req)))));

  router.post('/alert-rules', canWrite, asyncHandler(async (req, res) => {
    const data = await cleanRule(req.db, req.user, req.body);
    const row = await withTx(async (tx) => {
      const created = await insert(tx, 'alert_rule', { ...data, condition: JSON.stringify(data.condition), created_by: req.user.id, updated_by: req.user.id });
      await audit(tx, req.user, 'alert_rule', created.id, 'create', null, data);
      return created;
    });
    res.status(201).json(await getRule(req.db, row.id));
  }));

  router.put('/alert-rules/:id', canWrite, asyncHandler(async (req, res) => {
    const id = idOf(req);
    const existing = await getRule(req.db, id);
    const data = await cleanRule(req.db, req.user, { ...existing, ...req.body });
    await withTx(async (tx) => {
      await update(tx, 'alert_rule', id, { ...data, condition: JSON.stringify(data.condition), updated_by: req.user.id });
      await audit(tx, req.user, 'alert_rule', id, 'update', { name: existing.name, condition: existing.condition, active: existing.active }, data);
    });
    res.json(await getRule(req.db, id));
  }));

  router.delete('/alert-rules/:id', canWrite, asyncHandler(async (req, res) => {
    const id = idOf(req);
    const existing = await getRule(req.db, id);
    await withTx(async (tx) => {
      await tx.query('delete from alert_rule where id = $1', [id]);
      await audit(tx, req.user, 'alert_rule', id, 'delete', { name: existing.name, condition: existing.condition }, null);
    });
    res.status(204).end();
  }));

  // What would this rule raise right now? Nothing is stored.
  router.post('/alert-rules/:id/test', asyncHandler(async (req, res) => {
    const found = await getRule(req.db, idOf(req));
    const date = req.body?.date;
    if (date && !isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
    const on = date || (await one(req.db, 'select processing_date from firm where processing_date is not null order by id limit 1'))?.processing_date || today();
    const would_fire = await evaluateRule(req.db, found, on, { user: req.user });
    res.json({ rule_id: found.id, date: on, count: would_fire.length, would_fire });
  }));

  // ---- evaluation ----
  router.post('/alerts/evaluate', requireRole('operations', 'compliance', 'fund_manager'), asyncHandler(async (req, res) => {
    const body = validate(z.object({
      date: z.string().refine(isDate, 'Not a date').nullish(),
      rule_ids: z.array(z.number().int().positive()).nullish(),
      force: z.boolean().default(false),
    }), req.body || {});
    res.json(await evaluateAlerts(req.db, body.date || null, req.user, { ruleIds: body.rule_ids?.length ? body.rule_ids : null, force: body.force }));
  }));

  // ---- events ----
  router.get('/alerts/summary', asyncHandler(async (req, res) => {
    const params = [];
    const visibility = await eventVisibility(req.db, req.user, params);
    const rows = await many(req.db, `
      select r.kind, e.status, count(*)::int as n from alert_event e join alert_rule r on r.id = e.alert_rule_id
      where e.status <> 'closed'${visibility ? ` and ${visibility}` : ''} group by r.kind, e.status`, params);
    const by_kind = { portfolio: 0, market: 0, account: 0 };
    let acknowledged = 0;
    for (const r of rows) {
      if (r.status === 'open') by_kind[r.kind] += r.n; else acknowledged += r.n;
    }
    res.json({ open: by_kind.portfolio + by_kind.market + by_kind.account, by_kind, acknowledged });
  }));

  router.get('/alerts', asyncHandler(async (req, res) => {
    const params = [];
    const visibility = await eventVisibility(req.db, req.user, params);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 100));
    res.json(await listAlertEvents(req.db, dateFilters(req.query), { page, pageSize, visibility, params }));
  }));

  router.post('/alerts/acknowledge', canWrite, asyncHandler(async (req, res) => {
    const body = validate(noteSchema.extend({ ids: z.array(z.number().int().positive()).min(1, 'Choose at least one alert') }), req.body);
    const rows = await withTx((tx) => decide(tx, req.user, [...new Set(body.ids)], 'acknowledge', body.note));
    res.json({ rows, acknowledged: rows.length });
  }));

  for (const action of ['acknowledge', 'close']) {
    router.post(`/alerts/:id/${action}`, canWrite, asyncHandler(async (req, res) => {
      const body = validate(noteSchema, req.body || {});
      const [row] = await withTx((tx) => decide(tx, req.user, [idOf(req)], action, body.note));
      res.json(row);
    }));
  }
}

export default { name: 'alerts', register };
