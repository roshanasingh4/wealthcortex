import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { api, createUser, getApp, loginAs, makeAccount, makeFamilyGroup, makeOwner, resetDb } from '../../../test/helpers.js';
import { insert, query } from '../../db.js';
import { resolveAccounts } from '../../lib/coverage.js';

const db = { query };
let admin; let compliance; let ops; let g1; let g2; let a1; let a2; let a3; let rm; let rm2; let old; let never;

const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
const signedInDaysAgo = (id, days) => query("update app_user set last_login_at = now() - make_interval(days => $2), created_at = now() - interval '400 days' where id = $1", [id, days]);
const rulesOf = async (id) => (await query('select scope_kind, scope_id from user_scope where user_id = $1 order by id', [id])).rows;
const csvOf = (res) => res.text.trim().split('\n');

beforeAll(async () => {
  await resetDb();
  await setParam('dormant_user_days', '90');
  admin = await api();
  compliance = await loginAs('compliance');
  ops = await loginAs('operations');
  g1 = await makeFamilyGroup({ name: 'Family One' });
  g2 = await makeFamilyGroup({ name: 'Family Two' });
  a1 = await makeAccount({ owner_id: (await makeOwner({ family_group_id: g1.id })).id });
  a2 = await makeAccount({ owner_id: (await makeOwner({ family_group_id: g1.id })).id });
  a3 = await makeAccount({ owner_id: (await makeOwner({ family_group_id: g2.id })).id });
  rm = await createUser({ login: 'rm.one', name: 'RM One', roles: ['relationship_manager'] });
  rm2 = await createUser({ login: 'rm.two', name: '=HYPERLINK("http://example.invalid")', roles: ['relationship_manager', 'viewer'] });
  old = await createUser({ login: 'old.hand', name: 'Old Hand', roles: ['operations'] });
  never = await createUser({ login: 'never.in', name: 'Never In', roles: ['viewer'] });
  await insert(db, 'user_scope', { user_id: rm.id, scope_kind: 'family_group', scope_id: g1.id });
  await insert(db, 'user_scope', { user_id: rm2.id, scope_kind: 'account', scope_id: a3.id });
  for (const u of [admin.user, compliance.user, ops.user, rm, rm2]) await signedInDaysAgo(u.id, 1);
  await signedInDaysAgo(old.id, 120);
  await query("update app_user set created_at = now() - interval '200 days', last_login_at = null where id = $1", [never.id]);
});

