// Security behaviour of the constraints module: roles, per-client isolation of rules and breaches, maker-checker
// on rules, what-if input handling and the audit trail.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeFamilyGroup, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { buy, fundedAccount } from '../orders/factories.js';
import { evaluate, ruleSentence } from './evaluator.js';
import { makeRule } from './factories.js';
import { normalizeRule } from './service.js';

const db = { query };
let base; let alpha; let admin; let compliance; let viewer; let mine; let theirs; let limited; let rules;

async function restricted(roles, accounts) {
  const client = await loginAs(...roles);
  for (const a of accounts) await insert(db, 'user_scope', { user_id: client.user.id, scope_kind: 'account', scope_id: a.id });
  return client;
}
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;
const approved = (o) => makeRule({ approval_status: 'approved', ...o });

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  alpha = base.equity;
  await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 100, 'manual')", [alpha.id]);
  admin = await api();
  compliance = await loginAs('compliance');
  viewer = await loginAs('viewer');
  mine = await fundedAccount(100000, { name: 'Covered Client' });
  theirs = await fundedAccount(100000, { name: 'Other Client' });
  await buy(mine, alpha, 500, 100);
  await buy(theirs, alpha, 500, 100);
  limited = await restricted(['compliance', 'operations', 'checker'], [mine]);
  const otherFamily = await makeFamilyGroup({ name: 'Unrelated Family' });
  rules = {
    firm: await approved({ kind: 'max_security_pct', limit_value: '10' }),
    strategy: await approved({ kind: 'max_positions', limit_value: '50', limit_unit: 'count', scope_kind: 'strategy', scope_id: base.strategy.id }),
    mine: await approved({ kind: 'min_cash_pct', limit_value: '1', scope_kind: 'account', scope_id: mine.id }),
    theirs: await approved({ kind: 'min_cash_pct', limit_value: '2', scope_kind: 'account', scope_id: theirs.id, note: 'Private mandate of the other client' }),
    family: await approved({ kind: 'min_cash_amount', limit_value: '5', limit_unit: 'amount', scope_kind: 'family_group', scope_id: otherFamily.id }),
  };
});

describe('roles', () => {
  it('only compliance and operations launch the review, only compliance decides on breaches, and a viewer changes nothing', async () => {
    for (const client of [viewer, await loginAs('dealer'), await loginAs('fund_manager'), await loginAs('relationship_manager'), await loginAs('checker')]) {
      expect((await client.post('/api/constraints/review', { date: '2025-01-31' })).status).toBe(403);
      expect((await client.post('/api/constraints/breaches/1/approve', { note: 'x' })).status).toBe(403);
      expect((await client.post('/api/constraints/breaches/1/resolve', { note: 'x' })).status).toBe(403);
      expect((await client.post('/api/constraint-rules', { kind: 'max_positions', limit_value: '5' })).status).toBe(403);
      expect((await client.put(`/api/constraint-rules/${rules.firm.id}`, { limit_value: '99' })).status).toBe(403);
      expect((await client.delete(`/api/constraint-rules/${rules.firm.id}`)).status).toBe(403);
    }
    expect((await (await loginAs('operations')).post('/api/constraints/breaches/1/approve', { note: 'x' })).status).toBe(403);
  });

  it('the firm-wide review is refused for a user limited to some clients, and is audited when it runs', async () => {
    expect((await limited.post('/api/constraints/review', { date: '2025-01-31' })).status).toBe(403);
    expect((await query('select count(*)::int as n from constraint_breach')).rows[0].n).toBe(0);
    const res = await compliance.post('/api/constraints/review', { date: '2025-01-31' });
    expect(res.status).toBe(200);
    expect(res.body.opened).toBeGreaterThanOrEqual(2);
    expect(await auditOf('job_run', res.body.job_run_id)).toEqual([{ action: 'constraint_review', user_id: compliance.user.id }]);
  });
});

