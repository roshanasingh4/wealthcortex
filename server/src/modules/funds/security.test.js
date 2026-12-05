// Security behaviour of the funds module: roles, per-client isolation, maker-checker on NAV, input handling, audit.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeFirm, makeOwner, makeStrategy, resetDb } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { runReport } from '../reports/runner.js';

const db = { query };
let admin; let ops; let checker; let viewer; let manager; let makerChecker; let limited; let strategyManager;
let strategy; let fundAccount; let mine; let other; let outsider; let fund; let nav; let pendingOther;
const auditOf = async (entity, id, action) => (await query('select * from audit_log where entity = $1 and entity_id = $2 and action = $3 order by id', [entity, id, action])).rows;
const unitsOf = async (account) => (await query(`
  select coalesce(sum(case when kind in ('subscription','transfer_in') then units else -units end), 0)::text as units
  from fund_unit_txn where investor_account_id = $1 and status = 'allotted'`, [account.id])).rows[0].units;

// Sample Growth Fund with two investors, 100,000 units each at a NAV of 10 on 1 Apr 2024.
// `limited` (operations and checker) is limited to the first investor; `strategyManager` to the fund's whole strategy.
beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2024-06-30' });
  strategy = await makeStrategy({ name: 'Sample Growth Fund', kind: 'aif' });
  fundAccount = await makeAccount({ owner_id: (await makeOwner({ name: 'Sample Fund Trust', kind: 'trust' })).id, name: 'Sample Growth Fund assets', service_type: 'fund_account', account_kind: 'pool', strategy_id: strategy.id });
  mine = await makeAccount({ name: 'Investor One', service_type: 'fund_investor', strategy_id: strategy.id });
  other = await makeAccount({ name: 'Investor Two', service_type: 'fund_investor', strategy_id: strategy.id });
  outsider = await makeAccount({ name: 'Unrelated Account' });
  admin = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  manager = await loginAs('fund_manager');
  makerChecker = await loginAs('operations', 'checker', 'fund_manager');
  limited = await loginAs('operations', 'checker', 'fund_manager');
  strategyManager = await loginAs('fund_manager');
  await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: mine.id });
  await insert(db, 'user_scope', { user_id: strategyManager.user.id, scope_kind: 'strategy', scope_id: strategy.id });
  fund = (await admin.post('/api/funds', { name: 'Sample Growth Fund', strategy_id: strategy.id, fund_account_id: fundAccount.id, launch_date: '2024-04-01' })).body;
  for (const a of [mine, other]) expect((await ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: a.id, date: '2024-04-01', amount: '1000000' })).status).toBe(201);
  nav = (await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-01' })).body.navs[0];
  expect((await checker.post(`/api/funds/navs/${nav.id}/publish`)).status).toBe(200);
  expect((await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' })).body.allotted.length).toBe(2);
  pendingOther = (await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: other.id, date: '2024-04-10', units: '1000' })).body;
});

