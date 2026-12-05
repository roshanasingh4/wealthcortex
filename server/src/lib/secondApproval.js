// A second approver for actions that one authorised user could otherwise take alone.
//
// One user asks for the action with a reason (a row in `action_request`, status `pending`). A different user with
// the checker or administrator role approves or rejects it. The effect happens on approval, in the same database
// transaction as the approval. The person who asked can withdraw the request while it is pending, and can never
// decide it: that is checked here from the recorded `requested_by` and again by a constraint on the table. The
// `allow_self_approval` parameter does not apply.
//
// A module registers each action once:
//
//   registerActionKind({
//     kind: 'fee_credit_note', label: 'Fee credit note', targetTable: 'invoice',
//     // What the request is about. 404 when it does not exist. `accountIds` is every account the object touches
//     // (per-client isolation); null means it spans the firm and users limited to some clients never see it.
//     // `path` is where the web app shows the object (the inbox links to it).
//     async target(db, targetId) { return { label: 'Invoice INV/1 (AC001)', accountIds: [12], path: '/fees/invoices?invoice=7' }; },
//     // Can it be done as things stand? Throw 400/409/422 if not. Returns the cleaned inputs and a short summary.
//     async check(db, { targetId, payload, reason }, user) { return { payload: { amount: '100.00' }, summary: 'Credit 100.00' }; },
//     // Do it, inside `tx`. `user` is the approver. A 409 or 422 thrown here closes the request as `stale`.
//     async execute(tx, request, user) { return issueCreditNote(tx, request.target_id, { ...request.payload, reason: request.reason }, user); },
//   });
//
// and its route calls `submitAction`:
//
//   const out = await submitAction(req.db, req.user, { kind: 'fee_credit_note', targetId, payload, reason });
//   if (out.pending) return res.status(202).json({ pending_approval: true, action_request: out.request });
//   res.status(201).json(out.result);   // only when an administrator has switched `second_approval_required` off
//
// The routes under /api/action-requests (list, read, approve, reject, withdraw) are added by
// `registerActionRequestRoutes(router)`, called from the admin module next to the approvals inbox.
import { hasRole, requireRole } from '../auth.js';
import { many, one, withTx } from '../db.js';
import { asyncHandler, badRequest, conflict, forbidden, HttpError, notFound } from '../http.js';
import { visibility } from './access.js';
import { audit } from './audit.js';
import { getParam } from './params.js';

export const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn', 'stale'];
const DECIDER_ROLES = ['checker']; // admin always passes (see hasRole)
// Everyone who may ask for at least one of the registered actions; each action's own route names its roles.
const REQUESTER_ROLES = ['operations', 'checker', 'fund_manager'];
const MAX_REASON = 1000;

const kinds = new Map();

/** Register an action that needs a second approver. See the comment at the top of this file. */
export function registerActionKind(def) {
  for (const key of ['kind', 'label', 'targetTable']) if (typeof def?.[key] !== 'string' || !def[key]) throw new Error(`registerActionKind: ${key} is required`);
  for (const key of ['target', 'check', 'execute']) if (typeof def[key] !== 'function') throw new Error(`registerActionKind: ${key}() is required`);
  kinds.set(def.kind, def);
  return def;
}

export const actionKinds = () => [...kinds.values()].map((d) => ({ kind: d.kind, label: d.label, target_table: d.targetTable }));

function kindOf(kind) {
  const def = kinds.get(kind);
  if (!def) throw new Error(`Unknown action kind "${kind}"`);
  return def;
}

/**
 * Whether the firm keeps the second approver on (parameter `second_approval_required`, boolean, default true).
 * Only an administrator can change a parameter, and the change is in the audit log.
 */
export async function secondApprovalRequired(db) {
  return (await getParam(db, 'second_approval_required', true)) !== false;
}

function cleanReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw badRequest('Give the reason for this request', [{ path: 'reason', message: 'Required' }]);
  if (text.length > MAX_REASON) throw badRequest('The reason is too long', [{ path: 'reason', message: `At most ${MAX_REASON} characters` }]);
  return text;
}

/** True when the user may see the object a request is about: every account it touches is inside their coverage. */
async function targetVisible(db, user, accountIds) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return true;
  if (!Array.isArray(accountIds) || !accountIds.length) return false;
  return accountIds.every((id) => vis.accountSet.has(Number(id)));
}

