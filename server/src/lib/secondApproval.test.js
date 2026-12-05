// The second-approver machinery on its own, with an action registered for the test: renaming an account.
// The five real actions are tested in their modules (fees, funds, imports).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, getApp, loginAs, makeAccount, makeFirm, resetDb } from '../../test/helpers.js';
import { insert, one, pool, query, update } from '../db.js';
import { rule, notFound } from '../http.js';
import { audit } from './audit.js';
import { actionKinds, registerActionKind, requestAction, secondApprovalRequired, submitAction } from './secondApproval.js';

const db = { query };
const KIND = 'test_rename_account';
let admin; let ops; let ops2; let checker; let checker2; let viewer; let limited; let mine; let other;

const ask = (client, account, name = 'Renamed', reason = 'Client changed their name') => requestAction(pool, client.user, { kind: KIND, targetId: account.id, payload: { name }, reason });
const decide = (client, request, action, body) => client.post(`/api/action-requests/${request.id}/${action}`, body);
const nameOf = async (account) => (await one(db, 'select name from account where id = $1', [account.id])).name;
const auditOf = async (id) => (await query("select action, user_id from audit_log where entity = 'action_request' and entity_id = $1 order by id", [id])).rows;
const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);

beforeAll(async () => {
  await resetDb();
  await getApp();
  await makeFirm();
  registerActionKind({
    kind: KIND,
    label: 'Rename an account',
    targetTable: 'account',
    async target(conn, id) {
      const account = await one(conn, 'select id, code from account where id = $1', [id]);
      if (!account) throw notFound('Account');
      return { label: `Account ${account.code}`, accountIds: [account.id], what: 'Account' };
    },
    async check(conn, { targetId, payload }) {
      const account = await one(conn, 'select status from account where id = $1', [targetId]);
      if (account.status === 'closed') throw rule('A closed account cannot be renamed');
      return { payload: { name: String(payload.name) }, summary: `Rename to ${payload.name}` };
    },
    async execute(tx, request, user) {
      const account = await one(tx, 'select * from account where id = $1 for update', [request.target_id]);
      if (account.status === 'closed') throw rule('A closed account cannot be renamed');
      const row = await update(tx, 'account', account.id, { name: request.payload.name, updated_by: user.id });
      await audit(tx, user, 'account', account.id, 'rename', { name: account.name }, { name: row.name });
      return row;
    },
  });
  admin = await loginAs('admin');
  ops = await loginAs('operations');
  ops2 = await loginAs('operations');
  checker = await loginAs('checker');
  checker2 = await loginAs('checker');
  viewer = await loginAs('viewer');
  limited = await loginAs('operations', 'checker');
  mine = await makeAccount({ name: 'Covered Account' });
  other = await makeAccount({ name: 'Other Account' });
  await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: mine.id });
});
afterAll(async () => {
  await setParam('second_approval_required', 'true');
  await setParam('allow_self_approval', 'false');
  await closeDb();
});

