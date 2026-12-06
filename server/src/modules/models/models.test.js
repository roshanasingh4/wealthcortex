import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { api, loginAs, makeAccount, makeOwner, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { makeRule } from '../constraints/factories.js';
import { buy, fundedAccount, pricedSecurity } from '../orders/factories.js';
import { holdingsAsOf, cashBalance } from '../valuation/service.js';
import { driftReport, previewRebalance } from './rebalance.js';
import { modelsForAccounts } from './service.js';

const db = { query };
let base; let x; let y; let z; let manager; let checker; let dealer; let admin; let model; let classId;
const cashLine = (w) => ({ line_kind: 'cash', weight_pct: w });
const tradesOf = (account) => Object.fromEntries(account.lines.filter((l) => l.trade_side).map((l) => [l.security_name, `${l.trade_side} ${Number(l.trade_qty)}`]));

/** An account worth 1,00,000: 500 X @ 100, 200 Y @ 200 and 10,000 cash. */
async function standardAccount(o = {}) {
  const a = await fundedAccount(100000, o);
  await buy(a, x, 500, 100);
  await buy(a, y, 200, 200);
  return a;
}

// X is priced at 100, Y at 200, Z at 50. Estimated charges are 0.25% of trade value.
afterAll(() => query("update parameter set value = '7' where key = 'order_stale_price_days'"));

beforeAll(async () => {
  await resetDb();
  // These tests check orders today against prices dated 2025; the stale-price warning has its own test.
  await query("update parameter set value = '0' where key = 'order_stale_price_days'");
  base = await seedBasics();
  x = base.equity;
  await query("insert into price (security_id, date, close, source) values ($1, '2025-01-01', 100, 'manual')", [x.id]);
  y = await pricedSecurity(200, { name: 'Beta Finance', sector: 'Financials' });
  z = await pricedSecurity(50, { name: 'Gamma Energy', sector: 'Energy' });
  classId = Object.fromEntries((await query('select code, id from asset_class')).rows.map((r) => [r.code, r.id]));
  admin = await api();
  manager = await loginAs('fund_manager');
  checker = await loginAs('checker');
  dealer = await loginAs('dealer');
});

describe('models', () => {
  const payload = () => ({
    code: 'CORE', name: 'Core Equity Model', strategy_id: base.strategy.id, kind: 'static', notes: 'House view',
    versions: [{ effective_date: '2025-01-01', note: 'Launch', lines: [{ security_id: x.id, weight_pct: '40' }, { security_id: y.id, weight_pct: '40', min_pct: '35', max_pct: '45' }, { security_id: z.id, weight_pct: '15' }, cashLine('5')] }],
  });

  it('rejects a version whose weights do not total 100, with the total in the message', async () => {
    const body = payload();
    body.versions[0].lines[3].weight_pct = '4.5';
    const res = await manager.post('/api/models', body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ message: 'Weights total 99.5%; they must total 100%', details: [{ path: 'versions.0.lines' }] });
    const dup = payload();
    dup.versions[0].lines[1].security_id = x.id;
    expect((await manager.post('/api/models', dup)).body.error.details).toMatchObject([{ path: 'versions.0.lines.1.security_id', message: 'Already in this version' }]);
    const byClass = payload();
    byClass.versions[0].lines = [{ line_kind: 'asset_class', asset_class_id: classId.EQ, weight_pct: '100' }];
    expect((await manager.post('/api/models', byClass)).status).toBe(400); // a model by security cannot have classification lines
    expect((await manager.post('/api/models', { ...payload(), versions: [] })).body.error.details).toMatchObject([{ path: 'versions' }]);
    expect((await dealer.post('/api/models', payload())).status).toBe(403);
    expect((await query('select count(*)::int as n from model')).rows[0].n).toBe(0);
  });

  it('saves a model with its versions and lines in one payload, pending approval', async () => {
    const res = await manager.post('/api/models', payload());
    expect(res.status).toBe(201);
    model = res.body;
    expect(model).toMatchObject({ code: 'CORE', kind: 'static', approval_status: 'pending', strategy_name: 'Core Equity', version_count: 1 });
    expect(model.versions[0]).toMatchObject({ effective_date: '2025-01-01', total_pct: '100.000000' });
    expect(model.versions[0].lines.map((l) => [l.line_kind, l.security_name, l.weight_pct])).toEqual([
      ['security', 'Alpha Industries', '40.000000'], ['security', 'Beta Finance', '40.000000'], ['security', 'Gamma Energy', '15.000000'], ['cash', null, '5.000000'],
    ]);
    expect((await manager.post('/api/models', payload())).status).toBe(409); // the code is taken
    expect((await manager.get('/api/models', { q: 'core' })).body.rows).toHaveLength(1);
    expect((await manager.get('/api/models', { lookup: 1 })).body).toEqual([{ id: model.id, label: 'CORE - Core Equity Model' }]);
  });

  it('is not used until a checker (not the maker) approves it', async () => {
    await manager.post('/api/model-assignments', { model_id: model.id, scope_kind: 'strategy', scope_id: base.strategy.id, valid_from: '2025-01-01' });
    expect((await modelsForAccounts(db, [base.account.id], '2025-03-31')).size).toBe(0);
    expect((await manager.post(`/api/models/${model.id}/approve`)).status).toBe(403);
    const pending = await checker.get('/api/approvals/pending');
    expect(pending.body.rows.find((r) => r.resource === 'model-headers')).toMatchObject({ id: model.id, label: 'Core Equity Model' });
    const approved = await checker.post(`/api/models/${model.id}/approve`);
    expect(approved.body).toMatchObject({ approval_status: 'approved', approved_by: checker.user.id });
    expect((await modelsForAccounts(db, [base.account.id], '2025-03-31')).get(base.account.id)).toMatchObject({ model_id: model.id, effective_date: '2025-01-01', assigned_via: 'strategy' });
    expect((await checker.post(`/api/models/${model.id}/approve`)).status).toBe(422);
  });

  it('clones a version to a new date and uses the version in force on the date asked for', async () => {
    expect((await manager.post(`/api/models/${model.id}/versions/${model.versions[0].id}/clone`, { effective_date: '2025-01-01' })).status).toBe(400);
    const cloned = await manager.post(`/api/models/${model.id}/versions/${model.versions[0].id}/clone`, { effective_date: '2025-07-01' });
    expect(cloned.status).toBe(201);
    expect(cloned.body.approval_status).toBe('pending');
    expect(cloned.body.versions.map((v) => [v.effective_date, v.lines.length, v.total_pct])).toEqual([['2025-07-01', 4, '100.000000'], ['2025-01-01', 4, '100.000000']]);
    // change the new version: Z out, Y up
    const versions = cloned.body.versions.map((v) => ({ effective_date: v.effective_date, note: v.note, lines: v.lines.map((l) => ({ line_kind: l.line_kind, security_id: l.security_id, weight_pct: l.weight_pct, min_pct: l.min_pct, max_pct: l.max_pct })) }));
    versions[0].lines = [{ security_id: x.id, weight_pct: '40' }, { security_id: y.id, weight_pct: '55' }, cashLine('5')];
    const saved = await manager.put(`/api/models/${model.id}`, { versions });
    expect(saved.status).toBe(200);
    expect(saved.body.versions[0].lines.map((l) => l.weight_pct)).toEqual(['55.000000', '40.000000', '5.000000']);
    await checker.post(`/api/models/${model.id}/approve`);
    const pick = async (asOf) => (await modelsForAccounts(db, [base.account.id], asOf)).get(base.account.id);
    expect((await pick('2025-06-30')).lines).toHaveLength(4);
    expect((await pick('2025-07-01')).lines).toHaveLength(3);
    expect(await pick('2024-12-31')).toBeUndefined(); // before the first version and the assignment
    model = (await manager.get(`/api/models/${model.id}`)).body;
    expect(model.assignments).toMatchObject([{ scope_kind: 'strategy', scope_label: 'Core Equity', model_name: 'Core Equity Model' }]);
  });

  it('an assignment to the account or its family group beats the strategy', async () => {
    const other = (await manager.post('/api/models', { code: 'CASHY', name: 'Cash Heavy', versions: [{ effective_date: '2025-01-01', lines: [{ security_id: x.id, weight_pct: '50' }, cashLine('50')] }] })).body;
    await checker.post(`/api/models/${other.id}/approve`);
    const sibling = await makeAccount({ owner_id: (await makeOwner({ family_group_id: base.group.id })).id, strategy_id: base.strategy.id });
    await manager.post('/api/model-assignments', { model_id: other.id, scope_kind: 'family_group', scope_id: base.group.id, valid_from: '2025-02-01' });
    await manager.post('/api/model-assignments', { model_id: model.id, scope_kind: 'account', scope_id: sibling.id, valid_from: '2025-03-01' });
    const on = async (asOf) => { const m = await modelsForAccounts(db, [base.account.id, sibling.id], asOf); return [m.get(base.account.id)?.model_code, m.get(sibling.id)?.model_code]; };
    expect(await on('2025-01-15')).toEqual(['CORE', 'CORE']);
    expect(await on('2025-02-15')).toEqual(['CASHY', 'CASHY']);
    expect(await on('2025-03-15')).toEqual(['CASHY', 'CORE']);
    expect((await modelsForAccounts(db, [base.account.id], '2025-03-15', model.id)).get(base.account.id).model_code).toBe('CORE'); // forced
    expect((await manager.post('/api/model-assignments', { model_id: other.id, scope_kind: 'account', scope_id: 999999, valid_from: '2025-01-01' })).status).toBe(400);
    expect((await manager.delete(`/api/models/${other.id}`)).status).toBe(422);
    await query('delete from model_assignment where model_id = $1', [other.id]);
    expect((await manager.delete(`/api/models/${other.id}`)).status).toBe(204);
  });
});

