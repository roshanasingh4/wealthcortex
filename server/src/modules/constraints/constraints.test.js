import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { api, loginAs, makeAccount, makePrice, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { makeRule } from './factories.js';
import { checkAccount, reviewAll } from './service.js';

const db = { query };
let base; let account; let other; let alpha; let beta; let firmRule;

// Account: deposit 1,00,000; buy 150 Alpha @ 100 (15%) and 50 Beta @ 100 (5%); cash 80,000.
// Other account (no strategy): deposit 50,000; buy 100 Alpha @ 100 (20%).
beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  account = base.account;
  alpha = base.equity;
  beta = await makeSecurity({ name: 'Beta Finance', sector: 'Financials' });
  other = await makeAccount({ name: 'Other Account' });
  await makePrice(alpha.id, '2025-01-01', '100');
  await makePrice(beta.id, '2025-01-01', '100');
  await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-01-02', gross_amount: '100000' });
  await postTxn({ account_id: account.id, type: 'BUY', security_id: alpha.id, trade_date: '2025-01-03', quantity: '150', price: '100' });
  await postTxn({ account_id: account.id, type: 'BUY', security_id: beta.id, trade_date: '2025-01-03', quantity: '50', price: '100' });
  await postTxn({ account_id: other.id, type: 'DEPOSIT', trade_date: '2025-01-02', gross_amount: '50000' });
  await postTxn({ account_id: other.id, type: 'BUY', security_id: alpha.id, trade_date: '2025-01-03', quantity: '100', price: '100' });
  firmRule = await makeRule({ kind: 'max_security_pct', limit_value: '10' });
});

describe('checkAccount', () => {
  it('evaluates the holdings against the rules that apply', async () => {
    const r = await checkAccount(db, account.id, '2025-03-31');
    expect(r).toMatchObject({ net_value: '100000.0000', cash: '80000.0000', rules: 1 });
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]).toMatchObject({ rule_id: firmRule.id, actual: '15.000000', limit: '10.000000', message: 'Alpha Industries is 15% of the portfolio; the limit is 10%', sentence: 'Every account may hold at most 10% in any one security' });
    expect(r.limits[0]).toMatchObject({ utilisation_pct: '150.00', breached: true });
  });

  it('simulates proposed trades at current prices', async () => {
    const r = await checkAccount(db, account.id, '2025-03-31', [{ security_id: beta.id, side: 'buy', quantity: '100' }]);
    expect(r.violations.map((v) => v.message)).toEqual(['Beta Finance would be 15% of the portfolio; the limit is 10%']);
    const sell = await checkAccount(db, account.id, '2025-03-31', [{ security_id: alpha.id, side: 'sell', quantity: '50' }]);
    expect(sell.violations).toEqual([]);
  });

  it('a strategy rule replaces the firm rule for accounts in the strategy; a no-buy list on the sector applies', async () => {
    const strategyRule = await makeRule({ scope_kind: 'strategy', scope_id: base.strategy.id, limit_value: '20' });
    const noBuy = await makeRule({ kind: 'no_buy', target_kind: 'sector', target_text: 'Financials', limit_value: null, limit_unit: null, severity: 'warning' });
    expect((await checkAccount(db, account.id, '2025-03-31')).violations).toEqual([]);
    expect((await checkAccount(db, other.id, '2025-03-31')).violations).toHaveLength(1);
    const r = await checkAccount(db, account.id, '2025-03-31', [{ security_id: beta.id, side: 'buy', quantity: '10' }]);
    expect(r.violations).toMatchObject([{ kind: 'no_buy', severity: 'warning', message: 'Beta Finance is on the no-buy list' }]);
    await query('delete from constraint_rule where id = any($1)', [[strategyRule.id, noBuy.id]]);
  });

  it('ignores pending and expired rules', async () => {
    const pending = await makeRule({ kind: 'max_positions', limit_value: '1', limit_unit: 'count', approval_status: 'pending' });
    const expired = await makeRule({ kind: 'max_positions', limit_value: '1', limit_unit: 'count', valid_to: '2025-01-31' });
    expect((await checkAccount(db, account.id, '2025-03-31')).rules).toBe(1);
    expect((await checkAccount(db, account.id, '2025-01-15')).rules).toBe(2);
    await query('delete from constraint_rule where id = any($1)', [[pending.id, expired.id]]);
  });
});

