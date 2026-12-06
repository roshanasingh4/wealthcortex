import { beforeAll, describe, expect, it } from 'vitest';
import { insert, pool, query } from '../../db.js';
import { api, createUser, loginAs, resetDb } from '../../../test/helpers.js';
import { loadContext } from './service.js';
import { DRIFT_ALERT_PCT, homeRolesFor, roleHome } from './roleHome.js';
import { AS_OF, buildScenario } from './scenario.js';

const db = { query };
let admin; let ops; let fm; let rm; let limitedRm; let compliance; let limitedCompliance; let viewer; let s;

const cardsOf = (res) => Object.fromEntries(res.body.cards.map((c) => [c.key, c]));
const home = (client, role, extra = {}) => client.get('/api/dashboard/role-home', { ...(role ? { role } : {}), ...extra });

beforeAll(async () => {
  await resetDb();
  s = await buildScenario(); // A 1,171,000 and B 380,000 (North family), C 505,000 (South family); cash 950,000 / 300,000 / 445,000
  admin = await api();
  ops = await loginAs('operations');
  fm = await loginAs('fund_manager');
  rm = await loginAs('relationship_manager');
  compliance = await loginAs('compliance');
  viewer = await loginAs('viewer');
  // Limited to the South family (account C only).
  limitedRm = await loginAs('relationship_manager');
  limitedCompliance = await loginAs('compliance', 'operations', 'fund_manager');
  for (const u of [limitedRm, limitedCompliance]) await insert(db, 'user_scope', { user_id: u.user.id, scope_kind: 'family_group', scope_id: s.south.id });

  // Work in other modules' tables, for both families.
  const batch = (status, template = 'transactions') => insert(db, 'import_batch', { template_code: template, file_hash: `h-${status}-${template}`, status });
  await batch('pending_approval');
  await batch('validated');
  await batch('posted');
  await insert(db, 'job_run', { job: 'sample', status: 'failed' });
  await insert(db, 'job_run', { job: 'sample', status: 'done' });
  const old = await insert(db, 'job_run', { job: 'sample', status: 'failed' });
  await query("update job_run set started_at = now() - interval '30 days' where id = $1", [old.id]);
  const rule = (o) => insert(db, 'constraint_rule', { kind: 'max_positions', limit_value: '10', limit_unit: 'count', ...o });
  const firmRule = await rule({ scope_kind: 'firm', valid_to: '2025-05-30' });
  const ruleA = await rule({ scope_kind: 'account', scope_id: s.a.id, valid_to: '2025-06-01' });
  const ruleC = await rule({ scope_kind: 'account', scope_id: s.c.id, valid_to: '2025-06-10' });
  await rule({ scope_kind: 'account', scope_id: s.c.id, valid_to: '2025-12-31' }); // far away
  for (const [r, account] of [[firmRule, s.a], [ruleA, s.a], [ruleC, s.c]]) await insert(db, 'constraint_breach', { rule_id: r.id, account_id: account.id, date: AS_OF, status: 'open' });
  await insert(db, 'constraint_breach', { rule_id: firmRule.id, account_id: s.b.id, date: AS_OF, status: 'resolved' });
  const order = (account, status) => insert(db, 'trade_order', { account_id: account.id, security_id: s.alpha.id, side: 'buy', quantity: '10', order_date: AS_OF, status });
  await order(s.a, 'draft');
  await order(s.a, 'sent');
  await order(s.c, 'verified');
  await order(s.c, 'filled');
  await order(s.b, 'cancelled');
  const complaint = (account) => insert(db, 'complaint', { received_date: '2025-05-01', account_id: account?.id ?? null, complainant_name: 'Sample Complainant', description: 'Statement arrived late' });
  await complaint(s.a);
  await complaint(s.c);
  await complaint(null);
  const task = (user, due, status = 'open') => insert(db, 'task', { title: 'Call the client', assigned_to: user.user.id, due_date: due, status });
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  await task(limitedRm, day(-2));
  await task(limitedRm, day(3));
  await task(limitedRm, day(30));
  await task(limitedRm, day(1), 'done');
  await task(rm, day(1));
});

