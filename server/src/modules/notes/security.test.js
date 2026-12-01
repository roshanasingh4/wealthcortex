import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, createUser, loginAs, resetDb } from '../../../test/helpers.js';
import { buildScenario } from '../dashboard/scenario.js';

const db = { query };
let admin; let ops; let other; let viewer; let rm; let s;

const auditRows = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  ops = await loginAs('operations');
  other = await loginAs('dealer');
  viewer = await loginAs('viewer');
  // A relationship manager limited to the South family (account C).
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
});

describe('notes: roles and ownership', () => {
  let note;

  it('a viewer can read but never write', async () => {
    note = (await ops.post('/api/notes', { entity_kind: 'security', entity_id: s.alpha.id, body: 'Results on Friday.' })).body;
    expect((await viewer.get(`/api/notes/${note.id}`)).status).toBe(200);
    expect((await viewer.post('/api/notes', { body: 'No' })).status).toBe(403);
    expect((await viewer.put(`/api/notes/${note.id}`, { body: 'No' })).status).toBe(403);
    expect((await viewer.delete(`/api/notes/${note.id}`)).status).toBe(403);
  });

  it('only the author or an administrator changes or deletes a note', async () => {
    expect((await other.put(`/api/notes/${note.id}`, { body: 'Rewritten by somebody else' })).status).toBe(403);
    expect((await other.delete(`/api/notes/${note.id}`)).status).toBe(403);
    expect((await ops.get(`/api/notes/${note.id}`)).body.body).toBe('Results on Friday.');
    expect((await ops.put(`/api/notes/${note.id}`, { pinned: true })).body.pinned).toBe(true);
    expect((await admin.put(`/api/notes/${note.id}`, { body: 'Results on Monday.' })).status).toBe(200);
  });

  it('a body cannot change the author, the id or the timestamps', async () => {
    const before = (await query('select * from note where id = $1', [note.id])).rows[0];
    const res = await ops.put(`/api/notes/${note.id}`, { body: 'Edited', id: 999999, created_by: other.user.id, updated_by: other.user.id, created_at: '2001-01-01T00:00:00Z' });
    expect(res.status).toBe(200);
    const after = (await query('select * from note where id = $1', [note.id])).rows[0];
    expect(after).toMatchObject({ id: note.id, body: 'Edited', created_by: ops.user.id, updated_by: ops.user.id });
    expect(after.created_at).toEqual(before.created_at);
    const created = await ops.post('/api/notes', { body: 'Mine', created_by: other.user.id, id: 424242 });
    expect(created.body).toMatchObject({ created_by: ops.user.id });
    expect(created.body.id).not.toBe(424242);
  });

  it('create, update and delete are audited with the acting user', async () => {
    expect((await ops.delete(`/api/notes/${note.id}`)).status).toBe(204);
    const rows = await auditRows('note', note.id);
    expect(rows.map((r) => r.action)).toEqual(['create', 'update', 'update', 'update', 'delete']);
    expect(rows[0].user_id).toBe(ops.user.id);
    expect(rows[2].user_id).toBe(admin.user.id);
    expect(rows[4].user_id).toBe(ops.user.id);
  });
});

describe('notes: per-client isolation', () => {
  let onA; let onNorth; let onAsha;

  beforeAll(async () => {
    onA = (await ops.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: 'Account A wants monthly statements.' })).body;
    onNorth = (await ops.post('/api/notes', { entity_kind: 'family_group', entity_id: s.north.id, body: 'North family review.' })).body;
    onAsha = (await ops.post('/api/notes', { entity_kind: 'owner', entity_id: s.asha.id, body: 'Asha prefers e-mail.' })).body;
    await rm.post('/api/notes', { entity_kind: 'account', entity_id: s.c.id, body: 'Account C note.' });
  });

  it('notes on other clients answer 404, exactly like notes that do not exist', async () => {
    for (const n of [onA, onNorth, onAsha]) {
      expect((await rm.get(`/api/notes/${n.id}`)).status).toBe(404);
      expect((await rm.put(`/api/notes/${n.id}`, { body: 'x' })).status).toBe(404);
      expect((await rm.delete(`/api/notes/${n.id}`)).status).toBe(404);
    }
    expect((await rm.get('/api/notes/99999999')).status).toBe(404);
    expect((await query('select count(*)::int as n from note where id = any($1)', [[onA.id, onNorth.id, onAsha.id]])).rows[0].n).toBe(3);
  });

  it('lists are filtered, and a filter cannot widen them', async () => {
    // Their client's note and the firm-level (unlinked) one; nothing about the North family.
    const all = (await rm.get('/api/notes')).body;
    expect(all.rows.map((n) => n.body)).toEqual(['Account C note.', 'Mine']);
    expect(all.total).toBe(2);
    expect((await rm.get('/api/notes', { entity_kind: 'account' })).body.rows.map((n) => n.body)).toEqual(['Account C note.']);
    expect((await rm.get('/api/notes', { entity_kind: 'account', entity_id: s.a.id })).body.total).toBe(0);
    expect((await rm.get('/api/notes', { q: 'North' })).body.total).toBe(0);
  });

  it('a note cannot be written on, or moved to, a client outside the coverage; the answer does not say the record exists', async () => {
    const outside = await rm.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: 'Should not land' });
    const missing = await rm.post('/api/notes', { entity_kind: 'account', entity_id: 99999999, body: 'Should not land' });
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(missing.body);
    const mine = (await rm.get('/api/notes', { entity_kind: 'account' })).body.rows[0];
    expect((await rm.put(`/api/notes/${mine.id}`, { entity_kind: 'owner', entity_id: s.asha.id })).status).toBe(404);
    expect((await query('select entity_kind, entity_id from note where id = $1', [mine.id])).rows[0]).toEqual({ entity_kind: 'account', entity_id: s.c.id });
  });
});

