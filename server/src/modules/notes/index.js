// Notes and tasks: free-text notes pinned to a client record or a security, and a personal to-do list.
//
// Who may do what:
// - Reading follows the user's coverage (lib/access.js): a note or task linked to an account, owner or family group
//   is visible only to users who may see that client. Notes on securities and unlinked notes are firm-level.
//   An unlinked task is a personal to-do: a user limited to some clients sees it only when they created it or it is
//   assigned to them.
// - Writing needs any role except `viewer`. A note can be changed or deleted only by its author or an administrator;
//   a task can be deleted only by its creator, its assignee or an administrator.
// - Every create, update, complete, reopen and delete writes an audit row in the same transaction.

import { z } from 'zod';
import { hasRole, requireRole } from '../../auth.js';
import { insert, many, one, update, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound, validate } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';

export const ENTITY_KINDS = ['account', 'owner', 'family_group', 'security', 'none'];

// Everyone but a read-only viewer may write notes and tasks.
const canWrite = requireRole('operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance');
const idOf = (req) => (/^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : 0);
const dateField = z.string().refine(isDate, 'Not a date (YYYY-MM-DD)');

const entityFields = {
  entity_kind: z.enum(ENTITY_KINDS).default('none'),
  entity_id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish(),
};
// Only these fields are read from a body; anything else in it is dropped. Ids, authors and timestamps are never taken from a request.
const noteSchema = z.object({ ...entityFields, body: z.string().trim().min(1, 'Write something first').max(10000), pinned: z.boolean().default(false) });
const taskSchema = z.object({
  ...entityFields,
  title: z.string().trim().min(1, 'Required').max(300),
  detail: z.string().trim().max(10000).nullish(),
  due_date: dateField.nullish().or(z.literal('')),
  assigned_to: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish(),
  status: z.enum(['open', 'done']).optional(),
});

/** The fields of a stored row that a request may change (what an update starts from). */
const pick = (row, keys) => Object.fromEntries(keys.filter((k) => Object.prototype.hasOwnProperty.call(row, k)).map((k) => [k, row[k]]));
const NOTE_FIELDS = ['entity_kind', 'entity_id', 'body', 'pinned'];
const TASK_FIELDS = ['entity_kind', 'entity_id', 'title', 'detail', 'due_date', 'assigned_to', 'status'];
/** A request body as a plain object (a list or a bare value counts as empty). */
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

const ENTITY_SQL = {
  account: 'select 1 from account where id = $1',
  owner: 'select 1 from owner where id = $1',
  family_group: 'select 1 from family_group where id = $1',
  security: 'select 1 from security where id = $1',
};
const CLIENT_KEYS = { account: 'accountIds', owner: 'ownerIds', family_group: 'familyGroupIds' };

/** SQL expression for the label of the record a note or task (alias t) is linked to. */
const ENTITY_LABEL = `case t.entity_kind
  when 'account' then (select code || ' - ' || name from account where id = t.entity_id)
  when 'owner' then (select name from owner where id = t.entity_id)
  when 'family_group' then (select name from family_group where id = t.entity_id)
  when 'security' then (select name from security where id = t.entity_id) end`;

/**
 * What a user limited by user_scope may see: { account: [...ids], owner: [...], family_group: [...] }.
 * Null for a user without limits. Securities and unlinked notes are visible to everyone.
 */
export async function visibleClients(db, user) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return null;
  return { account: vis.accountIds, owner: vis.ownerIds, family_group: vis.familyGroupIds, userId: user.id };
}

/** Adds the visibility condition for alias t to a where list. */
function limitToVisible(visible, where, params, table) {
  if (!visible) return;
  params.push(visible.account, visible.owner, visible.family_group);
  const n = params.length;
  // An unlinked task is somebody's to-do, not firm-level reference: only its creator and assignee see it.
  let unlinked = "t.entity_kind = 'none'";
  if (table === 'task') {
    params.push(visible.userId);
    unlinked = `(t.entity_kind = 'none' and (t.created_by = $${params.length} or t.assigned_to = $${params.length}))`;
  }
  where.push(`(t.entity_kind = 'security' or ${unlinked} or (t.entity_kind = 'account' and t.entity_id = any($${n - 2}::bigint[]))
    or (t.entity_kind = 'owner' and t.entity_id = any($${n - 1}::bigint[])) or (t.entity_kind = 'family_group' and t.entity_id = any($${n}::bigint[])))`);
}

/**
 * Check the link of a note or task: the record exists and the user may see it. Returns { entity_kind, entity_id }.
 * A client record outside the user's coverage gives the same answer as one that does not exist.
 */
