// Snooze, quiet periods, escalation and the e-mail queue. Nothing is ever sent: the tests use a recording transport.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { addDays } from '../../lib/dates.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';
import { MAX_ATTEMPTS, deliverOutbox, escalateAlerts, getMailTransport, headerText, isMailAddress, recordingTransport, setMailTransport } from './delivery.js';
import { evaluateAlerts } from './evaluate.js';

const db = { query };
let admin; let desk; let rm; let compliance; let viewer; let gone; let s;

const setEmail = (user, email) => query('update app_user set email = $2 where id = $1', [user.user.id, email]);
const outbox = async (where = 'true') => (await query(`select * from alert_outbox where ${where} order by id`)).rows;
async function createRule(body) {
  const res = await admin.post('/api/alert-rules', { kind: 'portfolio', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

// The scenario (dashboard/scenario.js) on 2025-05-15: accounts A and B in family North, C in family South.
// Largest holding: A 10.25%, B 21.05%, C 11.88%. Cash share: A 81.1%, B 78.9%, C 88.1%.
beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  desk = await loginAs('operations');
  compliance = await loginAs('compliance');
  viewer = await loginAs('viewer');
  gone = await loginAs('operations');
  // A relationship manager who may see family South (account C) only.
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
  await setEmail(desk, 'desk@firm.example');
  await setEmail(rm, 'rm.south@firm.example');
  await setEmail(compliance, 'compliance@firm.example');
  await setEmail(gone, 'left@firm.example');
  await query('update app_user set active = false where id = $1', [gone.user.id]);
});

afterEach(() => setMailTransport(null));

describe('addresses', () => {
  it('accepts one plain mailbox and nothing a mail server could read as more', () => {
    expect(isMailAddress('desk@firm.example')).toBe(true);
    for (const bad of ['desk@firm', 'a@b.example, c@d.example', 'desk@firm.example\r\nBcc: x@y.example', '<desk@firm.example>', 'desk @firm.example', '"a b"@firm.example', `${'a'.repeat(65)}@firm.example`, null, 12]) {
      expect(isMailAddress(bad), String(bad)).toBe(false);
    }
    expect(headerText('Alert\r\nBcc: x@y.example')).toBe('Alert Bcc: x@y.example');
    expect(headerText('x'.repeat(300))).toHaveLength(200);
  });

  it('a rule is e-mailed only to an active user of the system', async () => {
    const base = { name: 'Mail', condition: { type: 'cash_negative' }, delivery: 'immediate' };
    const refused = async (body) => {
      const res = await admin.post('/api/alert-rules', { kind: 'portfolio', ...base, ...body });
      return [res.status, res.body.error?.details?.[0]];
    };
    expect(await refused({})).toEqual([400, { path: 'notify_email', message: 'Required when alerts are e-mailed' }]);
    expect(await refused({ notify_email: 'someone@elsewhere.example' })).toEqual([400, { path: 'notify_email', message: 'Not the e-mail address of an active user' }]);
    expect(await refused({ notify_email: 'left@firm.example' })).toEqual([400, { path: 'notify_email', message: 'Not the e-mail address of an active user' }]);
    expect((await refused({ notify_email: 'desk@firm.example\nBcc: x@y.example' }))[0]).toBe(400);
    expect((await refused({ delivery: 'weekly', notify_email: 'desk@firm.example' }))[0]).toBe(400);
    expect(await refused({ delivery: 'none', escalate_after_days: 2 })).toEqual([400, { path: 'escalate_to_role', message: 'Required for escalation' }]);
    expect(await refused({ delivery: 'none', escalate_to_role: 'compliance' })).toEqual([400, { path: 'escalate_after_days', message: 'Required for escalation' }]);
    expect((await refused({ delivery: 'none', escalate_after_days: 2, escalate_to_role: 'viewer' }))[0]).toBe(400);
    expect((await refused({ delivery: 'none', cooldown_days: 400 }))[0]).toBe(400);
    // Without delivery the address is only stored, as before.
    const kept = await createRule({ ...base, delivery: 'none', notify_email: 'someone@elsewhere.example' });
    expect(kept).toMatchObject({ delivery: 'none', cooldown_days: 0, escalate_after_days: null, escalate_to_role: null });
    await admin.delete(`/api/alert-rules/${kept.id}`);
  });
});

describe('the e-mail queue', () => {
  let weight; let cash; let value; let south;

  it('queues each new alert of an "at once" rule, cut down to what the recipient may see', async () => {
    // The rule covers the firm; its recipient sees family South only, so of the three alerts one is queued.
    weight = await createRule({ name: 'Concentration', condition: { type: 'position_weight_above', pct: '10' }, delivery: 'immediate', notify_email: 'RM.South@firm.example' });
    const out = await evaluateAlerts(db, AS_OF, null, { ruleIds: [weight.id] });
    expect(out).toMatchObject({ events_created: 3, mail_queued: 1, mail_withheld: 2 });
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'immediate', to_user_id: rm.user.id, to_email: 'rm.south@firm.example', subject: 'WealthCortex alert: Concentration', status: 'queued', business_date: AS_OF });
    expect(rows[0].body).toContain('Account C (ACC): Alpha Industries is 11.88% of the portfolio');
    expect(rows[0].body).not.toMatch(/Account A|Account B|ACA|ACB/);
    const [event] = (await query('select account_id from alert_event where id = any($1)', [rows[0].event_ids])).rows;
    expect(event.account_id).toBe(s.c.id);
    // Evaluating again raises nothing new, so nothing more is queued.
    expect(await evaluateAlerts(db, AS_OF, null, { ruleIds: [weight.id] })).toMatchObject({ events_created: 0, mail_queued: 0 });
    expect(await outbox()).toHaveLength(1);
  });

  it('puts the day\'s alerts of "summary" rules in one message per person', async () => {
    cash = await createRule({ name: 'Cash heavy', condition: { type: 'cash_pct_above', pct: '50' }, delivery: 'digest', notify_email: 'desk@firm.example' });
    value = await createRule({ name: 'Any value', condition: { type: 'value_above', amount: '1' }, delivery: 'digest', notify_email: 'desk@firm.example' });
    south = await createRule({ name: 'Cash very heavy', condition: { type: 'cash_pct_above', pct: '60' }, delivery: 'digest', notify_email: 'rm.south@firm.example' });
    const out = await evaluateAlerts(db, AS_OF, null, { ruleIds: [cash.id, value.id, south.id] });
    // 9 alerts. The desk gets its 6 in one message; the manager gets account C's one and the other 2 are withheld.
    expect(out).toMatchObject({ events_created: 9, mail_queued: 2, mail_withheld: 2 });
    const [toDesk] = await outbox(`kind = 'digest' and to_user_id = ${desk.user.id}`);
    expect(toDesk.subject).toBe(`WealthCortex alerts: 6 new on ${AS_OF}`);
    expect(toDesk.event_ids).toHaveLength(6);
    expect(toDesk.body.split('\n').filter((l) => l === 'Any value' || l === 'Cash heavy')).toEqual(['Any value', 'Cash heavy']);
    expect(toDesk.body.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(6);
    const [toRm] = await outbox(`kind = 'digest' and to_user_id = ${rm.user.id}`);
    expect(toRm.subject).toBe(`WealthCortex alerts: 1 new on ${AS_OF}`);
    expect(toRm.body).toContain('Account C (ACC)');
    expect(toRm.body).not.toMatch(/Account A|Account B/);
    // The same alerts are not summarised twice.
    expect(await evaluateAlerts(db, AS_OF, null, { ruleIds: [cash.id, value.id, south.id] })).toMatchObject({ events_created: 0, mail_queued: 0 });
    expect(await outbox("kind = 'digest'")).toHaveLength(2);
  });

  it('sends nothing while no transport is set up, and only operations may ask', async () => {
    expect(getMailTransport()).toBeNull();
    expect((await viewer.post('/api/alerts/outbox/deliver', {})).status).toBe(403);
    expect((await rm.post('/api/alerts/outbox/deliver', {})).status).toBe(403);
    expect((await rm.get('/api/alerts/outbox')).status).toBe(403);
    const res = await desk.post('/api/alerts/outbox/deliver', {});
    expect(res.body).toEqual({ configured: false, sent: 0, failed: 0, cancelled: 0, waiting: 3 });
    expect((await outbox("status = 'queued'"))).toHaveLength(3);
    const list = await compliance.get('/api/alerts/outbox', { status: 'queued' });
    expect(list.body).toMatchObject({ total: 3, configured: false });
    expect(list.body.rows[0]).not.toHaveProperty('body');
    expect(list.body.rows.map((r) => r.to_user_name)).toEqual(['Test User', 'Test User', 'Test User']);
    expect((await query("select count(*)::int as n from audit_log where entity = 'alert_outbox' and action = 'deliver'")).rows[0].n).toBe(1);
  });

  it('cancels a message whose recipient may no longer see its alerts or is no longer a user, and sends the rest', async () => {
    // The manager moves to family North: the queued messages about account C are no longer theirs to read.
    await query('update user_scope set scope_id = $2 where user_id = $1', [rm.user.id, s.north.id]);
    const transport = recordingTransport();
    const out = await deliverOutbox(db, { transport });
    expect(out).toEqual({ configured: true, sent: 1, failed: 0, cancelled: 2, waiting: 0 });
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toMatchObject({ to: 'desk@firm.example', subject: `WealthCortex alerts: 6 new on ${AS_OF}` });
    const cancelled = await outbox("status = 'cancelled'");
    expect(cancelled.map((r) => r.last_error)).toEqual(Array(2).fill('The recipient may no longer see every alert in this message'));
    expect((await outbox("status = 'sent'"))[0].sent_at).not.toBeNull();
    await query('update user_scope set scope_id = $2 where user_id = $1', [rm.user.id, s.south.id]);

    // A queued message for someone who has since been switched off, or whose address changed, is cancelled too.
    const [event] = (await query('select id from alert_event where alert_rule_id = $1 and account_id = $2', [cash.id, s.a.id])).rows;
    const queue = (user, email) => insert(db, 'alert_outbox', { kind: 'immediate', to_user_id: user.user.id, to_email: email, subject: 'S', body: 'B', event_ids: [event.id], business_date: AS_OF });
    await queue(gone, 'left@firm.example');
    await queue(desk, 'old.desk@firm.example');
    const again = await deliverOutbox(db, { transport });
    expect(again).toMatchObject({ sent: 0, cancelled: 2, waiting: 0 });
    expect(transport.sent).toHaveLength(1);
  });

  it('keeps a message that could not be sent, and gives up after five tries', async () => {
    const [event] = (await query('select id from alert_event where alert_rule_id = $1 and account_id = $2', [cash.id, s.a.id])).rows;
    const row = await insert(db, 'alert_outbox', { kind: 'immediate', to_user_id: desk.user.id, to_email: 'desk@firm.example', subject: 'S', body: 'B', event_ids: [event.id], business_date: AS_OF });
    const failing = recordingTransport({ failFor: () => true });
    expect(await deliverOutbox(db, { transport: failing })).toMatchObject({ sent: 0, failed: 1, waiting: 1 });
    expect((await outbox(`id = ${row.id}`))[0]).toMatchObject({ status: 'queued', attempts: 1, last_error: 'The mail server refused the message' });
    for (let i = 1; i < MAX_ATTEMPTS; i += 1) await deliverOutbox(db, { transport: failing });
    expect((await outbox(`id = ${row.id}`))[0]).toMatchObject({ status: 'failed', attempts: 5 });
    // Through the route, with a transport registered by the deployment.
    const working = recordingTransport();
    setMailTransport(working);
    await query("update alert_outbox set status = 'queued', attempts = 0 where id = $1", [row.id]);
    expect((await desk.post('/api/alerts/outbox/deliver', {})).body).toEqual({ configured: true, sent: 1, failed: 0, cancelled: 0, waiting: 0 });
    expect(working.sent).toEqual([{ to: 'desk@firm.example', subject: 'S', text: 'B' }]);
    expect(() => setMailTransport({})).toThrow();
  });
});