describe('notes: search and paging are bounded', () => {
  it('search text is matched literally: % and _ are not wildcards', async () => {
    await admin.post('/api/notes', { body: 'Client is 100% sure about the switch.' });
    await admin.post('/api/notes', { body: 'Client moved 1000 units.' });
    expect((await admin.get('/api/notes', { q: '100%' })).body.rows.map((n) => n.body)).toEqual(['Client is 100% sure about the switch.']);
    expect((await admin.get('/api/notes', { q: '%' })).body.total).toBe(1);
  });

  it('odd paging values are clamped instead of reaching the SQL text', async () => {
    for (const page of ['Infinity', '1e300', '-5', 'abc', '1;drop table note']) {
      const res = await admin.get('/api/notes', { page, pageSize: page });
      expect(res.status).toBe(200);
      expect(res.body.page).toBeGreaterThanOrEqual(1);
      expect(res.body.pageSize).toBeLessThanOrEqual(500);
    }
    expect((await admin.get('/api/tasks', { page: 'Infinity', pageSize: '1e9' })).status).toBe(200);
  });

  it('text is capped', async () => {
    expect((await admin.post('/api/notes', { body: 'x'.repeat(10001) })).status).toBe(400);
    expect((await admin.post('/api/tasks', { title: 'x'.repeat(301) })).status).toBe(400);
    expect((await admin.post('/api/tasks', { title: 'ok', detail: 'x'.repeat(10001) })).status).toBe(400);
  });
});

describe('tasks', () => {
  let task; let onA; let personal;

  it('a viewer never writes; the fields a body may set are fixed', async () => {
    task = (await ops.post('/api/tasks', { title: 'Call the custodian', created_by: other.user.id, completed_by: other.user.id, id: 777777 })).body;
    expect(task).toMatchObject({ created_by: ops.user.id, assigned_to: ops.user.id, status: 'open', completed_by: null });
    expect(task.id).not.toBe(777777);
    for (const call of [viewer.post('/api/tasks', { title: 'No' }), viewer.put(`/api/tasks/${task.id}`, { title: 'No' }), viewer.post(`/api/tasks/${task.id}/complete`), viewer.delete(`/api/tasks/${task.id}`)]) {
      expect((await call).status).toBe(403);
    }
    const edited = await ops.put(`/api/tasks/${task.id}`, { title: 'Call the custodian today', created_by: other.user.id, completed_at: '2001-01-01T00:00:00Z', completed_by: other.user.id });
    expect(edited.body).toMatchObject({ title: 'Call the custodian today', created_by: ops.user.id, completed_at: null, completed_by: null });
  });

  it('tasks linked to other clients answer 404, and an unlinked task is seen only by its creator and assignee', async () => {
    onA = (await ops.post('/api/tasks', { title: 'Collect papers from account A', entity_kind: 'account', entity_id: s.a.id })).body;
    personal = (await ops.post('/api/tasks', { title: 'Ring the North family about the redemption' })).body;
    const forRm = (await ops.post('/api/tasks', { title: 'Send the South family their statement', assigned_to: rm.user.id })).body;
    for (const t of [onA, personal]) {
      expect((await rm.get(`/api/tasks/${t.id}`)).status).toBe(404);
      expect((await rm.put(`/api/tasks/${t.id}`, { title: 'x' })).status).toBe(404);
      expect((await rm.post(`/api/tasks/${t.id}/complete`)).status).toBe(404);
      expect((await rm.delete(`/api/tasks/${t.id}`)).status).toBe(404);
    }
    expect((await rm.get('/api/tasks')).body.rows.map((t) => t.id)).toEqual([forRm.id]);
    expect((await rm.get('/api/tasks', { assigned_to: ops.user.id })).body.total).toBe(0);
    expect((await rm.post('/api/tasks', { title: 'x', entity_kind: 'family_group', entity_id: s.north.id })).status).toBe(404);
    expect((await rm.post(`/api/tasks/${forRm.id}/complete`)).body.status).toBe('done');
  });

  it('only the creator, the assignee or an administrator deletes a task', async () => {
    expect((await other.delete(`/api/tasks/${task.id}`)).status).toBe(403);
    expect((await ops.delete(`/api/tasks/${task.id}`)).status).toBe(204);
    expect((await admin.delete(`/api/tasks/${personal.id}`)).status).toBe(204);
  });

  it('create, complete and delete are audited', async () => {
    await ops.post(`/api/tasks/${onA.id}/complete`);
    await ops.delete(`/api/tasks/${onA.id}`);
    const rows = await auditRows('task', onA.id);
    expect(rows.map((r) => r.action)).toEqual(['create', 'complete', 'delete']);
    expect(rows.every((r) => r.user_id === ops.user.id)).toBe(true);
  });

  it('the assignee lookup gives names only and cannot be used to find sign-in names', async () => {
    const hidden = await createUser({ login: 'zq-private-login', name: 'Meera Sample', roles: ['operations'] });
    const byName = await viewer.get('/api/tasks/assignees', { q: 'Meera' });
    expect(byName.body).toEqual([{ id: hidden.id, label: 'Meera Sample' }]);
    expect((await viewer.get('/api/tasks/assignees', { q: 'zq-private' })).body).toEqual([]);
    expect((await viewer.get('/api/tasks/assignees', { q: '%' })).body).toEqual([]);
    const all = (await viewer.get('/api/tasks/assignees')).body;
    expect(all.length).toBeLessThanOrEqual(50);
    expect(all.every((u) => Object.keys(u).sort().join() === 'id,label')).toBe(true);
  });
});
