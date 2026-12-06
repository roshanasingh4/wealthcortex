import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import { api, loginAs, makeExchange, resetDb } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { AS_OF, buildScenario } from '../dashboard/scenario.js';
import { evaluateAlerts, evaluateRule } from './evaluate.js';

const db = { query };
let client;
let s;

const fired = (rows) => rows.map((r) => [r.account_id, r.security_id, Number(r.value).toFixed(4)]);
const rule = (kind, condition, o = {}) => ({ kind, scope_kind: 'firm', scope_id: null, condition, ...o });
const countEvents = async (ruleId) => (await query('select count(*)::int as n from alert_event where ($1::bigint is null or alert_rule_id = $1)', [ruleId ?? null])).rows[0].n;
async function createRule(body) {
  const res = await client.post('/api/alert-rules', { name: `Rule ${body.condition.type}`, kind: 'portfolio', ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeAll(async () => {
  await resetDb();
  s = await buildScenario();
  client = await api();
});

describe('evaluateRule on the scenario (nothing stored)', () => {
  it('position_weight_above per account: A 10.25%, B 21.05%, C 11.88%', async () => {
    const out = await evaluateRule(db, rule('portfolio', { type: 'position_weight_above', pct: '10' }), AS_OF);
    expect(fired(out)).toEqual([[s.a.id, s.alpha.id, '10.2477'], [s.b.id, s.beta.id, '21.0526'], [s.c.id, s.alpha.id, '11.8812']]);
    expect(out[1].message).toBe('Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.');
  });

  it('position_weight_above for the coverage as one portfolio: Alpha is 180,000 of 2,056,000', async () => {
    const out = await evaluateRule(db, rule('portfolio', { type: 'position_weight_above', pct: '8', level: 'coverage' }), AS_OF);
    expect(fired(out)).toEqual([[null, s.alpha.id, '8.7549']]);
    expect(out[0].message).toBe('All clients: Alpha Industries is 8.75% of the portfolio, above 8.00%.');
    const family = await evaluateRule(db, rule('portfolio', { type: 'value_above', amount: '1500000', level: 'coverage' }, { scope_kind: 'family_group', scope_id: s.north.id }), AS_OF);
    expect(family.map((r) => r.message)).toEqual(['North Family: net value 15,51,000.00 is above 15,00,000.00.']);
  });

  it('value and cash conditions', async () => {
    expect(fired(await evaluateRule(db, rule('portfolio', { type: 'value_below', amount: '400000' }), AS_OF))).toEqual([[s.b.id, null, '380000.0000']]);
    // Cash share: A 81.13%, B 78.95%, C 88.12%
    expect(fired(await evaluateRule(db, rule('portfolio', { type: 'cash_pct_below', pct: '80' }), AS_OF))).toEqual([[s.b.id, null, '78.9474']]);
    expect(await evaluateRule(db, rule('portfolio', { type: 'cash_negative' }), AS_OF)).toEqual([]);
    expect(fired(await evaluateRule(db, rule('portfolio', { type: 'unrealized_gain_pct_below', pct: '-15' }), AS_OF))).toEqual([[s.b.id, null, '-20.0000']]);
    // Alpha alone: A bought at 100 (+20%), C at 110 (+9.09%)
    expect(fired(await evaluateRule(db, rule('portfolio', { type: 'unrealized_gain_pct_above', pct: '15', security_id: s.alpha.id }), AS_OF))).toEqual([[s.a.id, s.alpha.id, '20.0000']]);
  });

  it('value_change_pct over 15 days is net of capital flows', async () => {
    // 30 April -> 15 May.  A: 1,215,500 -> 1,171,000 after withdrawing 50,000 = +0.4525%
    //                      B: 290,000 -> 380,000 after adding 100,000 = -3.4483%.  C: 502,500 -> 505,000 = +0.4975%
    const down = await evaluateRule(db, rule('portfolio', { type: 'value_change_pct', days: 15, pct: '3', direction: 'down' }), AS_OF);
    expect(fired(down)).toEqual([[s.b.id, null, '-3.4483']]);
    const either = await evaluateRule(db, rule('portfolio', { type: 'value_change_pct', days: 15, pct: '0.45', direction: 'either' }), AS_OF);
    expect(fired(either)).toEqual([[s.a.id, null, '0.4525'], [s.b.id, null, '-3.4483'], [s.c.id, null, '0.4975']]);
  });

  it('net_flow_above over 15 days', async () => {
    const out = await evaluateRule(db, rule('portfolio', { type: 'net_flow_above', days: 15, amount: '40000', direction: 'either' }), AS_OF);
    expect(fired(out)).toEqual([[s.a.id, null, '-50000.0000'], [s.b.id, null, '100000.0000']]);
    expect(fired(await evaluateRule(db, rule('portfolio', { type: 'net_flow_above', days: 15, amount: '40000', direction: 'out' }), AS_OF))).toEqual([[s.a.id, null, '-50000.0000']]);
  });

  it('market conditions use held securities, or the one named', async () => {
    // 15 days: Alpha 115 -> 120 (+4.35%), Beta 45 -> 40 (-11.11%), bond 1005 -> 1010 (+0.50%)
    const any = await evaluateRule(db, rule('market', { type: 'price_change_pct', days: 15, pct: '4', direction: 'either' }), AS_OF);
    expect(fired(any)).toEqual([[null, s.alpha.id, '4.3478'], [null, s.beta.id, '-11.1111']]);
    const south = await evaluateRule(db, rule('market', { type: 'price_change_pct', days: 15, pct: '4', direction: 'either' }, { scope_kind: 'family_group', scope_id: s.south.id }), AS_OF);
    expect(fired(south)).toEqual([[null, s.alpha.id, '4.3478']]); // the South family does not hold Beta
    const one = await evaluateRule(db, rule('market', { type: 'price_change_pct', days: 15, pct: '4', direction: 'down', security_id: s.beta.id }), AS_OF);
    expect(one.map((r) => r.message)).toEqual(['Beta Mills: price fell 11.11% over 15 days, more than 4.00% (45 to 40).']);
    expect(fired(await evaluateRule(db, rule('market', { type: 'price_below', security_id: s.alpha.id, price: '125' }), AS_OF))).toEqual([[null, s.alpha.id, '120.0000']]);
    expect(await evaluateRule(db, rule('market', { type: 'price_above', security_id: s.alpha.id, price: '125' }), AS_OF)).toEqual([]);
  });

  it('account conditions', async () => {
    const maturity = await evaluateRule(db, rule('account', { type: 'maturity_within_days', days: 30 }), AS_OF);
    expect(fired(maturity)).toEqual([[s.a.id, s.bond.id, '17.0000']]);
    expect(maturity[0].message).toBe('Account A (ACA): Gamma Power 8% 2025 matures on 1 Jun 2025 (in 17 days).');
    expect(await evaluateRule(db, rule('account', { type: 'maturity_within_days', days: 16 }), AS_OF)).toEqual([]);

    expect(fired(await evaluateRule(db, rule('account', { type: 'kyc_status_is', status: 'expired' }), AS_OF))).toEqual([[s.b.id, null, '0.0000']]);

    // Last transactions: A 2 May (13 days), B 5 May (10 days), C 2 April (43 days)
    const quiet = await evaluateRule(db, rule('account', { type: 'no_activity_days', days: 20 }), AS_OF);
    expect(fired(quiet)).toEqual([[s.c.id, null, '43.0000']]);

    // B opened on 1 March 2025; on 15 February 2026 its first anniversary is 14 days away.
    const anniversary = await evaluateRule(db, rule('account', { type: 'inception_anniversary_within_days', days: 20 }), '2026-02-15');
    expect(fired(anniversary)).toEqual([[s.b.id, null, '14.0000']]);

    // Equity lots: A's Alpha (12 March 2025) turns long term on 13 March 2026, B's Beta (20 March) on 21 March,
    // C's Alpha (2 April) on 3 April. From 1 March 2026 with 30 days: the first two.
    const lots = await evaluateRule(db, rule('account', { type: 'lots_turning_long_term_within_days', days: 30 }), '2026-03-01');
    expect(fired(lots)).toEqual([[s.a.id, s.alpha.id, '1000.0000'], [s.b.id, s.beta.id, '2000.0000']]);
    expect(lots[0].message).toBe('Account A (ACA): 1000 of Alpha Industries turns long term on 13 Mar 2026.');
  });

  it('an account opened after the date is not evaluated', async () => {
    const out = await evaluateRule(db, rule('account', { type: 'kyc_status_is', status: 'expired' }), '2025-02-20');
    expect(out).toEqual([]); // B's inception is 1 March 2025
  });
});

describe('rules API', () => {
  it('creates, reads, updates and deletes a rule', async () => {
    const created = await createRule({ name: 'Concentration', condition: { type: 'position_weight_above', pct: 10 }, notify_email: 'desk@example.com' });
    expect(created).toMatchObject({
      name: 'Concentration', kind: 'portfolio', scope_kind: 'firm', scope_id: null, scope_label: 'All clients', frequency: 'daily', active: true,
      keep_open: false, notify_email: 'desk@example.com', condition: { type: 'position_weight_above', pct: '10', level: 'account' }, open_events: 0,
    });
    const updated = await client.put(`/api/alert-rules/${created.id}`, { frequency: 'weekly', scope_kind: 'family_group', scope_id: s.north.id });
    expect(updated.body).toMatchObject({ frequency: 'weekly', scope_label: 'North Family', name: 'Concentration' });
    const list = await client.get('/api/alert-rules', { kind: 'portfolio' });
    expect(list.body.rows.map((r) => r.name)).toContain('Concentration');
    expect((await client.get('/api/alert-rules', { kind: 'market' })).body.rows).toEqual([]);
    expect((await client.delete(`/api/alert-rules/${created.id}`)).status).toBe(204);
    expect((await client.get(`/api/alert-rules/${created.id}`)).status).toBe(404);
  });

  it('validates the rule and its condition', async () => {
    const bad = await client.post('/api/alert-rules', { name: '', kind: 'portfolio', condition: { type: 'value_below' } });
    expect(bad.status).toBe(400);
    const cond = await client.post('/api/alert-rules', { name: 'X', kind: 'portfolio', condition: { type: 'value_below' } });
    expect(cond.status).toBe(400);
    expect(cond.body.error.details).toEqual([{ path: 'condition.amount', message: 'Required' }]);
    const kind = await client.post('/api/alert-rules', { name: 'X', kind: 'market', condition: { type: 'value_below', amount: '1' } });
    expect(kind.body.error.details[0].path).toBe('condition.type');
    const scope = await client.post('/api/alert-rules', { name: 'X', kind: 'account', scope_kind: 'owner', condition: { type: 'kyc_status_is', status: 'expired' } });
    expect(scope.body.error.details).toEqual([{ path: 'scope_id', message: 'Required' }]);
    const mail = await client.post('/api/alert-rules', { name: 'X', kind: 'account', notify_email: 'not-an-address', condition: { type: 'kyc_status_is', status: 'expired' } });
    expect(mail.status).toBe(400);
    expect((await (await loginAs('viewer')).post('/api/alert-rules', { name: 'X', kind: 'portfolio', condition: { type: 'cash_negative' } })).status).toBe(403);
  });

  it('"test" shows what would fire without storing anything', async () => {
    const created = await createRule({ condition: { type: 'position_weight_above', pct: '10' } });
    const before = await countEvents();
    const res = await client.post(`/api/alert-rules/${created.id}/test`, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rule_id: created.id, date: AS_OF, count: 3 });
    expect(res.body.would_fire[0]).toMatchObject({ account_id: s.a.id, security_id: s.alpha.id, message: 'Account A (ACA): Alpha Industries is 10.25% of the portfolio, above 10.00%.' });
    expect(await countEvents()).toBe(before);
    // An unsaved rule can be tried too, and on another date.
    const draft = await client.post('/api/alert-rules/test', { kind: 'account', condition: { type: 'maturity_within_days', days: 30 }, date: '2025-04-20' });
    expect(draft.body).toMatchObject({ date: '2025-04-20', count: 0, would_fire: [] });
    await client.delete(`/api/alert-rules/${created.id}`);
  });
});

describe('evaluateAlerts', () => {
  let weight; let weekly; let monthly; let inactive;

  beforeAll(async () => {
    await query('delete from alert_rule');
    weight = await createRule({ name: 'Concentration', condition: { type: 'position_weight_above', pct: '10' }, notify_email: 'desk@example.com' });
    weekly = await createRule({ name: 'Expired KYC', kind: 'account', frequency: 'weekly', condition: { type: 'kyc_status_is', status: 'expired' } });
    monthly = await createRule({ name: 'Quiet accounts', kind: 'account', frequency: 'monthly', condition: { type: 'no_activity_days', days: 20 } });
    inactive = await createRule({ name: 'Switched off', active: false, condition: { type: 'value_above', amount: '1' } });
  });

  it('runs the daily rule on a Thursday, skips weekly and monthly ones, and records the job', async () => {
    const res = await client.post('/api/alerts/evaluate', { date: AS_OF });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ date: AS_OF, rules_evaluated: 1, rules_skipped: 2, rules_failed: 0, events_created: 3, events_existing: 0 });
    expect(res.body.rules).toEqual([
      { id: weight.id, name: 'Concentration', due: true, fired: 3, created: 3, existing: 0, suppressed: 0 },
      { id: weekly.id, name: 'Expired KYC', due: false, fired: 0, created: 0, existing: 0, suppressed: 0 },
      { id: monthly.id, name: 'Quiet accounts', due: false, fired: 0, created: 0, existing: 0, suppressed: 0 },
    ]);
    expect(res.body.rules.some((r) => r.id === inactive.id)).toBe(false);
    const job = (await query('select * from job_run where id = $1', [res.body.job_run_id])).rows[0];
    expect(job).toMatchObject({ job: 'alerts_evaluate', business_date: AS_OF, status: 'done', created_by: client.user.id });
    expect(job.summary).toMatchObject({ events_created: 3, rules_evaluated: 1 });
    expect(job.finished_at).not.toBeNull();
    expect((await client.get('/api/admin/jobs', { job: 'alerts_evaluate' })).body.rows).toHaveLength(1);
    expect((await query('select last_evaluated_on from alert_rule where id = $1', [weight.id])).rows[0].last_evaluated_on).toBe(AS_OF);
  });

  it('stores the message, the figures and the e-mail that would have been sent', async () => {
    const { rows } = await query('select * from alert_event where alert_rule_id = $1 and account_id = $2', [weight.id, s.b.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      security_id: s.beta.id, triggered_on: AS_OF, last_seen_on: AS_OF, value: '21.052632', threshold: '10.000000', status: 'open',
      message: 'Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.',
      notify_email: 'desk@example.com', email_subject: 'WealthCortex alert: Concentration', created_by: client.user.id,
    });
    expect(rows[0].email_body).toContain('Account B (ACB): Beta Mills is 21.05% of the portfolio');
  });

  it('does not fire the same rule, account and security twice on one day', async () => {
    const again = await client.post('/api/alerts/evaluate', { date: AS_OF });
    expect(again.body).toMatchObject({ events_created: 0, events_existing: 3 });
    expect(await countEvents(weight.id)).toBe(3);
    // The database refuses a duplicate even if something bypasses the service.
    await expect(insert(db, 'alert_event', { alert_rule_id: weight.id, account_id: s.b.id, security_id: s.beta.id, triggered_on: AS_OF, message: 'again' }))
      .rejects.toMatchObject({ code: '23505' });
  });

  it('weekly rules run on Monday, or on Tuesday when Monday is a holiday', async () => {
    const tuesday = await evaluateAlerts(db, '2025-05-20', null, { ruleIds: [weekly.id] });
    expect(tuesday).toMatchObject({ rules_evaluated: 0, rules_skipped: 1 });
    const monday = await evaluateAlerts(db, '2025-05-19', null, { ruleIds: [weekly.id] });
    expect(monday).toMatchObject({ rules_evaluated: 1, events_created: 1 });
    expect(monday.rules).toEqual([{ id: weekly.id, name: 'Expired KYC', due: true, fired: 1, created: 1, existing: 0, suppressed: 0 }]);

    const exchange = await makeExchange();
    await insert(db, 'holiday', { exchange_id: exchange.id, date: '2025-05-26', description: 'Sample holiday' });
    expect(await evaluateAlerts(db, '2025-05-26', null, { ruleIds: [weekly.id] })).toMatchObject({ rules_evaluated: 0, rules_skipped: 1 });
    expect(await evaluateAlerts(db, '2025-05-27', null, { ruleIds: [weekly.id] })).toMatchObject({ rules_evaluated: 1, events_created: 1 });
  });

  it('monthly rules run on the first business day of the month', async () => {
    // June 2025 begins on a Sunday.
    expect(await evaluateAlerts(db, '2025-06-01', null, { ruleIds: [monthly.id] })).toMatchObject({ rules_evaluated: 0, rules_skipped: 1 });
    const first = await evaluateAlerts(db, '2025-06-02', null, { ruleIds: [monthly.id] });
    expect(first).toMatchObject({ rules_evaluated: 1 });
    expect(first.rules[0].fired).toBe(3); // by 2 June every account has been quiet for more than 20 days
    expect(await evaluateAlerts(db, '2025-06-03', null, { ruleIds: [monthly.id] })).toMatchObject({ rules_evaluated: 0, rules_skipped: 1 });
  });

  it('force runs a rule whatever its frequency; ruleIds limits the run', async () => {
    const res = await client.post('/api/alerts/evaluate', { date: AS_OF, rule_ids: [monthly.id], force: true });
    expect(res.body).toMatchObject({ rules_evaluated: 1, rules_skipped: 0, events_created: 1 }); // only C is quiet on 15 May
    expect(res.body.rules.map((r) => r.id)).toEqual([monthly.id]);
  });

  it('keep_open: an open event is carried forward instead of being raised again', async () => {
    const kept = await createRule({ name: 'KYC kept open', kind: 'account', keep_open: true, condition: { type: 'kyc_status_is', status: 'expired' } });
    const daily = await createRule({ name: 'KYC every day', kind: 'account', condition: { type: 'kyc_status_is', status: 'expired' } });
    const ids = [kept.id, daily.id];
    expect(await evaluateAlerts(db, '2025-07-01', null, { ruleIds: ids })).toMatchObject({ events_created: 2 });
    expect(await evaluateAlerts(db, '2025-07-02', null, { ruleIds: ids })).toMatchObject({ events_created: 1, events_existing: 1 });
    expect(await countEvents(daily.id)).toBe(2);
    let events = (await query('select * from alert_event where alert_rule_id = $1', [kept.id])).rows;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ triggered_on: '2025-07-01', last_seen_on: '2025-07-02', status: 'open' });
    // Once it has been dealt with, the next run raises a fresh one.
    await client.post(`/api/alerts/${events[0].id}/acknowledge`, {});
    expect(await evaluateAlerts(db, '2025-07-03', null, { ruleIds: [kept.id] })).toMatchObject({ events_created: 1, events_existing: 0 });
    events = (await query('select status, triggered_on from alert_event where alert_rule_id = $1 order by id', [kept.id])).rows;
    expect(events).toEqual([{ status: 'acknowledged', triggered_on: '2025-07-01' }, { status: 'open', triggered_on: '2025-07-03' }]);
    await query('delete from alert_rule where id = any($1)', [ids]);
  });

  it('a rule whose stored condition is no longer valid is reported and the others still run', async () => {
    const broken = await insert(db, 'alert_rule', { name: 'Broken', kind: 'portfolio', condition: JSON.stringify({ type: 'value_below' }) });
    const res = await evaluateAlerts(db, '2025-05-16', null, { ruleIds: [broken.id, weight.id] });
    expect(res).toMatchObject({ rules_evaluated: 1, rules_failed: 1 });
    expect(res.rules.find((r) => r.id === broken.id).error).toBe('The alert condition is not complete');
    await query('delete from alert_rule where id = $1', [broken.id]);
    await query("delete from alert_event where triggered_on = '2025-05-16'");
  });

  it('runs inside a caller\'s transaction and defaults to the processing date', async () => {
    const res = await withTx((tx) => evaluateAlerts(tx, null, client.user, { ruleIds: [weight.id] }));
    expect(res).toMatchObject({ date: AS_OF, rules_evaluated: 1, events_created: 0, events_existing: 3 });
  });

  it('only operations-type roles may start an evaluation', async () => {
    expect((await (await loginAs('viewer')).post('/api/alerts/evaluate', {})).status).toBe(403);
    expect((await client.post('/api/alerts/evaluate', { date: 'soon' })).status).toBe(400);
  });
});

