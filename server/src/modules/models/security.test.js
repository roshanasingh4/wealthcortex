// Security behaviour of the models module: roles, per-client isolation of runs and assignments, maker-checker,
// mass assignment, bounded inputs and the audit trail.
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { insert, query } from '../../db.js';
import { api, getApp, loginAs, makeAccount, resetDb, seedBasics } from '../../../test/helpers.js';
import { buy, fundedAccount, pricedSecurity } from '../orders/factories.js';

const db = { query };
let base; let x; let y; let admin; let manager; let checker; let viewer; let mine; let theirs; let limited; let model;

async function restricted(roles, accounts) {
  const client = await loginAs(...roles);
  for (const a of accounts) await insert(db, 'user_scope', { user_id: client.user.id, scope_kind: 'account', scope_id: a.id });
  return client;
}
const payload = (code, o = {}) => ({
  code, name: `${code} model`, kind: 'static',
  versions: [{ effective_date: '2025-01-01', lines: [{ security_id: x.id, weight_pct: '50' }, { security_id: y.id, weight_pct: '40' }, { line_kind: 'cash', weight_pct: '10' }] }],
  ...o,
});
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;
async function holder(o = {}) {
  const a = await fundedAccount(100000, o);
  await buy(a, x, 500, 100);
  return a;
}

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  x = base.equity;
  await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 100, 'manual')", [x.id]);
  y = await pricedSecurity(200, { name: 'Beta Finance' });
  admin = await api();
  manager = await loginAs('fund_manager');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  mine = await holder({ name: 'Covered Client', strategy_id: base.strategy.id });
  theirs = await holder({ name: 'Other Client', strategy_id: base.strategy.id });
  limited = await restricted(['fund_manager', 'operations', 'relationship_manager', 'checker'], [mine]);
  model = (await manager.post('/api/models', payload('CORE'))).body;
  expect((await checker.post(`/api/models/${model.id}/approve`)).status).toBe(200);
  for (const [scope_kind, scope_id] of [['account', mine.id], ['account', theirs.id], ['strategy', base.strategy.id]]) {
    expect((await manager.post('/api/model-assignments', { model_id: model.id, scope_kind, scope_id, valid_from: '2025-01-01' })).status).toBe(201);
  }
});

describe('roles', () => {
  it('a viewer cannot change models, preferences, assignments or runs', async () => {
    const run = (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: mine.id, as_of: '2025-01-31' })).body;
    const calls = [
      ['post', '/api/models', payload('VIEW')], ['put', `/api/models/${model.id}`, { name: 'x' }], ['delete', `/api/models/${model.id}`],
      ['post', `/api/models/${model.id}/versions/${model.versions[0].id}/clone`, { effective_date: '2026-01-01' }],
      ['post', `/api/models/${model.id}/approve`], ['post', `/api/models/${model.id}/reject`, { reason: 'x' }],
      ['post', '/api/models/preferences', { name: 'x', lines: [] }], ['put', '/api/models/preferences/1', { name: 'x' }], ['delete', '/api/models/preferences/1'],
      ['post', '/api/model-assignments', {}], ['post', '/api/allocation-preference-assignments', {}], ['post', '/api/model-headers', {}],
      ['post', '/api/rebalance/preview', {}], ['post', `/api/rebalance/runs/${run.id}/create-orders`], ['post', `/api/rebalance/runs/${run.id}/discard`],
      ['post', '/api/rebalance/tools/raise-cash', { account_id: mine.id, amount: 1 }], ['post', '/api/rebalance/tools/swap', {}], ['post', '/api/rebalance/tools/deploy-cash', {}],
    ];
    for (const [method, url, body] of calls) expect([url, (await viewer[method](url, body)).status]).toEqual([url, 403]);
    // Compliance and checkers read; they do not launch rebalances.
    expect((await (await loginAs('compliance')).post('/api/rebalance/preview', {})).status).toBe(403);
    expect((await checker.post('/api/rebalance/tools/deploy-cash', {})).status).toBe(403);
    await manager.post(`/api/rebalance/runs/${run.id}/discard`);
  });
});