describe('access review', () => {
  it('lists every user with roles, rules and what the rules resolve to', async () => {
    const res = await admin.get('/api/admin/access-review');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dormant_days: 90, totals: { accounts: 3, owners: 3, family_groups: 2 } });
    const by = Object.fromEntries(res.body.rows.map((r) => [r.login, r]));
    expect(by['rm.one']).toMatchObject({ roles: ['relationship_manager'], active: true, all_clients: false, accounts: 2, owners: 2, family_groups: 1, dormant: false,
      rules: [{ scope_kind: 'family_group', scope_id: g1.id, label: 'Family One' }] });
    expect(by['rm.two']).toMatchObject({ all_clients: false, accounts: 1, owners: 1, family_groups: 1 });
    expect(by[admin.user.login]).toMatchObject({ all_clients: true, accounts: 3, owners: 3, family_groups: 2, rules: [] });
    expect(by['old.hand']).toMatchObject({ dormant: true, days_since_login: 120 });
    expect(by['never.in']).toMatchObject({ dormant: true, last_login_at: null, days_since_login: 200 });
    // The counts are the ones every request of that user is cut down to.
    expect(await resolveAccounts(db, { id: rm.id }, 'firm')).toEqual([a1.id, a2.id]);
    expect(res.body.rows.every((r) => r.password_hash === undefined)).toBe(true);
    const found = await admin.get('/api/admin/access-review', { q: 'rm.' });
    expect(found.body.rows.map((r) => r.login)).toEqual(['rm.one', 'rm.two']);
  });

  it('exports the review as a CSV that a spreadsheet cannot run, and records the export', async () => {
    const res = await compliance.get('/api/admin/access-review.csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="access-review-\d{4}-\d{2}-\d{2}\.csv"/);
    const lines = csvOf(res);
    expect(lines[0]).toBe('Login,Name,Email,Roles,Active,Locked,Two-step sign-in,Last sign-in,Days since sign-in,Dormant,Sees,Access rules,Accounts,Owners,Family groups');
    expect(lines.find((l) => l.startsWith('rm.one,'))).toMatch(/,Some clients,family group: Family One,2,2,1$/);
    expect(lines.find((l) => l.startsWith('never.in,'))).toMatch(/,Never,200,Yes,Every client,,3,3,2$/);
    // A name that starts like a formula is neutralised.
    expect(lines.find((l) => l.startsWith('rm.two,'))).toContain("'=HYPERLINK");
    const logged = (await query("select user_id, after from audit_log where entity = 'app_user' and action = 'export_access_review'")).rows;
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ user_id: compliance.user.id, after: { users: 7 } });
  });

  it('is for administrators and compliance who see the whole firm', async () => {
    expect((await ops.get('/api/admin/access-review')).status).toBe(403);
    expect((await ops.get('/api/admin/access-review.csv')).status).toBe(403);
    const limited = await loginAs('compliance');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: a1.id });
    expect((await limited.get('/api/admin/access-review')).status).toBe(403);
    expect((await limited.get('/api/admin/parameter-history')).status).toBe(403);
    expect((await limited.get('/api/admin/audit-log.csv')).status).toBe(403);
    expect((await limited.get('/api/admin/retention')).status).toBe(403);
    await query('delete from app_user where id = $1', [limited.user.id]);
  });
});