describe('rebalance: preview to posted trades', () => {
  let a; let run;

  it('previews each account against its model and stores a draft run', async () => {
    a = await standardAccount({ strategy_id: base.strategy.id, name: 'Rebalance Account' });
    const unassigned = await standardAccount({ name: 'No Model Account' });
    const list = (await admin.post('/api/client-lists', { name: 'Rebalance list' })).body;
    for (const acc of [a, unassigned]) await admin.post('/api/client-list-members', { client_list_id: list.id, account_id: acc.id });

    const res = await manager.post('/api/rebalance/preview', { scope_kind: 'list', scope_id: list.id, as_of: '2025-03-31' });
    expect(res.status).toBe(201);
    run = res.body;
    expect(run).toMatchObject({ kind: 'rebalance', status: 'draft', as_of: '2025-03-31', scope_kind: 'list' });
    expect(run.params.options).toMatchObject({ cash: 'to_model', not_in_model: 'sell', charges_pct: '0.25' });
    expect(run.summary.skipped_accounts).toMatchObject([{ account_id: unassigned.id, reason: 'No approved model is assigned to this account' }]);
    expect(run.accounts).toHaveLength(1);
    const acc = run.accounts[0];
    expect(acc).toMatchObject({ account_id: a.id, account_code: a.code, model_name: 'Core Equity Model' });
    // X 50% -> 40%: sell 100 for 10,000 (9,975 after charges). Spendable 10,000 + 9,975 - 5,000 = 14,975;
    // Z wants 300 x 50 x 1.0025 = 15,037.50, so 300 x 14,975 / 15,037.50 = 298.75 -> 298 shares = 14,900
    expect(tradesOf(acc)).toEqual({ 'Alpha Industries': 'sell 100', 'Gamma Energy': 'buy 298' });
    expect(acc.lines.map((l) => [l.security_name, l.current_pct, l.target_pct, l.drift_pct, l.post_pct])).toEqual([
      ['Alpha Industries', '50.000000', '40.000000', '10.000000', '40.000000'], ['Beta Finance', '40.000000', '40.000000', '0.000000', '40.000000'],
      ['Gamma Energy', '0.000000', '15.000000', '-15.000000', '14.900000'],
    ]);
    expect(acc.lines[2].note).toBe('Scaled down to the cash available');
    // charges (10,000 + 14,900) x 0.25% = 62.25; cash 10,000 + 10,000 - 14,900 - 62.25
    expect(acc.totals).toMatchObject({ total_value: '100000.0000', sell_value: '10000.0000', buy_value: '14900.0000', est_charges: '62.2500', turnover_pct: '24.9000', cash_before: '10000.0000', cash_after: '5037.7500' });
    expect(acc.cash).toMatchObject({ current_pct: '10.0000', target_pct: '5.0000', post_pct: '5.0378' });
    expect(run.summary.totals).toMatchObject({ accounts: 1, trades: 2, turnover_pct: '24.9000' });
    expect((await manager.get('/api/rebalance/runs', { status: 'draft' })).body.rows[0]).toMatchObject({ id: run.id, totals: { trades: 2 }, skipped_accounts: 1 });
    expect((await (await loginAs('viewer')).post('/api/rebalance/preview', {})).status).toBe(403);
    expect((await manager.post('/api/rebalance/preview', { options: { cash: 'most' } })).status).toBe(400);
  });

  it('applies the options and the account constraints, with reasons', async () => {
    const options = async (o, extra = {}) => (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: a.id, as_of: '2025-03-31', options: o, ...extra })).body.accounts[0];
    const high = await options({ drift_threshold: 11 });
    expect(high.lines[0].skipped_reason).toBe('Drift of 10 points is below the threshold of 11');
    expect(tradesOf(high)).toEqual({ 'Gamma Energy': 'buy 99' }); // 5,000 spendable against 15,037.50 wanted -> 99.75
    // 20% cash: X 33.68% (sell 163); Y stays, being inside its 35-45% band; Z wants 252 but only
    // 10,000 + 16,300 x 0.9975 - 20,000 = 6,259.25 is free against 12,631.50 -> 124
    const cashy = await options({ cash: 'specified_pct', cash_pct: 20 });
    expect(tradesOf(cashy)).toEqual({ 'Alpha Industries': 'sell 163', 'Gamma Energy': 'buy 124' });
    expect(cashy.lines[1].skipped_reason).toBe('Inside its band of 35% to 45%');
    expect(tradesOf(await options({ min_trade_value: 12000 }))).toEqual({});

    const noSell = await makeRule({ kind: 'no_sell', scope_kind: 'account', scope_id: a.id, target_kind: 'security', target_id: x.id, limit_value: null, limit_unit: null, note: 'Lock-in' });
    const blocked = await options({});
    expect(blocked.lines[0]).toMatchObject({ trade_side: null, skipped_reason: 'On the no-sell list (Lock-in)' });
    await query('delete from constraint_rule where id = $1', [noSell.id]);

    // After 1 July the model drops Z and moves Y to 55%: buy 15,000 / 200 = 75, scaled to the 14,975 spendable -> 74
    const later = (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: a.id, as_of: '2025-07-01' })).body.accounts[0];
    expect(tradesOf(later)).toEqual({ 'Alpha Industries': 'sell 100', 'Beta Finance': 'buy 74' });
  });

  it('creates orders from the run in one batch, and the run cannot be used twice', async () => {
    expect((await dealer.post(`/api/rebalance/runs/${run.id}/create-orders`, { proposal_ids: [] })).status).toBe(422);
    const res = await manager.post(`/api/rebalance/runs/${run.id}/create-orders`, {});
    expect(res.status).toBe(201);
    const { orders, batch_id: batchId } = res.body;
    expect(batchId).toEqual(expect.any(Number));
    expect(orders.map((o) => [o.side, o.security_name, o.quantity, o.source, o.source_ref, o.reason_code, o.status, o.batch_id])).toEqual([
      ['sell', 'Alpha Industries', '100.000000', 'rebalance', String(run.id), 'REBALANCE', 'draft', batchId],
      ['buy', 'Gamma Energy', '298.000000', 'rebalance', String(run.id), 'REBALANCE', 'draft', batchId],
    ]);
    expect(orders.every((o) => !o.has_errors)).toBe(true);
    expect(orders[1].check_result.warnings).toMatchObject([{ code: 'cash_depends_on_sells' }]); // the buy is funded by the sale
    expect(res.body.run).toMatchObject({ status: 'orders_created', batch_id: batchId });
    expect(res.body.run.accounts[0].lines.map((l) => l.order_id)).toEqual([orders[0].id, null, orders[1].id]);
    expect((await manager.post(`/api/rebalance/runs/${run.id}/create-orders`, {})).status).toBe(422);
    expect((await manager.post(`/api/rebalance/runs/${run.id}/discard`)).status).toBe(422);

    // an account with open orders is left out of the next preview
    const again = (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: a.id, as_of: '2025-03-31' })).body;
    expect(again.accounts).toEqual([]);
    expect(again.summary.skipped_accounts).toMatchObject([{ account_id: a.id, reason: 'The account has open orders. Finish or cancel them first' }]);
    expect((await manager.post(`/api/rebalance/runs/${again.id}/discard`)).body.status).toBe('discarded');
  });

  it('verify, block, deal and post bring the account to the model within rounding', async () => {
    const orders = (await manager.get('/api/orders', { scope_kind: 'account', scope_id: a.id, batch_id: run.batch_id ?? undefined, source: 'rebalance' })).body.rows;
    const ids = orders.map((o) => o.id);
    expect((await manager.post('/api/orders/verify', { ids })).body.failed).toEqual([]);
    const blocks = (await dealer.post('/api/orders/blocks', { order_ids: ids, broker_id: base.broker.id })).body.blocks;
    expect(blocks.map((b) => [b.side, b.total_quantity])).toEqual([['sell', '100.000000'], ['buy', '298.000000']]);
    const execute = async (block, quantity, price) => {
      await dealer.post(`/api/orders/blocks/${block.id}/send`);
      const deal = (await dealer.post(`/api/orders/blocks/${block.id}/deals`, { trade_date: '2025-04-01', quantity, price })).body;
      return dealer.post(`/api/orders/deals/${deal.id}/post`);
    };
    expect((await execute(blocks[0], 100, 100)).body.block.status).toBe('filled'); // the sale first
    expect((await execute(blocks[1], 298, 50)).body.block.status).toBe('filled');

    const holdings = await holdingsAsOf(db, [a.id], '2025-04-01');
    expect(holdings.map((h) => [h.security_name, h.quantity, h.weight_pct])).toEqual([
      ['Alpha Industries', '400.000000', '40.0000'], ['Beta Finance', '200.000000', '40.0000'], ['Gamma Energy', '298.000000', '14.9000'],
    ]);
    expect((await cashBalance(db, [a.id], '2025-04-01'))[0].balance).toBe('5100.0000'); // 10,000 + 10,000 - 14,900
    const [drift] = await driftReport(db, [a.id], '2025-04-01');
    // only the two shares of Z that cash could not cover: 0.1 points on Z and 0.1 on cash
    expect(drift).toMatchObject({ model_name: 'Core Equity Model', total_abs_drift_pct: '0.2000', max_drift_pct: '-0.1000', max_drift_name: 'Gamma Energy', cash_pct: '5.1000', target_cash_pct: '5.0000' });
    const txns = (await query("select count(*)::int as n from txn where account_id = $1 and source = 'order' and status = 'posted'", [a.id])).rows[0].n;
    expect(txns).toBe(2);
  });
});