describe('per-client isolation: rebalance runs', () => {
  let firmRun; let ownRun;

  beforeAll(async () => {
    firmRun = (await manager.post('/api/rebalance/preview', { as_of: '2025-01-31' })).body;
    expect(firmRun.accounts.map((a) => a.account_id)).toEqual(expect.arrayContaining([mine.id, theirs.id]));
  });

  it('a run that covers another client is a 404 by id, on every action, and is left out of the list', async () => {
    for (const id of [firmRun.id, 99999999]) {
      expect((await limited.get(`/api/rebalance/runs/${id}`)).status).toBe(404);
      expect((await limited.post(`/api/rebalance/runs/${id}/create-orders`)).status).toBe(404);
      expect((await limited.post(`/api/rebalance/runs/${id}/create-orders`, { proposal_ids: [firmRun.accounts[0].lines[0].id] })).status).toBe(404);
      expect((await limited.post(`/api/rebalance/runs/${id}/discard`)).status).toBe(404);
    }
    expect((await query('select status from rebalance_run where id = $1', [firmRun.id])).rows[0].status).toBe('draft');
    expect((await query('select count(*)::int as n from trade_order')).rows[0].n).toBe(0);
    expect((await limited.get('/api/rebalance/runs')).body.rows.map((r) => r.id)).not.toContain(firmRun.id);
    expect((await manager.get('/api/rebalance/runs')).body.rows.map((r) => r.id)).toContain(firmRun.id);
  });

  it('a run skipped accounts are part of it: a run that only names another client as skipped is hidden too', async () => {
    const noModel = await makeAccount({ name: 'No Model Client' });
    const scoped = await restricted(['fund_manager'], [mine]);
    const run = (await manager.post('/api/rebalance/preview', { as_of: '2025-01-31', scope_kind: 'account', scope_id: noModel.id })).body;
    expect(run.summary.skipped_accounts).toMatchObject([{ account_id: noModel.id }]);
    expect((await scoped.get(`/api/rebalance/runs/${run.id}`)).status).toBe(404);
    expect((await scoped.get('/api/rebalance/runs')).body.rows.map((r) => r.id)).not.toContain(run.id);
  });

  it('a limited user previews only their own accounts and can work with that run', async () => {
    const res = await limited.post('/api/rebalance/preview', { as_of: '2025-01-31' });
    expect(res.status).toBe(201);
    ownRun = res.body;
    expect(ownRun.accounts.map((a) => a.account_id)).toEqual([mine.id]);
    expect((await limited.get(`/api/rebalance/runs/${ownRun.id}`)).status).toBe(200);
    // Their list holds their own run and any run by a colleague that covers only their client; never the firm-wide one.
    const listed = (await limited.get('/api/rebalance/runs')).body.rows.map((r) => r.id);
    expect(listed).toContain(ownRun.id);
    expect(listed).not.toContain(firmRun.id);
    for (const id of listed) expect((await limited.get(`/api/rebalance/runs/${id}`)).body.accounts.every((a) => a.account_id === mine.id)).toBe(true);
    expect((await limited.post('/api/rebalance/tools/raise-cash', { account_id: theirs.id, amount: 100, as_of: '2025-01-31' })).status).toBe(404);
    expect((await limited.post('/api/rebalance/preview', { as_of: '2025-01-31', scope_kind: 'account', scope_id: theirs.id })).body.accounts).toEqual([]);
    expect((await limited.get(`/api/models/for-account/${theirs.id}`)).status).toBe(404);
  });

  it('a proposal id from another run is not accepted for this run', async () => {
    const foreign = firmRun.accounts.flatMap((a) => a.lines).filter((l) => l.trade_side).map((l) => l.id);
    expect(foreign.length).toBeGreaterThan(0);
    const res = await limited.post(`/api/rebalance/runs/${ownRun.id}/create-orders`, { proposal_ids: foreign });
    expect(res.status).toBe(400);
    expect((await query('select count(*)::int as n from trade_order')).rows[0].n).toBe(0);
    expect((await limited.post(`/api/rebalance/runs/${ownRun.id}/create-orders`, { proposal_ids: Array.from({ length: 5001 }, (_, i) => i + 1) })).status).toBe(400);
    expect((await limited.post(`/api/rebalance/runs/${ownRun.id}/create-orders`, { proposal_ids: ['x'] })).status).toBe(400);
  });

  it('previewing, creating orders and discarding are audited with the acting user', async () => {
    const made = await limited.post(`/api/rebalance/runs/${ownRun.id}/create-orders`);
    expect(made.status).toBe(201);
    expect(new Set(made.body.orders.map((o) => o.account_id))).toEqual(new Set([mine.id]));
    expect((await auditOf('rebalance_run', ownRun.id)).map((a) => [a.action, a.user_id])).toEqual([['create', limited.user.id], ['create_orders', limited.user.id]]);
    expect((await manager.post(`/api/rebalance/runs/${firmRun.id}/discard`)).status).toBe(200);
    expect((await auditOf('rebalance_run', firmRun.id)).map((a) => [a.action, a.user_id])).toEqual([['create', manager.user.id], ['discard', manager.user.id]]);
  });
});

