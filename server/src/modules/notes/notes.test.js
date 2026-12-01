import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { buildScenario } from '../dashboard/scenario.js';

const db = { query };
let client; let other; let s;

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  client = await api();
  other = await loginAs('operations');
});

describe('notes', () => {
  let note;

  it('adds a note to an account and lists it with its author and label', async () => {
    const res = await client.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: '  Prefers a call before any large sale.  ' });
    expect(res.status).toBe(201);
    note = res.body;
    expect(note).toMatchObject({ entity_kind: 'account', entity_id: s.a.id, body: 'Prefers a call before any large sale.', pinned: false, created_by: client.user.id, created_by_name: 'Test User', entity_label: 'ACA - Account A' });
    await client.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: 'Risk profile reviewed.', pinned: true });
    await client.post('/api/notes', { entity_kind: 'family_group', entity_id: s.north.id, body: 'Annual review in June.' });
    await client.post('/api/notes', { entity_kind: 'security', entity_id: s.alpha.id, body: 'Results due next week.' });
    await client.post('/api/notes', { body: 'General reminder for the desk.' });

    const forAccount = await client.get('/api/notes', { entity_kind: 'account', entity_id: s.a.id });
    expect(forAccount.body.total).toBe(2);
    expect(forAccount.body.rows.map((n) => n.body)).toEqual(['Risk profile reviewed.', 'Prefers a call before any large sale.']); // pinned first
    expect((await client.get('/api/notes', { entity_kind: 'family_group', entity_id: s.north.id })).body.rows[0].entity_label).toBe('North Family');
    expect((await client.get('/api/notes', { entity_kind: 'none' })).body.rows.map((n) => n.body)).toEqual(['General reminder for the desk.']);
    expect((await client.get('/api/notes')).body.total).toBe(5);
    expect((await client.get('/api/notes', { q: 'review' })).body.total).toBe(2);
    expect((await client.get('/api/notes', { pinned: 1 })).body.total).toBe(1);
  });

  it('edits, pins and deletes', async () => {
    const pinned = await client.put(`/api/notes/${note.id}`, { pinned: true });
    expect(pinned.body).toMatchObject({ pinned: true, body: 'Prefers a call before any large sale.', entity_id: s.a.id });
    const edited = await client.put(`/api/notes/${note.id}`, { body: 'Prefers an e-mail.' });
    expect(edited.body.body).toBe('Prefers an e-mail.');
    expect((await client.get(`/api/notes/${note.id}`)).body.body).toBe('Prefers an e-mail.');
    expect((await client.delete(`/api/notes/${note.id}`)).status).toBe(204);
    expect((await client.get(`/api/notes/${note.id}`)).status).toBe(404);
  });

  it('validates the body and the link', async () => {
    expect((await client.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: '   ' })).status).toBe(400);
    expect((await client.post('/api/notes', { entity_kind: 'account', body: 'No record' })).body.error.details).toEqual([{ path: 'entity_id', message: 'Required' }]);
    expect((await client.post('/api/notes', { entity_kind: 'account', entity_id: 999999, body: 'Missing' })).status).toBe(400);
    expect((await client.post('/api/notes', { entity_kind: 'branch', entity_id: 1, body: 'Wrong kind' })).status).toBe(400);
    expect((await client.get('/api/notes', { entity_kind: 'branch' })).status).toBe(400);
    expect((await (await loginAs('viewer')).post('/api/notes', { body: 'Read only' })).status).toBe(403);
  });

  it('a user limited to one family sees only notes on their clients, on securities, and unlinked ones', async () => {
    await client.post('/api/notes', { entity_kind: 'account', entity_id: s.c.id, body: 'South account note.' });
    const rm = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    const seen = (await rm.get('/api/notes')).body.rows.map((n) => n.body).sort();
    expect(seen).toEqual(['General reminder for the desk.', 'Results due next week.', 'South account note.']);
    expect((await rm.get('/api/notes', { entity_kind: 'account', entity_id: s.a.id })).body.rows).toEqual([]);
    expect((await rm.post('/api/notes', { entity_kind: 'account', entity_id: s.a.id, body: 'Not mine' })).status).toBe(404);
    expect((await rm.post('/api/notes', { entity_kind: 'owner', entity_id: s.chitra.id, body: 'Mine' })).status).toBe(201);
  });
});

