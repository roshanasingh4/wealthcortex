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
import { isDate, today } from '../../lib/dates.js';
import { canSeeEvent } from '../alerts/visibility.js';
import { RECURRENCES, nextDueDate } from './recurrence.js';

export const ENTITY_KINDS = ['account', 'owner', 'family_group', 'security', 'none'];
export const PRIORITIES = ['low', 'normal', 'high'];
/** What a task can be about, beside the client record it belongs to: a reconciliation break or an alert. */
export const LINK_KINDS = ['recon_break', 'alert_event'];
export const MAX_BULK_TASKS = 500;
export { RECURRENCES, nextDueDate } from './recurrence.js';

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
  priority: z.enum(PRIORITIES).default('normal'),
  recurrence: z.enum(RECURRENCES).default('none'),
  link_kind: z.enum(LINK_KINDS).nullish().or(z.literal('')),
  link_id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish().or(z.literal('')),
});

/** The fields of a stored row that a request may change (what an update starts from). */
const pick = (row, keys) => Object.fromEntries(keys.filter((k) => Object.prototype.hasOwnProperty.call(row, k)).map((k) => [k, row[k]]));
const NOTE_FIELDS = ['entity_kind', 'entity_id', 'body', 'pinned'];
const TASK_FIELDS = ['entity_kind', 'entity_id', 'title', 'detail', 'due_date', 'assigned_to', 'status', 'priority', 'recurrence', 'link_kind', 'link_id'];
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