describe('role home: which views a user may ask for', () => {
  it('offers the views of the roles the user holds; an administrator has all four', async () => {
    expect(homeRolesFor(admin.user).map((r) => r.role)).toEqual(['operations', 'fund_manager', 'relationship_manager', 'compliance']);
    expect(homeRolesFor(fm.user).map((r) => r.role)).toEqual(['fund_manager']);
    expect(homeRolesFor(viewer.user)).toEqual([]);
    const res = await home(fm);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ as_of: AS_OF, role: 'fund_manager', label: 'Fund manager', roles: [{ role: 'fund_manager', label: 'Fund manager' }] });
    const none = await home(viewer);
    expect(none.body).toMatchObject({ role: null, cards: [], roles: [] });
  });

  it('refuses a view of a role the user does not hold, and an unknown one', async () => {
    expect((await home(fm, 'compliance')).status).toBe(403);
    expect((await home(viewer, 'operations')).status).toBe(403);
    expect((await home(admin, 'emperor')).status).toBe(400);
    expect((await home(admin, 'constructor')).status).toBe(400);
    expect((await admin.get('/api/dashboard/role-home', { role: ['operations', 'compliance'] })).status).toBe(400);
  });
});

describe('role home: the figures', () => {
  it('operations: processing, imports, failed jobs, breaks and prices, each with its screen', async () => {
    const cards = cardsOf(await home(ops, 'operations'));
    expect(cards.processing).toMatchObject({ value: AS_OF, format: 'date', link: '/processing' });
    expect(cards.pending_imports).toMatchObject({ value: 2, format: 'count', link: '/imports/batches', tone: 'warning' });
    expect(cards.failed_jobs).toMatchObject({ value: 1, link: '/admin/jobs' });
    expect(cards.recon_breaks).toMatchObject({ value: 0, link: '/reconciliation', tone: null });
    expect(cards.needs_recalculation).toMatchObject({ value: 0, link: '/processing' });
    expect(cards.stale_prices.link).toBe('/securities/prices');
    expect(Object.values(cards).every((c) => typeof c.link === 'string' && c.link.startsWith('/'))).toBe(true);
  });

  it('fund manager: assets, cash to deploy, open orders and breaches of the coverage', async () => {
    const cards = cardsOf(await home(fm, 'fund_manager'));
    expect(cards.aum).toMatchObject({ value: '2056000.0000', format: 'money', hint: '3 accounts' });
    // 950,000 + 300,000 + 445,000 = 1,695,000, which is 82.4% of 2,056,000
    expect(cards.cash_to_deploy).toMatchObject({ value: '1695000.0000', format: 'money', hint: '82.4% of assets' });
    expect(cards.open_orders).toMatchObject({ value: 3, link: '/orders' });
    expect(cards.breaches).toMatchObject({ value: 3, link: '/constraints/breaches' });
    // Narrowed by the coverage picked on the page.
    const one = cardsOf(await home(fm, 'fund_manager', { scope_kind: 'account', scope_id: s.c.id }));
    expect(one.aum.value).toBe('505000.0000');
    expect(one.cash_to_deploy.value).toBe('445000.0000');
    expect(one.open_orders.value).toBe(1);
    expect(one.breaches.value).toBe(1);
  });

  it('fund manager: counts the accounts that are further from their model than the threshold', async () => {
    const ctx = await loadContext(pool, fm.user, {});
    ctx.optional = { driftReport: async (_db, accountIds, asOf) => {
      expect(accountIds).toEqual([s.a.id, s.b.id, s.c.id]);
      expect(asOf).toBe(AS_OF);
      return [
        { account_id: s.a.id, model_id: 1, total_abs_drift_pct: '12.5000' }, { account_id: s.b.id, model_id: 1, total_abs_drift_pct: String(DRIFT_ALERT_PCT) },
        { account_id: s.c.id, model_id: null, total_abs_drift_pct: null },
      ];
    } };
    const out = await roleHome(ctx, 'fund_manager');
    expect(out.cards.find((c) => c.key === 'drift')).toMatchObject({ value: 1, link: '/rebalance/drift', hint: '2 accounts follow a model' });
    const without = await loadContext(pool, fm.user, {});
    without.optional = { driftReport: null };
    expect((await roleHome(without, 'fund_manager')).cards.find((c) => c.key === 'drift')).toBeUndefined();
  });

  it('relationship manager: their clients\' assets, flows and their own tasks', async () => {
    const cards = cardsOf(await home(rm, 'relationship_manager'));
    expect(cards.aum).toMatchObject({ value: '2056000.0000', hint: '2 families, 3 accounts', link: '/clients' });
    // May 2025: A -50,000 and B +100,000
    expect(cards.net_flow_mtd).toMatchObject({ value: '50000.0000', format: 'money', tone: 'positive' });
    expect(cards.tasks_due).toMatchObject({ value: 1, link: '/tasks', hint: null });
    expect(cards.complaints.value).toBe(2);
  });

  it('compliance: breaches, approvals, rules about to end and complaints', async () => {
    const cards = cardsOf(await home(compliance, 'compliance'));
    expect(cards.breaches.value).toBe(3);
    expect(cards.pending_approvals).toMatchObject({ link: '/approvals' });
    // The firm rule (30 May), account A (1 June) and account C (10 June); the December one is too far away.
    expect(cards.expiring_rules).toMatchObject({ value: 3, link: '/constraints' });
    expect(cards.complaints).toMatchObject({ value: 3, link: '/regulatory/complaints' });
    expect(cards.security_events.link).toBe('/admin/security-events');
  });

  it('a module that is not installed leaves its cards out', async () => {
    const ctx = await loadContext(pool, admin.user, {});
    ctx.tableExists = async () => false;
    ctx.optional = { driftReport: null, backdatedEntries: null };
    expect((await roleHome(ctx, 'operations')).cards.map((c) => c.key)).toEqual(['processing', 'stale_prices']);
    expect((await roleHome(ctx, 'fund_manager')).cards.map((c) => c.key)).toEqual(['aum', 'cash_to_deploy']);
    expect((await roleHome(ctx, 'compliance')).cards.map((c) => c.key)).toEqual(['pending_approvals']);
  });
});