describe('per-client isolation', () => {
  it('a breach of another client cannot be approved or resolved, and does not show in lists or counts', async () => {
    const breaches = (await query("select id, account_id from constraint_breach where status = 'open' order by id")).rows;
    const foreign = breaches.find((b) => b.account_id === theirs.id);
    const own = breaches.find((b) => b.account_id === mine.id);
    for (const id of [foreign.id, 99999999]) {
      expect((await limited.post(`/api/constraints/breaches/${id}/approve`, { note: 'Accepted' })).status).toBe(404);
      expect((await limited.post(`/api/constraints/breaches/${id}/resolve`, { note: 'Done' })).status).toBe(404);
    }
    expect((await query('select status from constraint_breach where id = $1', [foreign.id])).rows[0].status).toBe('open');
    const list = (await limited.get('/api/constraints/breaches')).body;
    expect(new Set(list.rows.map((b) => b.account_id))).toEqual(new Set([mine.id]));
    expect((await limited.get('/api/constraints/breaches', { account_id: theirs.id })).body.total).toBe(0);
    const summary = (await limited.get('/api/constraints/breaches/summary')).body;
    expect(summary.open).toBe(breaches.filter((b) => b.account_id === mine.id).length);
    expect((await limited.get('/api/constraints/check', { account_id: theirs.id })).status).toBe(404);
    expect((await limited.post('/api/constraints/check', { account_id: theirs.id, trades: [] })).status).toBe(404);

    const ok = await limited.post(`/api/constraints/breaches/${own.id}/approve`, { note: 'Agreed with the client' });
    expect(ok.status).toBe(200);
    expect(await auditOf('constraint_breach', own.id)).toEqual([{ action: 'approve', user_id: limited.user.id }]);
  });

  it('rules written for another client are hidden by every route; firm and strategy rules stay readable', async () => {
    const visible = [rules.firm.id, rules.strategy.id, rules.mine.id].sort();
    const listed = (await limited.get('/api/constraints/rules')).body.rows;
    expect(listed.map((r) => r.id).sort()).toEqual(visible);
    expect(JSON.stringify(listed)).not.toMatch(/Other Client|Unrelated Family|Private mandate/);
    expect((await limited.get('/api/constraints/rules', { scope_kind: 'account', scope_id: theirs.id })).body.rows).toEqual([]);
    expect((await limited.get('/api/constraint-rules')).body.rows.map((r) => r.id).sort()).toEqual(visible);
    expect((await limited.get('/api/constraint-rules', { q: 'Private' })).body.rows).toEqual([]);
    for (const id of [rules.theirs.id, rules.family.id]) {
      expect((await limited.get(`/api/constraint-rules/${id}`)).status).toBe(404);
      expect((await limited.put(`/api/constraint-rules/${id}`, { limit_value: '0' })).status).toBe(404);
      expect((await limited.delete(`/api/constraint-rules/${id}`)).status).toBe(404);
      expect((await limited.post(`/api/constraint-rules/${id}/approve`)).status).toBe(404);
    }
    expect((await compliance.get('/api/constraints/rules')).body.rows).toHaveLength(5);

    const report = await getReport('constraint-restricted-list').run(db, { params: { as_of: '2025-01-31' }, user: limited.user });
    const freeze = await approved({ kind: 'freeze_quantity', limit_value: '5', limit_unit: 'count', target_kind: 'security', target_id: alpha.id, scope_kind: 'account', scope_id: theirs.id });
    const after = await getReport('constraint-restricted-list').run(db, { params: { as_of: '2025-01-31' }, user: limited.user });
    expect(after.rows).toEqual(report.rows);
    expect((await getReport('constraint-restricted-list').run(db, { params: { as_of: '2025-01-31' }, user: compliance.user })).rows.length).toBe(report.rows.length + 1);
    await query('delete from constraint_rule where id = $1', [freeze.id]);
  });

  it('a user limited to some clients writes rules for those clients only, never for the firm or a strategy', async () => {
    const rule = (o) => ({ kind: 'max_positions', limit_value: '20', ...o });
    expect((await limited.post('/api/constraint-rules', rule({ scope_kind: 'firm' }))).status).toBe(403);
    expect((await limited.post('/api/constraint-rules', rule({ scope_kind: 'strategy', scope_id: base.strategy.id }))).status).toBe(403);
    expect((await limited.post('/api/constraint-rules', rule({ scope_kind: 'account', scope_id: theirs.id }))).status).toBe(403);
    expect((await limited.put(`/api/constraint-rules/${rules.firm.id}`, { limit_value: '100' })).status).toBe(403);
    expect((await limited.put(`/api/constraint-rules/${rules.strategy.id}`, { active: false })).status).toBe(403);
    expect((await limited.delete(`/api/constraint-rules/${rules.firm.id}`)).status).toBe(403);
    expect((await limited.put(`/api/constraint-rules/${rules.mine.id}`, { scope_id: theirs.id })).status).toBe(403);
    expect((await limited.put(`/api/constraint-rules/${rules.mine.id}`, { scope_kind: 'firm' })).status).toBe(403);
    expect((await query('select limit_value, active, approval_status from constraint_rule where id = $1', [rules.firm.id])).rows[0]).toMatchObject({ limit_value: '10.000000', active: true, approval_status: 'approved' });
    expect((await query('select scope_kind, scope_id, approval_status from constraint_rule where id = $1', [rules.mine.id])).rows[0]).toMatchObject({ scope_kind: 'account', scope_id: mine.id, approval_status: 'approved' });
    const own = await limited.post('/api/constraint-rules', rule({ scope_kind: 'account', scope_id: mine.id }));
    expect(own.status).toBe(201);
    expect(own.body).toMatchObject({ approval_status: 'pending', created_by: limited.user.id });
    await query('delete from constraint_rule where id = $1', [own.body.id]);
  });
});

