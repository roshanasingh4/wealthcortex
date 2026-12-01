import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';
import { storeSeries } from './service.js';

const db = { query };
const RANGE = { from: '2025-04-30', to: AS_OF };
let admin; let ops; let viewer; let rm; let s; let northComposite; let southComposite;

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  // A relationship manager limited to the South family (account C only).
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });

  // Stored series, as the batch writes them: one per account, plus one for the North family and one for the firm.
  await withTx(async (tx) => {
    await storeSeries(tx, 'account', s.a.id, [s.a.id], RANGE.from, RANGE.to);
    await storeSeries(tx, 'account', s.c.id, [s.c.id], RANGE.from, RANGE.to);
    await storeSeries(tx, 'family_group', s.north.id, [s.a.id, s.b.id], RANGE.from, RANGE.to);
    await storeSeries(tx, 'firm', 0, [s.a.id, s.b.id, s.c.id], RANGE.from, RANGE.to);
  });
  northComposite = (await admin.post('/api/composites', { code: 'CMP-N', name: 'North composite' })).body;
  southComposite = (await admin.post('/api/composites', { code: 'CMP-S', name: 'South composite' })).body;
  await admin.post('/api/composite-members', { composite_id: northComposite.id, account_id: s.a.id, entry_date: '2025-04-01' });
  await admin.post('/api/composite-members', { composite_id: southComposite.id, account_id: s.c.id, entry_date: '2025-04-01' });
});

