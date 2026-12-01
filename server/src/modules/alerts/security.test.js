import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { api, loginAs, resetDb } from '../../../test/helpers.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';
import { evaluateAlerts, evaluateCondition, evaluateRule, normalizeCondition } from './index.js';

const db = { query };
let admin; let ops; let viewer; let rm; let s;
const rules = {};

const rule = (o) => ({ name: 'Rule', kind: 'portfolio', condition: { type: 'cash_negative' }, ...o });

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  admin = await api();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  // A relationship manager limited to the South family (account C only).
  rm = await loginAs('relationship_manager');
  await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });

  const create = async (key, body) => { const res = await admin.post('/api/alert-rules', rule(body)); expect(res.status).toBe(201); rules[key] = res.body; };
  await create('north', { name: 'North value watch', scope_kind: 'family_group', scope_id: s.north.id, condition: { type: 'value_above', amount: '1000', level: 'coverage' } });
  await create('firm', { name: 'Firm concentration', condition: { type: 'position_weight_above', pct: '10' } });
  await create('south', { name: 'South value watch', scope_kind: 'family_group', scope_id: s.south.id, condition: { type: 'value_above', amount: '1000', level: 'coverage' } });
  await create('price', { name: 'Alpha price', kind: 'market', condition: { type: 'price_above', security_id: s.alpha.id, price: '1' } });
  await create('northHeld', { name: 'What account A holds', kind: 'market', scope_kind: 'account', scope_id: s.a.id, condition: { type: 'price_change_pct', days: 15, pct: '0.01' } });
  const run = await evaluateAlerts(db, AS_OF, admin.user, { force: true });
  expect(run.rules_failed).toBe(0);
});