describe('maker-checker and mass assignment on rules', () => {
  it('the maker cannot approve their own rule, also after a colleague edits it, and engine columns cannot be set', async () => {
    const first = await loginAs('compliance', 'checker');
    const second = await loginAs('compliance', 'checker');
    const created = await first.post('/api/constraint-rules', {
      kind: 'max_positions', limit_value: '30', approval_status: 'approved', approved_by: admin.user.id, created_by: admin.user.id, limit_unit: 'pct', id: 515151,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ approval_status: 'pending', approved_by: null, created_by: first.user.id, limit_unit: 'count' });
    const id = created.body.id;
    expect(id).not.toBe(515151);
    expect((await first.post(`/api/constraint-rules/${id}/approve`)).status).toBe(403);
    expect((await second.put(`/api/constraint-rules/${id}`, { note: 'Reviewed' })).status).toBe(200);
    expect((await first.post(`/api/constraint-rules/${id}/approve`)).status).toBe(403);
    expect((await second.post(`/api/constraint-rules/${id}/approve`)).status).toBe(403);
    const third = await loginAs('checker');
    const decisions = await Promise.all([third.post(`/api/constraint-rules/${id}/approve`), (await loginAs('checker')).post(`/api/constraint-rules/${id}/reject`, { reason: 'Too loose' })]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 422]);
    await query('delete from constraint_rule where id = $1', [id]);
  });
});

