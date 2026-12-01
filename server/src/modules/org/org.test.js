import { beforeAll, describe, expect, it } from 'vitest';
import { api, createUser, getApp, loginAs, resetDb } from '../../../test/helpers.js';
import request from 'supertest';

describe('org masters and the CRUD engine', () => {
  let admin;
  beforeAll(async () => {
    await resetDb();
    admin = await api();
  });

  it('rejects requests without a token', async () => {
    const res = await request(await getApp()).get('/api/brokers');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthenticated');
  });

  it('logs in with a password and locks after repeated failures', async () => {
    const app = await getApp();
    const user = await createUser({ login: 'maker1', roles: ['operations'] });
    const ok = await request(app).post('/api/auth/login').send({ login: 'MAKER1', password: user.password });
    expect(ok.status).toBe(200);
    expect(ok.body.user.roles).toEqual(['operations']);
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ login: 'maker1', password: 'wrong' });
    const locked = await request(app).post('/api/auth/login').send({ login: 'maker1', password: user.password });
    expect(locked.status).toBe(401);
    // A locked user gets the same answer as a wrong password, so that sign-in does not reveal which logins exist.
    expect(locked.body.error.code).toBe('invalid_login');
  });

  it('creates, lists, searches, updates and deletes a broker', async () => {
    const created = await admin.post('/api/brokers', { code: 'BRK1', name: 'Northwind Broking', default_brokerage_pct: '0.25' });
    expect(created.status).toBe(201);
    expect(created.body.default_brokerage_pct).toBe('0.250000');
    await admin.post('/api/brokers', { code: 'BRK2', name: 'Harbour Securities' });

    const list = await admin.get('/api/brokers', { q: 'north' });
    expect(list.body.total).toBe(1);
    expect(list.body.rows[0].code).toBe('BRK1');

    const lookup = await admin.get('/api/brokers', { lookup: 1 });
    expect(lookup.body).toEqual(expect.arrayContaining([{ id: created.body.id, label: 'Northwind Broking' }]));

    const updated = await admin.put(`/api/brokers/${created.body.id}`, { name: 'Northwind Broking Ltd' });
    expect(updated.body.name).toBe('Northwind Broking Ltd');
    expect(updated.body.code).toBe('BRK1');

    expect((await admin.delete(`/api/brokers/${created.body.id}`)).status).toBe(204);
    expect((await admin.get(`/api/brokers/${created.body.id}`)).status).toBe(404);
  });

  it('reports field errors and duplicate codes', async () => {
    const missing = await admin.post('/api/brokers', { code: 'BRK9' });
    expect(missing.status).toBe(400);
    expect(missing.body.error.details).toEqual([{ path: 'name', message: 'Required' }]);
    const bad = await admin.post('/api/brokers', { code: 'BRK9', name: 'X', default_brokerage_pct: 'abc' });
    expect(bad.body.error.details[0].path).toBe('default_brokerage_pct');
    const dup = await admin.post('/api/brokers', { code: 'BRK2', name: 'Again' });
    expect(dup.status).toBe(409);
  });

  it('resolves ref labels and filters by field', async () => {
    const branch = await admin.post('/api/branches', { code: 'HO', name: 'Head office' });
    await admin.post('/api/staff', { code: 'FM1', name: 'Asha Rao', role: 'fund_manager', branch_id: branch.body.id });
    await admin.post('/api/staff', { code: 'RM1', name: 'Vikram Shah', role: 'relationship_manager' });
    const fms = await admin.get('/api/staff', { role: 'fund_manager' });
    expect(fms.body.total).toBe(1);
    expect(fms.body.rows[0].branch_id__label).toBe('Head office');
  });

  it('blocks writes for viewers', async () => {
    const viewer = await loginAs('viewer');
    expect((await viewer.get('/api/brokers')).status).toBe(200);
    expect((await viewer.post('/api/brokers', { code: 'V1', name: 'Nope' })).status).toBe(403);
  });

  it('runs maker-checker on distributors', async () => {
    const maker = await loginAs('operations');
    const checker = await loginAs('checker');
    const created = await maker.post('/api/distributors', { code: 'D1', name: 'Lakeside Distribution' });
    expect(created.body.approval_status).toBe('pending');
    expect((await maker.post(`/api/distributors/${created.body.id}/approve`)).status).toBe(403);
    const noReason = await checker.post(`/api/distributors/${created.body.id}/reject`, {});
    expect(noReason.status).toBe(400);
    const approved = await checker.post(`/api/distributors/${created.body.id}/approve`);
    expect(approved.body.approval_status).toBe('approved');
    expect(approved.body.approved_by).toBe(checker.user.id);
    const again = await checker.post(`/api/distributors/${created.body.id}/approve`);
    expect(again.status).toBe(422);
    const edited = await maker.put(`/api/distributors/${created.body.id}`, { name: 'Lakeside Distribution LLP' });
    expect(edited.body.approval_status).toBe('pending');
  });

  it('describes resources for the frontend', async () => {
    const meta = await admin.get('/api/meta/resources');
    const brokers = meta.body.find((r) => r.name === 'brokers');
    expect(brokers.fields.find((f) => f.name === 'code').required).toBe(true);
    expect(meta.body.find((r) => r.name === 'distributors').approval).toBe(true);
  });
});