describe('asking', () => {
  it('records a pending request and changes nothing', async () => {
    const request = await ask(ops, other, 'Northfield Trust');
    expect(request).toMatchObject({
      kind: KIND, kind_label: 'Rename an account', target_table: 'account', target_id: other.id, target_label: `Account ${other.code}`, summary: 'Rename to Northfield Trust',
      payload: { name: 'Northfield Trust' }, reason: 'Client changed their name', status: 'pending', requested_by: ops.user.id, requested_by_name: ops.user.name,
      decided_by: null, can_decide: false, can_withdraw: true,
    });
    expect(await nameOf(other)).toBe('Other Account');
    expect(await auditOf(request.id)).toEqual([{ action: 'request', user_id: ops.user.id }]);
    expect((await decide(ops, request, 'withdraw')).body.status).toBe('withdrawn');
  });

  it('needs a reason, an object that exists and an action that is possible', async () => {
    await expect(ask(ops, other, 'X', '   ')).rejects.toMatchObject({ status: 400, details: [{ path: 'reason', message: 'Required' }] });
    await expect(ask(ops, other, 'X', 'x'.repeat(1001))).rejects.toMatchObject({ status: 400 });
    await expect(ask(ops, { id: 987654 })).rejects.toMatchObject({ status: 404 });
    const closed = await makeAccount({ status: 'closed' });
    await expect(ask(ops, closed)).rejects.toMatchObject({ status: 422, message: 'A closed account cannot be renamed' });
    expect((await query("select count(*)::int as n from action_request where status = 'pending'")).rows[0].n).toBe(0);
  });

  it('refuses a second request for the same object while one is pending, also when two arrive together', async () => {
    const first = await ask(ops, other);
    await expect(ask(ops, other)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^You have already asked/) });
    await expect(ask(ops2, other)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('has already asked for this') });
    const second = await ask(ops2, mine); // another object is fine
    await decide(ops, first, 'withdraw');
    await decide(ops2, second, 'withdraw');
    const together = await Promise.allSettled([ask(ops, other), ask(ops2, other)]);
    expect(together.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(together.find((r) => r.status === 'rejected').reason.status).toBe(409);
    await decide(checker, together.find((r) => r.status === 'fulfilled').value, 'reject', { reason: 'Test over' });
  });
});

describe('deciding', () => {
  it('approval by a second person does the action in the same step and records who did what', async () => {
    const request = await ask(ops, other, 'Northfield Trust');
    const res = await decide(checker, request, 'approve');
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: 'approved', decided_by: checker.user.id, decided_by_name: checker.user.name, result: { id: other.id }, can_decide: false, can_withdraw: false });
    expect(res.body.result).toMatchObject({ id: other.id, name: 'Northfield Trust', updated_by: checker.user.id });
    expect(await nameOf(other)).toBe('Northfield Trust');
    expect(await auditOf(request.id)).toEqual([{ action: 'request', user_id: ops.user.id }, { action: 'approve', user_id: checker.user.id }]);
    // Decided once: nothing more can be done with it.
    for (const [who, action] of [[checker2, 'approve'], [checker2, 'reject'], [ops, 'withdraw']]) expect((await decide(who, request, action, { reason: 'Late' })).status).toBe(409);
  });

  it('the person who asked can never approve or reject, whatever roles they hold and whatever allow_self_approval says', async () => {
    const both = await loginAs('operations', 'checker');
    const request = await ask(both, other, 'Self Service');
    const byAdmin = await ask(admin, mine, 'Admin Rename');
    await setParam('allow_self_approval', 'true');
    try {
      for (const action of ['approve', 'reject']) {
        const res = await decide(both, request, action, { reason: 'Mine' });
        expect(res.status).toBe(403);
        expect(res.body.error.message).toMatch(/You asked for this, so someone else has to/);
        expect((await decide(admin, byAdmin, action, { reason: 'Mine' })).status).toBe(403);
      }
    } finally {
      await setParam('allow_self_approval', 'false');
    }
    expect(await nameOf(other)).toBe('Northfield Trust');
    expect((await both.get(`/api/action-requests/${request.id}`)).body).toMatchObject({ status: 'pending', can_decide: false, can_withdraw: true });
    // The table refuses it too, should the application ever be wrong.
    await expect(query("update action_request set status = 'approved', decided_by = requested_by, decided_at = now() where id = $1", [request.id])).rejects.toThrow(/action_request_second_person/);
    expect((await decide(checker, request, 'reject', { reason: 'Not agreed' })).status).toBe(200);
    expect((await decide(checker, byAdmin, 'approve')).status).toBe(200);
    await update(db, 'account', mine.id, { name: 'Covered Account' });
  });

  it('only a checker or an administrator decides; rejecting needs a reason; only the person who asked withdraws', async () => {
    const request = await ask(ops, other, 'Third Name');
    for (const who of [ops2, viewer]) for (const action of ['approve', 'reject']) expect((await decide(who, request, action, { reason: 'No' })).status).toBe(403);
    expect((await decide(viewer, request, 'withdraw')).status).toBe(403);
    const notMine = await decide(ops2, request, 'withdraw');
    expect(notMine.status).toBe(403);
    expect(notMine.body.error.message).toMatch(/Only the person who asked can withdraw/);
    expect((await decide(checker, request, 'withdraw')).status).toBe(403);
    expect((await decide(checker, request, 'reject', {})).status).toBe(400);
    expect((await decide(checker, request, 'reject', { reason: ' ' })).status).toBe(400);
    const rejected = await decide(checker, request, 'reject', { reason: '  The mandate still carries the old name  ' });
    expect(rejected.body).toMatchObject({ status: 'rejected', decided_by: checker.user.id, decision_reason: 'The mandate still carries the old name' });
    expect(await nameOf(other)).toBe('Northfield Trust');
    expect((await auditOf(request.id)).map((r) => r.action)).toEqual(['request', 'reject']);
    expect((await decide(admin, { id: 987654 }, 'approve')).status).toBe(404);
  });

  it('closes the request as stale, doing nothing, when the object changed so the action is no longer possible', async () => {
    const account = await makeAccount({ name: 'About To Close' });
    const request = await ask(ops, account, 'Too Late');
    await update(db, 'account', account.id, { status: 'closed' });
    const res = await decide(checker, request, 'approve');
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('This can no longer be done: A closed account cannot be renamed. The request was closed as out of date; ask again if it is still needed.');
    expect(await nameOf(account)).toBe('About To Close');
    expect((await ops.get(`/api/action-requests/${request.id}`)).body).toMatchObject({ status: 'stale', decided_by: checker.user.id, decision_reason: 'A closed account cannot be renamed' });
    expect((await auditOf(request.id)).map((r) => r.action)).toEqual(['request', 'stale']);
    expect((await decide(checker, request, 'approve')).status).toBe(409);
    // A refusal that is about the approver, not the object, leaves the request waiting.
    const waiting = await ask(ops, other, 'Still Waiting');
    expect((await decide(ops, waiting, 'approve')).status).toBe(403);
    expect((await ops.get(`/api/action-requests/${waiting.id}`)).body.status).toBe('pending');
    await decide(ops, waiting, 'withdraw');
  });

  it('two approvals sent together do the action once', async () => {
    const request = await ask(ops, other, 'Raced Name');
    const results = await Promise.all([decide(checker, request, 'approve'), decide(checker2, request, 'approve')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await query("select count(*)::int as n from audit_log where entity = 'account' and entity_id = $1 and action = 'rename' and after->>'name' = 'Raced Name'", [other.id])).rows[0].n).toBe(1);
  });
});