describe('per-client isolation: assignments and firm-level models', () => {
  it('assignments of other clients, and of whole strategies, are hidden in every list and by id', async () => {
    const all = (await manager.get('/api/models/assignments')).body.rows;
    expect(all).toHaveLength(3);
    const foreign = all.find((a) => a.scope_kind === 'account' && a.scope_id === theirs.id);
    const own = all.find((a) => a.scope_kind === 'account' && a.scope_id === mine.id);

    expect((await limited.get('/api/models/assignments')).body.rows.map((a) => a.id)).toEqual([own.id]);
    expect((await limited.get('/api/models/assignments', { scope_kind: 'account', scope_id: theirs.id })).body.rows).toEqual([]);
    const seen = (await limited.get(`/api/models/${model.id}`)).body;
    expect(seen.assignments.map((a) => a.id)).toEqual([own.id]);
    expect(seen.assignment_count).toBe(1);
    expect((await limited.get('/api/models')).body.rows.find((m) => m.id === model.id).assignment_count).toBe(1);
    expect(JSON.stringify((await limited.get('/api/models/assignments')).body)).not.toContain('Other Client');

    expect((await limited.get('/api/model-assignments')).body.rows.map((a) => a.id)).toEqual([own.id]);
    expect((await limited.get(`/api/model-assignments/${foreign.id}`)).status).toBe(404);
    expect((await limited.put(`/api/model-assignments/${foreign.id}`, { valid_from: '2025-02-01' })).status).toBe(404);
    expect((await limited.delete(`/api/model-assignments/${foreign.id}`)).status).toBe(404);
    expect((await limited.post('/api/model-assignments', { model_id: model.id, scope_kind: 'account', scope_id: theirs.id, valid_from: '2025-03-01' })).status).toBe(403);
    expect((await limited.post('/api/model-assignments', { model_id: model.id, scope_kind: 'strategy', scope_id: base.strategy.id, valid_from: '2025-03-01' })).status).toBe(403);
    expect((await limited.put(`/api/model-assignments/${own.id}`, { scope_id: theirs.id })).status).toBe(403);
    expect((await limited.post('/api/model-assignments', { model_id: model.id, scope_kind: 'account', scope_id: mine.id, valid_from: '2025-03-01' })).status).toBe(201);
    expect((await query('select count(*)::int as n from model_assignment')).rows[0].n).toBe(4);
  });

  it('allocation preference assignments follow the same rule, and a preference used by other clients cannot be changed', async () => {
    const classes = (await query("select id from asset_class where code in ('EQ', 'CASH') order by code")).rows;
    const lines = [{ asset_class_id: classes[0].id, target_pct: '10' }, { asset_class_id: classes[1].id, target_pct: '90' }];
    const pref = (await manager.post('/api/models/preferences', { name: 'Balanced', lines })).body;
    const assign = (scope_id) => manager.post('/api/allocation-preference-assignments', { allocation_preference_id: pref.id, scope_kind: 'account', scope_id, valid_from: '2025-01-01' });
    const own = (await assign(mine.id)).body;
    const foreign = (await assign(theirs.id)).body;

    const seen = (await limited.get(`/api/models/preferences/${pref.id}`)).body;
    expect(seen.assignments.map((a) => a.id)).toEqual([own.id]);
    expect((await limited.get('/api/models/preferences')).body.rows.find((p) => p.id === pref.id).assignment_count).toBe(1);
    expect((await limited.get('/api/allocation-preference-assignments')).body.rows.map((a) => a.id)).toEqual([own.id]);
    expect((await limited.get(`/api/allocation-preference-assignments/${foreign.id}`)).status).toBe(404);
    expect((await limited.delete(`/api/allocation-preference-assignments/${foreign.id}`)).status).toBe(404);
    expect((await limited.post('/api/allocation-preference-assignments', { allocation_preference_id: pref.id, scope_kind: 'account', scope_id: theirs.id, valid_from: '2025-02-01' })).status).toBe(403);

    // The preference drives another client's allocation report, so a user limited to one client may not rewrite or delete it.
    expect((await limited.put(`/api/models/preferences/${pref.id}`, { name: 'Changed', lines: [{ asset_class_id: classes[0].id, target_pct: '100' }] })).status).toBe(403);
    expect((await limited.delete(`/api/models/preferences/${pref.id}`)).status).toBe(403);
    expect((await query('select name from allocation_preference where id = $1', [pref.id])).rows[0].name).toBe('Balanced');
    // One of their own, used only by their own client, is theirs to manage.
    const theirOwn = await limited.post('/api/models/preferences', { name: 'Own preference', lines });
    expect(theirOwn.status).toBe(201);
    expect((await limited.put(`/api/models/preferences/${theirOwn.body.id}`, { name: 'Own preference 2' })).status).toBe(200);
    expect((await limited.delete(`/api/models/preferences/${theirOwn.body.id}`)).status).toBe(204);
  });

  it('a model is firm-wide: a user limited to some clients cannot create, change, clone, delete or decide on one', async () => {
    const pending = (await manager.post('/api/models', payload('PEND'))).body;
    expect((await limited.post('/api/models', payload('LIM'))).status).toBe(403);
    expect((await limited.put(`/api/models/${model.id}`, { name: 'Hijacked' })).status).toBe(403);
    expect((await limited.put(`/api/model-headers/${model.id}`, { name: 'Hijacked' })).status).toBe(403);
    expect((await limited.post('/api/model-headers', { code: 'LIMH', name: 'x' })).status).toBe(403);
    expect((await limited.post(`/api/models/${model.id}/versions/${model.versions[0].id}/clone`, { effective_date: '2026-01-01' })).status).toBe(403);
    expect((await limited.delete(`/api/models/${pending.id}`)).status).toBe(403);
    expect((await limited.delete(`/api/model-headers/${pending.id}`)).status).toBe(403);
    expect((await limited.post(`/api/models/${pending.id}/approve`)).status).toBe(403);
    expect((await query('select name, approval_status from model where id = $1', [model.id])).rows[0]).toEqual({ name: 'CORE model', approval_status: 'approved' });
    expect((await query('select approval_status from model where id = $1', [pending.id])).rows[0].approval_status).toBe('pending');
    expect((await limited.get(`/api/models/${model.id}`)).status).toBe(200); // reading the house model is fine
    await manager.delete(`/api/models/${pending.id}`);
  });
});

