// Security behaviour of the orders module: roles, per-client isolation, maker-checker on overrides,
// mass assignment, exports and the audit trail.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeBroker, makeSecurity, resetDb, seedBasics } from '../../../test/helpers.js';
import { makeRule } from '../constraints/factories.js';
import { fundedAccount, pricedSecurity } from './factories.js';

const db = { query };
let alpha; let admin; let dealer; let manager; let compliance; let viewer; let mine; let theirs; let limited;

/** A signed-in user limited to the given accounts. */
async function restricted(roles, accounts) {
  const client = await loginAs(...roles);
  for (const a of accounts) await insert(db, 'user_scope', { user_id: client.user.id, scope_kind: 'account', scope_id: a.id });
  return client;
}
const order = (account, quantity = 10, o = {}) => ({ account_id: account.id, security_id: alpha.id, side: 'buy', quantity, ...o });
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;

/** A sent block holding one verified order per account given, made by unrestricted users. */
async function sentBlock(accounts, quantity = 10) {
  const created = await manager.post('/api/orders', { orders: accounts.map((a) => order(a, quantity)) });
  const ids = accounts.length > 1 ? created.body.orders.map((o) => o.id) : [created.body.orders[0].id];
  await manager.post('/api/orders/verify', { ids });
  const [block] = (await dealer.post('/api/orders/blocks', { order_ids: ids })).body.blocks;
  await dealer.post(`/api/orders/blocks/${block.id}/send`);
  return { block, ids };
}

beforeAll(async () => {
  await resetDb();
  const base = await seedBasics();
  alpha = base.equity;
  await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 100, 'manual')", [alpha.id]);
  admin = await api();
  dealer = await loginAs('dealer');
  manager = await loginAs('fund_manager');
  compliance = await loginAs('compliance');
  viewer = await loginAs('viewer');
  mine = await fundedAccount(500000, { name: 'Covered Client' });
  theirs = await fundedAccount(500000, { name: 'Other Client' });
  limited = await restricted(['dealer', 'fund_manager', 'operations', 'compliance'], [mine]);
});