async function cleanEntity(db, user, data) {
  if (data.entity_kind === 'none') return { entity_kind: 'none', entity_id: null };
  if (!data.entity_id) throw badRequest('Choose the record this belongs to', [{ path: 'entity_id', message: 'Required' }]);
  if (!Object.prototype.hasOwnProperty.call(ENTITY_SQL, data.entity_kind)) throw badRequest('Unknown entity_kind', [{ path: 'entity_kind', message: 'Unknown' }]);
  // Coverage first: for a user limited to some clients, any client id outside them is a 404 whether it exists or not.
  const vis = await visibility(db, user);
  const key = CLIENT_KEYS[data.entity_kind];
  if (vis.restricted && key && !vis[key].includes(data.entity_id)) throw notFound('Linked record');
  if (!(await one(db, ENTITY_SQL[data.entity_kind], [data.entity_id]))) throw badRequest('The linked record does not exist', [{ path: 'entity_id', message: 'Not found' }]);
  return { entity_kind: data.entity_kind, entity_id: data.entity_id };
}

const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const likePattern = (value) => `%${text(value).replace(/[\\%_]/g, '\\$&')}%`;

function entityFilter(query, where, params) {
  if (query.entity_kind) {
    if (!ENTITY_KINDS.includes(query.entity_kind)) throw badRequest('Unknown entity_kind', [{ path: 'entity_kind', message: `One of ${ENTITY_KINDS.join(', ')}` }]);
    params.push(query.entity_kind);
    where.push(`t.entity_kind = $${params.length}`);
  }
  if (query.entity_id) {
    params.push(/^\d{1,15}$/.test(String(query.entity_id)) ? Number(query.entity_id) : 0);
    where.push(`t.entity_id = $${params.length}`);
  }
}