describe('snooze', () => {
  let event; let other;
  const tomorrow = addDays(new Date().toISOString().slice(0, 10), 2);

  it('puts an open alert aside until a date: still open, not counted, and back on request', async () => {
    const rows = (await admin.get('/api/alerts', { status: 'open' })).body.rows;
    event = rows.find((e) => e.rule_name === 'Cash heavy' && e.account_id === s.c.id);
    other = rows.find((e) => e.rule_name === 'Cash heavy' && e.account_id === s.a.id);
    const before = (await admin.get('/api/alerts/summary')).body;
    expect(before).toMatchObject({ open: 12, snoozed: 0, escalated: 0 });

    expect((await admin.post(`/api/alerts/${event.id}/snooze`, {})).status).toBe(400);
    expect((await admin.post(`/api/alerts/${event.id}/snooze`, { until: '2020-01-01' })).status).toBe(400);
    expect((await admin.post(`/api/alerts/${event.id}/snooze`, { until: addDays(tomorrow, 400) })).status).toBe(400);
    expect((await viewer.post(`/api/alerts/${event.id}/snooze`, { until: tomorrow })).status).toBe(403);
    const res = await rm.post(`/api/alerts/${event.id}/snooze`, { until: tomorrow, note: 'Client is selling next week' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'open', snoozed_until: tomorrow, snoozed_by: rm.user.id, note: 'Client is selling next week' });
    expect((await admin.get('/api/alerts/summary')).body).toMatchObject({ open: 11, snoozed: 1 });
    expect((await admin.get('/api/alerts', { snoozed: '1' })).body.rows.map((e) => [e.id, e.snoozed])).toEqual([[event.id, true]]);
    expect((await admin.get('/api/alerts', { status: 'open', snoozed: '0' })).body.total).toBe(11);
    expect((await admin.get('/api/alerts', { snoozed: 'maybe' })).status).toBe(400);

    const back = await admin.post(`/api/alerts/${event.id}/unsnooze`, {});
    expect(back.body).toMatchObject({ snoozed_until: null, snoozed_by: null });
    expect((await admin.post(`/api/alerts/${event.id}/unsnooze`, {})).status).toBe(422);
    expect((await query("select action, user_id from audit_log where entity = 'alert_event' and entity_id = $1 order by id", [event.id])).rows)
      .toEqual([{ action: 'snooze', user_id: rm.user.id }, { action: 'unsnooze', user_id: admin.user.id }]);
  });

  it('is for open alerts the user may see', async () => {
    // Account A is outside the manager's coverage: the same answer as an alert that does not exist.
    expect((await rm.post(`/api/alerts/${other.id}/snooze`, { until: tomorrow })).status).toBe(404);
    expect((await rm.post('/api/alerts/987654/snooze', { until: tomorrow })).status).toBe(404);
    await admin.post(`/api/alerts/${other.id}/acknowledge`, {});
    expect((await admin.post(`/api/alerts/${other.id}/snooze`, { until: tomorrow })).status).toBe(422);
    expect((await query('select snoozed_until from alert_event where id = $1', [other.id])).rows[0].snoozed_until).toBeNull();
  });
});