describe('roles', () => {
  it('a viewer cannot change anything, and nobody without a dealing role can deal', async () => {
    const o = (await manager.post('/api/orders', order(mine))).body;
    const { block } = await sentBlock([mine]);
    const deal = (await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 10, price: 100 })).body;
    const calls = [
      ['post', '/api/orders', order(mine)], ['put', `/api/orders/${o.id}`, { quantity: 1 }], ['post', '/api/orders/verify', { ids: [o.id] }],
      ['post', '/api/orders/recheck', { ids: [o.id] }], ['post', '/api/orders/cancel', { ids: [o.id], reason: 'x' }], ['post', `/api/orders/${o.id}/override`, { reason: 'x' }],
      ['post', '/api/orders/blocks', { order_ids: [o.id] }], ['post', `/api/orders/blocks/${block.id}/send`], ['post', `/api/orders/blocks/${block.id}/cancel`, { reason: 'x' }],
      ['post', `/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity: 1, price: 100 }], ['post', `/api/orders/deals/${deal.id}/allocate`],
      ['post', `/api/orders/deals/${deal.id}/post`], ['post', `/api/orders/deals/${deal.id}/cancel`, { reason: 'x' }], ['post', '/api/orders/plans/run-due', {}],
      ['post', '/api/systematic-plans', {}],
    ];
    for (const [method, url, body] of calls) expect([url, (await viewer[method](url, body)).status]).toEqual([url, 403]);
    // A fund manager raises and verifies orders but does not deal; a dealer does not override.
    for (const url of [`/api/orders/blocks/${block.id}/cancel`, `/api/orders/deals/${deal.id}/post`, `/api/orders/deals/${deal.id}/cancel`]) {
      expect((await manager.post(url, { reason: 'x' })).status).toBe(403);
    }
    expect((await dealer.post(`/api/orders/${o.id}/override`, { reason: 'x' })).status).toBe(403);
    expect((await dealer.post('/api/orders/plans/run-due', {})).status).toBe(403);
    await dealer.post(`/api/orders/deals/${deal.id}/cancel`, { reason: 'Test clean-up' });
    await dealer.post(`/api/orders/blocks/${block.id}/cancel`, { reason: 'Test clean-up' });
  });

  it('running every due plan of the firm is refused for a user limited to some clients', async () => {
    const res = await limited.post('/api/orders/plans/run-due', { date: '2025-03-31' });
    expect(res.status).toBe(403);
    const ok = await admin.post('/api/orders/plans/run-due', { date: '2025-03-31' });
    expect(ok.status).toBe(200);
    expect(await auditOf('job_run', ok.body.job_run_id)).toEqual([{ action: 'plan_orders', user_id: admin.user.id }]);
  });
});

describe('per-client isolation: orders', () => {
  let own; let other;

  beforeAll(async () => {
    own = (await manager.post('/api/orders', order(mine))).body;
    other = (await manager.post('/api/orders', order(theirs))).body;
  });

  it('another client\'s order looks exactly like one that does not exist', async () => {
    expect((await limited.get(`/api/orders/${own.id}`)).status).toBe(200);
    for (const id of [other.id, 99999999]) {
      expect((await limited.get(`/api/orders/${id}`)).status).toBe(404);
      expect((await limited.put(`/api/orders/${id}`, { quantity: 1 })).status).toBe(404);
      expect((await limited.post('/api/orders/verify', { ids: [id] })).status).toBe(404);
      expect((await limited.post('/api/orders/recheck', { ids: [own.id, id] })).status).toBe(404);
      expect((await limited.post('/api/orders/cancel', { ids: [id], reason: 'x' })).status).toBe(404);
      expect((await limited.post(`/api/orders/${id}/override`, { reason: 'x' })).status).toBe(404);
      expect((await limited.post('/api/orders/blocks', { order_ids: [id] })).status).toBe(404);
    }
    expect((await query('select status from trade_order where id = $1', [other.id])).rows[0].status).toBe('draft');
  });

  it('orders cannot be raised or previewed for an account outside coverage, and lists hold only covered accounts', async () => {
    expect((await limited.post('/api/orders', order(theirs))).status).toBe(404);
    expect((await limited.post('/api/orders', { orders: [order(mine), order(theirs)] })).status).toBe(404);
    expect((await limited.post('/api/orders/check', order(theirs))).status).toBe(404);
    expect((await limited.post('/api/orders', order(mine, 1))).status).toBe(201);
    const list = (await limited.get('/api/orders')).body;
    expect(list.rows.length).toBeGreaterThan(0);
    expect(new Set(list.rows.map((o) => o.account_id))).toEqual(new Set([mine.id]));
    expect((await limited.get('/api/orders', { account_id: theirs.id })).body.total).toBe(0);
    expect((await limited.get('/api/orders', { scope_kind: 'account', scope_id: theirs.id })).body.total).toBe(0);
  });

  it('a compliance user limited to one client cannot override another client\'s order', async () => {
    const rule = await makeRule({ kind: 'max_security_pct', limit_value: '1' });
    const blockedOrder = (await manager.post('/api/orders', order(theirs, 100))).body;
    expect(blockedOrder.check_result.errors).toMatchObject([{ code: 'constraint', overridable: true }]);
    expect((await limited.post(`/api/orders/${blockedOrder.id}/override`, { reason: 'Let it through' })).status).toBe(404);
    expect((await query('select override_by from trade_order where id = $1', [blockedOrder.id])).rows[0].override_by).toBeNull();
    await query('delete from constraint_rule where id = $1', [rule.id]);
  });

  it('systematic plans of another client are hidden and cannot be created or changed', async () => {
    const fund = await pricedSecurity(10, { subtype: 'MF_EQ_OPEN', name: 'Sample Growth Fund' });
    const plan = (kind, account) => ({ account_id: account.id, kind, security_id: fund.id, amount: '1000', start_date: '2025-05-05' });
    const hidden = (await admin.post('/api/systematic-plans', plan('sip', theirs))).body;
    const shown = (await admin.post('/api/systematic-plans', plan('sip', mine))).body;
    expect((await limited.get(`/api/systematic-plans/${hidden.id}`)).status).toBe(404);
    expect((await limited.put(`/api/systematic-plans/${hidden.id}`, { amount: '5' })).status).toBe(404);
    expect((await limited.delete(`/api/systematic-plans/${hidden.id}`)).status).toBe(404);
    expect((await limited.post('/api/systematic-plans', plan('sip', theirs))).status).toBe(403);
    expect((await limited.put(`/api/systematic-plans/${shown.id}`, { account_id: theirs.id })).status).toBe(403);
    expect((await limited.get('/api/systematic-plans')).body.rows.map((p) => p.id)).toEqual([shown.id]);
    expect((await limited.get('/api/orders/plans')).body.rows.map((p) => p.id)).toEqual([shown.id]);
  });
});

describe('per-client isolation: blocks and deals', () => {
  let shared; let ownBlock; let sharedDeal; let ownDeal;

  beforeAll(async () => {
    shared = (await sentBlock([mine, theirs])).block;
    ownBlock = (await sentBlock([mine], 20)).block;
    sharedDeal = (await dealer.post(`/api/orders/blocks/${shared.id}/deals`, { trade_date: '2025-04-01', quantity: 20, price: 100 })).body;
    ownDeal = (await dealer.post(`/api/orders/blocks/${ownBlock.id}/deals`, { trade_date: '2025-04-01', quantity: 20, price: 100 })).body;
  });

  it('a block that holds another client\'s order is a 404 on every route, and stays out of the list', async () => {
    const deal = { trade_date: '2025-04-01', quantity: 1, price: 100 };
    for (const id of [shared.id, 99999999]) {
      expect((await limited.get(`/api/orders/blocks/${id}`)).status).toBe(404);
      expect((await limited.get(`/api/orders/blocks/${id}/export.csv`)).status).toBe(404);
      expect((await limited.post(`/api/orders/blocks/${id}/send`)).status).toBe(404);
      expect((await limited.post(`/api/orders/blocks/${id}/cancel`, { reason: 'x' })).status).toBe(404);
      expect((await limited.post(`/api/orders/blocks/${id}/deals`, deal)).status).toBe(404);
    }
    expect((await limited.get(`/api/orders/blocks/${ownBlock.id}`)).status).toBe(200);
    expect((await limited.get(`/api/orders/blocks/${ownBlock.id}/export.csv`)).status).toBe(200);
    const list = (await limited.get('/api/orders/blocks')).body;
    expect(list.rows.map((b) => b.id)).toContain(ownBlock.id);
    expect(list.rows.map((b) => b.id)).not.toContain(shared.id);
    expect(list.total).toBe(list.rows.length);
    expect((await dealer.get('/api/orders/blocks')).body.rows.map((b) => b.id)).toContain(shared.id);
    expect((await query('select status from order_block where id = $1', [shared.id])).rows[0].status).toBe('sent');
  });

  it('a deal on such a block is a 404 on every route, including posting and the ticket', async () => {
    for (const id of [sharedDeal.id, 99999999]) {
      expect((await limited.get(`/api/orders/deals/${id}`)).status).toBe(404);
      expect((await limited.get(`/api/orders/deals/${id}/allocation`)).status).toBe(404);
      expect((await limited.get(`/api/orders/deals/${id}/ticket.pdf`)).status).toBe(404);
      expect((await limited.post(`/api/orders/deals/${id}/allocate`)).status).toBe(404);
      expect((await limited.post(`/api/orders/deals/${id}/post`)).status).toBe(404);
      expect((await limited.post(`/api/orders/deals/${id}/cancel`, { reason: 'x' })).status).toBe(404);
    }
    expect((await query('select status from deal where id = $1', [sharedDeal.id])).rows[0].status).toBe('entered');
    expect((await query('select count(*)::int as n from deal_allocation where deal_id = $1', [sharedDeal.id])).rows[0].n).toBe(0);
    expect((await limited.get(`/api/orders/deals/${ownDeal.id}`)).status).toBe(200);
    expect((await limited.get(`/api/orders/deals/${ownDeal.id}/allocation`)).body.allocations.map((a) => a.account_id)).toEqual([mine.id]);
  });

  it('a block emptied of its orders shows nothing to a limited user', async () => {
    const { block } = await sentBlock([mine], 5);
    await dealer.post(`/api/orders/blocks/${block.id}/cancel`, { reason: 'Withdrawn' });
    expect((await limited.get(`/api/orders/blocks/${block.id}`)).status).toBe(404);
    expect((await dealer.get(`/api/orders/blocks/${block.id}`)).status).toBe(200);
  });

  it('two requests posting the same deal produce one set of transactions', async () => {
    const before = (await query("select count(*)::int as n from txn where source = 'order'")).rows[0].n;
    const results = await Promise.all([dealer.post(`/api/orders/deals/${ownDeal.id}/post`), dealer.post(`/api/orders/deals/${ownDeal.id}/post`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await query("select count(*)::int as n from txn where source = 'order'")).rows[0].n).toBe(before + 1);
    expect((await auditOf('deal', ownDeal.id)).map((a) => a.action)).toEqual(['create', 'allocate', 'post']);
  });
});

describe('mass assignment', () => {
  it('status, batch, checks, estimates and the people columns cannot be set by the caller', async () => {
    const stolen = {
      status: 'verified', batch_id: 4242, source: 'rebalance', source_ref: 'forged', check_result: { errors: [], overridden: { by: 1 } }, est_value: '1', est_price: '1',
      verified_by: admin.user.id, override_by: admin.user.id, override_reason: 'forged', created_by: admin.user.id, block_id: 1, filled_quantity: '10', id: 777777,
    };
    const created = await manager.post('/api/orders', { ...order(mine, 3), ...stolen });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'draft', batch_id: null, source: 'manual', source_ref: null, est_value: '300.0000', verified_by: null, override_by: null, override_reason: null,
      created_by: manager.user.id, block_id: null, filled_quantity: '0.000000',
    });
    expect(created.body.id).not.toBe(777777);
    expect(created.body.check_result.overridden).toBeUndefined();

    const changed = await manager.put(`/api/orders/${created.body.id}`, { quantity: 4, account_id: theirs.id, security_id: 1, side: 'sell', ...stolen });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ quantity: '4.000000', account_id: mine.id, security_id: alpha.id, side: 'buy', status: 'draft', batch_id: null, verified_by: null, override_by: null, created_by: manager.user.id });
    expect(changed.body.check_result.overridden).toBeUndefined();
  });

  it('refuses oversized batches, notes that are not text and ids that are not ids', async () => {
    const tooMany = await manager.post('/api/orders', { orders: Array.from({ length: 501 }, () => order(mine, 1)) });
    expect(tooMany.status).toBe(400);
    expect((await manager.post('/api/orders/check', { orders: Array.from({ length: 501 }, () => order(mine, 1)) })).status).toBe(400);
    expect((await manager.post('/api/orders', order(mine, 1, { note: { $ne: null } }))).status).toBe(400);
    expect((await manager.post('/api/orders', order(mine, 1, { note: 'x'.repeat(1001) }))).status).toBe(400);
    expect((await manager.post('/api/orders', order(mine, '1e3'))).status).toBe(400);
    for (const ids of ['1', { length: 1 }, [], ['abc'], [-1], [1.5], Array.from({ length: 1001 }, (_, i) => i + 1)]) {
      expect((await manager.post('/api/orders/verify', { ids })).status).toBe(400);
      expect((await manager.post('/api/orders/cancel', { ids, reason: 'x' })).status).toBe(400);
    }
    expect((await dealer.post('/api/orders/blocks', { order_ids: [1], broker_id: { id: 1 } })).status).toBe(400);
    expect((await manager.post('/api/orders/cancel', { ids: [1], reason: { text: 'x' } })).status).toBe(400);
  });

  it('list filters are bound values: quotes, wildcards and repeated parameters do no harm', async () => {
    const res = await manager.get('/api/orders?side=buy&side=sell%27%20or%201=1--&q=%25%27%3B%20drop%20table%20trade_order%3B--&status=draft,%27');
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([]);
    expect((await manager.get('/api/orders', { q: '%' })).body.total).toBe(0); // a wildcard is searched for as itself
    expect((await dealer.get('/api/orders/blocks?status=sent&status=open%27--&side=buy%27%20or%20true--')).body.rows).toEqual([]);
    expect((await query('select count(*)::int as n from trade_order')).rows[0].n).toBeGreaterThan(0);
  });
});

describe('maker-checker on overrides', () => {
  let rule;
  const breaching = async (client) => (await client.post('/api/orders', order(mine, 600))).body;

  beforeAll(async () => { rule = await makeRule({ kind: 'max_security_pct', limit_value: '5' }); });

  it('a user who holds both roles cannot override their own order; someone else can, once', async () => {
    const both = await loginAs('fund_manager', 'compliance');
    const o = await breaching(both);
    expect(o.check_result.errors).toMatchObject([{ code: 'constraint', overridable: true, rule_id: rule.id }]);
    const self = await both.post(`/api/orders/${o.id}/override`, { reason: 'I say so' });
    expect(self.status).toBe(403);
    expect((await query("select count(*)::int as n from constraint_breach where context = 'pre_trade' and detail->>'trade_order_id' = $1", [String(o.id)])).rows[0].n).toBe(0);
    const results = await Promise.all([1, 2].map(() => compliance.post(`/api/orders/${o.id}/override`, { reason: 'Mandate allows it' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await query("select count(*)::int as n from constraint_breach where context = 'pre_trade' and detail->>'trade_order_id' = $1", [String(o.id)])).rows[0].n).toBe(1);
    expect((await auditOf('trade_order', o.id)).map((a) => [a.action, a.user_id])).toEqual([['create', both.user.id], ['override', compliance.user.id]]);
  });

  it('editing somebody else\'s order makes you a maker too, and the first maker stays one', async () => {
    const first = await loginAs('fund_manager', 'compliance');
    const second = await loginAs('fund_manager', 'compliance');
    const o = await breaching(first);
    expect((await second.put(`/api/orders/${o.id}`, { quantity: 700 })).status).toBe(200);
    expect((await second.post(`/api/orders/${o.id}/override`, { reason: 'x' })).status).toBe(403);
    expect((await first.post(`/api/orders/${o.id}/override`, { reason: 'x' })).status).toBe(403);
    expect((await compliance.post(`/api/orders/${o.id}/override`, { reason: 'Reviewed' })).status).toBe(200);
  });

  it('the administrator-only allow_self_approval parameter is the one way round it', async () => {
    const both = await loginAs('fund_manager', 'compliance');
    const o = await breaching(both);
    await query("update parameter set value = 'true' where key = 'allow_self_approval'");
    try {
      expect((await both.post(`/api/orders/${o.id}/override`, { reason: 'Firm allows it' })).status).toBe(200);
    } finally {
      await query("update parameter set value = 'false' where key = 'allow_self_approval'");
    }
    await query('delete from constraint_rule where id = $1', [rule.id]);
  });
});

describe('exports and the audit trail', () => {
  it('the broker file neutralises formulas and its name cannot break the header', async () => {
    const formula = await makeSecurity({ code: '=HYPERLINK("x")', name: '@SUM(1+1)' });
    await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 10, 'manual')", [formula.id]);
    const broker = await makeBroker({ code: '+cmd|calc', name: 'Sample Broking' });
    const o = (await manager.post('/api/orders', { account_id: mine.id, security_id: formula.id, side: 'buy', quantity: 7 })).body;
    await manager.post('/api/orders/verify', { ids: [o.id] });
    const [block] = (await dealer.post('/api/orders/blocks', { order_ids: [o.id], broker_id: broker.id })).body.blocks;
    const csv = await dealer.get(`/api/orders/blocks/${block.id}/export.csv`);
    expect(csv.status).toBe(200);
    const line = csv.text.trim().split('\n')[1];
    expect(line).toContain("'+cmd|calc");
    expect(line).toContain("'=HYPERLINK");
    expect(line).toContain("'@SUM(1+1)");
    expect(line).toMatch(/,BUY,MARKET,,7,,1$/); // numbers are left as numbers
    expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="block-\d+-[\w.() -]+\.csv"$/);
    expect(csv.headers['x-content-type-options']).toBe('nosniff');
    await dealer.post('/api/orders/cancel', { ids: [o.id], reason: 'Test clean-up' });
  });

  it('every step of an order writes an audit row with the acting user', async () => {
    const o = (await manager.post('/api/orders', order(mine, 2))).body;
    await manager.put(`/api/orders/${o.id}`, { quantity: 3 });
    await manager.post('/api/orders/verify', { ids: [o.id] });
    const [block] = (await dealer.post('/api/orders/blocks', { order_ids: [o.id] })).body.blocks;
    await dealer.post('/api/orders/cancel', { ids: [o.id], reason: 'No longer wanted' });
    expect((await auditOf('trade_order', o.id)).map((a) => [a.action, a.user_id])).toEqual([
      ['create', manager.user.id], ['update', manager.user.id], ['verify', manager.user.id], ['cancel', dealer.user.id],
    ]);
    expect(await auditOf('order_block', block.id)).toEqual([{ action: 'create', user_id: dealer.user.id }]);
  });
});