describe('maker-checker on models', () => {
  it('a maker who is also a checker cannot approve their own model by either route', async () => {
    const both = await loginAs('fund_manager', 'checker');
    const m = (await both.post('/api/models', payload('SELF'))).body;
    expect((await both.post(`/api/models/${m.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/model-headers/${m.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/models/${m.id}/reject`, { reason: 'x' })).status).toBe(403);
    expect((await query('select approval_status from model where id = $1', [m.id])).rows[0].approval_status).toBe('pending');
  });

  it('a later edit or clone by a colleague does not let the first maker approve their own lines', async () => {
    const first = await loginAs('fund_manager', 'checker');
    const second = await loginAs('fund_manager', 'checker');
    const m = (await first.post('/api/models', payload('PAIR'))).body;
    expect((await second.post(`/api/models/${m.id}/versions/${m.versions[0].id}/clone`, { effective_date: '2025-06-01' })).status).toBe(201);
    expect((await first.post(`/api/models/${m.id}/approve`)).status).toBe(403);
    expect((await second.post(`/api/models/${m.id}/approve`)).status).toBe(403);
    expect((await first.post(`/api/model-headers/${m.id}/approve`)).status).toBe(403);
    expect((await checker.post(`/api/models/${m.id}/approve`)).status).toBe(200);

    // After an approval the slate is clean: the first user rewrites the lines, the second touches the header, and neither may approve.
    const lines = [{ security_id: x.id, weight_pct: '90' }, { line_kind: 'cash', weight_pct: '10' }];
    expect((await first.put(`/api/models/${m.id}`, { versions: [{ effective_date: '2025-07-01', lines }] })).status).toBe(200);
    expect((await second.put(`/api/model-headers/${m.id}`, { notes: 'Looks fine' })).status).toBe(200);
    expect((await first.post(`/api/models/${m.id}/approve`)).status).toBe(403);
    expect((await first.post(`/api/model-headers/${m.id}/approve`)).status).toBe(403);

    // A clone is a change too, and its maker stays a maker when somebody else edits the header afterwards.
    expect((await checker.post(`/api/models/${m.id}/approve`)).status).toBe(200);
    const version = (await first.get(`/api/models/${m.id}`)).body.versions[0];
    expect((await first.post(`/api/models/${m.id}/versions/${version.id}/clone`, { effective_date: '2025-09-01' })).status).toBe(201);
    expect((await second.put(`/api/model-headers/${m.id}`, { notes: 'Header only' })).status).toBe(200);
    expect((await first.post(`/api/model-headers/${m.id}/approve`)).status).toBe(403);
    expect((await first.post(`/api/models/${m.id}/approve`)).status).toBe(403);
    expect((await query('select approval_status from model where id = $1', [m.id])).rows[0].approval_status).toBe('pending');
  });

  it('two checkers deciding at once: one decision stands', async () => {
    const m = (await manager.post('/api/models', payload('RACE'))).body;
    const other = await loginAs('checker');
    const results = await Promise.all([checker.post(`/api/models/${m.id}/approve`), other.post(`/api/models/${m.id}/reject`, { reason: 'Weights look wrong' })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await auditOf('model', m.id)).filter((a) => ['approve', 'reject'].includes(a.action))).toHaveLength(1);
  });
});