describe('role home: a user limited to some clients', () => {
  it('counts only their clients, whatever coverage is asked for', async () => {
    const cards = cardsOf(await home(limitedRm, 'relationship_manager'));
    expect(cards.aum).toMatchObject({ value: '505000.0000', hint: '1 family, 1 account' });
    expect(cards.net_flow_mtd.value).toBe('0.0000');
    // Two of their own tasks are due within a week, one of them late; the third is a month away.
    expect(cards.tasks_due).toMatchObject({ value: 2, hint: '1 past its due date' });
    expect(cards.complaints.value).toBe(1);
    const firm = cardsOf(await home(limitedRm, 'relationship_manager', { scope_kind: 'firm' }));
    expect(firm.aum.value).toBe('505000.0000');
    expect((await home(limitedRm, 'relationship_manager', { scope_kind: 'account', scope_id: s.a.id })).status).toBe(404);
  });

  it('is not told about the firm\'s own work or other clients\' breaches, rules and complaints', async () => {
    const opsCards = cardsOf(await home(limitedCompliance, 'operations'));
    expect(Object.keys(opsCards).sort()).toEqual(['recon_breaks', 'stale_prices']);
    const fmCards = cardsOf(await home(limitedCompliance, 'fund_manager'));
    expect(fmCards.aum.value).toBe('505000.0000');
    expect(fmCards.open_orders.value).toBe(1);
    expect(fmCards.breaches.value).toBe(1);
    const cards = cardsOf(await home(limitedCompliance, 'compliance'));
    expect(cards.breaches.value).toBe(1);
    // Only the rule on their own account; the firm-wide rule and account A's are not counted.
    expect(cards.expiring_rules.value).toBe(1);
    // The complaint without an account is the firm's.
    expect(cards.complaints.value).toBe(1);
    expect(cards.security_events).toBeUndefined();
    expect(JSON.stringify([opsCards, fmCards, cards])).not.toMatch(/North|ACA|ACB/);
  });

  it('a user without any of the four roles gets nothing, limited or not', async () => {
    const dealer = await createUser({ roles: ['dealer'] });
    expect(homeRolesFor(dealer)).toEqual([]);
    const ctx = await loadContext(pool, dealer, {});
    expect(await roleHome(ctx)).toEqual({ roles: [], role: null, label: null, cards: [] });
    await expect(roleHome(ctx, 'operations')).rejects.toMatchObject({ status: 403 });
  });
});