describe('tasks', () => {
  let mine; let theirs; let undated;

  it('creates tasks, assigned to the creator unless someone else is named', async () => {
    const a = await client.post('/api/tasks', { title: 'Send the quarterly statement', due_date: '2025-05-20', entity_kind: 'account', entity_id: s.a.id });
    expect(a.status).toBe(201);
    mine = a.body;
    expect(mine).toMatchObject({ title: 'Send the quarterly statement', due_date: '2025-05-20', status: 'open', assigned_to: client.user.id, assigned_to_name: 'Test User', entity_label: 'ACA - Account A', completed_at: null });
    theirs = (await client.post('/api/tasks', { title: 'Collect the KYC papers', due_date: '2025-06-10', assigned_to: other.user.id, detail: 'Passport copy is missing' })).body;
    expect(theirs).toMatchObject({ assigned_to: other.user.id, detail: 'Passport copy is missing', entity_kind: 'none', entity_id: null });
    undated = (await client.post('/api/tasks', { title: 'Tidy the model portfolios' })).body;
    expect(undated.due_date).toBeNull();
    await other.post('/api/tasks', { title: 'Reconcile the bank statement', due_date: '2025-05-18' });
  });

  it('filters: mine, status and due dates', async () => {
    const titles = async (who, params) => (await who.get('/api/tasks', params)).body.rows.map((t) => t.title);
    expect(await titles(client, {})).toEqual(['Reconcile the bank statement', 'Send the quarterly statement', 'Collect the KYC papers', 'Tidy the model portfolios']);
    expect(await titles(client, { mine: 1 })).toEqual(['Send the quarterly statement', 'Tidy the model portfolios']);
    expect(await titles(other, { mine: 1 })).toEqual(['Reconcile the bank statement', 'Collect the KYC papers']);
    expect(await titles(client, { assigned_to: other.user.id, due_before: '2025-05-31' })).toEqual(['Reconcile the bank statement']);
    // due_before is inclusive and leaves out tasks with no due date.
    expect(await titles(client, { due_before: '2025-05-20' })).toEqual(['Reconcile the bank statement', 'Send the quarterly statement']);
    expect(await titles(client, { due_before: '2025-05-19' })).toEqual(['Reconcile the bank statement']);
    expect(await titles(client, { due_after: '2025-05-19', due_before: '2025-06-30' })).toEqual(['Send the quarterly statement', 'Collect the KYC papers']);
    expect(await titles(client, { entity_kind: 'account', entity_id: s.a.id })).toEqual(['Send the quarterly statement']);
    expect(await titles(client, { status: 'done' })).toEqual([]);
    expect((await client.get('/api/tasks', { status: 'late' })).status).toBe(400);
    expect((await client.get('/api/tasks', { due_before: 'tomorrow' })).status).toBe(400);
    // A task due in the past is flagged.
    expect((await client.get(`/api/tasks/${mine.id}`)).body.overdue).toBe(true);
    expect((await client.get(`/api/tasks/${undated.id}`)).body.overdue).toBeNull();
  });

  it('complete and reopen', async () => {
    const done = await client.post(`/api/tasks/${mine.id}/complete`);
    expect(done.body).toMatchObject({ status: 'done', completed_by: client.user.id, overdue: false });
    expect(done.body.completed_at).not.toBeNull();
    expect((await client.get('/api/tasks', { mine: 1, status: 'open' })).body.rows.map((t) => t.title)).toEqual(['Tidy the model portfolios']);
    expect((await client.get('/api/tasks', { mine: 1, status: 'done' })).body.rows.map((t) => t.title)).toEqual(['Send the quarterly statement']);
    // Done tasks sort after open ones.
    expect((await client.get('/api/tasks', { mine: 1 })).body.rows.map((t) => t.status)).toEqual(['open', 'done']);
    const reopened = await client.post(`/api/tasks/${mine.id}/reopen`);
    expect(reopened.body).toMatchObject({ status: 'open', completed_at: null, completed_by: null });
  });

  it('edits a task, including its status and assignee', async () => {
    const edited = await client.put(`/api/tasks/${undated.id}`, { due_date: '2025-07-01', assigned_to: other.user.id, status: 'done' });
    expect(edited.body).toMatchObject({ title: 'Tidy the model portfolios', due_date: '2025-07-01', assigned_to: other.user.id, status: 'done' });
    expect(edited.body.completed_at).not.toBeNull();
    const cleared = await client.put(`/api/tasks/${undated.id}`, { due_date: '', status: 'open' });
    expect(cleared.body).toMatchObject({ due_date: null, status: 'open', completed_at: null });
    expect((await client.put(`/api/tasks/${undated.id}`, { title: '' })).status).toBe(400);
    expect((await client.put(`/api/tasks/${undated.id}`, { assigned_to: 999999 })).status).toBe(400);
    expect((await client.delete(`/api/tasks/${undated.id}`)).status).toBe(204);
    expect((await client.get(`/api/tasks/${undated.id}`)).status).toBe(404);
  });

  it('lists the people a task can be given to', async () => {
    const res = await other.get('/api/tasks/assignees');
    expect(res.status).toBe(200);
    expect(res.body.map((u) => u.id)).toEqual(expect.arrayContaining([client.user.id, other.user.id]));
    expect(Object.keys(res.body[0]).sort()).toEqual(['id', 'label']);
  });

  it('viewers cannot write; a limited user cannot see tasks linked to other clients', async () => {
    expect((await (await loginAs('viewer')).post('/api/tasks', { title: 'No' })).status).toBe(403);
    const rm = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    // Unlinked tasks are personal to-dos: a limited user sees only those they created or were given.
    expect((await rm.get('/api/tasks')).body.rows.map((t) => t.title)).toEqual([]);
    expect((await rm.get(`/api/tasks/${mine.id}`)).status).toBe(404);
    expect((await rm.post(`/api/tasks/${mine.id}/complete`)).status).toBe(404);
  });
});