describe('reviewAll', () => {
  it('opens one breach per rule and account, refreshes it on the next run, and records the job', async () => {
    const first = await withTx((tx) => reviewAll(tx, '2025-03-31', null));
    expect(first).toMatchObject({ accounts: 2, violations: 2, opened: 2, updated: 0, resolved: 0 });
    const again = await withTx((tx) => reviewAll(tx, '2025-04-01', null));
    expect(again).toMatchObject({ opened: 0, updated: 2, resolved: 0 });
    const { rows } = await query('select account_id, date, actual, limit_value, status, context, detail from constraint_breach order by account_id');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ account_id: account.id, date: '2025-04-01', actual: '15.000000', limit_value: '10.000000', status: 'open', context: 'post_trade' });
    expect(rows[0].detail.message).toBe('Alpha Industries is 15% of the portfolio; the limit is 10%');
    const jobs = (await query("select status, summary from job_run where job = 'constraint_review' order by id")).rows;
    expect(jobs).toHaveLength(2);
    expect(jobs[1]).toMatchObject({ status: 'done', summary: { opened: 0, updated: 2 } });
  });

  it('keeps an approved exception approved and resolves a breach that no longer applies', async () => {
    const compliance = await loginAs('compliance');
    const list = await compliance.get('/api/constraints/breaches', { status: 'open' });
    expect(list.body.total).toBe(2);
    expect(list.body.rows[0]).toMatchObject({ sentence: 'Every account may hold at most 10% in any one security', kind: 'max_security_pct' });
    const mine = list.body.rows.find((b) => b.account_id === account.id);
    const theirs = list.body.rows.find((b) => b.account_id === other.id);

    expect((await compliance.post(`/api/constraints/breaches/${mine.id}/approve`, {})).status).toBe(400);
    expect((await (await loginAs('operations')).post(`/api/constraints/breaches/${mine.id}/approve`, { note: 'x' })).status).toBe(403);
    const approved = await compliance.post(`/api/constraints/breaches/${mine.id}/approve`, { note: 'Client instruction on file until June' });
    expect(approved.body).toMatchObject({ status: 'approved', approved_by: compliance.user.id, note: 'Client instruction on file until June' });
    expect((await compliance.post(`/api/constraints/breaches/${mine.id}/approve`, { note: 'again' })).status).toBe(422);

    // The other account sells down to 10%: 50 of 100 Alpha at 100 leaves 5,000 of 50,000.
    await postTxn({ account_id: other.id, type: 'SELL', security_id: alpha.id, trade_date: '2025-04-02', quantity: '50', price: '100' });
    const run = await compliance.post('/api/constraints/review', { date: '2025-04-02' });
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ opened: 0, updated: 1, resolved: 1 });
    const after = (await query('select id, status, note from constraint_breach order by id')).rows;
    expect(after.find((b) => b.id === mine.id).status).toBe('approved');
    expect(after.find((b) => b.id === theirs.id)).toMatchObject({ status: 'resolved', note: 'No longer in breach on 2025-04-02' });

    const resolved = await compliance.post(`/api/constraints/breaches/${mine.id}/resolve`, { note: 'Rule relaxed' });
    expect(resolved.body.status).toBe('resolved');
    expect((await compliance.get('/api/constraints/breaches/summary')).body).toEqual({ open: 0, approved: 0, resolved: 2 });
    // With no live breach left, the next review opens a fresh one for the account still above the limit.
    expect(await withTx((tx) => reviewAll(tx, '2025-04-03', null))).toMatchObject({ opened: 1, updated: 0 });
  });
});