describe('drift, tools and reports', () => {
  let b; let c; let empty;

  it('ranks accounts by total drift from their model', async () => {
    b = await standardAccount({ strategy_id: base.strategy.id, name: 'Drift B' });
    c = await fundedAccount(100000, { strategy_id: base.strategy.id, name: 'All Cash C' });
    empty = await makeAccount({ name: 'No Model' });
    const res = await manager.get('/api/rebalance/drift', { as_of: '2025-03-31' });
    const rows = res.body.rows.filter((r) => [b.id, c.id, empty.id].includes(r.account_id));
    // C is all cash: 40 + 40 + 15 + 95 (cash) = 190; B: 10 + 0 + 15 + 5 = 30
    expect(rows.map((r) => [r.account_name, r.total_abs_drift_pct, r.max_drift_name])).toEqual([['All Cash C', '190.0000', 'Alpha Industries'], ['Drift B', '30.0000', 'Gamma Energy'], ['No Model', null, null]]);
    expect(rows[0].lines).toBeUndefined();
    const tab = await manager.get(`/api/models/for-account/${b.id}`, { as_of: '2025-03-31' });
    expect(tab.body).toMatchObject({ model_name: 'Core Equity Model', assigned_via: 'strategy', total_abs_drift_pct: '30.0000' });
    expect(tab.body.lines.map((l) => [l.security_name, l.drift_pct])).toEqual([['Alpha Industries', '10.0000'], ['Beta Finance', '0.0000'], ['Gamma Energy', '-15.0000']]);
  });

  it('raise cash: pro-rata and overweight first, then orders', async () => {
    // 9,000 after 0.25% charges needs 9,022.56 of sales: X 5,012.53 -> 51 shares, Y 4,010.03 -> 21 shares
    const res = await manager.post('/api/rebalance/tools/raise-cash', { account_id: b.id, amount: '9000', as_of: '2025-03-31' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'raise_cash', params: { amount: '9000.0000', method: 'pro_rata' } });
    expect(tradesOf(res.body.accounts[0])).toEqual({ 'Alpha Industries': 'sell 51', 'Beta Finance': 'sell 21' });
    expect(res.body.accounts[0].totals).toMatchObject({ requested: '9000.0000', sale_value: '9300.0000', raised: '9276.7500', shortfall: '0.0000' });
    // overweight first: X is 10,000 above its 40% target, which covers it: 9,022.56 / 100 -> 91 shares
    const over = await manager.post('/api/rebalance/tools/raise-cash', { account_id: b.id, amount: '9000', method: 'overweight_first', as_of: '2025-03-31' });
    expect(tradesOf(over.body.accounts[0])).toEqual({ 'Alpha Industries': 'sell 91' });
    expect((await manager.post('/api/rebalance/tools/raise-cash', { account_id: b.id, amount: '0' })).status).toBe(400);
    expect((await manager.post('/api/rebalance/tools/raise-cash', { account_id: empty.id, amount: '10', method: 'overweight_first' })).status).toBe(422);

    const made = await manager.post(`/api/rebalance/runs/${over.body.id}/create-orders`, {});
    expect(made.body.orders).toMatchObject([{ side: 'sell', quantity: '91.000000', reason_code: 'CASH_RAISE', source: 'rebalance', has_errors: false }]);
    await manager.post('/api/orders/cancel', { ids: made.body.orders.map((o) => o.id), reason: 'Test clean-up' });
  });

  it('swap: sells part of one security and buys another with the proceeds, account by account', async () => {
    const d = await standardAccount({ name: 'Swap D' });
    const noBuy = await makeRule({ kind: 'no_buy', scope_kind: 'account', scope_id: d.id, target_kind: 'security', target_id: z.id, limit_value: null, limit_unit: null });
    const list = (await admin.post('/api/client-lists', { name: 'Swap list' })).body;
    for (const acc of [b, c, d]) await admin.post('/api/client-list-members', { client_list_id: list.id, account_id: acc.id });
    const res = await manager.post('/api/rebalance/tools/swap', { scope_kind: 'list', scope_id: list.id, from_security_id: x.id, to_security_id: z.id, pct: 50, as_of: '2025-03-31' });
    expect(res.status).toBe(201);
    expect(res.body.params).toMatchObject({ from_name: 'Alpha Industries', to_name: 'Gamma Energy', pct: '50' });
    expect(res.body.accounts.map((acc) => acc.account_id).sort((p, q) => p - q)).toEqual([b.id, d.id]); // C holds no X
    const forB = res.body.accounts.find((acc) => acc.account_id === b.id);
    // 250 X = 25,000; after charges on both legs 25,000 x 0.9975 / 1.0025 = 24,875.31 -> 497 Z
    expect(tradesOf(forB)).toEqual({ 'Alpha Industries': 'sell 250', 'Gamma Energy': 'buy 497' });
    expect(forB.totals).toMatchObject({ sell_value: '25000.0000', buy_value: '24850.0000' });
    const forD = res.body.accounts.find((acc) => acc.account_id === d.id);
    expect(forD.lines.map((l) => l.skipped_reason)).toEqual(['Gamma Energy is on the no-buy list, so nothing is sold', 'On the no-buy list']);
    expect((await manager.post('/api/rebalance/tools/swap', { from_security_id: x.id, to_security_id: x.id })).status).toBe(400);
    await query('delete from constraint_rule where id = $1', [noBuy.id]);
  });

  it('deploy cash: buys only, sized to the cash above the model weight', async () => {
    const res = await manager.post('/api/rebalance/tools/deploy-cash', { scope_kind: 'account', scope_id: c.id, as_of: '2025-03-31', threshold_pct: 10 });
    expect(res.status).toBe(201);
    // 95,000 to spend; the model wants 95,000 of buys costing 95,237.50 -> each scaled by 95,000 / 95,237.50
    expect(tradesOf(res.body.accounts[0])).toEqual({ 'Alpha Industries': 'buy 399', 'Beta Finance': 'buy 199', 'Gamma Energy': 'buy 299' });
    expect(res.body.accounts[0].totals).toMatchObject({ sell_value: '0.0000', buy_value: '94650.0000' });
    // B has 10% cash against a 5% target: 5 points spare, below a 10 point threshold
    const none = await manager.post('/api/rebalance/tools/deploy-cash', { scope_kind: 'account', scope_id: b.id, as_of: '2025-03-31', threshold_pct: 10 });
    expect(none.body.accounts).toEqual([]);
    const some = await manager.post('/api/rebalance/tools/deploy-cash', { scope_kind: 'account', scope_id: b.id, as_of: '2025-03-31', threshold_amount: 1000 });
    expect(tradesOf(some.body.accounts[0])).toEqual({ 'Gamma Energy': 'buy 99' });
  });

  it('allocation preferences and the allocation reports', async () => {
    const bad = await manager.post('/api/models/preferences', { name: 'Balanced', lines: [{ asset_class_id: classId.EQ, target_pct: '70' }, { asset_class_id: classId.CASH, target_pct: '20' }] });
    expect(bad.body.error.message).toBe('Targets total 90%; they must total 100%');
    const pref = (await manager.post('/api/models/preferences', { name: 'Balanced', lines: [
      { asset_class_id: classId.EQ, target_pct: '70', min_pct: '60', max_pct: '80' }, { asset_class_id: classId.FI, target_pct: '20', min_pct: '10' }, { asset_class_id: classId.CASH, target_pct: '10', max_pct: '15' },
    ] })).body;
    expect(pref.lines.map((l) => [l.asset_class, l.target_pct])).toEqual([['Equity', '70.000000'], ['Fixed income', '20.000000'], ['Cash and equivalents', '10.000000']]);
    await manager.post('/api/allocation-preference-assignments', { allocation_preference_id: pref.id, scope_kind: 'account', scope_id: b.id, valid_from: '2025-01-01' });
    expect((await manager.get('/api/models/preferences')).body.rows).toMatchObject([{ name: 'Balanced', assignment_count: 1 }]);

    const report = await getReport('allocation-vs-preference').run(db, { accountIds: [b.id], params: { as_of: '2025-03-31' } });
    expect(report.rows.map((r) => [r.asset_class, r.actual_pct, r.target_pct, r.difference_pct, r.state])).toEqual([
      ['Equity', '90.0000', '70.000000', '20.0000', 'Above maximum'], ['Fixed income', '0.0000', '20.000000', '-20.0000', 'Below minimum'],
      ['Cash and equivalents', '10.0000', '10.000000', '0.0000', 'Within range'],
    ]);
    expect((await manager.get('/api/models/preferences/allocation', { scope_kind: 'account', scope_id: b.id, as_of: '2025-03-31' })).body.rows).toHaveLength(3);

    const drift = await getReport('model-drift').run(db, { accountIds: [b.id, empty.id], params: { as_of: '2025-03-31' } });
    expect(drift.rows.map((r) => [r.account_name, r.security ?? r.model_name, r.drift_pct ?? null])).toEqual([
      ['Drift B', 'Alpha Industries', '10.0000'], ['Drift B', 'Beta Finance', '0.0000'], ['Drift B', 'Gamma Energy', '-15.0000'], ['Drift B', 'Cash', '5.0000'], ['No Model', 'No model assigned', null],
    ]);
    const composition = await getReport('model-composition').run(db, { params: { as_of: '2025-03-31' } });
    expect(composition.rows.map((r) => [r.model_code, r.line, r.weight_pct])).toEqual([
      ['CORE', 'Alpha Industries', '40.000000'], ['CORE', 'Beta Finance', '40.000000'], ['CORE', 'Gamma Energy', '15.000000'], ['CORE', 'Cash', '5.000000'],
    ]);
  });

  it('a model by classification is resolved against what the account holds', async () => {
    const dyn = (await manager.post('/api/models', { code: 'DYN', name: 'Allocation Model', kind: 'dynamic', versions: [{ effective_date: '2025-01-01', lines: [
      { line_kind: 'asset_class', asset_class_id: classId.EQ, weight_pct: '60' }, { line_kind: 'sector', sector: 'Utilities', weight_pct: '30' }, cashLine('10'),
    ] }] })).body;
    await checker.post(`/api/models/${dyn.id}/approve`);
    const run = await withTx((t) => previewRebalance(t, { coverage: { scope_kind: 'account', scope_id: b.id }, as_of: '2025-03-31', modelId: dyn.id }, null));
    const acc = run.accounts[0];
    // equity 60% over X 50,000 and Y 40,000: X 33,333.33 (sell 167), Y 26,666.67 (sell 67); nothing is held in Utilities
    expect(tradesOf(acc)).toEqual({ 'Alpha Industries': 'sell 167', 'Beta Finance': 'sell 67' });
    expect(acc.lines.find((l) => l.security_id === null)).toMatchObject({ label: 'Utilities sector', target_pct: '30.000000', skipped_reason: 'Nothing is held in Utilities sector; choose securities for this part of the model' });
  });
});