describe('quiet period', () => {
  it('does not raise the same account again within the rule\'s days, whatever became of the first alert', async () => {
    const rule = await createRule({ name: 'Quiet', scope_kind: 'account', scope_id: s.a.id, condition: { type: 'value_above', amount: '1' }, cooldown_days: 3 });
    const on = (n) => evaluateAlerts(db, addDays(AS_OF, n), null, { ruleIds: [rule.id] });
    expect(await on(0)).toMatchObject({ events_created: 1, events_suppressed: 0 });
    await query("update alert_event set status = 'closed' where alert_rule_id = $1", [rule.id]);
    // Raised on day 0: days 1 and 2 are inside the three-day quiet period, day 3 is outside it.
    expect(await on(1)).toMatchObject({ events_created: 0, events_suppressed: 1 });
    const two = await on(2);
    expect(two).toMatchObject({ events_created: 0, events_suppressed: 1 });
    expect(two.rules[0]).toMatchObject({ fired: 1, created: 0, existing: 0, suppressed: 1 });
    expect(await on(3)).toMatchObject({ events_created: 1, events_suppressed: 0 });
    expect((await query('select triggered_on from alert_event where alert_rule_id = $1 order by id', [rule.id])).rows.map((r) => r.triggered_on)).toEqual([AS_OF, addDays(AS_OF, 3)]);
  });
});

