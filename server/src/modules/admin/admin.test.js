import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { api, getApp, loginAs, resetDb, makeFamilyGroup, makeOwner, makeAccount } from '../../../test/helpers.js';
import { query } from '../../db.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { getParam } from '../../lib/params.js';

describe('administration', () => {
  let admin;
  beforeAll(async () => {
    await resetDb();
    admin = await api();
  });

  it('creates a user who can then sign in, and validates input', async () => {
    const bad = await admin.post('/api/admin/users', { login: 'x', name: '', roles: [], password: 'short' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path).sort()).toEqual(['login', 'name', 'password', 'roles']);

    const created = await admin.post('/api/admin/users', { login: 'meera.ops', name: 'Meera Iyer', roles: ['operations'], password: 'a-long-password' });
    expect(created.status).toBe(201);
    expect(created.body.password_hash).toBeUndefined();
    const signIn = await request(await getApp()).post('/api/auth/login').send({ login: 'meera.ops', password: 'a-long-password' });
    expect(signIn.status).toBe(200);
    const dup = await admin.post('/api/admin/users', { login: 'Meera.Ops', name: 'Other', roles: ['viewer'], password: 'a-long-password' });
    expect(dup.status).toBe(409);
  });

  it('only lets administrators manage users', async () => {
    const ops = await loginAs('operations');
    expect((await ops.get('/api/admin/users')).status).toBe(403);
  });

  it('stops an administrator from locking themselves out', async () => {
    const res = await admin.put(`/api/admin/users/${admin.user.id}`, { active: false });
    expect(res.status).toBe(422);
  });

  it('resets a password and unlocks', async () => {
    const u = await admin.post('/api/admin/users', { login: 'dev.k', name: 'Dev Kapoor', roles: ['viewer'], password: 'first-password' });
    const app = await getApp();
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ login: 'dev.k', password: 'nope' });
    expect((await request(app).post('/api/auth/login').send({ login: 'dev.k', password: 'first-password' })).status).toBe(401);
    expect((await admin.post(`/api/admin/users/${u.body.id}/reset-password`, { password: 'second-password' })).status).toBe(204);
    expect((await request(app).post('/api/auth/login').send({ login: 'dev.k', password: 'second-password' })).status).toBe(200);
  });

  it('limits a scoped user to their clients', async () => {
    const g1 = await makeFamilyGroup();
    const g2 = await makeFamilyGroup();
    const a1 = await makeAccount({ owner_id: (await makeOwner({ family_group_id: g1.id })).id });
    const a2 = await makeAccount({ owner_id: (await makeOwner({ family_group_id: g2.id })).id });
    const rm = await admin.post('/api/admin/users', { login: 'rm.one', name: 'RM One', roles: ['relationship_manager'], password: 'a-long-password' });
    const set = await admin.put(`/api/admin/users/${rm.body.id}/scopes`, { scopes: [{ scope_kind: 'family_group', scope_id: g1.id }] });
    expect(set.body).toHaveLength(1);
    const db = { query };
    expect(await resolveAccounts(db, { id: rm.body.id }, 'firm')).toEqual([a1.id]);
    expect(await resolveAccounts(db, { id: rm.body.id }, 'account', a2.id)).toEqual([]);
    expect(await resolveAccounts(db, { id: admin.user.id }, 'firm')).toEqual([a1.id, a2.id]);
    const missing = await admin.put(`/api/admin/users/${rm.body.id}/scopes`, { scopes: [{ scope_kind: 'strategy' }] });
    expect(missing.status).toBe(400);
  });

  it('edits parameters and reads them typed', async () => {
    const list = await admin.get('/api/parameters', { q: 'equity_long_term_days' });
    const p = list.body.rows[0];
    expect(await getParam({ query }, 'equity_long_term_days')).toBe(365);
    await admin.put(`/api/parameters/${p.id}`, { value: '366' });
    expect(await getParam({ query }, 'equity_long_term_days')).toBe(366);
    await admin.put(`/api/parameters/${p.id}`, { value: '365' });
    expect((await admin.delete(`/api/parameters/${p.id}`)).status).toBe(422);
    expect(await getParam({ query }, 'no_such_key', 'fallback')).toBe('fallback');
  });

  it('records changes in the audit log and lists pending approvals', async () => {
    const maker = await loginAs('operations');
    const d = await maker.post('/api/distributors', { code: 'DA1', name: 'Coastal Partners' });
    const log = await admin.get('/api/admin/audit-log', { entity: 'distributor', entity_id: d.body.id });
    expect(log.body.rows[0].action).toBe('create');
    expect(log.body.rows[0].user_login).toBe(maker.user.login);

    const pending = await admin.get('/api/approvals/pending');
    const row = pending.body.rows.find((r) => r.resource === 'distributors' && r.id === d.body.id);
    expect(row.label).toBe('Coastal Partners');
    expect(row.can_decide).toBe(true);
    const own = await maker.get('/api/approvals/pending');
    expect(own.body.rows.find((r) => r.id === d.body.id).can_decide).toBe(false);
    const summary = await admin.get('/api/approvals/summary');
    expect(summary.body.find((s) => s.resource === 'distributors').pending).toBeGreaterThan(0);
  });

  it('checks a parameter value against its type and stores it in a standard form', async () => {
    // Parameters of the foundation migrations, plus one of each remaining type added for the test (other modules'
    // parameters are not there when this module is tested on its own).
    await query(`insert into parameter (category, key, value, data_type) values
      ('General', 'test_hurdle_pct', '6.5', 'decimal'), ('General', 'test_cutover_date', '2025-04-01', 'date'), ('General', 'test_footer', 'Sample footer', 'text')`);
    const byKey = async (key) => (await admin.get('/api/parameters', { q: key })).body.rows.find((r) => r.key === key);
    const bad = async (key, value) => {
      const res = await admin.put(`/api/parameters/${(await byKey(key)).id}`, { value });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe(`${key}: ${res.body.error.details[0].message}`);
      expect(res.body.error.details).toHaveLength(1);
      expect(res.body.error.details[0].path).toBe('value');
      return res.body.error.details[0].message;
    };
    const ok = async (key, value) => (await admin.put(`/api/parameters/${(await byKey(key)).id}`, { value })).body.value;
    try {
      expect(await bad('equity_long_term_days', '12.5')).toBe('Must be a whole number');
      expect(await bad('equity_long_term_days', 'a year')).toBe('Must be a whole number');
      expect(await bad('test_hurdle_pct', '6,5')).toBe('Must be a number');
      expect(await bad('allow_self_approval', 'yes')).toBe('Must be true or false');
      expect(await bad('default_lot_method', 'cheapest')).toBe('Must be one of: fifo, lifo, average, highest_cost');
      expect(await bad('test_cutover_date', '01/04/2025')).toBe('Must be a date (YYYY-MM-DD)');
      expect(await bad('test_cutover_date', '2025-02-30')).toBe('Must be a date (YYYY-MM-DD)');
      // Nothing was changed by the refused saves.
      expect(await getParam({ query }, 'equity_long_term_days')).toBe(365);
      expect(await getParam({ query }, 'default_lot_method')).toBe('fifo');
      expect(await getParam({ query }, 'allow_self_approval')).toBe(false);

      expect(await ok('test_hurdle_pct', ' 7.25 ')).toBe('7.25');
      expect(await ok('allow_self_approval', 'TRUE')).toBe('true');
      expect(await getParam({ query }, 'allow_self_approval')).toBe(true);
      expect(await ok('default_lot_method', 'lifo')).toBe('lifo');
      expect(await ok('test_cutover_date', '2025-05-01')).toBe('2025-05-01');
      expect(await ok('test_footer', 'Any text at all')).toBe('Any text at all');
      expect(await ok('test_footer', '')).toBeNull(); // an empty value is allowed: readers fall back to their default
    } finally {
      await query("delete from parameter where key like 'test\\_%'");
      await query("update parameter set value = 'false' where key = 'allow_self_approval'");
      await query("update parameter set value = 'fifo' where key = 'default_lot_method'");
    }
    // Parameters cannot be created here, and only an administrator changes them.
    expect((await admin.post('/api/parameters', { value: 'x' })).status).toBe(422);
    expect((await (await loginAs('operations')).put(`/api/parameters/${(await byKey('base_currency')).id}`, { value: 'x' })).status).toBe(403);
  });

  it('honours allow_self_approval in generic approvals (off by default)', async () => {
    const both = await loginAs('operations', 'checker');
    const d = await both.post('/api/distributors', { code: 'DSA1', name: 'Self Approved Partners' });
    const refused = await both.post(`/api/distributors/${d.body.id}/approve`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('You cannot approve or reject your own change');
    expect((await both.get('/api/approvals/pending')).body.rows.find((r) => r.id === d.body.id && r.resource === 'distributors').can_decide).toBe(false);
    await query("update parameter set value = 'true' where key = 'allow_self_approval'");
    try {
      expect((await both.get('/api/approvals/pending')).body.rows.find((r) => r.id === d.body.id && r.resource === 'distributors').can_decide).toBe(true);
      const allowed = await both.post(`/api/distributors/${d.body.id}/approve`);
      expect(allowed.status).toBe(200);
      expect(allowed.body).toMatchObject({ approval_status: 'approved', approved_by: both.user.id });
      // The role is still needed: the parameter only lifts the "not your own change" rule.
      const maker = await loginAs('operations');
      const other = await maker.post('/api/distributors', { code: 'DSA2', name: 'Other Partners' });
      expect((await maker.post(`/api/distributors/${other.body.id}/approve`)).status).toBe(403);
    } finally {
      await query("update parameter set value = 'false' where key = 'allow_self_approval'");
    }
  });

  it('lets compliance look up users and list audit actions, and audits user changes with balanced before and after', async () => {
    const compliance = await loginAs('compliance');
    const u = await admin.post('/api/admin/users', { login: 'asha.rm', name: 'Asha Menon', roles: ['viewer'], password: 'a-long-password' });
    const found = await compliance.get('/api/admin/users/lookup', { q: 'asha' });
    expect(found.status).toBe(200);
    expect(found.body).toEqual([{ id: u.body.id, label: 'Asha Menon (asha.rm)', login: 'asha.rm', name: 'Asha Menon', active: true }]);
    expect((await compliance.get('/api/admin/users/lookup', { id: u.body.id })).body).toHaveLength(1);
    // The full user list and user details stay with administrators.
    expect((await compliance.get('/api/admin/users')).status).toBe(403);
    expect((await compliance.get(`/api/admin/users/${u.body.id}`)).status).toBe(403);
    expect((await (await loginAs('viewer')).get('/api/admin/users/lookup')).status).toBe(403);

    await admin.put(`/api/admin/users/${u.body.id}`, { roles: ['viewer', 'relationship_manager'], name: 'Asha K Menon' });
    const g = await makeFamilyGroup();
    await admin.put(`/api/admin/users/${u.body.id}/scopes`, { scopes: [{ scope_kind: 'family_group', scope_id: g.id }] });
    await admin.put(`/api/admin/users/${u.body.id}/scopes`, { scopes: [{ scope_kind: 'firm' }] });
    const log = (await compliance.get('/api/admin/audit-log', { entity: 'app_user', entity_id: u.body.id })).body.rows;
    const update = log.find((r) => r.action === 'update');
    expect(Object.keys(update.before).sort()).toEqual(Object.keys(update.after).sort());
    expect(update.before).toMatchObject({ name: 'Asha Menon', roles: ['viewer'], active: true });
    expect(update.after).toMatchObject({ name: 'Asha K Menon', roles: ['viewer', 'relationship_manager'], active: true });
    const scopes = log.filter((r) => r.action === 'set_scopes'); // newest first
    expect(scopes.map((r) => [r.before, r.after])).toEqual([
      [{ scopes: [{ scope_kind: 'family_group', scope_id: g.id }] }, { scopes: [{ scope_kind: 'firm', scope_id: null }] }],
      [{ scopes: [] }, { scopes: [{ scope_kind: 'family_group', scope_id: g.id }] }],
    ]);

    const actions = await compliance.get('/api/admin/audit-log/actions');
    expect(actions.status).toBe(200);
    expect(actions.body).toEqual([...actions.body].sort());
    expect(actions.body).toEqual(expect.arrayContaining(['create', 'update', 'set_scopes']));
    expect((await compliance.get('/api/admin/audit-log/actions', { entity: 'app_user' })).body).toEqual(expect.arrayContaining(['set_scopes']));
    expect((await compliance.get('/api/admin/audit-log/actions', { entity: 'distributor' })).body).not.toContain('set_scopes');
    expect((await (await loginAs('viewer')).get('/api/admin/audit-log/actions')).status).toBe(403);
  });
});