describe('what-if checks and breach decisions take only what they need from the request', () => {
  it('a proposed trade cannot carry its own classification, name or multiplier', async () => {
    const banned = await makeSecurity({ name: 'Restricted Mining', sector: 'Mining' });
    await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 10, 'manual')", [banned.id]);
    const noBuy = await approved({ kind: 'no_buy', limit_value: null, limit_unit: null, target_kind: 'sector', target_text: 'Mining' });
    const honest = await compliance.post('/api/constraints/check', { account_id: mine.id, as_of: '2025-01-31', trades: [{ security_id: banned.id, side: 'buy', quantity: 1 }] });
    expect(honest.body.violations.map((v) => v.kind)).toContain('no_buy');
    const spoofed = await compliance.post('/api/constraints/check', {
      account_id: mine.id, as_of: '2025-01-31',
      trades: [{ security_id: banned.id, side: 'buy', quantity: 1, sector: 'Utilities', security_name: '=HYPERLINK("x")', multiplier: '0', asset_class_id: 999, issuer_id: 999, security_type_id: 999, active: true }],
    });
    expect(spoofed.status).toBe(200);
    const hit = spoofed.body.violations.find((v) => v.kind === 'no_buy');
    expect(hit).toMatchObject({ message: 'Restricted Mining is on the no-buy list', subject_name: 'Restricted Mining' });
    await query('delete from constraint_rule where id = $1', [noBuy.id]);
  });

  it('malformed or oversized trade lists are a 400, never a crash', async () => {
    const check = (trades) => compliance.post('/api/constraints/check', { account_id: mine.id, as_of: '2025-01-31', trades });
    const t = { security_id: alpha.id, side: 'buy', quantity: 1 };
    expect((await check([t])).status).toBe(200);
    for (const trades of ['x', { length: 1 }, [null], ['x'], [[t]], [{ ...t, quantity: 'abc' }], [{ ...t, quantity: { $gt: 0 } }], [{ ...t, quantity: -5 }], [{ ...t, quantity: undefined, value: 'NaN' }],
      [{ ...t, price: [1] }], [{ ...t, price: 'Infinity' }], [{ ...t, quantity: '1e400' }], [{ ...t, side: 'constructor' }], [{ ...t, security_id: { id: alpha.id } }], Array.from({ length: 201 }, () => t)]) {
      expect([JSON.stringify(trades).slice(0, 60), (await check(trades)).status]).toEqual([JSON.stringify(trades).slice(0, 60), 400]);
    }
    expect((await compliance.post('/api/constraints/check', { account_id: mine.id, as_of: '2025-13-45' })).status).toBe(400);
    expect((await compliance.get('/api/constraints/check', { account_id: "1; drop table account" })).status).toBe(400);
  });

  it('a breach note must be text', async () => {
    const open = (await query("select id from constraint_breach where status = 'open' and account_id = $1 limit 1", [theirs.id])).rows[0];
    for (const note of [5, { text: 'x' }, ['x'], true, '   ', 'x'.repeat(2001)]) {
      expect((await compliance.post(`/api/constraints/breaches/${open.id}/approve`, { note })).status).toBe(400);
    }
    expect((await query('select status from constraint_breach where id = $1', [open.id])).rows[0].status).toBe('open');
    const results = await Promise.all([1, 2].map(() => compliance.post(`/api/constraints/breaches/${open.id}/approve`, { note: 'Accepted until the next review' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
  });
});

describe('the evaluator works from fixed lists only', () => {
  it('a rule kind, scope or target that is not on the list is refused or ignored, whatever it is called', async () => {
    for (const kind of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      await expect(normalizeRule(db, { kind, scope_kind: 'firm' })).rejects.toMatchObject({ status: 400 });
    }
    for (const scope_kind of ['constructor', '__proto__', 'toString', 'account; drop table account']) {
      await expect(normalizeRule(db, { kind: 'max_positions', limit_value: '5', scope_kind, scope_id: 1 })).rejects.toMatchObject({ status: 400 });
    }
    await expect(normalizeRule(db, { kind: 'no_buy', scope_kind: 'firm', target_kind: 'constructor', target_id: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(normalizeRule(db, { kind: 'max_positions', scope_kind: 'firm', limit_value: 'abc' })).rejects.toMatchObject({ status: 400 });
    await expect(normalizeRule(db, { kind: 'max_positions', scope_kind: 'firm', limit_value: { toString: () => '5' } })).rejects.toMatchObject({ status: 400 });
    expect((await compliance.post('/api/constraint-rules', { kind: 'constructor', limit_value: '5' })).status).toBe(400);
    expect((await compliance.post('/api/constraint-rules', { kind: 'max_positions', limit_value: '5', scope_kind: '__proto__', scope_id: 1 })).status).toBe(400);

    const portfolio = { net_value: '1000', cash: '100', positions: [{ security_id: 1, security_name: 'Alpha', quantity: '9', price: '100', market_value: '900', multiplier: '1' }] };
    for (const kind of ['constructor', '__proto__', 'toString']) {
      const odd = { id: 1, kind, scope_kind: kind, target_kind: kind, limit_value: '1', severity: 'error' };
      expect(evaluate([odd], portfolio)).toEqual([]);
      expect(evaluate([odd], portfolio, [{ security_id: 1, side: 'buy', quantity: '1', price: '100' }])).toEqual([]);
      expect(typeof ruleSentence(odd)).toBe('string');
      expect(ruleSentence(odd)).not.toMatch(/function|native code|\[object/);
    }
    expect({}.polluted).toBeUndefined();
  });
});