describe('escalation', () => {
  let rule; let events;

  it('escalates an alert nobody acknowledged after the rule\'s days, once, and tells the role', async () => {
    rule = await createRule({ name: 'North value', scope_kind: 'family_group', scope_id: s.north.id, condition: { type: 'value_above', amount: '1' }, keep_open: true, escalate_after_days: 2, escalate_to_role: 'compliance' });
    expect(await evaluateAlerts(db, AS_OF, null, { ruleIds: [rule.id] })).toMatchObject({ events_created: 2, escalated: 0 });
    events = (await query('select id, account_id from alert_event where alert_rule_id = $1 order by account_id', [rule.id])).rows;
    // Account B's alert is acknowledged in time; account A's is left alone.
    const [forA, forB] = [events.find((e) => e.account_id === s.a.id), events.find((e) => e.account_id === s.b.id)];
    await admin.post(`/api/alerts/${forB.id}/acknowledge`, {});

    // One day later nothing is due; after two days account A's alert is. (Other rules have no escalation.)
    expect(await escalateAlerts(db, addDays(AS_OF, 1), null)).toEqual({ escalated: 0, queued: 0 });
    expect(await escalateAlerts(db, addDays(AS_OF, 2), desk.user)).toEqual({ escalated: 1, queued: 1 });
    const row = (await query('select * from alert_event where id = $1', [forA.id])).rows[0];
    expect(row).toMatchObject({ status: 'open', escalated_on: addDays(AS_OF, 2), escalated_to_role: 'compliance' });
    expect(row.escalated_at).not.toBeNull();
    expect((await query('select escalated_at from alert_event where id = $1', [forB.id])).rows[0].escalated_at).toBeNull();
    const [mail] = await outbox("kind = 'escalation'");
    expect(mail).toMatchObject({ to_user_id: compliance.user.id, to_email: 'compliance@firm.example', subject: 'WealthCortex: 1 alert needs attention' });
    expect(mail.event_ids.map(Number)).toEqual([forA.id]);
    expect(mail.body).toContain('Account A (ACA)');
    expect((await query("select action, user_id, after from audit_log where entity = 'alert_event' and entity_id = $1 and action = 'escalate'", [forA.id])).rows)
      .toEqual([{ action: 'escalate', user_id: desk.user.id, after: { role: 'compliance', after_days: 2, on: addDays(AS_OF, 2) } }]);
    expect(await escalateAlerts(db, addDays(AS_OF, 3), null)).toEqual({ escalated: 0, queued: 0 });
    expect((await admin.get('/api/alerts', { escalated: '1' })).body.rows.map((e) => e.id)).toEqual([forA.id]);
    expect((await admin.get('/api/alerts/summary')).body.escalated).toBe(1);
  });

  it('leaves a snoozed alert alone until its date, and never mails a person outside the alert\'s coverage', async () => {
    // A rule over account C, escalating to relationship managers: the manager of family South is told, nobody else has the role.
    const c = await createRule({ name: 'South value', scope_kind: 'account', scope_id: s.c.id, condition: { type: 'value_above', amount: '1' }, keep_open: true, escalate_after_days: 1, escalate_to_role: 'relationship_manager' });
    const a = await createRule({ name: 'A value', scope_kind: 'account', scope_id: s.a.id, condition: { type: 'cash_pct_above', pct: '1' }, keep_open: true, escalate_after_days: 1, escalate_to_role: 'relationship_manager' });
    await evaluateAlerts(db, AS_OF, null, { ruleIds: [c.id, a.id] });
    const [forC] = (await query('select id from alert_event where alert_rule_id = $1', [c.id])).rows;
    await query('update alert_event set snoozed_until = $2 where id = $1', [forC.id, addDays(AS_OF, 5)]);
    await query("delete from alert_outbox where kind = 'escalation'");
    // Day 1: account A's alert escalates, but the only relationship manager may not see account A, so no mail.
    expect(await escalateAlerts(db, addDays(AS_OF, 1), null)).toEqual({ escalated: 1, queued: 0 });
    expect(await outbox("kind = 'escalation'")).toEqual([]);
    // Day 5: the snooze is over and account C's alert goes to its manager.
    expect(await escalateAlerts(db, addDays(AS_OF, 5), null)).toEqual({ escalated: 1, queued: 1 });
    const [mail] = await outbox("kind = 'escalation'");
    expect(mail).toMatchObject({ to_user_id: rm.user.id });
    expect(mail.event_ids.map(Number)).toEqual([forC.id]);
  });
});
