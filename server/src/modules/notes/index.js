// Notes and tasks: free-text notes pinned to a client record or a security, and a personal to-do list.

import { z } from 'zod';
import { requireRole } from '../../auth.js';
import { insert, many, one, update } from '../../db.js';
import { asyncHandler, badRequest, notFound, validate } from '../../http.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { isDate } from '../../lib/dates.js';

export const ENTITY_KINDS = ['account', 'owner', 'family_group', 'security', 'none'];

// Everyone but a read-only viewer may write notes and tasks.
const canWrite = requireRole('operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance');
const idOf = (req) => Number(req.params.id) || 0;
const dateField = z.string().refine(isDate, 'Not a date (YYYY-MM-DD)');

const entityFields = {
  entity_kind: z.enum(ENTITY_KINDS).default('none'),
  entity_id: z.coerce.number().int().positive().nullish(),
};
const noteSchema = z.object({ ...entityFields, body: z.string().trim().min(1, 'Write something first').max(10000), pinned: z.boolean().default(false) });
const taskSchema = z.object({
  ...entityFields,
  title: z.string().trim().min(1, 'Required').max(300),
  detail: z.string().trim().max(10000).nullish(),
  due_date: dateField.nullish().or(z.literal('')),
  assigned_to: z.coerce.number().int().positive().nullish(),
  status: z.enum(['open', 'done']).optional(),
});

const ENTITY_SQL = {
  account: "select code || ' - ' || name as label from account where id = $1",
  owner: 'select name as label from owner where id = $1',
  family_group: 'select name as label from family_group where id = $1',
  security: 'select name as label from security where id = $1',
};

/** SQL expression for the label of the record a note or task (alias t) is linked to. */
const ENTITY_LABEL = `case t.entity_kind
  when 'account' then (select code || ' - ' || name from account where id = t.entity_id)
  when 'owner' then (select name from owner where id = t.entity_id)
  when 'family_group' then (select name from family_group where id = t.entity_id)
  when 'security' then (select name from security where id = t.entity_id) end`;

/**
 * What a user limited by user_scope may see: { account: [...ids], owner: [...], family_group: [...] }.
 * Null for a user without limits. Securities and unlinked rows are visible to everyone.
 */
export async function visibleClients(db, user) {
  const scoped = (await one(db, 'select count(*)::int as n from user_scope where user_id = $1', [user.id])).n > 0;
  if (!scoped) return null;
  const ids = await resolveAccounts(db, user, 'firm');
  const rows = await many(db, 'select a.id, a.owner_id, o.family_group_id from account a join owner o on o.id = a.owner_id where a.id = any($1)', [ids]);
  return { account: rows.map((r) => r.id), owner: [...new Set(rows.map((r) => r.owner_id))], family_group: [...new Set(rows.map((r) => r.family_group_id))] };
}

/** Adds the visibility condition for alias t to a where list. */
function limitToVisible(visible, where, params) {
  if (!visible) return;
  params.push(visible.account, visible.owner, visible.family_group);
  const n = params.length;
  where.push(`(t.entity_kind in ('none', 'security') or (t.entity_kind = 'account' and t.entity_id = any($${n - 2}))
    or (t.entity_kind = 'owner' and t.entity_id = any($${n - 1})) or (t.entity_kind = 'family_group' and t.entity_id = any($${n})))`);
}

/** Check the link of a note or task: the record exists and the user may see it. Returns { entity_kind, entity_id }. */
async function cleanEntity(db, user, data) {
  if (data.entity_kind === 'none') return { entity_kind: 'none', entity_id: null };
  if (!data.entity_id) throw badRequest('Choose the record this belongs to', [{ path: 'entity_id', message: 'Required' }]);
  if (!(await one(db, ENTITY_SQL[data.entity_kind], [data.entity_id]))) throw badRequest('The linked record does not exist', [{ path: 'entity_id', message: 'Not found' }]);
  const visible = await visibleClients(db, user);
  if (visible && visible[data.entity_kind] && !visible[data.entity_kind].includes(data.entity_id)) throw notFound('Linked record');
  return { entity_kind: data.entity_kind, entity_id: data.entity_id };
}