async function requestVisible(db, user, request) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return true;
  const def = kinds.get(request.kind);
  if (!def) return false;
  try {
    return await targetVisible(db, user, (await def.target(db, request.target_id)).accountIds);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return false;
    throw err;
  }
}

const SELECT = `
  select r.*, ru.name as requested_by_name, du.name as decided_by_name
  from action_request r left join app_user ru on ru.id = r.requested_by left join app_user du on du.id = r.decided_by`;

/** A request as the API returns it, with what this user may do with it. */
function shape(row, user) {
  const pending = row.status === 'pending';
  const own = Boolean(user?.id) && Number(row.requested_by) === Number(user.id);
  return {
    id: row.id, kind: row.kind, kind_label: kinds.get(row.kind)?.label ?? row.kind, target_table: row.target_table, target_id: row.target_id,
    target_label: row.target_label, target_path: row.target_path, summary: row.summary, payload: row.payload, reason: row.reason, status: row.status,
    requested_by: row.requested_by, requested_by_name: row.requested_by_name ?? null, requested_at: row.requested_at,
    decided_by: row.decided_by, decided_by_name: row.decided_by_name ?? null, decided_at: row.decided_at, decision_reason: row.decision_reason, result: row.result,
    can_decide: pending && !own && Boolean(user?.roles) && hasRole(user, ...DECIDER_ROLES),
    can_withdraw: pending && own,
  };
}

const load = (db, id) => one(db, `${SELECT} where r.id = $1`, [Number(id) || 0]);

/**
 * Ask for an action. Checks that the object exists and is inside the user's coverage (404), that the action can be
 * done as things stand (the kind's `check`), and that nothing is already waiting for the same object (409).
 * Role checks belong to the calling route. Returns the request.
 */
export async function requestAction(db, user, { kind, targetId, payload = {}, reason }) {
  const def = kindOf(kind);
  const id = Number(targetId) || 0;
  const target = await def.target(db, id);
  if (!(await targetVisible(db, user, target.accountIds))) throw notFound(target.what ?? 'Record');
  const why = cleanReason(reason);
  const checked = await def.check(db, { targetId: id, payload, reason: why }, user);
  const run = async (tx) => {
    const open = await one(tx, `${SELECT} where r.kind = $1 and r.target_table = $2 and r.target_id = $3 and r.status = 'pending'`, [def.kind, def.targetTable, id]);
    if (open) {
      throw conflict(Number(open.requested_by) === Number(user.id)
        ? 'You have already asked for this and it is waiting for approval. Withdraw that request to change it.'
        : `${open.requested_by_name || 'Someone'} has already asked for this and it is waiting for approval.`);
    }
    let row;
    try {
      await tx.query('savepoint action_request_insert');
      row = await one(tx, `
        insert into action_request (kind, target_table, target_id, target_label, target_path, summary, payload, reason, requested_by, created_by, updated_by)
        values ($1, $2, $3, $4, $9, $5, $6, $7, $8, $8, $8) returning *`,
      [def.kind, def.targetTable, id, String(target.label).slice(0, 300), checked?.summary ? String(checked.summary).slice(0, 500) : null, JSON.stringify(checked?.payload ?? {}), why, user.id,
        typeof target.path === 'string' && target.path.startsWith('/') ? target.path.slice(0, 300) : null]);
      await tx.query('release savepoint action_request_insert');
    } catch (err) {
      if (err?.code !== '23505') throw err;
      await tx.query('rollback to savepoint action_request_insert');
      throw conflict('Someone has just asked for this and it is waiting for approval.'); // two requests at the same moment
    }
    await audit(tx, user, 'action_request', row.id, 'request', null, { kind: row.kind, target_table: row.target_table, target_id: row.target_id, summary: row.summary, payload: row.payload, reason: row.reason });
    return shape(await load(tx, row.id), user);
  };
  return typeof db.release === 'function' ? run(db) : withTx(run);
}

/**
 * What a route calls for one of these actions. While the firm keeps the second approver on (the default) this
 * records a request and returns `{ pending: true, request }`. When an administrator has switched it off, the action
 * is checked and done at once by this user: `{ pending: false, result }`.
 */