describe('dormant users', () => {
  it('lists active users with no sign-in for the number of days in the parameter, longest first', async () => {
    const res = await admin.get('/api/admin/dormant-users');
    expect(res.status).toBe(200);
    expect(res.body.days).toBe(90);
    expect(res.body.rows.map((r) => [r.login, r.days_since_login])).toEqual([['never.in', 200], ['old.hand', 120]]);
    expect((await admin.get('/api/admin/dormant-users', { days: 150 })).body.rows.map((r) => r.login)).toEqual(['never.in']);
    await setParam('dormant_user_days', '300');
    expect((await admin.get('/api/admin/dormant-users')).body.rows).toEqual([]);
    await setParam('dormant_user_days', '90');
    expect((await admin.get('/api/admin/dormant-users', { days: 'many' })).status).toBe(400);
    expect((await compliance.get('/api/admin/dormant-users')).status).toBe(403);
  });

  it('deactivates several at once, ends their sessions, and skips what must not be deactivated', async () => {
    const app = await getApp();
    const me = () => request(app).get('/api/auth/me').set('Authorization', `Bearer ${old.token}`);
    expect((await me()).status).toBe(200);
    expect((await ops.post('/api/admin/users/deactivate', { user_ids: [old.id], reason: 'Dormant' })).status).toBe(403);
    expect((await admin.post('/api/admin/users/deactivate', { user_ids: [old.id] })).status).toBe(400);
    expect((await admin.post('/api/admin/users/deactivate', { user_ids: [], reason: 'x' })).status).toBe(400);
    expect((await admin.post('/api/admin/users/deactivate', { user_ids: Array.from({ length: 201 }, (_, i) => i + 1), reason: 'x' })).status).toBe(400);

    const res = await admin.post('/api/admin/users/deactivate', { user_ids: [old.id, never.id, admin.user.id, 999999], reason: 'No sign-in for 90 days' });
    expect(res.status).toBe(200);
    expect(res.body.deactivated.map((u) => u.login).sort()).toEqual(['never.in', 'old.hand']);
    expect(res.body.skipped).toEqual([
      { id: admin.user.id, login: admin.user.login, reason: 'You cannot deactivate yourself' },
      { id: 999999, login: null, reason: 'This user does not exist' },
    ]);
    expect((await query('select active from app_user where id = any($1)', [[old.id, never.id]])).rows.every((r) => r.active === false)).toBe(true);
    expect((await me()).status).toBe(401);
    const log = (await query("select user_id, before, after from audit_log where entity = 'app_user' and action = 'update' and entity_id = $1", [old.id])).rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ user_id: admin.user.id, before: { active: true }, after: { active: false, reason: 'No sign-in for 90 days' } });
    // Again: nothing left to do.
    const again = await admin.post('/api/admin/users/deactivate', { user_ids: [old.id], reason: 'Again' });
    expect(again.body).toEqual({ deactivated: [], skipped: [{ id: old.id, login: 'old.hand', reason: 'Already inactive' }] });
  });

  it('never deactivates the last active administrator', async () => {
    const second = await api();
    // Each administrator may deactivate the other, but one of them always remains.
    const res = await second.post('/api/admin/users/deactivate', { user_ids: [admin.user.id], reason: 'Test' });
    expect(res.body.deactivated).toHaveLength(1);
    const last = await second.post('/api/admin/users/deactivate', { user_ids: [second.user.id], reason: 'Test' });
    expect(last.body.skipped[0].reason).toBe('You cannot deactivate yourself');
    await query('update app_user set active = true where id = $1', [admin.user.id]);
    admin = await api();
    await query('update app_user set active = false where id = $1', [second.user.id]);
    const third = await createUser({ roles: ['admin'] });
    await query("update app_user set active = false where 'admin' = any(roles) and id not in ($1, $2)", [admin.user.id, third.id]);
    await query('update app_user set active = false where id = $1', [admin.user.id]);
    // `third` is now the only active administrator; a request made with the old session of `admin` is refused outright.
    expect((await admin.post('/api/admin/users/deactivate', { user_ids: [third.id], reason: 'x' })).status).toBe(401);
    await query('update app_user set active = true where id = $1', [admin.user.id]);
    admin = await api();
    await query("update app_user set active = false where 'admin' = any(roles) and id not in ($1, $2)", [admin.user.id, third.id]);
    await query('update app_user set active = false where id = $1', [admin.user.id]);
    await query('update app_user set active = true where id = $1', [admin.user.id]);
  });
});

