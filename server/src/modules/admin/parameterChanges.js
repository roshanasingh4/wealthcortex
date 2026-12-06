// Parameter changes with a second approver.
//
// While the parameter `parameter_changes_need_approval` is on, a direct save of a parameter (PUT /api/parameters/:id)
// is refused with 422 `needs_second_approval`, except switching that parameter itself on. The administrator asks
// for the change instead (POST /api/admin/parameters/:id/change-request { value, reason }); a checker or another
// administrator approves it in the inbox of actions waiting for a second approver (lib/secondApproval.js), and the
// value is written then, in the approval's transaction, with an audit row that the parameter history reads.

import { requireRole } from '../../auth.js';
import { one } from '../../db.js';
import { asyncHandler, HttpError, notFound, rule } from '../../http.js';
import { requireUnrestricted } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { getParam } from '../../lib/params.js';
import { registerActionKind, submitAction } from '../../lib/secondApproval.js';

export const SWITCH_KEY = 'parameter_changes_need_approval';

/** Whether parameter changes wait for a second approver. */
export async function parameterChangesNeedApproval(db) {
  return (await getParam(db, SWITCH_KEY, false)) === true;
}

/**
 * Called before a direct save of a parameter. Refuses it while changes need a second approver, unless the save
 * switches the approval itself on (tightening a control never waits).
 */
export async function assertDirectChangeAllowed(db, existing, value) {
  if (!(await parameterChangesNeedApproval(db))) return;
  if (existing.key === SWITCH_KEY && String(value) === 'true') return;
  if (String(value ?? '') === String(existing.value ?? '')) return;
  throw new HttpError(422, 'needs_second_approval', 'Changes to parameters need a second approver. Ask for the change with a reason; a checker or another administrator approves it', [{ path: 'value', message: 'Ask for this change to be approved' }]);
}

const shown = (v) => (v === null || v === undefined || v === '' ? '(empty)' : String(v));

/**
 * Register the action kind. `checkValue(parameter, value)` is the admin module's type check (it returns the value in
 * its stored form or throws 400).
 */
export function registerParameterChange(checkValue) {
  registerActionKind({
    kind: 'parameter_change',
    label: 'Parameter change',
    targetTable: 'parameter',
    async target(db, targetId) {
      const p = await one(db, 'select id, key, category, description from parameter where id = $1', [targetId]);
      if (!p) throw notFound('Parameter');
      // A parameter belongs to the whole firm: users limited to some clients never see the request.
      return { label: p.description ? `${p.description} (${p.key})` : p.key, accountIds: null, path: `/admin/parameters?q=${encodeURIComponent(p.key)}` };
    },
    async check(db, { targetId, payload }) {
      const p = await one(db, 'select * from parameter where id = $1', [targetId]);
      if (!p) throw notFound('Parameter');
      const value = checkValue(p, payload?.value);
      if (value === String(p.value ?? '')) throw rule(`${p.key} is already ${shown(value)}`);
      return { payload: { value, from: p.value ?? '' }, summary: `${p.key}: ${shown(p.value)} to ${shown(value)}` };
    },
    async execute(tx, request, user) {
      const p = await one(tx, 'select * from parameter where id = $1 for update', [request.target_id]);
      if (!p) throw notFound('Parameter');
      // Somebody changed it in the meantime: what was approved no longer describes the change.
      if (String(p.value ?? '') !== String(request.payload.from ?? '')) throw rule(`${p.key} has changed since the request was made; ask again`);
      const value = checkValue(p, request.payload.value);
      const row = await one(tx, 'update parameter set value = $2, updated_at = now(), updated_by = $3 where id = $1 returning *', [p.id, value, user?.id ?? null]);
      await audit(tx, user, 'parameter', p.id, 'update', { key: p.key, category: p.category, value: p.value }, { key: p.key, category: p.category, value, requested_by: request.requested_by, action_request_id: request.id });
      return row;
    },
  });
}

export function registerParameterChangeRoutes(router) {
  router.post('/admin/parameters/:id/change-request', requireRole('admin'), requireUnrestricted, asyncHandler(async (req, res) => {
    const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
    const out = await submitAction(req.db, req.user, { kind: 'parameter_change', targetId: id, payload: { value: req.body?.value }, reason: req.body?.reason });
    if (out.pending) return res.status(202).json({ pending_approval: true, action_request: out.request });
    res.status(201).json(out.result);
  }));
}