function entityFilter(query, where, params) {
  if (query.entity_kind) {
    if (!ENTITY_KINDS.includes(query.entity_kind)) throw badRequest('Unknown entity_kind', [{ path: 'entity_kind', message: `One of ${ENTITY_KINDS.join(', ')}` }]);
    params.push(query.entity_kind);
    where.push(`t.entity_kind = $${params.length}`);
  }
  if (query.entity_id) {
    params.push(Number(query.entity_id) || 0);
    where.push(`t.entity_id = $${params.length}`);
  }
}

const paging = (query) => {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(query.pageSize) || 100));
  return { page, pageSize, sql: `limit ${pageSize} offset ${(page - 1) * pageSize}` };
};

/** Load one row the user may see, or throw 404. */
async function visibleRow(db, user, table, id) {
  const where = ['t.id = $1'];
  const params = [id];
  limitToVisible(await visibleClients(db, user), where, params);
  const row = await one(db, `select t.* from ${table} t where ${where.join(' and ')}`, params);
  if (!row) throw notFound(table === 'note' ? 'Note' : 'Task');
  return row;
}

const NOTE_SELECT = `select t.*, u.name as created_by_name, ${ENTITY_LABEL} as entity_label from note t left join app_user u on u.id = t.created_by`;
const TASK_SELECT = `select t.*, u.name as assigned_to_name, c.name as created_by_name, ${ENTITY_LABEL} as entity_label,
    (t.status = 'open' and t.due_date < current_date) as overdue
  from task t left join app_user u on u.id = t.assigned_to left join app_user c on c.id = t.created_by`;