describe('security posture', () => {
  it('summarises the settings for an administrator only, without any secret', async () => {
    // Start from the shipped settings: a test file run earlier may have left two-step sign-in required.
    await query("update parameter set value = '' where key = 'mfa_required_roles'");
    await query("update parameter set value = 'true' where key = 'second_approval_required'");
    const admin = await api();
    const ops = await loginAs('operations');
    expect((await ops.get('/api/admin/security-posture')).status).toBe(403);
    expect((await (await loginAs('compliance')).get('/api/admin/security-posture')).status).toBe(403);

    const { rows: [{ n: active }] } = await query('select count(*)::int as n from app_user where active');
    const { rows: [{ n: admins }] } = await query("select count(*)::int as n from app_user where active and 'admin' = any(roles)");
    const res = await admin.get('/api/admin/security-posture');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      production: false, second_approval_required: true, mfa_required_roles: [], sso_configured: false, password_sign_in_allowed: true,
      data_key_present: false, active_users: active, users_without_mfa: active, admins_without_mfa: admins,
    });

    // It follows the parameters and who has set up two-step sign-in.
    await query("update parameter set value = 'false' where key = 'second_approval_required'");
    await query("update parameter set value = 'admin, operations' where key = 'mfa_required_roles'");
    await query('insert into user_mfa (user_id, secret, enabled_at) values ($1, $2, now())', [admin.user.id, 'not-a-real-secret']);
    try {
      expect((await admin.get('/api/admin/security-posture')).body).toMatchObject({
        second_approval_required: false, mfa_required_roles: ['admin', 'operations'], users_without_mfa: active - 1, admins_without_mfa: admins - 1,
      });
    } finally {
      await query("update parameter set value = 'true' where key = 'second_approval_required'");
      await query("update parameter set value = '' where key = 'mfa_required_roles'");
      await query('delete from user_mfa where user_id = $1', [admin.user.id]);
    }
  });
});