describe('routes', () => {
  it('creates a rule as pending, validates it, and applies it only once approved', async () => {
    const compliance = await loginAs('compliance');
    const bad = await compliance.post('/api/constraint-rules', { kind: 'max_security_pct', scope_kind: 'strategy', limit_value: '150' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path).sort()).toEqual(['limit_value', 'scope_id']);
    expect((await compliance.post('/api/constraint-rules', { kind: 'no_buy', target_kind: 'none' })).status).toBe(400);
    expect((await (await loginAs('dealer')).post('/api/constraint-rules', { kind: 'max_positions', limit_value: '5' })).status).toBe(403);

    const created = await compliance.post('/api/constraint-rules', { kind: 'max_positions', scope_kind: 'account', scope_id: account.id, limit_value: '1', target_kind: 'security', note: 'Concentrated mandate' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ approval_status: 'pending', limit_unit: 'count', target_kind: 'none', target_id: null });
    expect((await checkAccount(db, account.id, '2025-03-31')).rules).toBe(1);
    const checker = await loginAs('checker');
    expect((await checker.post(`/api/constraint-rules/${created.body.id}/approve`)).status).toBe(200);

    const list = await compliance.get('/api/constraints/rules', { kind: 'max_positions' });
    expect(list.body.rows).toHaveLength(1);
    expect(list.body.rows[0].sentence).toBe(`Account ${account.code} - ${account.name} may hold at most 1 positions`);

    const check = await compliance.get('/api/constraints/check', { account_id: account.id, as_of: '2025-03-31' });
    expect(check.status).toBe(200);
    expect(check.body.violations.map((v) => v.kind).sort()).toEqual(['max_positions', 'max_security_pct']);
    expect((await compliance.get('/api/constraints/check')).status).toBe(400);
    expect((await compliance.get('/api/constraints/check', { account_id: 999999 })).status).toBe(404);
    const what = await compliance.post('/api/constraints/check', { account_id: account.id, as_of: '2025-03-31', trades: [{ security_id: alpha.id, side: 'buy', quantity: '10' }] });
    expect(what.body.violations.map((v) => v.message)).toEqual(['Alpha Industries would be 16% of the portfolio; the limit is 10%']);
    expect((await (await loginAs('viewer')).post('/api/constraints/review', {})).status).toBe(403);
  });

  it('reports: open breaches, limit monitoring and the restricted list', async () => {
    await makeRule({ kind: 'no_buy', target_kind: 'security', target_id: beta.id, limit_value: null, limit_unit: null, note: 'Insider list' });
    await makeRule({ kind: 'freeze_quantity', target_kind: 'security', target_id: alpha.id, limit_value: '40', limit_unit: 'count', scope_kind: 'account', scope_id: account.id, note: 'Pledged' });
    const accountIds = [account.id, other.id];
    const breaches = await getReport('constraint-open-breaches').run(db, { accountIds, params: {} });
    expect(breaches.rows).toHaveLength(1);
    expect(breaches.rows[0]).toMatchObject({ account_code: account.code, rule: 'Every account may hold at most 10% in any one security', status: 'open' });

    const limits = await getReport('constraint-limit-monitoring').run(db, { accountIds, params: { as_of: '2025-04-03' } });
    const row = (code, text) => limits.rows.find((r) => r.account_code === code && r.rule.includes(text));
    expect(row(account.code, 'any one security')).toMatchObject({ subject: 'Alpha Industries', actual: '15.000000', utilisation_pct: '150.00', state: 'Outside the limit' });
    expect(row(other.code, 'any one security')).toMatchObject({ actual: '10.000000', utilisation_pct: '100.00', state: 'Within the limit' });
    expect(row(account.code, 'frozen')).toMatchObject({ actual: '150.000000', limit: '40.000000', unit: 'count' });
    expect(row(other.code, 'may not buy')).toMatchObject({ actual: null, state: 'Checked on each trade' });
    expect(row(other.code, 'frozen')).toBeUndefined();

    const restricted = await getReport('constraint-restricted-list').run(db, { params: { as_of: '2025-04-03' } });
    expect(restricted.rows.map((r) => [r.restriction, r.target, r.scope, r.quantity, r.note])).toEqual([
      ['Frozen quantity', 'Alpha Industries', `${account.code} - ${account.name}`, '40.000000', 'Pledged'],
      ['No buy', 'Beta Finance', 'All accounts', null, 'Insider list'],
    ]);
  });
});