describe('roles', () => {
  it('a viewer cannot change anything', async () => {
    const calls = [
      ['post', '/api/funds', { name: 'No' }], ['put', `/api/funds/${fund.id}`, { status: 'closed' }], ['post', '/api/fund-classes', { fund_id: fund.id, code: 'A', name: 'A' }],
      ['post', `/api/funds/${fund.id}/nav/compute`, { date: '2024-04-30' }], ['post', `/api/funds/navs/${nav.id}/publish`], ['post', `/api/funds/navs/${nav.id}/supersede`, { reason: 'x' }],
      ['post', `/api/funds/${fund.id}/subscribe`, { investor_account_id: mine.id, date: '2024-04-02', amount: '1' }], ['post', `/api/funds/${fund.id}/redeem`, { investor_account_id: mine.id, date: '2024-04-02', units: '1' }],
      ['post', `/api/funds/${fund.id}/transfer`, { from_account_id: mine.id, to_account_id: other.id, date: '2024-04-02', units: '1' }], ['post', `/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' }],
      ['post', `/api/funds/unit-transactions/${pendingOther.id}/cancel`, { reason: 'x' }], ['post', '/api/funds/drawdown-payments/1/subscribe', {}],
      ['post', `/api/funds/${fund.id}/distributions`, { record_date: '2024-04-02', payment_date: '2024-04-03', amount_per_unit: '1' }],
      ['post', '/api/funds/distributions/1/pay'], ['post', '/api/funds/distributions/1/cancel'],
    ];
    for (const [method, url, body] of calls) expect([method, url, (await viewer[method](url, body)).status]).toEqual([method, url, 403]);
  });

  it('computing and publishing a NAV, and dealing in units, are kept to the roles for each', async () => {
    expect((await checker.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-30' })).status).toBe(403);
    expect((await ops.post(`/api/funds/navs/${nav.id}/supersede`, { reason: 'x' })).status).toBe(403);
    expect((await manager.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: mine.id, date: '2024-04-02', amount: '1' })).status).toBe(403);
    expect((await checker.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' })).status).toBe(403);
  });
});

describe('a user limited to one investor', () => {
  it('gets nothing that is about the fund as a whole', async () => {
    expect((await limited.get('/api/funds/overview')).body.rows).toEqual([]);
    expect((await admin.get('/api/funds/overview')).body.rows.length).toBe(1);
    for (const path of ['summary', 'classes', 'commitments', 'net-assets', 'nav', 'nav-series', 'register', 'distributions']) {
      expect([path, (await limited.get(`/api/funds/${fund.id}/${path}`)).status]).toEqual([path, 404]);
      expect([path, (await admin.get(`/api/funds/${fund.id}/${path}`)).status]).toEqual([path, 200]);
    }
    expect((await limited.get('/api/funds')).body.rows).toEqual([]);
    expect((await limited.get('/api/funds', { lookup: 1 })).body).toEqual([]);
    expect((await limited.get(`/api/funds/${fund.id}`)).status).toBe(404);
    expect((await limited.put(`/api/funds/${fund.id}`, { status: 'closed' })).status).toBe(404);
    const cls = await insert(db, 'fund_class', { fund_id: fund.id, code: 'Z', name: 'Class Z', active: false });
    expect((await limited.get('/api/fund-classes')).body.rows).toEqual([]);
    expect((await limited.get(`/api/fund-classes/${cls.id}`)).status).toBe(404);
    expect((await limited.delete(`/api/fund-classes/${cls.id}`)).status).toBe(404);
    expect((await admin.delete(`/api/fund-classes/${cls.id}`)).status).toBe(204);
    expect((await query("select status from fund where id = $1", [fund.id])).rows[0].status).toBe('active');
  });

  it('cannot compute or publish a NAV, allot, or declare, read, pay or cancel a distribution', async () => {
    expect((await limited.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-30' })).status).toBe(404);
    const draft = (await ops.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-15' })).body.navs[0];
    expect((await limited.post(`/api/funds/navs/${draft.id}/publish`)).status).toBe(404);
    expect((await limited.post(`/api/funds/navs/${nav.id}/supersede`, { reason: 'Mine' })).status).toBe(404);
    expect((await limited.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' })).status).toBe(404);
    expect((await limited.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-04-02', payment_date: '2024-04-03', amount_per_unit: '0.5' })).status).toBe(404);
    const dist = (await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-04-02', payment_date: '2024-04-20', amount_per_unit: '0.5' })).body;
    expect(dist.payouts.length).toBe(2);
    expect((await limited.get(`/api/funds/distributions/${dist.id}`)).status).toBe(404);
    expect((await limited.post(`/api/funds/distributions/${dist.id}/pay`)).status).toBe(404);
    expect((await limited.post(`/api/funds/distributions/${dist.id}/cancel`)).status).toBe(404);
    expect((await query('select status from fund_distribution where id = $1', [dist.id])).rows[0].status).toBe('declared');
    expect((await query('select status from fund_nav where id = $1', [draft.id])).rows[0].status).toBe('draft');
    expect((await ops.post(`/api/funds/distributions/${dist.id}/cancel`)).body.status).toBe('cancelled');
    expect((await auditOf('fund_distribution', dist.id, 'declare')).map((r) => r.user_id)).toEqual([ops.user.id]);
    expect((await auditOf('fund_distribution', dist.id, 'cancel')).map((r) => r.user_id)).toEqual([ops.user.id]);
  });

  it('sees their own investor in lists and statements, and nobody else', async () => {
    expect((await limited.get(`/api/funds/${fund.id}/investors`)).body.rows.map((r) => r.id)).toEqual([mine.id]);
    expect((await admin.get(`/api/funds/${fund.id}/investors`)).body.rows.map((r) => r.id).sort()).toEqual([mine.id, other.id].sort());
    const txns = (await limited.get(`/api/funds/${fund.id}/unit-transactions`)).body.rows;
    expect(txns.length).toBe(1);
    expect(txns[0].investor_account_id).toBe(mine.id);
    expect((await limited.get(`/api/funds/${fund.id}/unit-transactions`, { investor_account_id: other.id })).body.rows).toEqual([]);
    expect((await limited.get(`/api/funds/${fund.id}/investors/${mine.id}/statement`)).status).toBe(200);
    expect((await limited.get(`/api/funds/${fund.id}/investors/${other.id}/statement`)).status).toBe(404);
    expect((await limited.get(`/api/funds/${fund.id}/investors/${outsider.id}/statement`)).status).toBe(404);
    expect((await limited.get(`/api/funds/investor-holdings/${mine.id}`)).body.rows[0]).toMatchObject({ fund_id: fund.id, units: '100000.0000' });
    expect((await limited.get(`/api/funds/investor-holdings/${other.id}`)).status).toBe(404);
  });

  it('cannot deal in units for another client: the account answers as one that does not exist', async () => {
    const unknown = await limited.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: 999999, date: '2024-04-05', amount: '1000' });
    for (const res of [
      await limited.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: other.id, date: '2024-04-05', amount: '1000' }),
      await limited.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: outsider.id, date: '2024-04-05', amount: '1000' }),
      await limited.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: other.id, date: '2024-04-05', units: '10' }),
      await limited.post(`/api/funds/${fund.id}/transfer`, { from_account_id: other.id, to_account_id: mine.id, date: '2024-04-05', units: '10' }),
      await limited.post(`/api/funds/${fund.id}/transfer`, { from_account_id: mine.id, to_account_id: other.id, date: '2024-04-05', units: '10' }),
    ]) {
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe(unknown.body.error.message);
    }
    expect((await limited.post(`/api/funds/unit-transactions/${pendingOther.id}/cancel`, { reason: 'Not mine' })).status).toBe(404);
    expect((await query('select status from fund_unit_txn where id = $1', [pendingOther.id])).rows[0].status).toBe('pending');
    expect(await unitsOf(other)).toBe('100000.000000');
    // Their own client is theirs to deal for.
    const own = await limited.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: mine.id, date: '2024-04-10', units: '5' });
    expect(own.status).toBe(201);
    expect((await limited.post(`/api/funds/unit-transactions/${own.body.id}/cancel`, { reason: 'Changed their mind' })).body.status).toBe('cancelled');
  });

  it('gets fund-wide reports refused by the reports themselves, and their own investor statement through the runner', async () => {
    const params = { fund_id: fund.id, from: '2024-04-01', to: '2024-06-30', as_of: '2024-06-30' };
    const direct = (code, extra, user) => getReport(code).run(db, { params: { ...params, ...extra }, user, accountIds: [], coverage: null });
    for (const code of ['fund-nav-history', 'fund-unit-holder-register', 'fund-investor-ledger', 'fund-commitment-status', 'fund-distribution-statement', 'fund-net-asset-statement']) {
      // Fund reports are `selfScoped`: the runner lets them through and the report itself refuses...
      await expect(runReport(db, code, params, limited.user), code).rejects.toMatchObject({ status: 404 });
      await expect(runReport(db, code, params, ops.user), code).resolves.toBeTruthy();
      // ...and the report checks for itself that the whole fund is inside the user's coverage.
      await expect(direct(code, {}, limited.user), code).rejects.toMatchObject({ status: 404 });
      await expect(direct(code, {}, strategyManager.user), code).resolves.toBeTruthy();
    }
    await expect(runReport(db, 'fund-investor-statement', { ...params, account_id: other.id }, limited.user)).rejects.toMatchObject({ status: 404 });
    await expect(runReport(db, 'fund-investor-statement', { ...params, account_id: mine.id }, limited.user)).resolves.toBeTruthy();
    await expect(direct('fund-investor-statement', { account_id: other.id }, limited.user)).rejects.toMatchObject({ status: 404 });
    await expect(direct('fund-investor-statement', { account_id: mine.id }, limited.user)).resolves.toBeTruthy();
  });

  it('a user whose rules cover the whole fund works on it as before', async () => {
    expect((await strategyManager.get('/api/funds/overview')).body.rows.map((r) => r.id)).toEqual([fund.id]);
    expect((await strategyManager.get(`/api/funds/${fund.id}/register`)).body.rows.length).toBe(2);
    expect((await strategyManager.get(`/api/funds/${fund.id}`)).status).toBe(200);
    expect((await strategyManager.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-16' })).status).toBe(201);
  });
});

describe('maker-checker on NAV', () => {
  it('whoever computed a draft cannot publish it, whatever roles they hold; a second publish finds it published', async () => {
    const draft = (await makerChecker.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-20' })).body.navs[0];
    expect((await makerChecker.post(`/api/funds/navs/${draft.id}/publish`)).status).toBe(403);
    // Someone else computes the same date again: the figures are now theirs, and they are the one who cannot publish.
    expect((await manager.post(`/api/funds/${fund.id}/nav/compute`, { date: '2024-04-20' })).body.navs[0].id).toBe(draft.id);
    expect((await manager.post(`/api/funds/navs/${draft.id}/publish`)).status).toBe(403);
    const results = await Promise.all([makerChecker.post(`/api/funds/navs/${draft.id}/publish`), checker.post(`/api/funds/navs/${draft.id}/publish`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await auditOf('fund_nav', draft.id, 'publish')).length).toBe(1);
    expect((await auditOf('fund_nav', draft.id, 'compute')).map((r) => r.user_id)).toEqual([makerChecker.user.id, manager.user.id]);
  });
});

describe('input handling', () => {
  it('a subscription takes only its own fields from the request', async () => {
    const res = await ops.post(`/api/funds/${fund.id}/subscribe`, {
      investor_account_id: mine.id, date: '2024-05-02', amount: '5000', narration: { $ne: null }, fund_id: 999999, status: 'allotted', units: '999999', nav_per_unit: '0.01', nav_date: '2024-04-01',
      drawdown_payment_id: 424242, cash_txn_id: 1, created_by: admin.user.id, id: 777777,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ fund_id: fund.id, status: 'pending', units: null, nav_per_unit: null, nav_date: null, drawdown_payment_id: null, narration: null, created_by: ops.user.id, amount: '5000.0000' });
    expect(res.body.id).not.toBe(777777);
    expect((await auditOf('fund_unit_txn', res.body.id, 'subscribe')).map((r) => r.user_id)).toEqual([ops.user.id]);
    expect((await ops.post(`/api/funds/unit-transactions/${res.body.id}/cancel`, { reason: 'Test entry', status: 'allotted' })).body.status).toBe('cancelled');
    expect((await auditOf('fund_unit_txn', res.body.id, 'cancel')).length).toBe(1);
  });

  it('figures that cannot be right are refused before they reach the database', async () => {
    const sub = (body) => ops.post(`/api/funds/${fund.id}/subscribe`, { investor_account_id: mine.id, date: '2024-05-02', ...body });
    expect((await sub({ amount: '9'.repeat(40) })).status).toBe(400);
    expect((await sub({ amount: ['1000'] })).status).toBe(400);
    expect((await sub({ amount: '1000', entry_load_pct: '150' })).status).toBe(400);
    expect((await sub({ amount: '1e5' })).status).toBe(400);
    expect((await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: mine.id, date: '2024-05-02', units: '10', exit_load_pct: '101' })).status).toBe(400);
    expect((await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-05-02', payment_date: '2024-05-03', amount_per_unit: '9'.repeat(30) })).status).toBe(400);
    expect((await checker.post(`/api/funds/navs/${nav.id}/supersede`, { reason: 'Typing', nav_per_unit: '9'.repeat(30) })).status).toBe(400);
    expect((await ops.get(`/api/funds/${fund.id}/unit-transactions?investor_account_id=abc&status=a&status=b&kind=1&kind=2`)).status).toBe(200);
    expect((await ops.get(`/api/funds/${fund.id}/unit-transactions?status=pending'%20or%20'1'='1`)).body.rows).toEqual([]);
    expect((await ops.get(`/api/funds/${fund.id}/nav?status=draft&status=published`)).status).toBe(200);
    expect((await ops.get('/api/funds/investor-holdings/abc')).body.rows).toEqual([]);
  });

  it('an exit load larger than the redemption is skipped at allotment instead of stopping it', async () => {
    const big = (await ops.post(`/api/funds/${fund.id}/redeem`, { investor_account_id: mine.id, date: '2024-04-01', units: '1', exit_load: '500' })).body;
    const res = await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-01' });
    expect(res.status).toBe(200);
    expect(res.body.skipped).toEqual([{ id: big.id, reason: 'The exit load is more than the value redeemed' }]);
    await ops.post(`/api/funds/unit-transactions/${big.id}/cancel`, { reason: 'Wrong load' });
  });
});

describe('second approver', () => {
  it('superseding a NAV and paying a distribution wait for a different checker; a stale request does nothing', async () => {
    const asked = await manager.post(`/api/funds/navs/${nav.id}/supersede`, { reason: 'Late price', nav_per_unit: '10.02' });
    expect(asked.status).toBe(202);
    const request = asked.body.action_request;
    expect(request).toMatchObject({ kind: 'nav_supersede', target_table: 'fund_nav', target_id: nav.id, status: 'pending', can_withdraw: true });
    expect((await checker.post(`/api/funds/navs/${nav.id}/supersede`, { reason: 'Me too' })).status).toBe(409);
    // The fund has an investor outside `limited`'s coverage: the request is not theirs to see or decide.
    expect((await limited.get('/api/action-requests')).body.rows).toEqual([]);
    expect((await limited.post(`/api/action-requests/${request.id}/approve`)).status).toBe(404);
    // A fund manager may ask, but approving is for a checker or an administrator.
    expect((await strategyManager.post(`/api/action-requests/${request.id}/approve`)).status).toBe(403);
    expect((await manager.post(`/api/action-requests/${request.id}/withdraw`)).body.status).toBe('withdrawn');
    expect((await query('select status from fund_nav where id = $1', [nav.id])).rows[0].status).toBe('published');

    const dist = (await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-04-02', payment_date: '2024-04-22', amount_per_unit: '0.25' })).body;
    const pay = await ops.post(`/api/funds/distributions/${dist.id}/pay`, { reason: 'Quarterly payout' });
    expect(pay.status).toBe(202);
    expect((await ops.post(`/api/funds/distributions/${dist.id}/cancel`)).body.status).toBe('cancelled');
    const res = await checker.post(`/api/action-requests/${pay.body.action_request.id}/approve`);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/^This can no longer be done: This distribution is cancelled\. The request was closed as out of date/);
    expect((await ops.get(`/api/action-requests/${pay.body.action_request.id}`)).body.status).toBe('stale');
    expect((await auditOf('fund_distribution', dist.id, 'pay')).length).toBe(0);
  });
});

describe('unit dealing', () => {
  it('two transfers sent together cannot both move the same units', async () => {
    const body = { from_account_id: mine.id, to_account_id: other.id, date: '2024-04-01', units: '80000' };
    const results = await Promise.all([ops.post(`/api/funds/${fund.id}/transfer`, body), admin.post(`/api/funds/${fund.id}/transfer`, body), ops.post(`/api/funds/${fund.id}/transfer`, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422, 422]);
    expect(await unitsOf(mine)).toBe('20000.000000');
    expect(await unitsOf(other)).toBe('180000.000000');
    const done = results.find((r) => r.status === 201).body;
    expect((await auditOf('fund_unit_txn', done.out.id, 'transfer')).length).toBe(1);
    expect((await auditOf('fund_unit_txn', done.in.id, 'transfer')).length).toBe(1);
  });

  it('allotment and payment of a distribution are recorded with the user', async () => {
    const res = await ops.post(`/api/funds/${fund.id}/allot-pending`, { date: '2024-04-20' });
    expect(res.body.allotted.map((t) => t.id)).toEqual([pendingOther.id]);
    expect((await auditOf('fund_unit_txn', pendingOther.id, 'allot')).map((r) => r.user_id)).toEqual([ops.user.id]);
    expect((await auditOf('fund_unit_txn', pendingOther.id, 'redeem')).map((r) => r.user_id)).toEqual([ops.user.id]);
    const dist = (await ops.post(`/api/funds/${fund.id}/distributions`, { record_date: '2024-04-20', payment_date: '2024-04-25', amount_per_unit: '0.5', notes: 'First payout', status: 'paid', total_net: '1', paid_by: admin.user.id })).body;
    expect(dist).toMatchObject({ status: 'declared', paid_by: null, total_net: null, notes: 'First payout' });
    // Two requests to pay sent together: one waits for approval, the other is told so. Two approvals sent together pay once.
    const twice = await Promise.all([ops.post(`/api/funds/distributions/${dist.id}/pay`, { reason: 'Payout day' }), admin.post(`/api/funds/distributions/${dist.id}/pay`, { reason: 'Payout day' })]);
    expect(twice.map((r) => r.status).sort()).toEqual([202, 409]);
    const request = twice.find((r) => r.status === 202).body.action_request;
    const other = await loginAs('checker');
    const decided = await Promise.all([checker.post(`/api/action-requests/${request.id}/approve`), other.post(`/api/action-requests/${request.id}/approve`)]);
    expect(decided.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await auditOf('fund_distribution', dist.id, 'pay')).length).toBe(1);
    expect((await query('select count(*)::int as n from fund_distribution_payout where fund_distribution_id = $1', [dist.id])).rows[0].n).toBe(2);
  });
});
