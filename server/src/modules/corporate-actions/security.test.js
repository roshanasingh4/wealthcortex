// Security behaviour of the corporate actions module: roles, per-client isolation of entitlements and
// applications, maker-checker, mass assignment, bounded inputs and the audit trail.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeOwner, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { makeCorporateAction } from './testing.js';

const db = { query };
let admin; let operations; let checker; let viewer; let limited; let mine; let theirs; let equity; let ca;

async function restricted(roles, accounts) {
  const client = await loginAs(...roles);
  for (const a of accounts) await insert(db, 'user_scope', { user_id: client.user.id, scope_kind: 'account', scope_id: a.id });
  return client;
}
async function holder(name, quantity) {
  const account = await makeAccount({ owner_id: (await makeOwner()).id, name });
  await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  await postTxn({ account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-02', quantity, price: '50' });
  return account;
}
const dividend = (o = {}) => ({ security_id: equity.id, kind: 'dividend', ex_date: '2025-01-15', payment_date: '2025-01-31', rate: '2', ...o });
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;

beforeAll(async () => {
  await resetDb();
  await seedBasics();
  admin = await api();
  operations = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  equity = await makeSecurity({ name: 'Borealis Mills', face_value: '10' });
  mine = await holder('Covered Client', '100');
  theirs = await holder('Other Client', '700');
  limited = await restricted(['operations', 'checker'], [mine]);
  ca = await makeCorporateAction(dividend());
});

describe('roles', () => {
  it('only admin and operations define, load, apply or reverse; a viewer changes nothing', async () => {
    for (const client of [viewer, await loginAs('dealer'), await loginAs('fund_manager'), await loginAs('relationship_manager'), await loginAs('compliance'), checker]) {
      expect((await client.post('/api/corporate-actions', dividend())).status).toBe(403);
      expect((await client.put(`/api/corporate-actions/${ca.id}`, { rate: '9' })).status).toBe(403);
      expect((await client.delete(`/api/corporate-actions/${ca.id}`)).status).toBe(403);
      expect((await client.post('/api/corporate-actions/bulk', { rows: [dividend()] })).status).toBe(403);
      expect((await client.post(`/api/corporate-actions/${ca.id}/apply`)).status).toBe(403);
      expect((await client.post(`/api/corporate-actions/${ca.id}/reverse`, { reason: 'x' })).status).toBe(403);
    }
    expect((await operations.post(`/api/corporate-actions/${ca.id}/approve`)).status).toBe(403);
    expect((await query('select count(*)::int as n from corporate_action_application')).rows[0].n).toBe(0);
  });

  it('a corporate action reaches every holder: a user limited to some clients cannot define, load, apply or reverse one', async () => {
    expect((await limited.post('/api/corporate-actions', dividend({ rate: '5' }))).status).toBe(403);
    expect((await limited.put(`/api/corporate-actions/${ca.id}`, { rate: '9' })).status).toBe(403);
    expect((await limited.delete(`/api/corporate-actions/${ca.id}`)).status).toBe(403);
    expect((await limited.post('/api/corporate-actions/bulk', { rows: [dividend()] })).status).toBe(403);
    expect((await limited.post(`/api/corporate-actions/${ca.id}/apply`)).status).toBe(403);
    expect((await limited.post(`/api/corporate-actions/${ca.id}/apply`, { account_ids: [mine.id] })).status).toBe(403);
    expect((await limited.post(`/api/corporate-actions/${ca.id}/reverse`, { reason: 'x' })).status).toBe(403);
    expect((await query('select rate, status from corporate_action where id = $1', [ca.id])).rows[0]).toMatchObject({ rate: '2.000000', status: 'approved' });
    expect((await query('select count(*)::int as n from corporate_action')).rows[0].n).toBe(1);
    expect((await query('select count(*)::int as n from corporate_action_application')).rows[0].n).toBe(0);
  });
});

describe('per-client isolation', () => {
  it('entitlements show a limited user their own clients only, totals included', async () => {
    const all = (await viewer.get(`/api/corporate-actions/${ca.id}/entitlements`)).body;
    expect(all.rows.map((r) => r.account_id).sort()).toEqual([mine.id, theirs.id].sort());
    expect(all.totals).toMatchObject({ accounts: 2, cash: '1600.0000' });
    const seen = (await limited.get(`/api/corporate-actions/${ca.id}/entitlements`)).body;
    expect(seen.rows.map((r) => r.account_id)).toEqual([mine.id]);
    expect(seen.totals).toMatchObject({ accounts: 1, cash: '200.0000', holding: '100.000000' });
    expect(JSON.stringify(seen)).not.toContain('Other Client');
  });

  it('per-account results and counts are cut down the same way after the action is applied', async () => {
    const applied = await operations.post(`/api/corporate-actions/${ca.id}/apply`);
    expect(applied.body).toMatchObject({ status: 'applied', applied: 2 });
    expect((await viewer.get(`/api/corporate-actions/${ca.id}/applications`)).body.rows).toHaveLength(2);
    const rows = (await limited.get(`/api/corporate-actions/${ca.id}/applications`)).body.rows;
    expect(rows.map((r) => r.account_id)).toEqual([mine.id]);
    expect((await limited.get(`/api/corporate-actions/${ca.id}/full`)).body).toMatchObject({ id: ca.id, accounts_applied: 1 });
    expect((await viewer.get(`/api/corporate-actions/${ca.id}/full`)).body).toMatchObject({ accounts_applied: 2 });
    expect((await limited.get('/api/corporate-actions/search', { security_id: equity.id })).body.rows[0]).toMatchObject({ id: ca.id, accounts_applied: 1 });
    expect((await limited.get(`/api/corporate-actions/${ca.id}/entitlements`)).body.totals).toMatchObject({ accounts: 1, applied: 1 });
    expect((await limited.get('/api/corporate-actions/99999999/applications')).status).toBe(404);
  });

  it('each account applied, and each reversed, has its own audit row with the acting user', async () => {
    const apps = (await query('select id, account_id from corporate_action_application where corporate_action_id = $1 order by id', [ca.id])).rows;
    for (const app of apps) expect(await auditOf('corporate_action_application', app.id)).toEqual([{ action: 'apply', user_id: operations.user.id }]);
    expect((await auditOf('corporate_action', ca.id)).map((a) => [a.action, a.user_id])).toEqual([['apply', operations.user.id]]);
    const reversed = await admin.post(`/api/corporate-actions/${ca.id}/reverse`, { reason: 'Wrong rate announced' });
    expect(reversed.body).toMatchObject({ status: 'reversed', reversed: 2 });
    for (const app of apps) expect((await auditOf('corporate_action_application', app.id)).map((a) => [a.action, a.user_id])).toEqual([['apply', operations.user.id], ['reverse', admin.user.id]]);
  });
});

describe('maker-checker', () => {
  it('the maker cannot approve their own action, whatever roles they hold, also after a colleague edits it', async () => {
    const first = await loginAs('operations', 'checker');
    const second = await loginAs('operations', 'checker');
    const created = await first.post('/api/corporate-actions', dividend({ ex_date: '2025-03-10', payment_date: '2025-03-20' }));
    expect(created.status).toBe(201);
    const { id } = created.body;
    expect((await first.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    expect((await first.post(`/api/corporate-actions/${id}/apply`)).status).toBe(422); // not approved: nothing can be applied
    expect((await second.put(`/api/corporate-actions/${id}`, { notes: 'Checked against the announcement' })).status).toBe(200);
    expect((await first.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    expect((await second.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    const other = await loginAs('checker');
    const decisions = await Promise.all([checker.post(`/api/corporate-actions/${id}/approve`), other.post(`/api/corporate-actions/${id}/approve`)]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 422]);
    // Changing an approved action sends it back for approval before it can be applied.
    expect((await first.put(`/api/corporate-actions/${id}`, { rate: '50' })).body).toMatchObject({ status: 'draft', approval_status: 'pending' });
    expect((await first.post(`/api/corporate-actions/${id}/apply`)).status).toBe(422);
    expect((await first.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    await query('delete from corporate_action where id = $1', [id]);
  });

  it('a row loaded in bulk is a draft made by the caller, whatever the row says', async () => {
    const both = await loginAs('operations', 'checker');
    const res = await both.post('/api/corporate-actions/bulk', { rows: [dividend({
      ex_date: '2025-04-10', payment_date: '2025-04-20', status: 'approved', approval_status: 'approved', approved_by: admin.user.id, created_by: admin.user.id,
      applied_by: admin.user.id, system_generated: true, id: 616161, result: { previous: { name: 'x' } },
    })] });
    expect(res.body).toMatchObject({ created: 1, failed: 0 });
    const [id] = res.body.ids;
    const row = (await query('select * from corporate_action where id = $1', [id])).rows[0];
    expect(row).toMatchObject({ status: 'draft', approval_status: 'pending', approved_by: null, created_by: both.user.id, applied_by: null, system_generated: false, result: null });
    expect(id).not.toBe(616161);
    expect((await both.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/corporate-actions/${id}/apply`)).status).toBe(422);
    await query('delete from corporate_action where id = $1', [id]);
  });
});

describe('mass assignment and bounded inputs', () => {
  it('status, approval and people columns cannot be set through the definition routes', async () => {
    const created = await operations.post('/api/corporate-actions', dividend({
      ex_date: '2025-05-10', payment_date: '2025-05-20', status: 'applied', approval_status: 'approved', approved_by: admin.user.id, created_by: admin.user.id,
      applied_by: admin.user.id, applied_at: '2025-01-01', system_generated: true, result: { previous: { code: 'X' } },
    }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'draft', approval_status: 'pending', approved_by: null, created_by: operations.user.id, applied_by: null, applied_at: null, system_generated: false, result: null });
    const changed = await operations.put(`/api/corporate-actions/${created.body.id}`, { rate: '3', status: 'approved', approval_status: 'approved' });
    expect(changed.body).toMatchObject({ rate: '3.000000', status: 'draft', approval_status: 'pending' });
    await query('delete from corporate_action where id = $1', [created.body.id]);
  });

  it('a name change keeps only the new name, code and ISIN, each of sensible length', async () => {
    const target = await makeSecurity({ name: 'Kestrel Infotech' });
    const body = (payload) => ({ security_id: target.id, kind: 'name_change', effective_date: '2025-03-01', payload });
    const created = await operations.post('/api/corporate-actions', body({ name: '  Kestrel Digital ', active: false, approval_status: 'rejected', security_type_id: 1, id: 1, nested: { deep: 'x'.repeat(5000) } }));
    expect(created.status).toBe(201);
    expect(created.body.payload).toEqual({ name: 'Kestrel Digital' });
    expect((await operations.post('/api/corporate-actions', body({ name: 'x'.repeat(201) }))).status).toBe(400);
    expect((await operations.post('/api/corporate-actions', body({ code: { $ne: null } }))).status).toBe(400);
    expect((await operations.post('/api/corporate-actions', body('["name"]'))).status).toBe(400);
    expect((await checker.post(`/api/corporate-actions/${created.body.id}/approve`)).status).toBe(200);
    expect((await operations.post(`/api/corporate-actions/${created.body.id}/apply`)).body).toMatchObject({ status: 'applied' });
    expect((await query('select name, active, approval_status from security where id = $1', [target.id])).rows[0]).toEqual({ name: 'Kestrel Digital', active: true, approval_status: target.approval_status });
    const twice = await Promise.all([1, 2].map(() => operations.post(`/api/corporate-actions/${created.body.id}/reverse`, { reason: 'Announced in error' })));
    expect(twice.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await query('select name from security where id = $1', [target.id])).rows[0].name).toBe('Kestrel Infotech');
    // A dividend carries no payload at all.
    const plain = await operations.post('/api/corporate-actions', dividend({ ex_date: '2025-06-10', payment_date: '2025-06-20', payload: { name: 'Sneaky', code: 'SNK' } }));
    expect(plain.body.payload).toEqual({});
    await query('delete from corporate_action where id = $1', [plain.body.id]);
  });

  it('account lists, reasons and filters are bounded and typed', async () => {
    const draft = await makeCorporateAction(dividend({ ex_date: '2025-07-10', payment_date: '2025-07-20' }));
    const apply = (account_ids) => operations.post(`/api/corporate-actions/${draft.id}/apply`, { account_ids });
    for (const ids of ['1', { length: 1 }, [0], [-1], [1.5], ['x'], [[1]], [{ id: 1 }], Array.from({ length: 5001 }, (_, i) => i + 1)]) expect((await apply(ids)).status).toBe(400);
    expect((await apply([99999999])).body).toMatchObject({ applied: 0, status: 'approved' });
    for (const reason of [5, { text: 'x' }, ['x'], '  ', 'x'.repeat(1001)]) {
      expect((await operations.post(`/api/corporate-actions/${ca.id}/reverse`, { reason })).status).toBe(400);
    }
    expect((await operations.post('/api/corporate-actions/bulk', { rows: Array.from({ length: 2001 }, () => ({})) })).status).toBe(400);
    const res = await viewer.get("/api/corporate-actions/search?status=applied%27%20or%201=1--&q=%27%3B%20drop%20table%20corporate_action%3B--&kind=dividend&kind=x%27");
    expect(res.status).toBe(400);
    expect((await viewer.get("/api/corporate-actions/search?status=applied%27%20or%201=1--&q=%27%3B%20drop%20table%20corporate_action%3B--")).body.rows).toEqual([]);
    expect((await viewer.get('/api/corporate-actions/search', { q: '%' })).body.rows).toEqual([]);
    expect((await viewer.get('/api/corporate-actions/search', { from: "2025-01-01'--" })).status).toBe(400);
    expect((await query('select count(*)::int as n from corporate_action')).rows[0].n).toBeGreaterThan(0);
    await query('delete from corporate_action where id = $1', [draft.id]);
  });
});