function register(router) {
  // ---- notes ----
  router.get('/notes', asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    entityFilter(req.query, where, params);
    if (req.query.q) { params.push(`%${req.query.q}%`); where.push(`t.body ilike $${params.length}`); }
    if (req.query.pinned !== undefined && req.query.pinned !== '') { params.push(['true', '1'].includes(String(req.query.pinned))); where.push(`t.pinned = $${params.length}`); }
    limitToVisible(await visibleClients(req.db, req.user), where, params);
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const p = paging(req.query);
    const total = (await one(req.db, `select count(*)::int as n from note t ${w}`, params)).n;
    const rows = await many(req.db, `${NOTE_SELECT} ${w} order by t.pinned desc, t.created_at desc, t.id desc ${p.sql}`, params);
    res.json({ rows, total, page: p.page, pageSize: p.pageSize });
  }));

  router.get('/notes/:id', asyncHandler(async (req, res) => {
    await visibleRow(req.db, req.user, 'note', idOf(req));
    res.json(await one(req.db, `${NOTE_SELECT} where t.id = $1`, [idOf(req)]));
  }));

  router.post('/notes', canWrite, asyncHandler(async (req, res) => {
    const data = validate(noteSchema, req.body);
    const link = await cleanEntity(req.db, req.user, data);
    const row = await insert(req.db, 'note', { ...link, body: data.body, pinned: data.pinned, created_by: req.user.id, updated_by: req.user.id });
    res.status(201).json(await one(req.db, `${NOTE_SELECT} where t.id = $1`, [row.id]));
  }));

  router.put('/notes/:id', canWrite, asyncHandler(async (req, res) => {
    const existing = await visibleRow(req.db, req.user, 'note', idOf(req));
    const data = validate(noteSchema, { ...existing, ...req.body });
    const link = await cleanEntity(req.db, req.user, data);
    await update(req.db, 'note', existing.id, { ...link, body: data.body, pinned: data.pinned, updated_by: req.user.id });
    res.json(await one(req.db, `${NOTE_SELECT} where t.id = $1`, [existing.id]));
  }));

  router.delete('/notes/:id', canWrite, asyncHandler(async (req, res) => {
    const existing = await visibleRow(req.db, req.user, 'note', idOf(req));
    await req.db.query('delete from note where id = $1', [existing.id]);
    res.status(204).end();
  }));

  // ---- tasks ----
  // People a task can be given to. (The user list under Administration is for administrators only.)
  router.get('/tasks/assignees', asyncHandler(async (req, res) => {
    const q = req.query.q ? `%${req.query.q}%` : null;
    res.json(await many(req.db, 'select id, name as label from app_user where active and ($1::text is null or name ilike $1 or login ilike $1) order by name limit 50', [q]));
  }));

  router.get('/tasks', asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    entityFilter(req.query, where, params);
    for (const k of ['due_before', 'due_after']) {
      if (req.query[k] && !isDate(req.query[k])) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
    }
    if (['1', 'true'].includes(String(req.query.mine))) add('t.assigned_to = ?', req.user.id);
    else if (req.query.assigned_to) add('t.assigned_to = ?', Number(req.query.assigned_to) || 0);
    if (req.query.status) {
      if (!['open', 'done'].includes(req.query.status)) throw badRequest('status must be open or done', [{ path: 'status', message: 'Unknown status' }]);
      add('t.status = ?', req.query.status);
    }
    // due_before is inclusive: "due on or before this date". Tasks without a due date never match a due filter.
    if (req.query.due_before) add('t.due_date <= ?', req.query.due_before);
    if (req.query.due_after) add('t.due_date >= ?', req.query.due_after);
    if (req.query.q) add('t.title ilike ?', `%${req.query.q}%`);
    limitToVisible(await visibleClients(req.db, req.user), where, params);
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const p = paging(req.query);
    const total = (await one(req.db, `select count(*)::int as n from task t ${w}`, params)).n;
    const rows = await many(req.db, `${TASK_SELECT} ${w} order by (t.status = 'done'), t.due_date nulls last, t.id ${p.sql}`, params);
    res.json({ rows, total, page: p.page, pageSize: p.pageSize });
  }));

  router.get('/tasks/:id', asyncHandler(async (req, res) => {
    await visibleRow(req.db, req.user, 'task', idOf(req));
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [idOf(req)]));
  }));

  const taskColumns = async (req, data) => {
    if (data.assigned_to && !(await one(req.db, 'select id from app_user where id = $1 and active', [data.assigned_to]))) {
      throw badRequest('That person cannot be given tasks', [{ path: 'assigned_to', message: 'Not an active user' }]);
    }
    return {
      ...(await cleanEntity(req.db, req.user, data)),
      title: data.title, detail: data.detail || null, due_date: data.due_date || null, assigned_to: data.assigned_to ?? req.user.id,
    };
  };

  const statusColumns = (status, user) => (status === 'done'
    ? { status: 'done', completed_at: new Date(), completed_by: user.id }
    : { status: 'open', completed_at: null, completed_by: null });

  router.post('/tasks', canWrite, asyncHandler(async (req, res) => {
    const data = validate(taskSchema, req.body);
    const cols = await taskColumns(req, data);
    const row = await insert(req.db, 'task', { ...cols, ...(data.status === 'done' ? statusColumns('done', req.user) : {}), created_by: req.user.id, updated_by: req.user.id });
    res.status(201).json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [row.id]));
  }));

  router.put('/tasks/:id', canWrite, asyncHandler(async (req, res) => {
    const existing = await visibleRow(req.db, req.user, 'task', idOf(req));
    const data = validate(taskSchema, { ...existing, ...req.body });
    const cols = await taskColumns(req, data);
    const status = data.status && data.status !== existing.status ? statusColumns(data.status, req.user) : {};
    await update(req.db, 'task', existing.id, { ...cols, ...status, updated_by: req.user.id });
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [existing.id]));
  }));

  for (const [action, status] of [['complete', 'done'], ['reopen', 'open']]) {
    router.post(`/tasks/:id/${action}`, canWrite, asyncHandler(async (req, res) => {
      const existing = await visibleRow(req.db, req.user, 'task', idOf(req));
      if (existing.status !== status) await update(req.db, 'task', existing.id, { ...statusColumns(status, req.user), updated_by: req.user.id });
      res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [existing.id]));
    }));
  }

  router.delete('/tasks/:id', canWrite, asyncHandler(async (req, res) => {
    const existing = await visibleRow(req.db, req.user, 'task', idOf(req));
    await req.db.query('delete from task where id = $1', [existing.id]);
    res.status(204).end();
  }));
}

export default { name: 'notes', register };