/** Whole numbers within bounds, whatever the query holds (text, a list, Infinity). */
const boundedInt = (value, fallback, min, max) => {
  const n = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const paging = (query) => {
  const page = boundedInt(query.page, 1, 1, 100000);
  const pageSize = boundedInt(query.pageSize, 100, 1, 500);
  return { page, pageSize, sql: `limit ${pageSize} offset ${(page - 1) * pageSize}` };
};

/** Load one row the user may see, or throw 404. `lock` takes the row lock for an update inside a transaction. */
async function visibleRow(db, user, table, id, { lock = false } = {}) {
  if (table !== 'note' && table !== 'task') throw new Error('visibleRow: unknown table');
  const where = ['t.id = $1'];
  const params = [id];
  limitToVisible(await visibleClients(db, user), where, params, table);
  const row = await one(db, `select t.* from ${table} t where ${where.join(' and ')}${lock ? ' for update of t' : ''}`, params);
  if (!row) throw notFound(table === 'note' ? 'Note' : 'Task');
  return row;
}

const isAdmin = (user) => hasRole(user);
/** A note belongs to its author: only they (or an administrator) may change or delete it. */
function assertNoteOwner(user, note) {
  if (!isAdmin(user) && note.created_by !== user.id) throw forbidden('Only the author of a note or an administrator can change or delete it');
}
/** A task can be deleted by the person who created it, the person it is assigned to, or an administrator. */
function assertTaskOwner(user, task) {
  if (!isAdmin(user) && task.created_by !== user.id && task.assigned_to !== user.id) {
    throw forbidden('Only the person who created a task, the person it is assigned to or an administrator can delete it');
  }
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
    if (req.query.q) { params.push(likePattern(req.query.q)); where.push(`t.body ilike $${params.length}`); }
    if (req.query.pinned !== undefined && req.query.pinned !== '') { params.push(['true', '1'].includes(String(req.query.pinned))); where.push(`t.pinned = $${params.length}`); }
    limitToVisible(await visibleClients(req.db, req.user), where, params, 'note');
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
    const data = validate(noteSchema, bodyOf(req));
    const row = await withTx(async (tx) => {
      const link = await cleanEntity(tx, req.user, data);
      const created = await insert(tx, 'note', { ...link, body: data.body, pinned: data.pinned, created_by: req.user.id, updated_by: req.user.id });
      await audit(tx, req.user, 'note', created.id, 'create', null, created);
      return created;
    });
    res.status(201).json(await one(req.db, `${NOTE_SELECT} where t.id = $1`, [row.id]));
  }));

  router.put('/notes/:id', canWrite, asyncHandler(async (req, res) => {
    const id = await withTx(async (tx) => {
      const existing = await visibleRow(tx, req.user, 'note', idOf(req), { lock: true });
      assertNoteOwner(req.user, existing);
      const data = validate(noteSchema, { ...pick(existing, NOTE_FIELDS), ...bodyOf(req) });
      const link = await cleanEntity(tx, req.user, data);
      const updated = await update(tx, 'note', existing.id, { ...link, body: data.body, pinned: data.pinned, updated_by: req.user.id });
      await audit(tx, req.user, 'note', existing.id, 'update', existing, updated);
      return existing.id;
    });
    res.json(await one(req.db, `${NOTE_SELECT} where t.id = $1`, [id]));
  }));

  router.delete('/notes/:id', canWrite, asyncHandler(async (req, res) => {
    await withTx(async (tx) => {
      const existing = await visibleRow(tx, req.user, 'note', idOf(req), { lock: true });
      assertNoteOwner(req.user, existing);
      await tx.query('delete from note where id = $1', [existing.id]);
      await audit(tx, req.user, 'note', existing.id, 'delete', existing, null);
    });
    res.status(204).end();
  }));

  // ---- tasks ----
  // People a task can be given to: id and display name only, matched on the name. Sign-in names never leave the
  // user administration screens. (The user list under Administration is for administrators only.)
  router.get('/tasks/assignees', asyncHandler(async (req, res) => {
    const q = req.query.q ? likePattern(req.query.q) : null;
    res.json(await many(req.db, 'select id, name as label from app_user where active and ($1::text is null or name ilike $1) order by name, id limit 50', [q]));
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
    else if (req.query.assigned_to) add('t.assigned_to = ?', /^\d{1,15}$/.test(String(req.query.assigned_to)) ? Number(req.query.assigned_to) : 0);
    if (req.query.status) {
      if (!['open', 'done'].includes(req.query.status)) throw badRequest('status must be open or done', [{ path: 'status', message: 'Unknown status' }]);
      add('t.status = ?', req.query.status);
    }
    // due_before is inclusive: "due on or before this date". Tasks without a due date never match a due filter.
    if (req.query.due_before) add('t.due_date <= ?', req.query.due_before);
    if (req.query.due_after) add('t.due_date >= ?', req.query.due_after);
    if (req.query.q) add('t.title ilike ?', likePattern(req.query.q));
    limitToVisible(await visibleClients(req.db, req.user), where, params, 'task');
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

  const taskColumns = async (db, user, data) => {
    if (data.assigned_to && !(await one(db, 'select id from app_user where id = $1 and active', [data.assigned_to]))) {
      throw badRequest('That person cannot be given tasks', [{ path: 'assigned_to', message: 'Not an active user' }]);
    }
    return {
      ...(await cleanEntity(db, user, data)),
      title: data.title, detail: data.detail || null, due_date: data.due_date || null, assigned_to: data.assigned_to ?? user.id,
    };
  };

  const statusColumns = (status, user) => (status === 'done'
    ? { status: 'done', completed_at: new Date(), completed_by: user.id }
    : { status: 'open', completed_at: null, completed_by: null });

  router.post('/tasks', canWrite, asyncHandler(async (req, res) => {
    const data = validate(taskSchema, bodyOf(req));
    const row = await withTx(async (tx) => {
      const cols = await taskColumns(tx, req.user, data);
      const created = await insert(tx, 'task', { ...cols, ...(data.status === 'done' ? statusColumns('done', req.user) : {}), created_by: req.user.id, updated_by: req.user.id });
      await audit(tx, req.user, 'task', created.id, 'create', null, created);
      return created;
    });
    res.status(201).json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [row.id]));
  }));

  router.put('/tasks/:id', canWrite, asyncHandler(async (req, res) => {
    const id = await withTx(async (tx) => {
      const existing = await visibleRow(tx, req.user, 'task', idOf(req), { lock: true });
      const data = validate(taskSchema, { ...pick(existing, TASK_FIELDS), ...bodyOf(req) });
      const cols = await taskColumns(tx, req.user, data);
      const status = data.status && data.status !== existing.status ? statusColumns(data.status, req.user) : {};
      const updated = await update(tx, 'task', existing.id, { ...cols, ...status, updated_by: req.user.id });
      await audit(tx, req.user, 'task', existing.id, 'update', existing, updated);
      return existing.id;
    });
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [id]));
  }));

  for (const [action, status] of [['complete', 'done'], ['reopen', 'open']]) {
    router.post(`/tasks/:id/${action}`, canWrite, asyncHandler(async (req, res) => {
      const id = await withTx(async (tx) => {
        const existing = await visibleRow(tx, req.user, 'task', idOf(req), { lock: true });
        if (existing.status !== status) {
          await update(tx, 'task', existing.id, { ...statusColumns(status, req.user), updated_by: req.user.id });
          await audit(tx, req.user, 'task', existing.id, action, { status: existing.status }, { status });
        }
        return existing.id;
      });
      res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [id]));
    }));
  }

  router.delete('/tasks/:id', canWrite, asyncHandler(async (req, res) => {
    await withTx(async (tx) => {
      const existing = await visibleRow(tx, req.user, 'task', idOf(req), { lock: true });
      assertTaskOwner(req.user, existing);
      await tx.query('delete from task where id = $1', [existing.id]);
      await audit(tx, req.user, 'task', existing.id, 'delete', existing, null);
    });
    res.status(204).end();
  }));
}

export default { name: 'notes', register };