export async function submitAction(db, user, { kind, targetId, payload = {}, reason }) {
  if (await secondApprovalRequired(db)) return { pending: true, request: await requestAction(db, user, { kind, targetId, payload, reason }) };
  const def = kindOf(kind);
  const id = Number(targetId) || 0;
  const target = await def.target(db, id);
  if (!(await targetVisible(db, user, target.accountIds))) throw notFound(target.what ?? 'Record');
  const why = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON) : '';
  const checked = await def.check(db, { targetId: id, payload, reason: why }, user);
  const result = await withTx((tx) => def.execute(tx, { kind: def.kind, target_table: def.targetTable, target_id: id, payload: checked?.payload ?? {}, reason: why, requested_by: user.id }, user));
  return { pending: false, result };
}

/** Lock a request for a decision. 404 when it does not exist or is about a client outside the user's coverage. */
async function lockForDecision(tx, id, user) {
  const row = await one(tx, 'select * from action_request where id = $1 for update', [Number(id) || 0]);
  if (!row || !(await requestVisible(tx, user, row))) throw notFound('Request');
  if (row.status !== 'pending') throw conflict(`This request has already been ${row.status === 'stale' ? 'closed as out of date' : row.status}`);
  return row;
}

function assertSecondPerson(row, user, verb) {
  if (!user?.id || !hasRole(user, ...DECIDER_ROLES)) throw forbidden(`Only a checker or an administrator can ${verb} this request`);
  if (Number(row.requested_by) === Number(user.id)) throw forbidden(`You asked for this, so someone else has to ${verb} it`);
}

const close = (tx, id, status, user, reason = null, result = null) => one(tx, `
  update action_request set status = $2, decided_by = $3, decided_at = now(), decision_reason = $4, result = $5, updated_by = $3, updated_at = now()
  where id = $1 and status = 'pending' returning *`, [id, status, user.id, reason, result === null ? null : JSON.stringify(result)]);

/** The ids worth keeping from what an action returned (never a whole record: results can hold client data). */
const resultRef = (result) => (result && typeof result === 'object' && result.id !== undefined ? { id: result.id, ...(result.number ? { number: result.number } : {}) } : null);

/**
 * Approve a pending request and do the action, in one transaction. Checker or administrator, never the person who
 * asked. When the object has changed so that the action is no longer possible (the action answers 409 or 422),
 * nothing is done, the request is closed as `stale` and the same error is returned with an explanation.
 * @returns { request, result }
 */
export async function approveRequest(id, user) {
  let acting = false;
  try {
    return await withTx(async (tx) => {
      const row = await lockForDecision(tx, id, user);
      assertSecondPerson(row, user, 'approve');
      const def = kinds.get(row.kind);
      if (!def) throw conflict('This kind of request is no longer available');
      acting = true;
      const result = await def.execute(tx, row, user);
      acting = false;
      await close(tx, row.id, 'approved', user, null, resultRef(result));
      await audit(tx, user, 'action_request', row.id, 'approve', { status: 'pending' }, { status: 'approved', kind: row.kind, target_table: row.target_table, target_id: row.target_id, requested_by: row.requested_by });
      return { request: shape(await load(tx, row.id), user), result };
    });
  } catch (err) {
    if (!acting || !(err instanceof HttpError) || ![409, 422].includes(err.status)) throw err;
    // The transaction above was rolled back, so nothing of the action remains. Close the request on its own.
    const why = String(err.message).slice(0, MAX_REASON);
    await withTx(async (tx) => {
      const closed = await close(tx, Number(id) || 0, 'stale', user, why);
      if (closed) await audit(tx, user, 'action_request', closed.id, 'stale', { status: 'pending' }, { status: 'stale', reason: why });
    });
    throw new HttpError(err.status, err.code, `This can no longer be done: ${String(err.message).replace(/[.\s]+$/, '')}. The request was closed as out of date; ask again if it is still needed.`, err.details);
  }
}

/** Reject a pending request with a reason. Checker or administrator, never the person who asked. Nothing else changes. */
export async function rejectRequest(id, reason, user) {
  return withTx(async (tx) => {
    const row = await lockForDecision(tx, id, user);
    assertSecondPerson(row, user, 'reject');
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (!why) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
    if (why.length > MAX_REASON) throw badRequest('The reason is too long', [{ path: 'reason', message: `At most ${MAX_REASON} characters` }]);
    await close(tx, row.id, 'rejected', user, why);
    await audit(tx, user, 'action_request', row.id, 'reject', { status: 'pending' }, { status: 'rejected', reason: why });
    return shape(await load(tx, row.id), user);
  });
}