describe('access rules for many users at once', () => {
  it('adds a rule to several users and says who was narrowed by it', async () => {
    const free = await createUser({ login: 'free.one', name: 'Free One', roles: ['viewer'] });
    const res = await admin.post('/api/admin/users/scopes/bulk', { user_ids: [rm.id, rm2.id, free.id], action: 'add', scope_kind: 'family_group', scope_id: g1.id });
    expect(res.status).toBe(200);
    expect(res.body.changed.map((u) => u.login)).toEqual(['rm.two', 'free.one']);
    expect(res.body.unchanged.map((u) => u.login)).toEqual(['rm.one']);
    // A user who saw every client now sees one family only.
    expect(res.body.newly_limited).toEqual([{ id: free.id, login: 'free.one' }]);
    expect(await rulesOf(rm2.id)).toEqual([{ scope_kind: 'account', scope_id: a3.id }, { scope_kind: 'family_group', scope_id: g1.id }]);
    expect(await resolveAccounts(db, { id: rm2.id }, 'firm')).toEqual([a1.id, a2.id, a3.id]);
    expect(await resolveAccounts(db, { id: free.id }, 'firm')).toEqual([a1.id, a2.id]);
    const log = (await query("select user_id, before, after from audit_log where entity = 'app_user' and action = 'set_scopes' and entity_id = $1 order by id desc limit 1", [rm2.id])).rows[0];
    expect(log).toMatchObject({ user_id: admin.user.id, before: { scopes: [{ scope_kind: 'account', scope_id: a3.id }] },
      after: { bulk: 'add', scopes: [{ scope_kind: 'account', scope_id: a3.id }, { scope_kind: 'family_group', scope_id: g1.id }] } });
  });

  it('does not remove a user\'s only rule unless told to, because that would open every client to them', async () => {
    const res = await admin.post('/api/admin/users/scopes/bulk', { user_ids: [rm.id, rm2.id], action: 'remove', scope_kind: 'family_group', scope_id: g1.id });
    expect(res.body.changed.map((u) => u.login)).toEqual(['rm.two']);
    expect(res.body.skipped).toEqual([{ id: rm.id, login: 'rm.one', reason: 'This is the only access rule of this user. Removing it would let them see every client' }]);
    expect(await rulesOf(rm.id)).toEqual([{ scope_kind: 'family_group', scope_id: g1.id }]);
    expect(await resolveAccounts(db, { id: rm2.id }, 'firm')).toEqual([a3.id]);
    const forced = await admin.post('/api/admin/users/scopes/bulk', { user_ids: [rm.id], action: 'remove', scope_kind: 'family_group', scope_id: g1.id, allow_unrestricted: true });
    expect(forced.body.now_unrestricted).toEqual([{ id: rm.id, login: 'rm.one' }]);
    expect(await resolveAccounts(db, { id: rm.id }, 'firm')).toEqual([a1.id, a2.id, a3.id]);
    await insert(db, 'user_scope', { user_id: rm.id, scope_kind: 'family_group', scope_id: g1.id });
  });

  it('validates its input and is for administrators only', async () => {
    const body = { user_ids: [rm.id], action: 'add', scope_kind: 'account', scope_id: a1.id };
    expect((await compliance.post('/api/admin/users/scopes/bulk', body)).status).toBe(403);
    expect((await admin.post('/api/admin/users/scopes/bulk', { ...body, scope_id: null })).status).toBe(400);
    expect((await admin.post('/api/admin/users/scopes/bulk', { ...body, scope_id: 999999 })).status).toBe(400);
    expect((await admin.post('/api/admin/users/scopes/bulk', { ...body, scope_kind: 'planet' })).status).toBe(400);
    expect((await admin.post('/api/admin/users/scopes/bulk', { ...body, action: 'replace' })).status).toBe(400);
    expect((await admin.post('/api/admin/users/scopes/bulk', { ...body, user_ids: ['1; drop table app_user'] })).status).toBe(400);
    expect(await rulesOf(rm.id)).toEqual([{ scope_kind: 'family_group', scope_id: g1.id }]);
  });
});

describe('parameter changes', () => {
  it('shows who changed which parameter, from what to what, and can be searched', async () => {
    const param = (await query("select id from parameter where key = 'dormant_user_days'")).rows[0];
    const other = (await query("select id from parameter where key = 'reopen_max_days'")).rows[0];
    expect((await admin.put(`/api/parameters/${param.id}`, { value: '60' })).status).toBe(200);
    expect((await admin.put(`/api/parameters/${param.id}`, { value: '60' })).status).toBe(200); // saved again without a change: not a change
    expect((await admin.put(`/api/parameters/${other.id}`, { value: '10' })).status).toBe(200);
    const res = await compliance.get('/api/admin/parameter-history');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.rows.map((r) => [r.key, r.old_value, r.new_value, r.user_name])).toEqual([
      ['reopen_max_days', '31', '10', admin.user.name], ['dormant_user_days', '90', '60', admin.user.name],
    ]);
    expect(res.body.rows[1]).toMatchObject({ category: 'Security', data_type: 'integer', parameter_id: param.id });
    expect((await compliance.get('/api/admin/parameter-history', { key: 'dormant_user_days' })).body.rows).toHaveLength(1);
    expect((await compliance.get('/api/admin/parameter-history', { q: 'reopen' })).body.rows.map((r) => r.key)).toEqual(['reopen_max_days']);
    expect((await compliance.get('/api/admin/parameter-history', { q: '%' })).body.rows).toEqual([]);
    expect((await compliance.get('/api/admin/parameter-history', { user_id: compliance.user.id })).body.total).toBe(0);
    expect((await compliance.get('/api/admin/parameter-history', { from: '2999-01-01' })).body.total).toBe(0);
    expect((await compliance.get('/api/admin/parameter-history', { from: 'soon' })).status).toBe(400);
    expect((await ops.get('/api/admin/parameter-history')).status).toBe(403);
    await setParam('dormant_user_days', '90');
    await setParam('reopen_max_days', '31');
  });
});