describe('rebalance: substitutes, a cash floor and open orders', () => {
  let acct; let w; let sub; let firstRun;
  const preview = async (o = {}, asOf = '2025-03-31') => (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: acct.id, as_of: asOf, options: o })).body;

  beforeAll(async () => {
    w = await pricedSecurity(25, { name: 'Delta Substitute', sector: 'Energy' });
    acct = await standardAccount({ name: 'Substitute Account' });
    const body = {
      code: 'SUBM', name: 'Model with a substitute',
      versions: [{ effective_date: '2025-01-01', lines: [{ security_id: x.id, weight_pct: '40' }, { security_id: y.id, weight_pct: '40' }, { security_id: z.id, weight_pct: '15', substitute_security_id: w.id }, cashLine('5')] }],
    };
    // The substitute must be another security, and not one the version already holds.
    const same = await manager.post('/api/models', { ...body, versions: [{ ...body.versions[0], lines: body.versions[0].lines.map((l, i) => (i === 2 ? { ...l, substitute_security_id: z.id } : l)) }] });
    expect(same.body.error.details).toMatchObject([{ path: 'versions.0.lines.2.substitute_security_id', message: 'Must be a different security' }]);
    const inside = await manager.post('/api/models', { ...body, versions: [{ ...body.versions[0], lines: body.versions[0].lines.map((l, i) => (i === 2 ? { ...l, substitute_security_id: x.id } : l)) }] });
    expect(inside.body.error.details).toMatchObject([{ path: 'versions.0.lines.2.substitute_security_id' }]);
    sub = (await manager.post('/api/models', body)).body;
    expect(sub.versions[0].lines[2]).toMatchObject({ substitute_security_id: w.id, substitute_security_name: 'Delta Substitute' });
    await checker.post(`/api/models/${sub.id}/approve`);
    await manager.post('/api/model-assignments', { model_id: sub.id, scope_kind: 'account', scope_id: acct.id, valid_from: '2025-01-01' });
    await makeRule({ kind: 'no_buy', scope_kind: 'account', scope_id: acct.id, target_kind: 'security', target_id: z.id, limit_value: null, limit_unit: null });
  });

  it('buys the substitute of a model security the account may not buy, while the substitute is active', async () => {
    firstRun = await preview();
    const [acc] = firstRun.accounts;
    // X sells 100 (9,975 after charges). Spendable 10,000 + 9,975 - 5,000 = 14,975. The substitute takes Z's 15%:
    // 600 x 25 x 1.0025 = 15,037.50 wanted, so 600 x 14,975 / 15,037.50 = 597.5 -> 597 units.
    expect(tradesOf(acc)).toEqual({ 'Alpha Industries': 'sell 100', 'Delta Substitute': 'buy 597' });
    expect(acc.lines.find((l) => l.security_name === 'Gamma Energy')).toMatchObject({ trade_side: null, skipped_reason: 'On the no-buy list; Delta Substitute is bought in its place' });
    expect(acc.lines.find((l) => l.security_name === 'Delta Substitute').note).toBe('Substitute for Gamma Energy, which is on the no-buy list. Scaled down to the cash available');

    // An inactive substitute is not offered: Z's weight stays in cash.
    await query('update security set active = false where id = $1', [w.id]);
    const noSub = (await preview()).accounts[0];
    await query('update security set active = true where id = $1', [w.id]);
    expect(tradesOf(noSub)).toEqual({ 'Alpha Industries': 'sell 100' });
    expect(noSub.lines.find((l) => l.security_name === 'Gamma Energy').skipped_reason).toBe('On the no-buy list');
  });

  it('keeps the cash floor asked for and reports it', async () => {
    const run = await preview({ min_cash_amount: 8000, drift_threshold_rel: 1, min_trade_units: 1, restricted_weight: 'spread' });
    expect(run.params.options).toMatchObject({ min_cash_amount: '8000', restricted_weight: 'spread' });
    expect(run.accounts[0].cash.target_pct).toBe('8.0000');
    expect(run.accounts[0].totals.cash_floor).toBe('8000.0000');
    expect((await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: acct.id, options: { restricted_weight: 'elsewhere' } })).body.error.details)
      .toMatchObject([{ path: 'options.restricted_weight' }]);
  });

  it('counts open orders as dealt when asked to include such accounts, so nothing is proposed twice', async () => {
    const made = await manager.post(`/api/rebalance/runs/${firstRun.id}/create-orders`, {});
    expect(made.status).toBe(201);
    expect((await preview()).summary.skipped_accounts).toMatchObject([{ account_id: acct.id }]);
    const [acc] = (await preview({ include_accounts_with_open_orders: true })).accounts;
    expect(acc.totals.open_orders).toBe(2);
    // With the sale of 100 X and the purchase of 597 of the substitute counted, X is on target and the substitute
    // short by 3 units (75 of 15,000); the cash left after the 5% target buys none of them once charges are added.
    const trades = tradesOf(acc);
    expect(trades['Alpha Industries']).toBeUndefined();
    expect(Number((trades['Delta Substitute'] ?? 'buy 0').split(' ')[1])).toBeLessThan(5);
  });
});

