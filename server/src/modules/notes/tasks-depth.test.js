// Repeating tasks, priorities, bulk completion, history, and tasks about a reconciliation break or an alert.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { addDays, addMonths, isWeekend, today } from '../../lib/dates.js';
import { buildScenario } from '../dashboard/scenario.js';

const db = { query };
let admin; let ops; let other; let viewer; let rm; let s;
const task = async (client, body) => {
  const res = await client.post('/api/tasks', body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const followers = async (id) => (await query('select * from task where recurs_from_id = $1 order by id', [id])).rows;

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

describe('repeating tasks', () => {
  it('completing one opens the next, once, with the same title, person, record and priority', async () => {
    const now = today();
    const first = await task(ops, { title: 'Review cash forecast', detail: 'With the fund manager', due_date: now, recurrence: 'monthly', priority: 'high', assigned_to: other.user.id, entity_kind: 'account', entity_id: s.a.id });
    expect(first).toMatchObject({ recurrence: 'monthly', priority: 'high', recurs_from_id: null });
    expect((await other.post(`/api/tasks/${first.id}/complete`)).body.status).toBe('done');
    const [next] = await followers(first.id);
    expect(next).toMatchObject({
      title: 'Review cash forecast', detail: 'With the fund manager', due_date: addMonths(now, 1), recurrence: 'monthly', priority: 'high', status: 'open',
      assigned_to: other.user.id, entity_kind: 'account', entity_id: s.a.id, created_by: ops.user.id, updated_by: other.user.id, completed_at: null,
    });
    // Reopening and completing again does not open a second one.
    await ops.post(`/api/tasks/${first.id}/reopen`);
    await ops.post(`/api/tasks/${first.id}/complete`);
    await ops.post(`/api/tasks/${first.id}/complete`);
    expect(await followers(first.id)).toHaveLength(1);
    expect((await query("select action, user_id from audit_log where entity = 'task' and entity_id = $1", [next.id])).rows).toEqual([{ action: 'create', user_id: other.user.id }]);
  });

  it('also follows when the status is set through an edit, and a task that does not repeat is followed by nothing', async () => {
    const weekly = await task(ops, { title: 'Send holdings to the custodian', due_date: addDays(today(), -10), recurrence: 'weekly' });
    expect((await ops.put(`/api/tasks/${weekly.id}`, { status: 'done' })).body.status).toBe('done');
    // Due ten days ago and weekly: the occurrence three days ago has gone by, the next is in four days.
    expect((await followers(weekly.id)).map((t) => t.due_date)).toEqual([addDays(today(), 4)]);
    const once = await task(ops, { title: 'Call the registrar', due_date: today() });
    await ops.post(`/api/tasks/${once.id}/complete`);
    expect(await followers(once.id)).toEqual([]);
    const daily = await task(ops, { title: 'Check the price feed', recurrence: 'daily' });
    await ops.post(`/api/tasks/${daily.id}/complete`);
    let expected = addDays(today(), 1);
    while (isWeekend(expected)) expected = addDays(expected, 1);
    expect((await followers(daily.id)).map((t) => t.due_date)).toEqual([expected]);
  });

  it('checks recurrence and priority, and never reads the chain from a request', async () => {
    expect((await ops.post('/api/tasks', { title: 'x', recurrence: 'fortnightly' })).status).toBe(400);
    expect((await ops.post('/api/tasks', { title: 'x', priority: 'urgent' })).status).toBe(400);
    const made = await task(ops, { title: 'Mine', recurs_from_id: 1 });
    expect(made).toMatchObject({ recurs_from_id: null, priority: 'normal', recurrence: 'none' });
    expect((await ops.put(`/api/tasks/${made.id}`, { recurs_from_id: 1, priority: 'low' })).body).toMatchObject({ recurs_from_id: null, priority: 'low' });
  });
});

describe('working through tasks', () => {
  let mine; let high; let late;

  it('filters by priority and overdue, and lists high priority first among tasks due the same day', async () => {
    await query('delete from task');
    const due = addDays(today(), 3);
    mine = await task(ops, { title: 'Normal', due_date: due });
    high = await task(ops, { title: 'High', due_date: due, priority: 'high' });
    late = await task(ops, { title: 'Late', due_date: addDays(today(), -2), priority: 'low' });
    expect((await ops.get('/api/tasks')).body.rows.map((t) => t.title)).toEqual(['Late', 'High', 'Normal']);
    expect((await ops.get('/api/tasks', { priority: 'high' })).body.rows.map((t) => t.title)).toEqual(['High']);
    expect((await ops.get('/api/tasks', { overdue: '1' })).body.rows.map((t) => t.title)).toEqual(['Late']);
    expect((await ops.get('/api/tasks', { priority: 'urgent' })).status).toBe(400);
  });

  it('completes several at once, all or nothing', async () => {
    const hidden = await task(admin, { title: 'About account A', entity_kind: 'account', entity_id: s.a.id });
    const visible = await task(admin, { title: 'About account C', entity_kind: 'account', entity_id: s.c.id, recurrence: 'weekly', due_date: today() });
    expect((await viewer.post('/api/tasks/complete', { ids: [visible.id] })).status).toBe(403);
    expect((await ops.post('/api/tasks/complete', { ids: [] })).status).toBe(400);
    expect((await ops.post('/api/tasks/complete', { ids: Array.from({ length: 501 }, (_, i) => i + 1) })).status).toBe(400);
    // One task of another client among them: the same answer as a task that does not exist, and none is completed.
    expect((await rm.post('/api/tasks/complete', { ids: [visible.id, hidden.id] })).status).toBe(404);
    expect((await rm.post('/api/tasks/complete', { ids: [visible.id, 987654] })).status).toBe(404);
    expect((await query('select status from task where id = any($1)', [[visible.id, hidden.id]])).rows.map((r) => r.status)).toEqual(['open', 'open']);
    expect(await followers(visible.id)).toEqual([]);

    const done = await rm.post('/api/tasks/complete', { ids: [visible.id, visible.id] });
    expect(done.body).toMatchObject({ completed: 1 });
    expect(done.body.rows[0]).toMatchObject({ status: 'done', completed_by: rm.user.id });
    expect((await followers(visible.id)).map((t) => t.due_date)).toEqual([addDays(today(), 7)]);
    const all = await ops.post('/api/tasks/complete', { ids: [mine.id, high.id, late.id] });
    expect(all.body.completed).toBe(3);
    expect((await query("select action, user_id from audit_log where entity = 'task' and entity_id = $1 order by id", [high.id])).rows)
      .toEqual([{ action: 'create', user_id: ops.user.id }, { action: 'complete', user_id: ops.user.id }]);
  });

  it('shows what happened to a task, with names, to those who may see it', async () => {
    const t = await task(ops, { title: 'Collect KYC papers', detail: 'Passport copy', entity_kind: 'account', entity_id: s.a.id });
    await ops.put(`/api/tasks/${t.id}`, { assigned_to: other.user.id, due_date: '2030-01-15', detail: 'Passport and address proof', priority: 'high' });
    await other.post(`/api/tasks/${t.id}/complete`);
    await ops.post(`/api/tasks/${t.id}/reopen`);
    const history = await ops.get(`/api/tasks/${t.id}/history`);
    expect(history.status).toBe(200);
    expect(history.body.map((h) => [h.action, h.user_name, h.changes])).toEqual([
      ['create', 'Test User', []],
      ['update', 'Test User', [{ field: 'detail' }, { field: 'due_date', from: null, to: '2030-01-15' }, { field: 'assigned_to', from: 'Test User', to: 'Test User' }, { field: 'priority', from: 'normal', to: 'high' }]],
      ['complete', 'Test User', [{ field: 'status', from: 'open', to: 'done' }]],
      ['reopen', 'Test User', [{ field: 'status', from: 'done', to: 'open' }]],
    ]);
    expect(JSON.stringify(history.body)).not.toContain('Passport');
    expect((await rm.get(`/api/tasks/${t.id}/history`)).status).toBe(404); // account A is not theirs
    expect((await viewer.get(`/api/tasks/${t.id}/history`)).status).toBe(200);
  });
});

describe('a task about a break or an alert', () => {
  let breakA; let breakC; let noAccount; let alertC; let alertA; let marketAlert;

  beforeAll(async () => {
    const run = await insert(db, 'recon_run', { kind: 'holdings', status: 'done' });
    const brk = (account_id) => insert(db, 'recon_break', { recon_run_id: run.id, account_id, security_id: account_id ? s.alpha.id : null, key: `k${account_id}`, difference: '5', break_type: 'quantity' });
    breakA = await brk(s.a.id);
    breakC = await brk(s.c.id);
    noAccount = await brk(null);
    await query('update recon_break set lineage_id = id where recon_run_id = $1', [run.id]);
    const rule = await insert(db, 'alert_rule', { name: 'Concentration', kind: 'portfolio', scope_kind: 'firm', condition: JSON.stringify({ type: 'cash_negative' }) });
    const event = (account_id) => insert(db, 'alert_event', { alert_rule_id: rule.id, account_id, triggered_on: '2025-05-15', message: 'm' });
    alertA = await event(s.a.id);
    alertC = await event(s.c.id);
    marketAlert = await event(null);
  });

  it('belongs to the account of the break or alert, and follows a break into its next run', async () => {
    const t = await task(ops, { title: 'Chase the custodian', link_kind: 'recon_break', link_id: breakC.id });
    expect(t).toMatchObject({ link_kind: 'recon_break', link_id: breakC.id, entity_kind: 'account', entity_id: s.c.id, link_label: 'Break on ACC ALPHA', link_run_id: breakC.recon_run_id });
    // The next run carries the break forward under a new id: the task still points at it.
    const run2 = await insert(db, 'recon_run', { kind: 'holdings', status: 'done' });
    await insert(db, 'recon_break', { recon_run_id: run2.id, account_id: s.c.id, security_id: s.alpha.id, key: 'k', difference: '5', break_type: 'quantity', lineage_id: breakC.id });
    expect((await ops.get(`/api/tasks/${t.id}`)).body).toMatchObject({ link_id: breakC.id, link_run_id: run2.id });
    expect((await ops.get('/api/tasks', { link_kind: 'recon_break', link_id: breakC.id })).body.rows.map((r) => r.id)).toEqual([t.id]);
    // An edit that leaves the link alone keeps it; the account cannot be swapped for another client's.
    const edited = await ops.put(`/api/tasks/${t.id}`, { title: 'Chase the custodian again', entity_kind: 'account', entity_id: s.a.id });
    expect(edited.body).toMatchObject({ title: 'Chase the custodian again', link_id: breakC.id, entity_id: s.c.id });
    expect((await ops.put(`/api/tasks/${t.id}`, { link_kind: null, link_id: null })).body).toMatchObject({ link_kind: null, link_id: null, link_label: null, entity_id: s.c.id });

    const about = await task(ops, { title: 'Call the client', link_kind: 'alert_event', link_id: alertA.id });
    expect(about).toMatchObject({ link_kind: 'alert_event', link_id: alertA.id, entity_kind: 'account', entity_id: s.a.id, link_label: 'Alert: Concentration', link_run_id: null });
  });

  it('needs both parts of the link and a break or alert about one account', async () => {
    const status = async (body) => (await ops.post('/api/tasks', { title: 'x', ...body })).status;
    expect(await status({ link_kind: 'recon_break' })).toBe(400);
    expect(await status({ link_id: breakA.id })).toBe(400);
    expect(await status({ link_kind: 'fee_run', link_id: 1 })).toBe(400);
    expect(await status({ link_kind: 'recon_break', link_id: 987654 })).toBe(404);
    expect(await status({ link_kind: 'alert_event', link_id: 987654 })).toBe(404);
    expect(await status({ link_kind: 'recon_break', link_id: noAccount.id })).toBe(400);
    expect(await status({ link_kind: 'alert_event', link_id: marketAlert.id })).toBe(400);
  });

  it('a user limited to some clients links only to their own breaks and alerts, and never sees the others\' tasks', async () => {
    const hidden = await task(ops, { title: 'About A', link_kind: 'recon_break', link_id: breakA.id });
    expect((await rm.post('/api/tasks', { title: 'Reach', link_kind: 'recon_break', link_id: breakA.id })).status).toBe(404);
    expect((await rm.post('/api/tasks', { title: 'Reach', link_kind: 'alert_event', link_id: alertA.id })).status).toBe(404);
    // A break without an account answers 404 to them as well: they cannot learn that it exists.
    expect((await rm.post('/api/tasks', { title: 'Reach', link_kind: 'recon_break', link_id: noAccount.id })).status).toBe(404);
    expect((await rm.get(`/api/tasks/${hidden.id}`)).status).toBe(404);
    expect((await rm.get('/api/tasks', { link_kind: 'recon_break', link_id: breakA.id })).body.total).toBe(0);
    const own = await rm.post('/api/tasks', { title: 'Mine', link_kind: 'alert_event', link_id: alertC.id });
    expect(own.status).toBe(201);
    expect(own.body).toMatchObject({ entity_kind: 'account', entity_id: s.c.id, link_label: 'Alert: Concentration' });
    // Their own task cannot be re-pointed at another client's break.
    expect((await rm.put(`/api/tasks/${own.body.id}`, { link_kind: 'recon_break', link_id: breakA.id })).status).toBe(404);
    expect((await viewer.post('/api/tasks', { title: 'No', link_kind: 'alert_event', link_id: alertC.id })).status).toBe(403);
  });
});