describe('reading', () => {
  it('lists what is waiting, with what each user may do, and counts it in the approvals summary', async () => {
    const a = await ask(ops, other, 'Listed One');
    const b = await ask(ops2, mine, 'Listed Two');
    const forChecker = (await checker.get('/api/action-requests')).body;
    expect(forChecker.rows.map((r) => r.id)).toEqual([a.id, b.id]); // oldest first
    expect(forChecker.rows.every((r) => r.can_decide && !r.can_withdraw)).toBe(true);
    const forOps = (await ops.get('/api/action-requests')).body.rows;
    expect(forOps.map((r) => [r.id, r.can_decide, r.can_withdraw])).toEqual([[a.id, false, true], [b.id, false, false]]);
    expect((await ops.get('/api/action-requests', { mine: 'true' })).body.rows.map((r) => r.id)).toEqual([a.id]);
    expect((await ops.get('/api/action-requests', { target_table: 'account', target_id: mine.id })).body.rows.map((r) => r.id)).toEqual([b.id]);
    expect((await ops.get('/api/action-requests', { kind: 'nothing' })).body.rows).toEqual([]);
    expect((await ops.get('/api/action-requests', { status: 'approved' })).body.rows.length).toBeGreaterThan(0);
    expect((await ops.get('/api/action-requests', { status: 'all' })).body.total).toBeGreaterThan(2);
    expect((await ops.get('/api/action-requests', { status: 'nonsense' })).status).toBe(400);
    expect((await viewer.get('/api/action-requests')).body.rows.every((r) => !r.can_decide && !r.can_withdraw)).toBe(true);
    expect((await checker.get('/api/approvals/summary')).body.find((s) => s.resource === 'action-requests')).toMatchObject({ pending: 2 });
    const settings = (await viewer.get('/api/action-requests/settings')).body;
    expect(settings.required).toBe(true);
    expect(settings.kinds).toEqual(expect.arrayContaining([{ kind: KIND, label: 'Rename an account', target_table: 'account' }]));
    expect(actionKinds().map((k) => k.kind)).toEqual(expect.arrayContaining(['fee_credit_note', 'fee_run_cancel', 'nav_supersede', 'distribution_pay', 'import_batch_delete']));
  });

  it('a user limited to some clients sees, asks for and decides only what is about their clients', async () => {
    const pending = (await checker.get('/api/action-requests')).body.rows;
    const aboutOther = pending.find((r) => r.target_id === other.id);
    const aboutMine = pending.find((r) => r.target_id === mine.id);
    expect((await limited.get('/api/action-requests')).body.rows.map((r) => r.id)).toEqual([aboutMine.id]);
    expect((await limited.get('/api/approvals/summary')).body.find((s) => s.resource === 'action-requests')).toMatchObject({ pending: 1 });
    expect((await limited.get(`/api/action-requests/${aboutOther.id}`)).status).toBe(404);
    for (const action of ['approve', 'reject', 'withdraw']) expect((await decide(limited, aboutOther, action, { reason: 'Not mine' })).status).toBe(404);
    await expect(ask(limited, other)).rejects.toMatchObject({ status: 404 });
    expect((await ops.get(`/api/action-requests/${aboutOther.id}`)).body.status).toBe('pending');
    expect((await decide(limited, aboutMine, 'approve')).status).toBe(200);
    expect(await nameOf(mine)).toBe('Listed Two');
    await decide(ops, aboutOther, 'withdraw');
  });
});