describe('alert events', () => {
  let events;

  beforeAll(async () => {
    await query('delete from alert_event');
    await query('delete from alert_rule');
    await createRule({ name: 'Concentration', condition: { type: 'position_weight_above', pct: '10' } });
    await createRule({ name: 'Price moves', kind: 'market', condition: { type: 'price_change_pct', days: 15, pct: '10', direction: 'either' } });
    await createRule({ name: 'Maturities', kind: 'account', condition: { type: 'maturity_within_days', days: 30 } });
    await client.post('/api/alerts/evaluate', { date: AS_OF });
  });

  it('lists events with rule, account and security, and filters them', async () => {
    const res = await client.get('/api/alerts');
    expect(res.body.total).toBe(5); // 3 concentration, 1 price move (Beta), 1 maturity
    events = res.body.rows;
    const beta = events.find((e) => e.rule_kind === 'market');
    expect(beta).toMatchObject({ rule_name: 'Price moves', account_id: null, account_code: null, security_code: 'BETA', security_name: 'Beta Mills', status: 'open' });
    expect((await client.get('/api/alerts', { kind: 'portfolio' })).body.total).toBe(3);
    expect((await client.get('/api/alerts', { account_id: s.a.id })).body.rows.map((e) => e.rule_name).sort()).toEqual(['Concentration', 'Maturities']);
    expect((await client.get('/api/alerts', { from: '2025-05-16' })).body.total).toBe(0);
    expect((await client.get('/api/alerts', { status: 'closed' })).body.total).toBe(0);
    expect((await client.get('/api/alerts', { status: 'gone' })).status).toBe(400);
    expect((await client.get('/api/alerts/summary')).body).toEqual({ open: 5, by_kind: { portfolio: 3, market: 1, account: 1 }, acknowledged: 0, snoozed: 0, escalated: 0 });
    expect((await client.get('/api/alert-rules')).body.rows.map((r) => [r.name, r.open_events])).toEqual([['Concentration', 3], ['Maturities', 1], ['Price moves', 1]]);
  });

  it('acknowledge, then close with a note', async () => {
    const target = events.find((e) => e.rule_name === 'Maturities');
    const ack = await client.post(`/api/alerts/${target.id}/acknowledge`, { note: 'Told the fund manager' });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ status: 'acknowledged', acknowledged_by: client.user.id, note: 'Told the fund manager' });
    expect(ack.body.acknowledged_at).not.toBeNull();
    expect((await client.post(`/api/alerts/${target.id}/acknowledge`, {})).status).toBe(422);
    expect((await client.get('/api/alerts/summary')).body).toEqual({ open: 4, by_kind: { portfolio: 3, market: 1, account: 0 }, acknowledged: 1, snoozed: 0, escalated: 0 });

    const closed = await client.post(`/api/alerts/${target.id}/close`, { note: 'Reinvestment instruction received' });
    expect(closed.body).toMatchObject({ status: 'closed', closed_by: client.user.id, note: 'Reinvestment instruction received', acknowledged_by: client.user.id });
    expect((await client.post(`/api/alerts/${target.id}/close`, {})).status).toBe(422);
    expect((await client.get('/api/alerts', { status: 'open,acknowledged' })).body.total).toBe(4);
    const audit = (await query("select action from audit_log where entity = 'alert_event' and entity_id = $1 order by id", [target.id])).rows.map((r) => r.action);
    expect(audit).toEqual(['acknowledge', 'close']);
  });

  it('closing an open alert also records who saw it', async () => {
    const target = events.find((e) => e.rule_kind === 'market');
    const closed = await client.post(`/api/alerts/${target.id}/close`, {});
    expect(closed.body).toMatchObject({ status: 'closed', closed_by: client.user.id, acknowledged_by: client.user.id, note: null });
  });

  it('bulk acknowledge is all or nothing', async () => {
    const open = (await client.get('/api/alerts', { status: 'open' })).body.rows.map((e) => e.id);
    expect(open).toHaveLength(3);
    expect((await client.post('/api/alerts/acknowledge', { ids: [open[0], 999999] })).status).toBe(404);
    expect((await client.get('/api/alerts', { status: 'open' })).body.total).toBe(3);
    const res = await client.post('/api/alerts/acknowledge', { ids: open.slice(0, 2), note: 'Reviewed at the morning meeting' });
    expect(res.body.acknowledged).toBe(2);
    expect(res.body.rows.every((r) => r.status === 'acknowledged' && r.note === 'Reviewed at the morning meeting')).toBe(true);
    expect((await client.post('/api/alerts/acknowledge', { ids: [] })).status).toBe(400);
    expect((await (await loginAs('viewer')).post('/api/alerts/acknowledge', { ids: [open[2]] })).status).toBe(403);
  });

  it('a user limited to one family sees and handles only that family\'s alerts', async () => {
    const rm = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    const mine = (await rm.get('/api/alerts')).body.rows;
    // Account C's concentration alert and the market alert; nothing about accounts A and B.
    expect(mine.map((e) => [e.rule_kind, e.account_code]).sort()).toEqual([['market', null], ['portfolio', 'ACC']]);
    const summary = (await rm.get('/api/alerts/summary')).body;
    expect(summary.open).toBe(mine.filter((e) => e.status === 'open').length);
    expect(summary.open + summary.acknowledged).toBe(1); // the market alert was closed above; account C's is still live
    const other = events.find((e) => e.account_id === s.a.id && e.rule_name === 'Concentration');
    expect((await rm.post(`/api/alerts/${other.id}/close`, {})).status).toBe(404);
    // Rules over accounts outside their clients are refused; their own family is fine.
    const firmWide = await rm.post('/api/alert-rules', { name: 'Everything', kind: 'portfolio', condition: { type: 'cash_negative' } });
    expect(firmWide.status).toBe(403);
    const own = await rm.post('/api/alert-rules', { name: 'South cash', kind: 'portfolio', scope_kind: 'family_group', scope_id: s.south.id, condition: { type: 'cash_pct_above', pct: '50' } });
    expect(own.status).toBe(201);
    const test = await rm.post(`/api/alert-rules/${own.body.id}/test`, {});
    expect(test.body.would_fire.map((f) => f.account_id)).toEqual([s.c.id]);
  });

  it('operations report: alert events for a period', async () => {
    const report = getReport('alert-events');
    expect(report.category).toBe('Operations');
    const all = await report.run(db, { accountIds: [s.a.id, s.b.id, s.c.id], params: { from: '2025-05-01', to: '2025-05-31' } });
    expect(all.rows).toHaveLength(5);
    expect(all.columns.map((c) => c.key)).toContain('message');
    const closed = await report.run(db, { accountIds: [s.a.id, s.b.id, s.c.id], params: { from: '2025-05-01', to: '2025-05-31', status: 'closed' } });
    expect(closed.rows.map((r) => r.rule_name).sort()).toEqual(['Maturities', 'Price moves']);
    const onlyC = await report.run(db, { accountIds: [s.c.id], params: { from: '2025-05-01', to: '2025-05-31' } });
    expect(onlyC.rows.map((r) => r.account_code).sort()).toEqual(['ACC', null].sort());
    expect((await report.run(db, { accountIds: [s.c.id], params: { from: '2025-06-01', to: '2025-06-30' } })).rows).toEqual([]);
  });
});