/** Withdraw your own pending request. Nothing else changes. */
export async function withdrawRequest(id, user) {
  return withTx(async (tx) => {
    const row = await lockForDecision(tx, id, user);
    if (Number(row.requested_by) !== Number(user?.id)) throw forbidden('Only the person who asked can withdraw a request. A checker can reject it.');
    await close(tx, row.id, 'withdrawn', user);
    await audit(tx, user, 'action_request', row.id, 'withdraw', { status: 'pending' }, { status: 'withdrawn' });
    return shape(await load(tx, row.id), user);
  });
}

/**
 * Requests the user may see, pending ones oldest first, others newest first (at most 200).
 * Filters: status (default pending; 'all' for every status), kind, target_table, target_id, mine (true = asked by this user).
 */
export async function listRequests(db, user, { status = 'pending', kind = null, target_table: table = null, target_id: targetId = null, mine = false } = {}) {
  const wanted = status === 'all' ? null : status;
  if (wanted !== null && !REQUEST_STATUSES.includes(wanted)) throw badRequest('Unknown status', [{ path: 'status', message: `One of: ${REQUEST_STATUSES.join(', ')}, all` }]);
  const rows = await many(db, `${SELECT}
    where ($1::text is null or r.status = $1) and ($2::text is null or r.kind = $2) and ($3::text is null or r.target_table = $3)
      and ($4::bigint is null or r.target_id = $4) and ($5::bigint is null or r.requested_by = $5)
    order by ${wanted === 'pending' ? 'r.requested_at, r.id' : 'r.requested_at desc, r.id desc'} limit 200`,
  [wanted, kind || null, table || null, targetId ? Number(targetId) || 0 : null, mine ? user.id : null]);
  const out = [];
  for (const row of rows) if (await requestVisible(db, user, row)) out.push(shape(row, user));
  return out;
}

/** One request. 404 when it does not exist or is about a client outside the user's coverage. */
export async function getRequest(db, id, user) {
  const row = await load(db, id);
  if (!row || !(await requestVisible(db, user, row))) throw notFound('Request');
  return shape(row, user);
}

/** How many requests wait for a second person, among those the user may see (for the approvals count). */
export async function pendingRequestCount(db, user) {
  if (!(await visibility(db, user)).restricted) return (await one(db, "select count(*)::int as n from action_request where status = 'pending'")).n;
  return (await listRequests(db, user)).length;
}

const text = (v) => (typeof v === 'string' && v ? v.slice(0, 100) : null);

/** The routes of the requests themselves. Called once, from the module that serves the approvals inbox. */
export function registerActionRequestRoutes(router) {
  router.get('/action-requests', asyncHandler(async (req, res) => {
    const rows = await listRequests(req.db, req.user, {
      status: text(req.query.status) ?? 'pending', kind: text(req.query.kind), target_table: text(req.query.target_table),
      target_id: Number(req.query.target_id) || null, mine: ['true', '1'].includes(String(req.query.mine)),
    });
    res.json({ rows, total: rows.length });
  }));
  // Whether the second approver is on, and for which actions: screens word their buttons from this.
  router.get('/action-requests/settings', asyncHandler(async (req, res) => res.json({ required: await secondApprovalRequired(req.db), kinds: actionKinds() })));
  router.get('/action-requests/:id', asyncHandler(async (req, res) => res.json(await getRequest(req.db, req.params.id, req.user))));
  router.post('/action-requests/:id/approve', requireRole(...DECIDER_ROLES), asyncHandler(async (req, res) => res.json(await approveRequest(req.params.id, req.user))));
  router.post('/action-requests/:id/reject', requireRole(...DECIDER_ROLES), asyncHandler(async (req, res) => res.json(await rejectRequest(req.params.id, req.body?.reason, req.user))));
  router.post('/action-requests/:id/withdraw', requireRole(...REQUESTER_ROLES), asyncHandler(async (req, res) => res.json(await withdrawRequest(req.params.id, req.user))));
}