const HISTORY_FIELDS = ['title', 'detail', 'due_date', 'assigned_to', 'status', 'priority', 'recurrence'];
const NOTE_SELECT = `select t.*, u.name as created_by_name, ${ENTITY_LABEL} as entity_label from note t left join app_user u on u.id = t.created_by`;
// A linked break is named by its account and security, a linked alert by its rule. `link_run_id` is the run the
// break is in now (its chain moves from run to run), so the screen can open it.
const LINK_BREAK = "from recon_break k where coalesce(k.lineage_id, k.id) = t.link_id order by k.id desc limit 1";
const TASK_SELECT = `select t.*, u.name as assigned_to_name, c.name as created_by_name, ${ENTITY_LABEL} as entity_label,
    (t.status = 'open' and t.due_date < current_date) as overdue,
    case t.link_kind
      when 'recon_break' then (select concat_ws(' ', 'Break on', (select code from account where id = k.account_id), (select code from security where id = k.security_id)) ${LINK_BREAK})
      when 'alert_event' then (select 'Alert: ' || r.name from alert_event e join alert_rule r on r.id = e.alert_rule_id where e.id = t.link_id) end as link_label,
    case when t.link_kind = 'recon_break' then (select k.recon_run_id ${LINK_BREAK}) end as link_run_id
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
    if (req.query.priority) {
      if (!PRIORITIES.includes(req.query.priority)) throw badRequest('priority must be low, normal or high', [{ path: 'priority', message: 'Unknown priority' }]);
      add('t.priority = ?', req.query.priority);
    }
    if (['1', 'true'].includes(String(req.query.overdue))) where.push("(t.status = 'open' and t.due_date < current_date)");
    if (req.query.link_kind) {
      if (!LINK_KINDS.includes(req.query.link_kind)) throw badRequest('Unknown link_kind', [{ path: 'link_kind', message: `One of ${LINK_KINDS.join(', ')}` }]);
      add('t.link_kind = ?', req.query.link_kind);
      if (req.query.link_id) add('t.link_id = ?', /^\d{1,15}$/.test(String(req.query.link_id)) ? Number(req.query.link_id) : 0);
    }
    limitToVisible(await visibleClients(req.db, req.user), where, params, 'task');
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const p = paging(req.query);
    const total = (await one(req.db, `select count(*)::int as n from task t ${w}`, params)).n;
    const rows = await many(req.db, `${TASK_SELECT} ${w} order by (t.status = 'done'), t.due_date nulls last, (case t.priority when 'high' then 0 when 'normal' then 1 else 2 end), t.id ${p.sql}`, params);
    res.json({ rows, total, page: p.page, pageSize: p.pageSize });
  }));

  router.get('/tasks/:id', asyncHandler(async (req, res) => {
    await visibleRow(req.db, req.user, 'task', idOf(req));
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [idOf(req)]));
  }));

  /**
   * Check what a task is about. The break or alert must be one the user may see and must belong to one account;
   * the task then belongs to that account (its entity), so it is visible exactly to the people who may see the
   * break or alert itself. Returns { link_kind, link_id, account_id }; a break is stored by its chain, so the
   * task follows it from run to run. An unchanged link of an existing task is kept without looking it up again.
   */
  const cleanLink = async (db, user, data, existing) => {
    if (!data.link_kind && !data.link_id) return { link_kind: null, link_id: null, account_id: null };
    if (!data.link_kind || !data.link_id) throw badRequest('Say what the task is about', [{ path: data.link_kind ? 'link_id' : 'link_kind', message: 'Required' }]);
    if (existing && existing.link_kind === data.link_kind && Number(existing.link_id) === Number(data.link_id)) {
      return { link_kind: existing.link_kind, link_id: existing.link_id, account_id: existing.entity_kind === 'account' ? existing.entity_id : null };
    }
    const vis = await visibility(db, user);
    let accountId = null;
    let linkId = data.link_id;
    if (data.link_kind === 'recon_break') {
      const k = await one(db, 'select id, lineage_id, account_id from recon_break where id = $1 or lineage_id = $1 order by id desc limit 1', [data.link_id]);
      if (!k || (vis.restricted && (k.account_id === null || !vis.accountSet.has(Number(k.account_id))))) throw notFound('Reconciliation break');
      accountId = k.account_id;
      linkId = k.lineage_id ?? k.id;
    } else {
      const e = await one(db, 'select e.id, e.account_id, r.kind, r.scope_kind, r.scope_id from alert_event e join alert_rule r on r.id = e.alert_rule_id where e.id = $1', [data.link_id]);
      if (!e || !(await canSeeEvent(db, user, e, e))) throw notFound('Alert');
      accountId = e.account_id;
    }
    if (accountId === null) throw badRequest('Only a break or an alert about one account can have a task', [{ path: 'link_id', message: 'Not about one account' }]);
    return { link_kind: data.link_kind, link_id: Number(linkId), account_id: Number(accountId) };
  };

  const taskColumns = async (db, user, data, existing = null) => {
    if (data.assigned_to && !(await one(db, 'select id from app_user where id = $1 and active', [data.assigned_to]))) {
      throw badRequest('That person cannot be given tasks', [{ path: 'assigned_to', message: 'Not an active user' }]);
    }
    const { account_id: linkedAccount, ...link } = await cleanLink(db, user, data, existing);
    // A task about a break or an alert belongs to that account and to no other record.
    const entity = linkedAccount ? { entity_kind: 'account', entity_id: linkedAccount } : await cleanEntity(db, user, data);
    return {
      ...entity, ...link,
      title: data.title, detail: data.detail || null, due_date: data.due_date || null, assigned_to: data.assigned_to ?? user.id,
      priority: data.priority, recurrence: data.recurrence,
    };
  };

  /**
   * A repeating task that has just been completed is followed by an open copy due on its next date (see
   * nextDueDate), once: reopening it and completing it again adds nothing. Returns the new task or null.
   */
  const spawnNext = async (db, user, task) => {
    if (!task.recurrence || task.recurrence === 'none') return null;
    if (await one(db, 'select id from task where recurs_from_id = $1', [task.id])) return null;
    const due = nextDueDate(task.due_date, task.recurrence, today());
    if (!due) return null;
    const next = await insert(db, 'task', {
      ...pick(task, ['entity_kind', 'entity_id', 'title', 'detail', 'assigned_to', 'priority', 'recurrence', 'link_kind', 'link_id']),
      due_date: due, recurs_from_id: task.id, created_by: task.created_by, updated_by: user.id,
    });
    await audit(db, user, 'task', next.id, 'create', null, { ...next, repeats_task: task.id });
    return next;
  };

  /** Complete one visible task inside a transaction (nothing happens when it is already done). */
  const completeTask = async (tx, user, id) => {
    const existing = await visibleRow(tx, user, 'task', id, { lock: true });
    if (existing.status !== 'done') {
      await update(tx, 'task', existing.id, { ...statusColumns('done', user), updated_by: user.id });
      await audit(tx, user, 'task', existing.id, 'complete', { status: existing.status }, { status: 'done' });
      await spawnNext(tx, user, existing);
    }
    return existing.id;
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
      const cols = await taskColumns(tx, req.user, data, existing);
      const status = data.status && data.status !== existing.status ? statusColumns(data.status, req.user) : {};
      const updated = await update(tx, 'task', existing.id, { ...cols, ...status, updated_by: req.user.id });
      await audit(tx, req.user, 'task', existing.id, 'update', existing, updated);
      if (status.status === 'done') await spawnNext(tx, req.user, updated);
      return existing.id;
    });
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [id]));
  }));

  // Several tasks at once: { ids }. All or nothing: one task the user may not see and none is completed.
  router.post('/tasks/complete', canWrite, asyncHandler(async (req, res) => {
    const body = validate(z.object({
      ids: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1, 'Choose at least one task').max(MAX_BULK_TASKS, `Complete at most ${MAX_BULK_TASKS} tasks at a time`),
    }), bodyOf(req));
    const ids = [...new Set(body.ids)].sort((x, y) => x - y);
    await withTx(async (tx) => {
      for (const id of ids) await completeTask(tx, req.user, id);
    });
    const rows = await many(req.db, `${TASK_SELECT} where t.id = any($1::bigint[]) order by t.id`, [ids]);
    res.json({ rows, completed: rows.length });
  }));

  router.post('/tasks/:id/complete', canWrite, asyncHandler(async (req, res) => {
    const id = await withTx((tx) => completeTask(tx, req.user, idOf(req)));
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [id]));
  }));

  router.post('/tasks/:id/reopen', canWrite, asyncHandler(async (req, res) => {
    const id = await withTx(async (tx) => {
      const existing = await visibleRow(tx, req.user, 'task', idOf(req), { lock: true });
      if (existing.status !== 'open') {
        await update(tx, 'task', existing.id, { ...statusColumns('open', req.user), updated_by: req.user.id });
        await audit(tx, req.user, 'task', existing.id, 'reopen', { status: existing.status }, { status: 'open' });
      }
      return existing.id;
    });
    res.json(await one(req.db, `${TASK_SELECT} where t.id = $1`, [id]));
  }));

  // What happened to a task: who created it, changed it, gave it to somebody else, completed or reopened it.
  router.get('/tasks/:id/history', asyncHandler(async (req, res) => {
    const task = await visibleRow(req.db, req.user, 'task', idOf(req));
    const rows = await many(req.db, `
      select l.id, l.at, l.action, l.before, l.after, u.name as user_name from audit_log l left join app_user u on u.id = l.user_id
      where l.entity = 'task' and l.entity_id = $1 order by l.id limit 500`, [task.id]);
    const people = [...new Set(rows.flatMap((r) => [r.before?.assigned_to, r.after?.assigned_to]).filter((v) => v !== null && v !== undefined).map(Number))];
    const names = new Map((people.length ? await many(req.db, 'select id, name from app_user where id = any($1::bigint[])', [people]) : []).map((u) => [Number(u.id), u.name]));
    const shown = (field, v) => (v === null || v === undefined || v === '' ? null : field === 'assigned_to' ? names.get(Number(v)) ?? null : String(v));
    res.json(rows.map((r) => ({
      id: r.id, at: r.at, action: r.action, user_name: r.user_name,
      // The text of the detail is not repeated here: only that it changed.
      changes: r.action === 'create' ? [] : HISTORY_FIELDS.filter((f) => (r.before?.[f] ?? null) !== (r.after?.[f] ?? null) && (r.before && f in r.before || r.after && f in r.after))
        .map((f) => (f === 'detail' ? { field: f } : { field: f, from: shown(f, r.before?.[f]), to: shown(f, r.after?.[f]) })),
    })));
  }));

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