describe('the firm setting', () => {
  it('is on by default, and only an administrator can switch it off', async () => {
    expect(await secondApprovalRequired(pool)).toBe(true);
    const param = (await admin.get('/api/parameters', { q: 'second_approval_required' })).body.rows.find((r) => r.key === 'second_approval_required');
    expect(param).toMatchObject({ value: 'true', data_type: 'boolean' });
    for (const who of [ops, checker, limited, viewer]) expect((await who.put(`/api/parameters/${param.id}`, { value: 'false' })).status).toBe(403);
    expect(await secondApprovalRequired(pool)).toBe(true);
    const asked = await submitAction(pool, ops.user, { kind: KIND, targetId: other.id, payload: { name: 'Two Step' }, reason: 'On by default' });
    expect(asked).toMatchObject({ pending: true, request: { status: 'pending' } });
    expect(await nameOf(other)).not.toBe('Two Step');

    expect((await admin.put(`/api/parameters/${param.id}`, { value: 'false' })).status).toBe(200);
    const log = (await query("select user_id, after->>'value' as value from audit_log where entity = 'parameter' and entity_id = $1 order by id desc limit 1", [param.id])).rows[0];
    expect(log).toEqual({ user_id: admin.user.id, value: 'false' });
    try {
      expect(await secondApprovalRequired(pool)).toBe(false);
      const direct = await submitAction(pool, ops.user, { kind: KIND, targetId: mine.id, payload: { name: 'One Step' } });
      expect(direct).toMatchObject({ pending: false, result: { name: 'One Step' } });
      expect(await nameOf(mine)).toBe('One Step');
      await expect(submitAction(pool, limited.user, { kind: KIND, targetId: other.id, payload: { name: 'Not Mine' } })).rejects.toMatchObject({ status: 404 });
      // What was already waiting can still be approved by a second person.
      expect((await decide(checker, asked.request, 'approve')).status).toBe(200);
      expect(await nameOf(other)).toBe('Two Step');
    } finally {
      expect((await admin.put(`/api/parameters/${param.id}`, { value: 'true' })).status).toBe(200);
    }
    expect(await secondApprovalRequired(pool)).toBe(true);
  });
});