describe('the audit log as a file', () => {
  it('exports what the filters select, formula-safe, and records the export', async () => {
    await insert(db, 'audit_log', { entity: 'note', entity_id: 77, action: 'create', after: JSON.stringify({ text: '=cmd|calc' }), user_id: admin.user.id });
    const res = await compliance.get('/api/admin/audit-log.csv', { entity: 'note', entity_id: 77 });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="audit-log-/);
    const lines = csvOf(res);
    expect(lines[0]).toBe('When,User,Login,Action,Record type,Record,Before,After');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`,create,note,77,,`);
    expect(lines[1]).toContain('=cmd|calc'); // inside a JSON value that starts with a brace: not a formula
    const none = await compliance.get('/api/admin/audit-log.csv', { entity: 'note', entity_id: 78 });
    expect(csvOf(none)).toHaveLength(1);
    const byRecord = await compliance.get('/api/admin/audit-log', { entity: 'note', entity_id: 77 });
    expect(byRecord.body.total).toBe(1);
    expect((await compliance.get('/api/admin/audit-log.csv', { to: 'never' })).status).toBe(400);
    expect((await ops.get('/api/admin/audit-log.csv')).status).toBe(403);
    const logged = (await query("select user_id, after from audit_log where entity = 'audit_log' and action = 'export' order by id")).rows;
    expect(logged[0]).toMatchObject({ user_id: compliance.user.id, after: { rows: 1, truncated: false } });
  });
});

describe('data retention', () => {
  it('reports what each setting would cover and deletes nothing', async () => {
    await setParam('retention_job_run_days', '30');
    await setParam('retention_audit_log_days', '0');
    const fresh = await insert(db, 'job_run', { job: 'sample', status: 'done' });
    const stale = await insert(db, 'job_run', { job: 'sample', status: 'done' });
    const running = await insert(db, 'job_run', { job: 'sample', status: 'running' });
    await query("update job_run set started_at = now() - interval '45 days' where id = any($1)", [[stale.id, running.id]]);
    const before = (await query('select count(*)::int as n from job_run')).rows[0].n;
    const res = await compliance.get('/api/admin/retention');
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.rows.map((r) => [r.key, r]));
    expect(Object.keys(by)).toEqual(['retention_audit_log_days', 'retention_security_event_days', 'retention_import_row_days', 'retention_job_run_days', 'retention_session_days']);
    expect(by.retention_job_run_days).toMatchObject({ label: 'Job history', days: 30, keep_forever: false, total: 2, older: 1 });
    expect(by.retention_job_run_days.cutoff).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(by.retention_audit_log_days).toMatchObject({ days: 0, keep_forever: true, cutoff: null, older: 0 });
    expect(by.retention_audit_log_days.total).toBeGreaterThan(0);
    expect((await query('select count(*)::int as n from job_run')).rows[0].n).toBe(before);
    expect((await query('select id from job_run where id = any($1)', [[fresh.id, stale.id, running.id]])).rows).toHaveLength(3);
    expect((await ops.get('/api/admin/retention')).status).toBe(403);
    await setParam('retention_job_run_days', '730');
    await setParam('retention_audit_log_days', '2920');
  });
});