describe('performance: per-client isolation', () => {
  it('computed results cover only the accounts the user may see', async () => {
    const mine = (await rm.get('/api/performance/returns', { ...RANGE })).body;
    expect(mine.rows.map((r) => r.account_code)).toEqual(['ACC']);
    const asked = (await rm.get('/api/performance/returns', { ...RANGE, scope_kind: 'account', scope_id: s.a.id })).body;
    expect(asked.rows).toEqual([]);
    expect((await rm.get('/api/performance/summary', { as_of: AS_OF })).body.accounts).toBe(1);
  });

  it('stored series are read only for a scope the user may see in full', async () => {
    const adminA = (await admin.get('/api/performance/series', { ...RANGE, scope_kind: 'account', scope_id: s.a.id })).body;
    expect(adminA.stored).toBe(true);
    expect(adminA.rows.length).toBeGreaterThan(5);
    // Another client's account or family by id: 404, like a scope that does not exist.
    expect((await rm.get('/api/performance/series', { ...RANGE, scope_kind: 'account', scope_id: s.a.id })).status).toBe(404);
    expect((await rm.get('/api/performance/series', { ...RANGE, scope_kind: 'family_group', scope_id: s.north.id })).status).toBe(404);
    expect((await rm.get('/api/performance/series', { ...RANGE, scope_kind: 'account', scope_id: 99999999 })).status).toBe(404);
    // The firm series is the whole firm's return; a limited user gets their own accounts, computed, instead.
    const firmForAdmin = (await admin.get('/api/performance/series', { ...RANGE })).body;
    const firmForRm = (await rm.get('/api/performance/series', { ...RANGE })).body;
    const own = (await rm.get('/api/performance/series', { ...RANGE, scope_kind: 'account', scope_id: s.c.id })).body;
    expect(firmForAdmin.stored).toBe(true);
    expect(firmForRm.stored).toBe(false);
    expect(own.stored).toBe(true);
    const last = (rows) => Number(rows[rows.length - 1].linked_index).toFixed(6);
    expect(last(firmForRm.rows)).toBe(last(own.rows));
    expect(last(firmForRm.rows)).not.toBe(last(firmForAdmin.rows));
  });

  it('composites: a limited user sees and reads only composites made of their own accounts', async () => {
    expect((await rm.get('/api/composites')).body.rows.map((c) => c.code)).toEqual(['CMP-S']);
    expect((await rm.get(`/api/composites/${northComposite.id}`)).status).toBe(404);
    expect((await rm.get('/api/composite-members')).body.rows.map((m) => m.account_id)).toEqual([s.c.id]);
    expect((await rm.get(`/api/performance/composites/${northComposite.id}/returns`, { to: AS_OF })).status).toBe(404);
    expect((await rm.get('/api/performance/composites/99999999/returns', { to: AS_OF })).status).toBe(404);
    expect((await rm.get(`/api/performance/composites/${southComposite.id}/returns`, { to: AS_OF })).status).toBe(200);
    expect((await admin.get(`/api/performance/composites/${northComposite.id}/returns`, { to: AS_OF })).body.composite.code).toBe('CMP-N');
    const report = getReport('composite-performance');
    await expect(report.run(db, { user: rm.user, params: { composite_id: northComposite.id, to: AS_OF } })).rejects.toMatchObject({ status: 404 });
    expect((await report.run(db, { user: rm.user, params: { composite_id: southComposite.id, to: AS_OF } })).title).toMatch(/South composite/);
  });

  it('a limited user cannot put accounts into, or change, a composite that holds other clients', async () => {
    const fm = await loginAs('fund_manager');
    await insert(db, 'user_scope', { user_id: fm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    expect((await fm.post('/api/composite-members', { composite_id: northComposite.id, account_id: s.c.id, entry_date: '2025-05-01' })).status).toBe(404);
    expect((await fm.post('/api/composite-members', { composite_id: southComposite.id, account_id: s.a.id, entry_date: '2025-05-01' })).status).toBe(403);
    expect((await fm.put(`/api/composites/${northComposite.id}`, { name: 'Renamed' })).status).toBe(404);
    expect((await fm.delete(`/api/composites/${northComposite.id}`)).status).toBe(404);
    expect((await query('select name from composite where id = $1', [northComposite.id])).rows[0].name).toBe('North composite');
    expect((await query('select count(*)::int as n from composite_member where composite_id = $1', [northComposite.id])).rows[0].n).toBe(1);
  });
});

describe('performance: roles', () => {
  it('the batch is for administrators and operations, and never for a user limited to some clients', async () => {
    for (const role of ['viewer', 'fund_manager', 'relationship_manager', 'compliance', 'checker', 'dealer']) {
      expect((await (await loginAs(role)).post('/api/performance/batch', RANGE)).status).toBe(403);
    }
    const limitedOps = await loginAs('operations');
    await insert(db, 'user_scope', { user_id: limitedOps.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    expect((await limitedOps.post('/api/performance/batch', RANGE)).status).toBe(403);
    const ok = await ops.post('/api/performance/batch', { from: '2025-05-14', to: AS_OF });
    expect(ok.status).toBe(200);
    const log = (await query("select action, user_id from audit_log where entity = 'job_run' and entity_id = $1", [ok.body.job_run_id])).rows;
    expect(log).toEqual([{ action: 'performance_batch', user_id: ops.user.id }]);
  });

  it('a viewer cannot change composites', async () => {
    expect((await viewer.post('/api/composites', { code: 'X', name: 'X' })).status).toBe(403);
    expect((await viewer.put(`/api/composites/${southComposite.id}`, { name: 'X' })).status).toBe(403);
    expect((await viewer.delete(`/api/composites/${southComposite.id}`)).status).toBe(403);
    expect((await viewer.post('/api/composite-members', { composite_id: southComposite.id, account_id: s.c.id, entry_date: '2025-06-01' })).status).toBe(403);
  });
});

describe('performance: bounded work and safe output', () => {
  it('date ranges are capped on every synchronous route', async () => {
    const long = { from: '1900-01-01', to: AS_OF };
    for (const path of ['returns', 'history', 'by-asset-class', 'by-security', 'contribution', 'attribution', 'risk', 'series', 'audit']) {
      expect([path, (await admin.get(`/api/performance/${path}`, long)).status]).toEqual([path, 400]);
    }
    expect((await admin.get('/api/performance/summary', { as_of: AS_OF, chart_from: '1900-01-01' })).status).toBe(400);
    expect((await admin.get(`/api/performance/composites/${southComposite.id}/returns`, long)).status).toBe(400);
    expect((await ops.post('/api/performance/batch', long)).status).toBe(400);
    const report = getReport('performance-audit');
    await expect(report.run(db, { accountIds: [s.c.id], user: admin.user, params: long })).rejects.toMatchObject({ status: 400 });
    await expect(getReport('composite-performance').run(db, { user: admin.user, params: { composite_id: southComposite.id, ...long } })).rejects.toMatchObject({ status: 400 });
  });

  it('options come from fixed lists', async () => {
    expect((await admin.get('/api/performance/returns', { ...RANGE, method: 'constructor' })).status).toBe(400);
    expect((await admin.get('/api/performance/by-asset-class', { ...RANGE, level: '__proto__' })).status).toBe(400);
    expect((await admin.get('/api/performance/history', { ...RANGE, frequency: 'toString' })).status).toBe(400);
    expect((await admin.get('/api/performance/returns', { ...RANGE, scope_kind: 'constructor' })).status).toBe(400);
  });

  it('benchmark weights are a short list of codes and numbers', async () => {
    const code = (await query('select code from asset_class order by id limit 1')).rows[0].code;
    const get = (weights) => admin.get('/api/performance/attribution', { ...RANGE, benchmark_weights: JSON.stringify(weights) });
    expect((await get(Array.from({ length: 201 }, () => ({ asset_class_code: 'EQUITY', weight: '1' })))).status).toBe(400);
    expect((await get([{ asset_class_code: 'x'.repeat(300), weight: '1' }])).status).toBe(400);
    expect((await get([{ asset_class_code: 'EQUITY', weight: '9'.repeat(60) }])).status).toBe(400);
    expect((await get([{ asset_class_code: code, weight: '60', return: '0.02' }])).status).toBe(200);
  });

  it('the CSV download is an attachment that browsers will not render, with spreadsheet-safe cells', async () => {
    const res = await admin.get('/api/performance/audit', { ...RANGE, format: 'csv', scope_kind: 'account', scope_id: s.c.id });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="performance-audit-${RANGE.from}-to-${RANGE.to}.csv"`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    const lines = res.text.trim().split('\n');
    expect(lines[0]).toBe('Date,Opening value,Capital flow,Expenses,Closing value,Daily return %,Linked index');
    // Numbers stay numbers (a negative return is not turned into text), and no cell starts a formula.
    for (const line of lines.slice(1)) for (const cell of line.split(',')) expect(cell).toMatch(/^(-?\d+(\.\d+)?|\d{4}-\d{2}-\d{2}|)$/);
  });
});