describe('mass assignment and bounded inputs', () => {
  it('approval and people columns in the body are ignored', async () => {
    const res = await manager.post('/api/models', payload('MASS', { approval_status: 'approved', approved_by: admin.user.id, approved_at: '2025-01-01', created_by: admin.user.id, updated_by: admin.user.id, id: 424242 }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ approval_status: 'pending', approved_by: null, approved_at: null, created_by: manager.user.id, updated_by: manager.user.id });
    expect(res.body.id).not.toBe(424242);
    const put = await manager.put(`/api/models/${res.body.id}`, { name: 'Renamed', approval_status: 'approved', approved_by: manager.user.id });
    expect(put.body).toMatchObject({ name: 'Renamed', approval_status: 'pending', approved_by: null });
    const reject = await checker.post(`/api/models/${res.body.id}/reject`, { reason: { $gt: '' } });
    expect(reject.status).toBe(400);
    const line = await manager.post('/api/models', payload('MASS2', { versions: [{ effective_date: '2025-01-01', lines: [{ security_id: x.id, weight_pct: '100', model_version_id: 1, created_by: 1, id: 5 }] }] }));
    expect(line.status).toBe(201);
    expect(line.body.versions[0].lines[0]).toMatchObject({ created_by: manager.user.id, model_version_id: line.body.versions[0].id });
  });

  it('refuses payloads that are too large or the wrong shape, with a 400 rather than a crash', async () => {
    const version = (i) => ({ effective_date: `20${String(10 + Math.floor(i / 12)).padStart(2, '0')}-${String((i % 12) + 1).padStart(2, '0')}-01`, lines: [{ security_id: x.id, weight_pct: '100' }] });
    expect((await manager.post('/api/models', payload('BIG', { versions: Array.from({ length: 201 }, (_, i) => version(i)) }))).status).toBe(400);
    const manyLines = Array.from({ length: 1001 }, () => ({ line_kind: 'cash', weight_pct: '0' }));
    expect((await manager.post('/api/models', payload('BIG2', { versions: [{ effective_date: '2025-01-01', lines: manyLines }] }))).status).toBe(400);
    expect((await manager.post('/api/models', payload('BAD', { versions: [null] }))).status).toBe(400);
    expect((await manager.post('/api/models', payload('BAD2', { versions: [{ effective_date: '2025-01-01', lines: [null] }] }))).status).toBe(400);
    expect((await manager.post('/api/models', payload('BAD3', { versions: [{ effective_date: '2025-01-01', lines: 'x' }] }))).status).toBe(400);
    expect((await manager.put(`/api/models/${model.id}`)).status).toBe(200); // an empty body changes nothing but must not crash
    await checker.post(`/api/models/${model.id}/approve`);
    expect((await manager.post('/api/models/preferences', { name: 'Odd', lines: [null] })).status).toBe(400);
    expect((await manager.post('/api/models/preferences', { name: 'Odd', lines: Array.from({ length: 201 }, () => ({})) })).status).toBe(400);
    expect((await query("select count(*)::int as n from model where code like 'B%'")).rows[0].n).toBe(0);
  });

  it('rebalance options: unknown keys are dropped and __proto__ pollutes nothing', async () => {
    const app = await getApp();
    const body = `{"as_of":"2025-01-31","scope_kind":"account","scope_id":${mine.id},"options":{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"rules":[{"kind":"no_buy"}],"charges_pct":"99","sides":"buys_only","cash":"keep_current","include_accounts_with_open_orders":true}}`;
    const res = await request(app).post('/api/rebalance/preview').set('Authorization', `Bearer ${manager.token}`).set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(201);
    expect({}.polluted).toBeUndefined();
    expect(res.body.params.options).toMatchObject({ cash: 'keep_current', charges_pct: '0.25' });
    expect(res.body.params.options.polluted).toBeUndefined();
    expect(res.body.params.options.sides).not.toBe('buys_only');
    expect(res.body.params.options.rules).toBeUndefined();
    expect((await manager.post('/api/rebalance/preview', { as_of: '2025-01-31', scope_kind: '__proto__' })).status).toBe(400);
    expect((await manager.post('/api/rebalance/preview', { as_of: '2025-01-31', scope_kind: 'constructor', scope_id: 1 })).status).toBe(400);
    expect((await manager.post('/api/rebalance/preview', { as_of: '2025-01-31', options: { cash: 'toString' } })).status).toBe(400);
    expect((await manager.post('/api/rebalance/tools/raise-cash', { account_id: mine.id, amount: 100, as_of: '2025-01-31', method: 'constructor' })).status).toBe(400);
    await manager.post(`/api/rebalance/runs/${res.body.id}/discard`);
  });

  it('list filters are bound values', async () => {
    const res = await manager.get("/api/models?q=%27%3B%20drop%20table%20model%3B--&kind=static%27%20or%20%271%27=%271");
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([]);
    expect((await manager.get('/api/models', { q: '%' })).body.rows).toEqual([]);
    expect((await manager.get("/api/rebalance/runs?status=draft%27%20or%201=1--")).body.rows).toEqual([]);
    expect((await query('select count(*)::int as n from model')).rows[0].n).toBeGreaterThan(0);
  });
});