describe('rebalance: realised gains and short-term gains held back', () => {
  let acct;
  const xLine = (run) => run.accounts[0].lines.find((l) => l.security_name === 'Alpha Industries');

  beforeAll(async () => {
    // 100 X bought at 60 in June 2023 (long term by March 2025) and 400 X at 80 in January 2025 (short term),
    // 200 Y at 200. Cash 1,00,000 - 6,000 - 32,000 - 40,000 = 22,000. At X 100 the account is worth 1,12,000.
    acct = await makeAccount({ name: 'Tax Aware Account', inception_date: '2023-01-01' });
    await postTxn({ account_id: acct.id, type: 'DEPOSIT', trade_date: '2023-05-01', gross_amount: '100000' });
    await buy(acct, x, 100, 60, '2023-06-01');
    await buy(acct, x, 400, 80, '2025-01-03');
    await buy(acct, y, 200, 200, '2025-01-03');
    await manager.post('/api/model-assignments', { model_id: model.id, scope_kind: 'account', scope_id: acct.id, valid_from: '2023-01-01' });
  });
  const preview = async (o = {}) => (await manager.post('/api/rebalance/preview', { scope_kind: 'account', scope_id: acct.id, as_of: '2025-03-31', options: o })).body;

  it('estimates the gain of each sale by term with the account\'s lot method, and keeps it on the proposal', async () => {
    // X target 40% of 1,12,000 = 44,800: sell 5,200 = 52 units. FIFO closes the 2023 lot: 52 x (100 - 60) = 2,080 long term.
    const run = await preview();
    expect(xLine(run)).toMatchObject({ trade_side: 'sell', trade_qty: '52.000000', est_gain_long: '2080.0000', est_gain_short: '0.0000' });
    expect(run.summary.totals).toMatchObject({ est_gain_long: '2080.0000', est_gain_short: '0.0000' });
    expect(run.params.options).not.toHaveProperty('lot_method');
    // LIFO closes the 2025 lot: 52 x (100 - 80) = 1,040 short term.
    await query("update account set lot_method = 'lifo' where id = $1", [acct.id]);
    expect(xLine(await preview())).toMatchObject({ trade_qty: '52.000000', est_gain_short: '1040.0000', est_gain_long: '0.0000' });
  });

  it('with the option on, does not sell what would realise a short-term gain', async () => {
    // LIFO: the 2025 lot comes first and is at a gain, so nothing is sold; the note says when it turns long term.
    const held = xLine(await preview({ avoid_short_term_gains: true }));
    expect(held).toMatchObject({ trade_side: null, skipped_reason: 'Selling would realise a short-term gain on units bought on 2025-01-03 (long term from 2026-01-04)' });
    // FIFO: the 52 come from the 2023 lot, so the sale goes ahead.
    await query("update account set lot_method = 'fifo' where id = $1", [acct.id]);
    const run = await preview({ avoid_short_term_gains: true });
    expect(xLine(run)).toMatchObject({ trade_side: 'sell', trade_qty: '52.000000' });
    expect(run.params.options.avoid_short_term_gains).toBe(true);
  });
});
