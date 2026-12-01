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
});