describe('roles', () => {
  it('a viewer never changes a rule or an alert', async () => {
    const event = (await query('select id from alert_event order by id limit 1')).rows[0];
    for (const call of [
      viewer.post('/api/alert-rules', rule()), viewer.put(`/api/alert-rules/${rules.firm.id}`, { name: 'x' }), viewer.delete(`/api/alert-rules/${rules.firm.id}`),
      viewer.post('/api/alert-rules/test', rule()), viewer.post('/api/alerts/acknowledge', { ids: [event.id] }),
      viewer.post(`/api/alerts/${event.id}/acknowledge`, {}), viewer.post(`/api/alerts/${event.id}/close`, {}), viewer.post('/api/alerts/evaluate', {}),
    ]) expect((await call).status).toBe(403);
  });

  it('the firm-wide evaluation job is for administrators and operations only, and not for users limited to some clients', async () => {
    for (const role of ['fund_manager', 'compliance', 'relationship_manager', 'dealer', 'checker']) {
      expect((await (await loginAs(role)).post('/api/alerts/evaluate', {})).status).toBe(403);
    }
    const limitedOps = await loginAs('operations');
    await insert(db, 'user_scope', { user_id: limitedOps.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    expect((await limitedOps.post('/api/alerts/evaluate', {})).status).toBe(403);
    const ok = await ops.post('/api/alerts/evaluate', { date: AS_OF });
    expect(ok.status).toBe(200);
    expect(ok.body.job_run_id).toBeGreaterThan(0);
    // A list of rule ids is bounded.
    expect((await ops.post('/api/alerts/evaluate', { rule_ids: Array.from({ length: 1001 }, (_, i) => i + 1) })).status).toBe(400);
  });
});

describe('per-client isolation', () => {
  it('rules over other clients are not listed and answer 404 by id', async () => {
    const listed = (await rm.get('/api/alert-rules')).body.rows.map((r) => r.name).sort();
    // Their own family's rule and the pure market-data rule; nothing that names or covers the North family or the firm.
    expect(listed).toEqual(['Alpha price', 'South value watch']);
    expect((await rm.get('/api/alert-rules', { lookup: 1 })).body.map((r) => r.label).sort()).toEqual(['Alpha price', 'South value watch']);
    for (const key of ['north', 'firm', 'northHeld']) {
      expect((await rm.get(`/api/alert-rules/${rules[key].id}`)).status).toBe(404);
      expect((await rm.put(`/api/alert-rules/${rules[key].id}`, { name: 'Taken over', scope_kind: 'family_group', scope_id: s.south.id })).status).toBe(404);
      expect((await rm.delete(`/api/alert-rules/${rules[key].id}`)).status).toBe(404);
      expect((await rm.post(`/api/alert-rules/${rules[key].id}/test`, {})).status).toBe(404);
    }
    expect((await rm.get('/api/alert-rules/99999999')).status).toBe(404);
    expect((await query('select name from alert_rule where id = $1', [rules.north.id])).rows[0].name).toBe('North value watch');
    expect((await rm.get(`/api/alert-rules/${rules.south.id}`)).status).toBe(200);
  });

  it('a firm-level market rule can be read but not changed by a user limited to some clients', async () => {
    expect((await rm.get(`/api/alert-rules/${rules.price.id}`)).status).toBe(200);
    expect((await rm.put(`/api/alert-rules/${rules.price.id}`, { name: 'Mine now' })).status).toBe(403);
    expect((await rm.delete(`/api/alert-rules/${rules.price.id}`)).status).toBe(403);
  });

  it('a rule cannot be created over, or moved to, coverage outside the user\'s clients', async () => {
    expect((await rm.post('/api/alert-rules', rule({ scope_kind: 'family_group', scope_id: s.north.id }))).status).toBe(404);
    expect((await rm.post('/api/alert-rules', rule({ scope_kind: 'account', scope_id: s.a.id }))).status).toBe(404);
    expect((await rm.post('/api/alert-rules', rule({ scope_kind: 'account', scope_id: 99999999 }))).status).toBe(404);
    expect((await rm.post('/api/alert-rules', rule())).status).toBe(403); // the whole firm
    expect((await rm.post('/api/alert-rules/test', rule({ scope_kind: 'owner', scope_id: s.asha.id }))).status).toBe(404);
    expect((await rm.put(`/api/alert-rules/${rules.south.id}`, { scope_kind: 'family_group', scope_id: s.north.id })).status).toBe(404);
  });

  it('events: only those of visible accounts, of visible rules, and firm-level market data', async () => {
    const seen = (await rm.get('/api/alerts')).body.rows.map((e) => [e.rule_name, e.account_code]);
    expect(seen.sort()).toEqual([['Alpha price', null], ['Firm concentration', 'ACC'], ['South value watch', null]]);
    // The coverage-level event of the North rule carries the family's name and value; the market rule over account A
    // shows what that account holds. Neither is theirs to see.
    const hidden = (await query('select id from alert_event where alert_rule_id = any($1)', [[rules.north.id, rules.northHeld.id]])).rows;
    expect(hidden.length).toBeGreaterThan(0);
    for (const e of hidden) {
      expect((await rm.post(`/api/alerts/${e.id}/acknowledge`, {})).status).toBe(404);
      expect((await rm.post(`/api/alerts/${e.id}/close`, {})).status).toBe(404);
    }
    expect((await rm.post('/api/alerts/acknowledge', { ids: hidden.map((e) => e.id) })).status).toBe(404);
    expect((await query("select count(*)::int as n from alert_event where id = any($1) and status = 'open'", [hidden.map((e) => e.id)])).rows[0].n).toBe(hidden.length);
    const summary = (await rm.get('/api/alerts/summary')).body;
    expect(summary.open).toBe(3);
    expect((await rm.get('/api/alerts', { account_id: s.a.id })).body.total).toBe(0);
    expect((await rm.get('/api/alerts', { rule_id: rules.north.id })).body.total).toBe(0);
  });

  it('the alert-events report leaves out coverage-level events of rules outside the user\'s clients', async () => {
    const report = getReport('alert-events');
    const mine = await report.run(db, { accountIds: [s.c.id], user: rm.user, params: { from: '2025-05-01', to: '2025-05-31' } });
    expect(mine.rows.map((r) => r.rule_name).sort()).toEqual(['Alpha price', 'Firm concentration', 'South value watch']);
    const everything = await report.run(db, { accountIds: [s.a.id, s.b.id, s.c.id], user: admin.user, params: { from: '2025-05-01', to: '2025-05-31' } });
    expect(everything.rows.map((r) => r.rule_name)).toContain('North value watch');
  });

  it('acknowledging is audited with the acting user', async () => {
    const mine = (await rm.get('/api/alerts', { rule_id: rules.south.id })).body.rows[0];
    expect((await rm.post(`/api/alerts/${mine.id}/acknowledge`, { note: 'Seen' })).status).toBe(200);
    const log = (await query("select action, user_id from audit_log where entity = 'alert_event' and entity_id = $1", [mine.id])).rows;
    expect(log).toEqual([{ action: 'acknowledge', user_id: rm.user.id }]);
  });
});

describe('rule bodies', () => {
  it('only the rule\'s own fields are taken from a body', async () => {
    const res = await ops.put(`/api/alert-rules/${rules.firm.id}`, { name: 'Firm concentration', id: 999999, created_by: rm.user.id, last_evaluated_on: '1999-01-01', created_at: '1999-01-01T00:00:00Z', open_events: 77 });
    expect(res.status).toBe(200);
    const row = (await query('select * from alert_rule where id = $1', [rules.firm.id])).rows[0];
    expect(row).toMatchObject({ id: rules.firm.id, created_by: admin.user.id, last_evaluated_on: AS_OF, updated_by: ops.user.id });
    const created = await ops.post('/api/alert-rules', rule({ id: 555555, created_by: rm.user.id, last_evaluated_on: '1999-01-01' }));
    expect(created.body).toMatchObject({ created_by: ops.user.id, last_evaluated_on: null });
    expect(created.body.id).not.toBe(555555);
    await ops.delete(`/api/alert-rules/${created.body.id}`);
  });

  it('text and numbers are bounded', async () => {
    const bad = async (body) => expect((await ops.post('/api/alert-rules', rule(body))).status).toBe(400);
    await bad({ name: 'x'.repeat(201) });
    await bad({ notify_email: `${'a'.repeat(300)}@example.com` });
    await bad({ condition: { type: 'value_below', amount: '1'.padEnd(30, '0') } }); // would overflow the stored threshold
    await bad({ condition: { type: 'value_below', amount: '1.1234567' } });
    await bad({ condition: { type: 'cash_pct_above', pct: '100000000' } });
    await bad({ condition: { type: 'value_below', amount: ['5'] } });
    await bad({ condition: { type: 'value_below', amount: { toString: 'x' } } });
    await bad({ condition: ['value_below'] });
    await bad({ kind: 'market', condition: { type: 'price_above', security_id: s.alpha.id, price: '9'.repeat(40) } });
    await bad({ condition: { type: 'value_change_pct', days: 1e9, pct: '5' } });
  });

  it('the condition type is looked up in a fixed list: inherited property names are not types', async () => {
    for (const type of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'prototype', '', null, 5, ['value_below'], { type: 'value_below' }]) {
      const res = await ops.post('/api/alert-rules', rule({ condition: { type } }));
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toBe('condition.type');
      expect(() => evaluateCondition({ type }, {}, {})).toThrow(/Unknown alert condition/);
    }
    // A condition smuggled in through JSON.parse('{"__proto__": ...}') does not get its type from the prototype.
    const smuggled = JSON.parse('{"__proto__": {"type": "cash_negative"}}');
    expect(() => normalizeCondition('portfolio', smuggled)).toThrow(/Choose what the alert watches for/);
    await expect(evaluateRule(db, { kind: 'constructor', scope_kind: 'firm', condition: { type: 'cash_negative' } }, AS_OF)).rejects.toMatchObject({ status: 400 });
  });

  it('only the known fields of a condition are stored, whatever else and however deeply nested the body carries', async () => {
    let deep = { leaf: true };
    for (let i = 0; i < 200; i += 1) deep = { deep };
    const res = await ops.post('/api/alert-rules', rule({ condition: { type: 'value_below', amount: '5', level: 'account', extra: deep, constructor: { prototype: { polluted: true } }, script: 'process.exit(1)' } }));
    expect(res.status).toBe(201);
    expect(res.body.condition).toEqual({ type: 'value_below', amount: '5', level: 'account' });
    expect({}.polluted).toBeUndefined();
    await ops.delete(`/api/alert-rules/${res.body.id}`);
  });

  it('a stored rule that could not be created through the API is skipped, and the run carries on', async () => {
    const legacy = await insert(db, 'alert_rule', { name: 'Legacy huge threshold', kind: 'portfolio', scope_kind: 'firm', condition: JSON.stringify({ type: 'value_below', amount: '1'.padEnd(30, '0') }) });
    const run = await evaluateAlerts(db, AS_OF, admin.user, { force: true, ruleIds: [legacy.id, rules.south.id] });
    expect(run).toMatchObject({ rules_failed: 1, rules_evaluated: 1 });
    await query('delete from alert_rule where id = $1', [legacy.id]);
  });
});

describe('lists are bounded', () => {
  it('odd paging and filter values never reach the SQL text', async () => {
    for (const page of ['Infinity', '1e300', '-1', 'x']) expect((await admin.get('/api/alerts', { page, pageSize: page })).status).toBe(200);
    expect((await admin.get('/api/alerts', { kind: "market' or '1'='1" })).status).toBe(400);
    expect((await admin.get('/api/alerts', { rule_id: 'abc' })).status).toBe(400);
    expect((await admin.get('/api/alert-rules', { kind: 'nonsense' })).status).toBe(400);
    expect((await admin.get('/api/alert-rules', { q: '%' })).body.total).toBe(0);
  });

  it('a bulk acknowledge takes a bounded list', async () => {
    expect((await ops.post('/api/alerts/acknowledge', { ids: Array.from({ length: 501 }, (_, i) => i + 1) })).status).toBe(400);
    expect((await ops.post('/api/alerts/acknowledge', { ids: [1], note: 'x'.repeat(2001) })).status).toBe(400);
  });
});
