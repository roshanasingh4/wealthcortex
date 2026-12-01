import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  api, createUser, getApp, loginAs, makeAccount, makeBank, makeBenchmark, makeBroker, makeCustodian, makeFamilyGroup, makeOwner, makeStaff, makeStrategy, resetDb,
} from '../../../test/helpers.js';
import { insert, query } from '../../db.js';
import { rule } from '../../http.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { assertAccountActive, closeChecks, defaultBank, defaultCustody, getAccount } from './accounts.js';
import { ageingBucket, totalCommitment } from './drawdowns.js';

const db = { query };
const rows = async (sql, params) => (await query(sql, params)).rows;
const history = (accountId) => rows('select status, effective_date, reason, created_by from account_status_history where account_id = $1 order by id', [accountId]);
const auditActions = async (entity, id) => (await rows('select action from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).map((r) => r.action);

describe('client hierarchy and account approval', () => {
  let maker;
  let checker;
  let owner;
  beforeAll(async () => {
    await resetDb();
    maker = await loginAs('operations');
    checker = await loginAs('checker');
    owner = await makeOwner({ name: 'Meera Kulkarni' });
  });

  it('creates a family group, owner and account through maker-checker', async () => {
    const rm = await makeStaff({ role: 'relationship_manager', name: 'Vikram Shah' });
    const group = await maker.post('/api/family-groups', { code: 'FG-KUL', name: 'Kulkarni family', relationship_manager_id: rm.id, contact_preference: 'email' });
    expect(group.status).toBe(201);
    expect(group.body).toMatchObject({ approval_status: 'pending', share_reports_with_rm: true, share_reports_with_advisor: false, ext_refs: {} });
    expect((await maker.post(`/api/family-groups/${group.body.id}/approve`)).status).toBe(403);
    expect((await checker.post(`/api/family-groups/${group.body.id}/approve`)).body.approval_status).toBe('approved');
    expect((await maker.post('/api/family-groups', { code: 'FG-X', name: 'Bad', contact_preference: 'pigeon' })).status).toBe(400);

    const own = await maker.post('/api/owners', { family_group_id: group.body.id, code: 'OW-KUL1', name: 'Arjun Kulkarni', tax_id: 'ABCDE1234F', is_head_of_family: true });
    expect(own.body).toMatchObject({ kind: 'individual', approval_status: 'pending' });
    expect((await maker.post('/api/owners', { code: 'OW-KUL2', name: 'No group' })).body.error.details).toEqual([{ path: 'family_group_id', message: 'Required' }]);
    const rejected = await checker.post(`/api/owners/${own.body.id}/reject`, { reason: 'Tax ID does not match' });
    expect(rejected.body).toMatchObject({ approval_status: 'rejected', rejection_reason: 'Tax ID does not match' });

    const listed = await maker.get('/api/owners', { family_group_id: group.body.id });
    expect(listed.body.rows.map((r) => [r.code, r.family_group_id__label])).toEqual([['OW-KUL1', 'Kulkarni family']]);
    expect((await maker.get('/api/family-groups', { q: 'kulk' })).body.rows[0].relationship_manager_id__label).toBe('Vikram Shah');
  });

  it('always creates accounts as pending and activates them when approved with an inception date', async () => {
    const created = await maker.post('/api/accounts', { owner_id: owner.id, code: 'AC-001', name: 'Meera - Core Equity', inception_date: '2024-04-01', status: 'active', closed_date: '2020-01-01' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'pending', approval_status: 'pending', closed_date: null, service_type: 'discretionary', holding_mode: 'single',
      lot_method: 'fifo', kyc_status: 'pending', taxable: true, address: {}, mailing_address: {},
    });
    expect(await history(created.body.id)).toEqual([]);
    // The status cannot be edited either.
    expect((await maker.put(`/api/accounts/${created.body.id}`, { status: 'active' })).body.status).toBe('pending');

    const approved = await checker.post(`/api/accounts/${created.body.id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'active', approval_status: 'approved', approved_by: checker.user.id });
    expect(await history(created.body.id)).toEqual([{ status: 'active', effective_date: '2024-04-01', reason: 'Activated on approval', created_by: checker.user.id }]);
    const [approval] = await rows("select after from audit_log where entity = 'account' and entity_id = $1 and action = 'approve'", [created.body.id]);
    expect(approval.after.status).toBe('active');

    // Editing an active account sends it back for approval but leaves it active, with no second history row.
    const edited = await maker.put(`/api/accounts/${created.body.id}`, { risk_profile: 'balanced', address: { line1: '12 Lake Road', city: 'Pune' } });
    expect(edited.body).toMatchObject({ status: 'active', approval_status: 'pending', address: { line1: '12 Lake Road', city: 'Pune' } });
    expect((await checker.post(`/api/accounts/${created.body.id}/approve`)).body.status).toBe('active');
    expect(await history(created.body.id)).toHaveLength(1);
  });

  it('leaves an approved account pending when it has no inception date', async () => {
    const created = await maker.post('/api/accounts', { owner_id: owner.id, code: 'AC-002', name: 'Meera - Debt' });
    const approved = await checker.post(`/api/accounts/${created.body.id}/approve`);
    expect(approved.body).toMatchObject({ status: 'pending', approval_status: 'approved', inception_date: null });
    expect(await history(created.body.id)).toEqual([]);
  });

  it('will not activate a joint account without a joint holder', async () => {
    const created = await maker.post('/api/accounts', { owner_id: owner.id, code: 'AC-003', name: 'Meera and Arjun', holding_mode: 'joint', inception_date: '2024-06-01' });
    expect(created.status).toBe(201); // not checked at create
    const blocked = await checker.post(`/api/accounts/${created.body.id}/approve`);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error).toMatchObject({ code: 'business_rule', message: expect.stringMatching(/joint holder/) });
    expect(await getAccount(db, created.body.id)).toMatchObject({ status: 'pending', approval_status: 'pending' });

    const holder = await maker.post('/api/account-holders', { account_id: created.body.id, name: 'Arjun Kulkarni', relationship: 'spouse' });
    expect(holder.body.seq).toBe(2);
    expect((await checker.post(`/api/accounts/${created.body.id}/approve`)).body.status).toBe('active');
  });

  it('validates account fields that depend on each other', async () => {
    const base = { owner_id: owner.id, code: 'AC-004', name: 'Checks' };
    const share = await maker.post('/api/accounts', { ...base, distributor_share_pct: '120' });
    expect(share.body.error.details).toEqual([{ path: 'distributor_share_pct', message: 'Must be between 0 and 100' }]);
    const perf = await maker.post('/api/accounts', { ...base, inception_date: '2024-04-01', performance_start_date: '2024-03-01' });
    expect(perf.body.error.details[0].path).toBe('performance_start_date');
    expect((await maker.post('/api/accounts', { ...base, service_type: 'wrap' })).status).toBe(400);
    expect((await maker.post('/api/accounts', { ...base, code: 'AC-001' })).status).toBe(409);
    const viewer = await loginAs('viewer');
    expect((await viewer.post('/api/accounts', base)).status).toBe(403);
    const lookup = await viewer.get('/api/accounts', { lookup: 1, q: 'AC-001' });
    expect(lookup.body.map((r) => r.label)).toEqual(['AC-001 - Meera - Core Equity']);
    expect((await viewer.get('/api/accounts', { status: 'active' })).body.rows.map((r) => r.code)).toEqual(['AC-001', 'AC-003']);
  });

  it('describes the client resources for the frontend', async () => {
    const meta = (await maker.get('/api/meta/resources')).body;
    for (const n of ['family-groups', 'owners', 'accounts']) expect(meta.find((r) => r.name === n)).toMatchObject({ approval: true, group: 'Clients' });
    for (const n of ['account-holders', 'account-nominees', 'account-banks', 'account-custody', 'account-brokers', 'account-benchmarks',
      'client-lists', 'client-list-members', 'commitments', 'drawdowns', 'drawdown-payments', 'held-away-assets']) {
      expect(meta.find((r) => r.name === n)).toMatchObject({ approval: false });
    }
    const account = meta.find((r) => r.name === 'accounts');
    expect(account.fields.find((f) => f.name === 'status')).toMatchObject({ readOnly: true });
    expect(account.fields.find((f) => f.name === 'closed_date')).toMatchObject({ readOnly: true });
  });
});

describe('account children', () => {
  let admin;
  let account;
  let other;
  beforeAll(async () => {
    await resetDb();
    admin = await api();
    account = await makeAccount({ code: 'CH-1' });
    other = await makeAccount({ code: 'CH-2' });
  });

  it('keeps one default bank per account', async () => {
    const [bankA, bankB] = [await makeBank({ name: 'Harbour Bank' }), await makeBank({ name: 'Orchard Bank' })];
    expect(await defaultBank(db, account.id)).toBeNull();
    const first = (await admin.post('/api/account-banks', { account_id: account.id, bank_id: bankA.id, account_no: '000111', is_default: true })).body;
    const second = (await admin.post('/api/account-banks', { account_id: account.id, bank_id: bankB.id, account_no: '000222', kind: 'current', is_default: true })).body;
    const elsewhere = (await admin.post('/api/account-banks', { account_id: other.id, bank_id: bankA.id, account_no: '000333', is_default: true })).body;
    const flags = async () => Object.fromEntries((await rows('select id, is_default from account_bank')).map((r) => [r.id, r.is_default]));
    expect(await flags()).toEqual({ [first.id]: false, [second.id]: true, [elsewhere.id]: true });
    expect(await defaultBank(db, account.id)).toMatchObject({ id: second.id, account_no: '000222', bank_name: 'Orchard Bank', bank_code: bankB.code, is_default: true });

    // Editing another row to be the default moves the flag; an unrelated edit leaves it alone.
    await admin.put(`/api/account-banks/${first.id}`, { is_default: true });
    expect(await flags()).toEqual({ [first.id]: true, [second.id]: false, [elsewhere.id]: true });
    await admin.put(`/api/account-banks/${second.id}`, { account_no: '000222-A' });
    expect(await flags()).toEqual({ [first.id]: true, [second.id]: false, [elsewhere.id]: true });

    const list = await admin.get('/api/account-banks', { account_id: account.id, sort: 'id' });
    expect(list.body.rows.map((r) => [r.account_no, r.bank_id__label])).toEqual([['\u2022\u20220111', 'Harbour Bank'], ['\u2022\u2022\u2022\u202222-A', 'Orchard Bank']]); // masked in lists

    // With nothing flagged, a single bank is still the obvious default; two are ambiguous.
    await admin.put(`/api/account-banks/${first.id}`, { is_default: false });
    expect(await defaultBank(db, account.id)).toBeNull();
    await admin.delete(`/api/account-banks/${second.id}`);
    expect(await defaultBank(db, account.id)).toMatchObject({ id: first.id, is_default: false });
  });

  it('keeps one default custody account per account', async () => {
    const [cusA, cusB] = [await makeCustodian({ name: 'Northgate Custody' }), await makeCustodian({ name: 'Riverbank Custody' })];
    expect(await defaultCustody(db, account.id)).toBeNull();
    const first = (await admin.post('/api/account-custody', { account_id: account.id, custodian_id: cusA.id, client_id: 'DP0001', is_default: true })).body;
    const second = (await admin.post('/api/account-custody', { account_id: account.id, custodian_id: cusB.id, client_id: 'DP0002', is_default: true })).body;
    expect(await rows('select id, is_default from account_custody order by id')).toEqual([{ id: first.id, is_default: false }, { id: second.id, is_default: true }]);
    expect(await defaultCustody(db, account.id)).toMatchObject({ id: second.id, client_id: 'DP0002', custodian_name: 'Riverbank Custody' });
    expect((await admin.post('/api/account-custody', { account_id: account.id, custodian_id: cusA.id })).body.error.details).toEqual([{ path: 'client_id', message: 'Required' }]);
  });

  it('caps nominee shares at 100% per account', async () => {
    const n1 = await admin.post('/api/account-nominees', { account_id: account.id, name: 'Asha Rao', relationship: 'daughter', share_pct: '60' });
    expect(n1.status).toBe(201);
    const over = await admin.post('/api/account-nominees', { account_id: account.id, name: 'Dev Rao', share_pct: '40.000001' });
    expect(over.status).toBe(422);
    expect(over.body.error.message).toMatch(/more than 100%.*60%/);
    // The default share of 100 does not fit next to an existing nominee.
    expect((await admin.post('/api/account-nominees', { account_id: account.id, name: 'Dev Rao' })).status).toBe(422);
    const n2 = await admin.post('/api/account-nominees', { account_id: account.id, name: 'Dev Rao', share_pct: '40' });
    expect(n2.status).toBe(201);
    // Raising one is blocked, rebalancing within 100 is fine, and other accounts are separate.
    expect((await admin.put(`/api/account-nominees/${n2.body.id}`, { share_pct: '45' })).status).toBe(422);
    expect((await admin.put(`/api/account-nominees/${n1.body.id}`, { share_pct: '55' })).status).toBe(200);
    expect((await admin.put(`/api/account-nominees/${n2.body.id}`, { share_pct: '45' })).status).toBe(200);
    expect((await admin.put(`/api/account-nominees/${n2.body.id}`, { guardian_name: 'Asha Rao' })).status).toBe(200);
    expect((await admin.post('/api/account-nominees', { account_id: other.id, name: 'Sole nominee' })).body.share_pct).toBe('100.000000');
    for (const share_pct of ['0', '-5', '101']) {
      expect((await admin.post('/api/account-nominees', { account_id: other.id, name: 'Bad', share_pct })).body.error.details[0].path).toBe('share_pct');
    }
    expect((await admin.get('/api/account-nominees', { account_id: account.id })).body.total).toBe(2);
  });

  it('stores brokers, benchmarks and held-away assets', async () => {
    const broker = await makeBroker({ name: 'Northwind Broking' });
    const benchmark = await makeBenchmark({ name: 'Broad Market 500' });
    expect((await admin.post('/api/account-brokers', { account_id: account.id, broker_id: broker.id, client_code: 'NW-77' })).status).toBe(201);
    const bm = await admin.post('/api/account-benchmarks', { account_id: account.id, benchmark_id: benchmark.id });
    expect(bm.body.valid_from).toBe('1900-01-01');
    expect((await admin.get('/api/account-benchmarks', { account_id: account.id })).body.rows[0].benchmark_id__label).toBe('Broad Market 500');
    const asset = await admin.post('/api/held-away-assets', { owner_id: account.owner_id, description: 'Flat in Indiranagar', institution: 'Self', value: '12500000', as_of: '2025-03-31' });
    expect(asset.body.value).toBe('12500000.0000');
    expect((await admin.get('/api/held-away-assets', { owner_id: account.owner_id })).body.total).toBe(1);
  });
});

describe('account lifecycle', () => {
  let ops;
  let checker;
  let owner;
  const newAccount = async (extra = {}) => (await ops.post('/api/accounts', { owner_id: owner.id, code: `LC-${Math.random().toString(36).slice(2, 8)}`, name: 'Lifecycle', ...extra })).body;
  afterEach(() => {
    closeChecks.length = 0;
  });
  beforeAll(async () => {
    await resetDb();
    ops = await loginAs('operations');
    checker = await loginAs('checker');
    owner = await makeOwner();
  });

  it('walks an account through every allowed transition and records the history', async () => {
    const acc = await newAccount({ inception_date: '2024-04-01' });
    await checker.post(`/api/accounts/${acc.id}/approve`);
    const url = (action) => `/api/accounts/${acc.id}/${action}`;

    const suspended = await ops.post(url('suspend'), { effective_date: '2024-08-15', reason: 'KYC expired' });
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ id: acc.id, status: 'suspended', closed_date: null });
    const resumed = await ops.post(url('activate'), { effective_date: '2024-09-01', reason: 'KYC renewed' });
    expect(resumed.body.status).toBe('active');
    const closed = await ops.post(url('close'), { effective_date: '2025-01-31', reason: 'Client request' });
    expect(closed.body).toMatchObject({ status: 'closed', closed_date: '2025-01-31' });
    const reopened = await ops.post(url('reopen'), { effective_date: '2025-02-10' });
    expect(reopened.body).toMatchObject({ status: 'active', closed_date: null, inception_date: '2024-04-01', approval_status: 'approved' });

    expect(await history(acc.id)).toEqual([
      { status: 'active', effective_date: '2024-04-01', reason: 'Activated on approval', created_by: checker.user.id },
      { status: 'suspended', effective_date: '2024-08-15', reason: 'KYC expired', created_by: ops.user.id },
      { status: 'active', effective_date: '2024-09-01', reason: 'KYC renewed', created_by: ops.user.id },
      { status: 'closed', effective_date: '2025-01-31', reason: 'Client request', created_by: ops.user.id },
      { status: 'active', effective_date: '2025-02-10', reason: null, created_by: ops.user.id },
    ]);
    expect(await auditActions('account', acc.id)).toEqual(['create', 'approve', 'suspend', 'activate', 'close', 'reopen']);
    const [closeLog] = await rows("select before, after, user_id from audit_log where entity = 'account' and entity_id = $1 and action = 'close'", [acc.id]);
    expect([closeLog.before.status, closeLog.after.status, closeLog.after.closed_date, closeLog.user_id]).toEqual(['active', 'closed', '2025-01-31', ops.user.id]);

    // A suspended account can be closed directly.
    await ops.post(url('suspend'), { effective_date: '2025-03-01' });
    expect((await ops.post(url('close'), { effective_date: '2025-03-05' })).body.status).toBe('closed');
  });

  it('rejects transitions that are not allowed', async () => {
    const acc = await newAccount({ inception_date: '2024-04-01' });
    const post = (action, body = { effective_date: '2024-10-01' }) => ops.post(`/api/accounts/${acc.id}/${action}`, body);
    const expectRule = async (res) => {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('business_rule');
    };
    // pending
    for (const action of ['suspend', 'close', 'reopen']) await expectRule(await post(action));
    await checker.post(`/api/accounts/${acc.id}/approve`); // now active
    for (const action of ['activate', 'reopen']) await expectRule(await post(action));
    await expectRule(await post('suspend', { effective_date: '2024-03-31' })); // before inception
    await post('suspend');
    for (const action of ['suspend', 'reopen']) await expectRule(await post(action));
    await post('close');
    for (const action of ['activate', 'suspend', 'close']) await expectRule(await post(action));
    expect((await history(acc.id)).map((h) => h.status)).toEqual(['active', 'suspended', 'closed']);

    const noDate = await post('reopen', { reason: 'Forgot the date' });
    expect(noDate.status).toBe(400);
    expect(noDate.body.error.details[0].path).toBe('effective_date');
    expect((await post('reopen', { effective_date: '10/01/2025' })).status).toBe(400);
    expect((await ops.post('/api/accounts/999999/suspend', { effective_date: '2024-10-01' })).status).toBe(404);
    for (const role of ['viewer', 'checker', 'relationship_manager']) {
      const user = await loginAs(role);
      expect((await user.post(`/api/accounts/${acc.id}/reopen`, { effective_date: '2025-01-01' })).status).toBe(403);
    }
    expect((await getAccount(db, acc.id)).status).toBe('closed');
  });

  it('activates a pending account by hand once it is approved', async () => {
    const acc = await newAccount();
    const early = await ops.post(`/api/accounts/${acc.id}/activate`, { effective_date: '2024-05-01' });
    expect(early.status).toBe(422);
    expect(early.body.error.message).toMatch(/approved/);
    await checker.post(`/api/accounts/${acc.id}/approve`); // no inception date, so still pending
    const activated = await ops.post(`/api/accounts/${acc.id}/activate`, { effective_date: '2024-05-01', reason: 'Funds received' });
    expect(activated.body).toMatchObject({ status: 'active', inception_date: '2024-05-01', approval_status: 'approved' });
    expect(await history(acc.id)).toEqual([{ status: 'active', effective_date: '2024-05-01', reason: 'Funds received', created_by: ops.user.id }]);

    const joint = await newAccount({ holding_mode: 'joint' });
    await checker.post(`/api/accounts/${joint.id}/approve`);
    const blocked = await ops.post(`/api/accounts/${joint.id}/activate`, { effective_date: '2024-05-01' });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.message).toMatch(/joint holder/);
    await ops.post('/api/account-holders', { account_id: joint.id, name: 'Second Holder' });
    expect((await ops.post(`/api/accounts/${joint.id}/activate`, { effective_date: '2024-05-01' })).body.status).toBe('active');
  });

  it('runs the close checks other modules register', async () => {
    const acc = await makeAccount({ code: 'LC-HOLD' });
    const seen = [];
    closeChecks.push(async (tx, account) => {
      seen.push([typeof tx.query, account.id, account.status]);
    });
    closeChecks.push(async (tx, account) => {
      if (account.code === 'LC-HOLD') throw rule('This account still has holdings');
    });
    const blocked = await ops.post(`/api/accounts/${acc.id}/close`, { effective_date: '2025-03-31' });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.message).toBe('This account still has holdings');
    expect(seen).toEqual([['function', acc.id, 'active']]);
    expect(await getAccount(db, acc.id)).toMatchObject({ status: 'active', closed_date: null });
    expect(await history(acc.id)).toEqual([]);
    // Checks only run on close.
    expect((await ops.post(`/api/accounts/${acc.id}/suspend`, { effective_date: '2025-03-31' })).status).toBe(200);
    expect(seen).toHaveLength(1);

    closeChecks.pop();
    expect((await ops.post(`/api/accounts/${acc.id}/close`, { effective_date: '2025-03-31' })).body.status).toBe('closed');
    expect(seen).toHaveLength(2);
  });

  it('exposes account lookups for other modules', async () => {
    const active = await makeAccount({ inception_date: '2024-04-01' });
    const pending = await makeAccount({ status: 'pending', inception_date: null });
    const suspended = await makeAccount({ status: 'suspended' });
    const closed = await makeAccount({ status: 'closed', closed_date: '2025-01-31' });

    expect(await getAccount(db, active.id)).toMatchObject({ id: active.id, code: active.code });
    await expect(getAccount(db, 999999)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(getAccount(db, 'abc')).rejects.toMatchObject({ status: 404 });

    expect(await assertAccountActive(db, active.id, '2024-04-01')).toMatchObject({ id: active.id, status: 'active' });
    expect((await assertAccountActive(db, active.id)).id).toBe(active.id);
    await expect(assertAccountActive(db, active.id, '2024-03-31')).rejects.toMatchObject({ status: 422, code: 'business_rule', message: expect.stringMatching(/2024-04-01/) });
    for (const acc of [pending, suspended, closed]) {
      await expect(assertAccountActive(db, acc.id, '2024-06-01')).rejects.toMatchObject({ status: 422, code: 'business_rule', message: expect.stringContaining(acc.status) });
    }
    await expect(assertAccountActive(db, 999999, '2024-06-01')).rejects.toMatchObject({ status: 404 });
  });
});

describe('account detail, tree, search and coverage', () => {
  let admin;
  let s = {};
  beforeAll(async () => {
    await resetDb();
    admin = await api();
    const strategy = await makeStrategy({ name: 'Core Equity' });
    const distributor = await insert(db, 'distributor', { code: 'DIST1', name: 'Lakeside Distribution' });
    const sharma = await makeFamilyGroup({ code: 'FG-SHARMA', name: 'Sharma family' });
    const iyer = await makeFamilyGroup({ code: 'FG-IYER', name: 'Iyer family' });
    const empty = await makeFamilyGroup({ code: 'FG-EMPTY', name: 'Zed family (no owners)' });
    const anil = await makeOwner({ family_group_id: sharma.id, code: 'OW-ANIL', name: 'Anil Sharma' });
    const bina = await makeOwner({ family_group_id: sharma.id, code: 'OW-BINA', name: 'Bina Sharma' });
    const chitra = await makeOwner({ family_group_id: iyer.id, code: 'OW-CHITRA', name: 'Chitra Iyer' });
    const idle = await makeOwner({ family_group_id: iyer.id, code: 'OW-IDLE', name: 'Dinesh Iyer' });
    const a1 = await makeAccount({ owner_id: anil.id, code: 'SH-001', name: 'Anil - Core', strategy_id: strategy.id, distributor_id: distributor.id });
    const a2 = await makeAccount({ owner_id: anil.id, code: 'SH-002', name: 'Anil - Debt', status: 'suspended' });
    const b1 = await makeAccount({ owner_id: bina.id, code: 'SH-003', name: 'Bina - Core', strategy_id: strategy.id });
    const c1 = await makeAccount({ owner_id: chitra.id, code: 'IY-001', name: 'Chitra - Growth', status: 'closed' });
    s = { strategy, distributor, sharma, iyer, empty, anil, bina, chitra, idle, a1, a2, b1, c1 };
  });

  it('returns the full account with names and child rows', async () => {
    const { a1 } = s;
    const [bank, custodian, broker, benchmark] = [await makeBank({ name: 'Harbour Bank' }), await makeCustodian({ name: 'Northgate Custody' }),
      await makeBroker({ name: 'Northwind Broking' }), await makeBenchmark({ name: 'Broad Market 500' })];
    await insert(db, 'account_holder', { account_id: a1.id, seq: 3, name: 'Third Holder' });
    await insert(db, 'account_holder', { account_id: a1.id, seq: 2, name: 'Second Holder' });
    await insert(db, 'account_nominee', { account_id: a1.id, name: 'Nominee One', share_pct: '100' });
    await insert(db, 'account_bank', { account_id: a1.id, bank_id: bank.id, account_no: '111' });
    await insert(db, 'account_bank', { account_id: a1.id, bank_id: bank.id, account_no: '222', is_default: true });
    await insert(db, 'account_custody', { account_id: a1.id, custodian_id: custodian.id, client_id: 'DP-9', is_default: true });
    await insert(db, 'account_broker', { account_id: a1.id, broker_id: broker.id, client_code: 'NW-1' });
    await insert(db, 'account_benchmark', { account_id: a1.id, benchmark_id: benchmark.id });
    await admin.post(`/api/accounts/${a1.id}/suspend`, { effective_date: '2025-01-10', reason: 'Review' });
    await admin.post(`/api/accounts/${a1.id}/activate`, { effective_date: '2025-01-20' });

    const res = await admin.get(`/api/accounts/${a1.id}/full`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: a1.id, code: 'SH-001', status: 'active', owner_code: 'OW-ANIL', owner_name: 'Anil Sharma',
      family_group_id: s.sharma.id, family_group_code: 'FG-SHARMA', family_group_name: 'Sharma family',
      strategy_name: 'Core Equity', distributor_name: 'Lakeside Distribution', pool_name: null,
    });
    expect(res.body.holders.map((h) => h.name)).toEqual(['Second Holder', 'Third Holder']);
    expect(res.body.nominees).toEqual([expect.objectContaining({ name: 'Nominee One', share_pct: '100.000000' })]);
    expect(res.body.banks.map((b) => [b.account_no, b.is_default, b.bank_name])).toEqual([['222', true, 'Harbour Bank'], ['111', false, 'Harbour Bank']]);
    expect(res.body.custody).toEqual([expect.objectContaining({ client_id: 'DP-9', custodian_name: 'Northgate Custody', custodian_code: custodian.code })]);
    expect(res.body.brokers).toEqual([expect.objectContaining({ client_code: 'NW-1', broker_name: 'Northwind Broking' })]);
    expect(res.body.benchmarks).toEqual([expect.objectContaining({ benchmark_name: 'Broad Market 500', asset_class_name: null, valid_from: '1900-01-01' })]);
    expect(res.body.status_history.map((h) => [h.status, h.effective_date, h.reason])).toEqual([['suspended', '2025-01-10', 'Review'], ['active', '2025-01-20', null]]);

    const bare = await admin.get(`/api/accounts/${s.a2.id}/full`);
    expect(bare.body).toMatchObject({ strategy_name: null, distributor_name: null, holders: [], nominees: [], banks: [], custody: [], brokers: [], benchmarks: [], status_history: [] });
    expect((await admin.get('/api/accounts/999999/full')).status).toBe(404);
  });

  it('nests family groups, owners and accounts', async () => {
    const res = await admin.get('/api/clients/tree');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      account_count: 4,
      truncated: false,
      groups: [
        { id: s.iyer.id, code: 'FG-IYER', name: 'Iyer family', owners: [
          { id: s.chitra.id, code: 'OW-CHITRA', name: 'Chitra Iyer', accounts: [{ id: s.c1.id, code: 'IY-001', name: 'Chitra - Growth', status: 'closed' }] },
          { id: s.idle.id, code: 'OW-IDLE', name: 'Dinesh Iyer', accounts: [] },
        ] },
        { id: s.sharma.id, code: 'FG-SHARMA', name: 'Sharma family', owners: [
          { id: s.anil.id, code: 'OW-ANIL', name: 'Anil Sharma', accounts: [
            { id: s.a1.id, code: 'SH-001', name: 'Anil - Core', status: 'active' }, { id: s.a2.id, code: 'SH-002', name: 'Anil - Debt', status: 'suspended' }] },
          { id: s.bina.id, code: 'OW-BINA', name: 'Bina Sharma', accounts: [{ id: s.b1.id, code: 'SH-003', name: 'Bina - Core', status: 'active' }] },
        ] },
        { id: s.empty.id, code: 'FG-EMPTY', name: 'Zed family (no owners)', owners: [] },
      ],
    });
  });

  it('searches the tree at every level', async () => {
    const shape = (res) => res.body.groups.map((g) => [g.code, g.owners.map((o) => [o.code, o.accounts.map((a) => a.code)])]);
    // A group match brings everything under it.
    expect(shape(await admin.get('/api/clients/tree', { q: 'sharma fam' }))).toEqual([['FG-SHARMA', [['OW-ANIL', ['SH-001', 'SH-002']], ['OW-BINA', ['SH-003']]]]]);
    // An owner match brings that owner's accounts.
    expect(shape(await admin.get('/api/clients/tree', { q: 'bina sh' }))).toEqual([['FG-SHARMA', [['OW-BINA', ['SH-003']]]]]);
    // An account match brings just that account and its parents.
    expect(shape(await admin.get('/api/clients/tree', { q: 'sh-002' }))).toEqual([['FG-SHARMA', [['OW-ANIL', ['SH-002']]]]]);
    expect(shape(await admin.get('/api/clients/tree', { q: 'core' }))).toEqual([['FG-SHARMA', [['OW-ANIL', ['SH-001']], ['OW-BINA', ['SH-003']]]]]);
    expect((await admin.get('/api/clients/tree', { q: 'nobody' })).body).toEqual({ groups: [], account_count: 0, truncated: false });
  });

  it('searches accounts, owners and family groups in one flat list', async () => {
    const res = await admin.get('/api/clients/search', { q: 'sharma' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { kind: 'family_group', id: s.sharma.id, code: 'FG-SHARMA', name: 'Sharma family', status: null },
      { kind: 'owner', id: s.anil.id, code: 'OW-ANIL', name: 'Anil Sharma', status: null },
      { kind: 'owner', id: s.bina.id, code: 'OW-BINA', name: 'Bina Sharma', status: null },
    ]);
    expect((await admin.get('/api/clients/search', { q: 'core' })).body).toEqual([
      { kind: 'account', id: s.a1.id, code: 'SH-001', name: 'Anil - Core', status: 'active' },
      { kind: 'account', id: s.b1.id, code: 'SH-003', name: 'Bina - Core', status: 'active' },
    ]);
    // An account carries its lifecycle status, so pickers can mark or leave out the ones that cannot transact.
    await query("update account set status = 'suspended' where id = $1", [s.b1.id]);
    expect((await admin.get('/api/clients/search', { q: 'core' })).body.map((r) => [r.code, r.status])).toEqual([['SH-001', 'active'], ['SH-003', 'suspended']]);
    await query("update account set status = 'active' where id = $1", [s.b1.id]);
    // An exact code comes first, then things that start with the text.
    expect((await admin.get('/api/clients/search', { q: 'iy-001' })).body).toEqual([{ kind: 'account', id: s.c1.id, code: 'IY-001', name: 'Chitra - Growth', status: 'closed' }]); // closed in the fixture
    expect((await admin.get('/api/clients/search', { q: 'chitra' })).body.map((r) => r.kind)).toEqual(['owner', 'account']);
    expect((await admin.get('/api/clients/search', { q: 'zzz' })).body).toEqual([]);
    expect((await admin.get('/api/clients/search')).body).toHaveLength(11); // 3 groups + 4 owners + 4 accounts
  });

  it('resolves coverage through client lists and family groups', async () => {
    const rm = await loginAs('relationship_manager');
    const list = await rm.post('/api/client-lists', { name: 'Review in April', description: 'Quarterly review', owner_user_id: 12345 });
    expect(list.status).toBe(201);
    expect(list.body).toMatchObject({ owner_user_id: rm.user.id, shared: true });
    for (const id of [s.b1.id, s.c1.id, s.a2.id]) {
      expect((await rm.post('/api/client-list-members', { client_list_id: list.body.id, account_id: id })).status).toBe(201);
    }
    expect((await rm.post('/api/client-list-members', { client_list_id: list.body.id, account_id: s.b1.id })).status).toBe(409);
    const members = await admin.get('/api/client-list-members', { client_list_id: list.body.id, sort: 'id' });
    expect(members.body.rows.map((r) => r.account_id__label)).toEqual(['SH-003 - Bina - Core', 'IY-001 - Chitra - Growth', 'SH-002 - Anil - Debt']);
    expect((await (await loginAs('viewer')).post('/api/client-lists', { name: 'Nope' })).status).toBe(403);

    const user = admin.user;
    const sorted = (...ids) => ids.sort((x, y) => x - y);
    expect(await resolveAccounts(db, user, 'list', list.body.id)).toEqual(sorted(s.a2.id, s.b1.id, s.c1.id));
    expect(await resolveAccounts(db, user, 'family_group', s.sharma.id)).toEqual(sorted(s.a1.id, s.a2.id, s.b1.id));
    expect(await resolveAccounts(db, user, 'family_group', s.iyer.id)).toEqual([s.c1.id]);
    expect(await resolveAccounts(db, user, 'family_group', s.empty.id)).toEqual([]);
    expect(await resolveAccounts(db, user, 'owner', s.anil.id)).toEqual(sorted(s.a1.id, s.a2.id));
    expect(await resolveAccounts(db, user, 'strategy', s.strategy.id)).toEqual(sorted(s.a1.id, s.b1.id));
    expect(await resolveAccounts(db, user, 'firm')).toEqual(sorted(s.a1.id, s.a2.id, s.b1.id, s.c1.id));
    await expect(resolveAccounts(db, user, 'list')).rejects.toMatchObject({ status: 400 });

    // A user limited to the Sharma family sees only the overlap.
    const scoped = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'family_group', scope_id: s.sharma.id });
    expect(await resolveAccounts(db, scoped.user, 'list', list.body.id)).toEqual(sorted(s.a2.id, s.b1.id));
    expect(await resolveAccounts(db, scoped.user, 'family_group', s.iyer.id)).toEqual([]);
    expect(await resolveAccounts(db, scoped.user, 'firm')).toEqual(sorted(s.a1.id, s.a2.id, s.b1.id));

    // Removing a member, or deleting the list, changes what the list covers.
    await admin.delete(`/api/client-list-members/${members.body.rows[0].id}`);
    expect(await resolveAccounts(db, user, 'list', list.body.id)).toEqual(sorted(s.a2.id, s.c1.id));

    // The tree and the search respect the same restriction.
    const tree = await scoped.get('/api/clients/tree');
    expect(tree.body.groups.map((g) => g.code)).toEqual(['FG-SHARMA']);
    expect(tree.body.account_count).toBe(3);
    expect((await scoped.get('/api/clients/search', { q: 'iyer' })).body).toEqual([]);
    expect((await scoped.get('/api/clients/search')).body.map((r) => r.code)).toEqual(['FG-SHARMA', 'OW-ANIL', 'OW-BINA', 'SH-001', 'SH-002', 'SH-003']);

    await admin.delete(`/api/client-lists/${list.body.id}`);
    expect(await resolveAccounts(db, user, 'list', list.body.id)).toEqual([]);
  });

  it('caps the tree at 200 accounts and the search at 30 rows', async () => {
    await query(
      `insert into account (owner_id, code, name, status) select $1, 'BULK-' || lpad(n::text, 3, '0'), 'Bulk account ' || n, 'active' from generate_series(1, 205) n`,
      [s.idle.id],
    );
    const tree = await admin.get('/api/clients/tree', { q: 'bulk' });
    expect(tree.body).toMatchObject({ account_count: 200, truncated: true });
    expect(tree.body.groups).toHaveLength(1);
    expect(tree.body.groups[0].owners[0].accounts).toHaveLength(200);
    expect(tree.body.groups[0].owners[0].accounts[199].code).toBe('BULK-200');
    expect((await admin.get('/api/clients/search', { q: 'bulk' })).body).toHaveLength(30);
  });
});

describe('commitments and drawdowns', () => {
  let ops;
  let strategy;
  let a1;
  let a2;
  let a3;
  let closed;
  let outside;
  let drawdown;
  const commit = (account_id, amount, date) => ops.post('/api/commitments', { account_id, amount, date });
  beforeAll(async () => {
    await resetDb();
    ops = await loginAs('operations');
    strategy = await makeStrategy({ name: 'Growth Fund I', kind: 'aif' });
    a1 = await makeAccount({ code: 'DD-1', name: 'Investor one', strategy_id: strategy.id });
    a2 = await makeAccount({ code: 'DD-2', name: 'Investor two', strategy_id: strategy.id });
    a3 = await makeAccount({ code: 'DD-3', name: 'Investor three', strategy_id: strategy.id });
    closed = await makeAccount({ code: 'DD-4', name: 'Left the fund', strategy_id: strategy.id, status: 'closed' });
    outside = await makeAccount({ code: 'DD-5', name: 'Another strategy' });
  });

  it('records commitments', async () => {
    expect((await commit(a1.id, '1000000', '2025-01-10')).status).toBe(201);
    await commit(a1.id, '500000', '2025-02-01');
    await commit(a1.id, '250000', '2025-03-15'); // after the drawdown below
    await commit(a2.id, '333333.33', '2025-01-10');
    await commit(closed.id, '900000', '2025-01-10');
    await commit(outside.id, '700000', '2025-01-10');
    expect((await commit(a3.id, '0', '2025-01-10')).body.error.details).toEqual([{ path: 'amount', message: 'Must be greater than zero' }]);
    expect((await ops.get('/api/commitments', { account_id: a1.id })).body.rows.map((r) => r.amount)).toEqual(['1000000.0000', '500000.0000', '250000.0000']);
    expect(await totalCommitment(db, a1.id)).toBe('1750000.0000');
    expect(await totalCommitment(db, a1.id, '2025-03-01')).toBe('1500000.0000');
    expect(await totalCommitment(db, a3.id)).toBe('0.0000');
  });

  it('validates a drawdown notice', async () => {
    const base = { scope_kind: 'strategy', scope_id: strategy.id, date: '2025-03-01', notice_date: '2025-02-14', pct: '12.5' };
    expect((await ops.post('/api/drawdowns', { ...base, pct: '0' })).body.error.details[0].path).toBe('pct');
    expect((await ops.post('/api/drawdowns', { ...base, pct: '100.01' })).body.error.details[0].path).toBe('pct');
    expect((await ops.post('/api/drawdowns', { ...base, notice_date: '2025-03-02' })).body.error.details[0].path).toBe('notice_date');
    expect((await ops.post('/api/drawdowns', { ...base, scope_id: 999999 })).body.error.details[0].path).toBe('scope_id');
    expect((await ops.post('/api/drawdowns', { ...base, scope_kind: 'firm' })).status).toBe(400);
    const res = await ops.post('/api/drawdowns', base);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ purpose: 'investment', pct: '12.500000' });
    drawdown = res.body;
    // Reads say what the drawdown covers in words: a strategy by name, an account by code and name.
    expect((await ops.get(`/api/drawdowns/${drawdown.id}`)).body.scope_label).toBe(strategy.name);
    const forAccount = await ops.post('/api/drawdowns', { ...base, scope_kind: 'account', scope_id: a1.id, date: '2025-03-02' });
    const listed = (await ops.get('/api/drawdowns', { sort: 'date' })).body.rows;
    expect(listed.map((r) => [r.id, r.scope_label])).toEqual([[drawdown.id, strategy.name], [forAccount.body.id, `${a1.code} - ${a1.name}`]]);
    expect((await ops.delete(`/api/drawdowns/${forAccount.body.id}`)).status).toBe(204);
  });

  it('generates the amount due from each covered account once', async () => {
    const res = await ops.post(`/api/drawdowns/${drawdown.id}/generate`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ created: 2, skipped_existing: 0, skipped_no_commitment: 1 });
    // 1,500,000 x 12.5% = 187,500 and 333,333.33 x 12.5% = 41,666.66625 -> 41,666.6663
    expect(res.body.payments.map((p) => [p.account_id, p.amount_due, p.amount_paid, p.paid_date])).toEqual([
      [a1.id, '187500.0000', '0.0000', null], [a2.id, '41666.6663', '0.0000', null],
    ]);

    await commit(a3.id, '200000', '2025-02-20');
    const again = await ops.post(`/api/drawdowns/${drawdown.id}/generate`);
    expect(again.body).toMatchObject({ created: 1, skipped_existing: 2, skipped_no_commitment: 0 });
    expect(again.body.payments.map((p) => [p.account_id, p.amount_due])).toEqual([[a3.id, '25000.0000']]);
    expect((await ops.post(`/api/drawdowns/${drawdown.id}/generate`)).body).toMatchObject({ created: 0, skipped_existing: 3, payments: [] });
    expect((await rows('select account_id from drawdown_payment order by account_id')).map((r) => r.account_id)).toEqual([a1.id, a2.id, a3.id]);
    expect(await auditActions('drawdown', drawdown.id)).toEqual(['create', 'generate', 'generate']);

    // A drawdown on a single account.
    const single = (await ops.post('/api/drawdowns', { scope_kind: 'account', scope_id: outside.id, date: '2025-03-10', pct: '50', purpose: 'fees' })).body;
    const one = await ops.post(`/api/drawdowns/${single.id}/generate`);
    expect(one.body.payments.map((p) => [p.account_id, p.amount_due])).toEqual([[outside.id, '350000.0000']]);

    expect((await ops.post('/api/drawdowns/999999/generate')).status).toBe(404);
    expect((await (await loginAs('viewer')).post(`/api/drawdowns/${drawdown.id}/generate`)).status).toBe(403);
    // Once amounts exist the terms are fixed, but dates and purpose can still be corrected.
    expect((await ops.put(`/api/drawdowns/${drawdown.id}`, { pct: '15' })).status).toBe(422);
    expect((await ops.put(`/api/drawdowns/${drawdown.id}`, { notice_date: '2025-02-15', pct: '12.5' })).status).toBe(200);
  });

  it('accumulates receipts up to the amount due', async () => {
    const [payment] = await rows('select id from drawdown_payment where drawdown_id = $1 and account_id = $2', [drawdown.id, a1.id]);
    const url = `/api/drawdown-payments/${payment.id}/receive`;
    const first = await ops.post(url, { amount: '100000', paid_date: '2025-03-05' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ amount_due: '187500.0000', amount_paid: '100000.0000', paid_date: '2025-03-05' });
    const tooMuch = await ops.post(url, { amount: '87500.01', paid_date: '2025-03-20' });
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error.message).toBe('Only 87,500.00 is still due on this drawdown');
    const second = await ops.post(url, { amount: 87500, paid_date: '2025-03-20' });
    expect(second.body).toMatchObject({ amount_paid: '187500.0000', paid_date: '2025-03-20' });
    expect((await ops.post(url, { amount: '0.01', paid_date: '2025-03-21' })).status).toBe(422);

    for (const body of [{ amount: '0', paid_date: '2025-03-21' }, { amount: '-5', paid_date: '2025-03-21' }, { amount: 'ten', paid_date: '2025-03-21' },
      { amount: '10' }, { amount: '10', paid_date: '21 March' }]) {
      expect((await ops.post(url, body)).status).toBe(400);
    }
    expect((await ops.post('/api/drawdown-payments/999999/receive', { amount: '1', paid_date: '2025-03-21' })).status).toBe(404);
    expect((await (await loginAs('viewer')).post(url, { amount: '1', paid_date: '2025-03-21' })).status).toBe(403);
    expect(await auditActions('drawdown_payment', payment.id)).toEqual(['receive', 'receive']);

    // Paid rows, and drawdowns with paid rows, stay.
    expect((await ops.delete(`/api/drawdown-payments/${payment.id}`)).status).toBe(422);
    expect((await ops.delete(`/api/drawdowns/${drawdown.id}`)).status).toBe(422);
    expect((await ops.put(`/api/drawdown-payments/${payment.id}`, { amount_paid: '200000' })).body.error.details[0].path).toBe('amount_paid');
  });

  it('ages unpaid balances from the drawdown date', async () => {
    expect([0, 30, 31, 60, 61, 90, 91, 400].map(ageingBucket)).toEqual(['0-30', '0-30', '31-60', '31-60', '61-90', '61-90', '90+', '90+']);
    await query('delete from drawdown_payment');
    await query('delete from drawdown');
    const due = async (date, account, amountDue, amountPaid = '0') => {
      const d = await insert(db, 'drawdown', { scope_kind: 'account', scope_id: account.id, date, pct: '10' });
      return insert(db, 'drawdown_payment', { drawdown_id: d.id, account_id: account.id, amount_due: amountDue, amount_paid: amountPaid });
    };
    // As of 2025-06-30: days past are 0, 30, 31, 60, 61, 90 and 91.
    await due('2025-06-30', a1, '1000');
    await due('2025-05-31', a2, '2000', '500');
    await due('2025-05-30', a1, '3000');
    await due('2025-05-01', a2, '4000.5');
    await due('2025-04-30', a1, '5000');
    await due('2025-04-01', a2, '6000', '5999.75');
    await due('2025-03-31', outside, '7000');
    await due('2025-07-01', a1, '8000'); // not due yet
    await due('2025-02-01', a2, '9000', '9000'); // settled

    const res = await ops.get('/api/drawdowns/ageing', { as_of: '2025-06-30' });
    expect(res.status).toBe(200);
    expect(res.body.as_of).toBe('2025-06-30');
    expect(res.body.rows.map((r) => [r.drawdown_date, r.account_code, r.balance, r.days_past, r.bucket])).toEqual([
      ['2025-03-31', 'DD-5', '7000.0000', 91, '90+'],
      ['2025-04-01', 'DD-2', '0.2500', 90, '61-90'],
      ['2025-04-30', 'DD-1', '5000.0000', 61, '61-90'],
      ['2025-05-01', 'DD-2', '4000.5000', 60, '31-60'],
      ['2025-05-30', 'DD-1', '3000.0000', 31, '31-60'],
      ['2025-05-31', 'DD-2', '1500.0000', 30, '0-30'],
      ['2025-06-30', 'DD-1', '1000.0000', 0, '0-30'],
    ]);
    expect(res.body.rows[5]).toMatchObject({ account_id: a2.id, account_name: 'Investor two', amount_due: '2000.0000', amount_paid: '500.0000', purpose: 'investment' });
    // 0-30: 1500 + 1000; 31-60: 4000.5 + 3000; 61-90: 0.25 + 5000; 90+: 7000
    expect(res.body.totals).toEqual({ '0-30': '2500.0000', '31-60': '7000.5000', '61-90': '5000.2500', '90+': '7000.0000', total: '21500.7500' });

    // Coverage narrows it to the strategy's accounts, and a later date ages everything further.
    const scoped = await ops.get('/api/drawdowns/ageing', { as_of: '2025-06-30', scope_kind: 'strategy', scope_id: strategy.id });
    expect(scoped.body.rows.map((r) => r.account_code)).not.toContain('DD-5');
    expect(scoped.body.totals).toMatchObject({ '90+': '0.0000', total: '14500.7500' });
    const single = await ops.get('/api/drawdowns/ageing', { as_of: '2025-07-01', scope_kind: 'account', scope_id: a1.id });
    expect(single.body.rows.map((r) => [r.drawdown_date, r.days_past, r.bucket])).toEqual([
      ['2025-04-30', 62, '61-90'], ['2025-05-30', 32, '31-60'], ['2025-06-30', 1, '0-30'], ['2025-07-01', 0, '0-30'],
    ]);
    expect((await ops.get('/api/drawdowns/ageing', { as_of: 'yesterday' })).status).toBe(400);
    expect((await ops.get('/api/drawdowns/ageing', { as_of: '2025-06-30', scope_kind: 'strategy' })).status).toBe(400);
    expect((await ops.get('/api/drawdowns/ageing')).body.rows.length).toBeGreaterThanOrEqual(7);
  });
});

describe('account documents', () => {
  let ops;
  let account;
  let app;
  const uploadTo = (id, token, content, name = 'kyc-form.pdf', type = 'application/pdf') =>
    request(app).post(`/api/accounts/${id}/documents`).set('Authorization', `Bearer ${token}`).field('kind', 'kyc').attach('file', content, { filename: name, contentType: type });
  beforeAll(async () => {
    await resetDb();
    app = await getApp();
    ops = await loginAs('operations');
    account = await makeAccount();
  });

  it('uploads, lists, downloads and deletes a document', async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10, 0x80]);
    const uploaded = await uploadTo(account.id, ops.token, bytes);
    expect(uploaded.status).toBe(201);
    expect(uploaded.body).toMatchObject({ account_id: account.id, kind: 'kyc', file_name: 'kyc-form.pdf', content_type: 'application/pdf', size: 8, created_by: ops.user.id });
    expect(uploaded.body.content).toBeUndefined();
    const signature = await request(app).post(`/api/accounts/${account.id}/documents`).set('Authorization', `Bearer ${ops.token}`)
      .attach('file', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('picture')]), { filename: 'sign "1".png', contentType: 'image/png' });
    expect(signature.body).toMatchObject({ kind: 'other', size: 15 });

    const list = await ops.get(`/api/accounts/${account.id}/documents`);
    expect(list.body.map((d) => [d.id, d.file_name, d.size])).toEqual([[uploaded.body.id, 'kyc-form.pdf', 8], [signature.body.id, 'sign _1_.png', 15]]);
    expect(list.body.every((d) => !('content' in d))).toBe(true);

    const download = await request(app).get(`/api/account-documents/${uploaded.body.id}/download`).set('Authorization', `Bearer ${ops.token}`).buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toMatch(/^application\/pdf/);
    expect(download.headers['content-disposition']).toBe('attachment; filename="kyc-form.pdf"');
    expect(Buffer.compare(download.body, bytes)).toBe(0);
    const quoted = await request(app).get(`/api/account-documents/${signature.body.id}/download`).set('Authorization', `Bearer ${ops.token}`);
    expect(quoted.headers['content-disposition']).toBe('attachment; filename="sign _1_.png"');

    const viewer = await loginAs('viewer');
    expect((await viewer.get(`/api/accounts/${account.id}/documents`)).status).toBe(200);
    expect((await viewer.delete(`/api/account-documents/${uploaded.body.id}`)).status).toBe(403);
    expect((await ops.delete(`/api/account-documents/${uploaded.body.id}`)).status).toBe(204);
    expect((await ops.delete(`/api/account-documents/${uploaded.body.id}`)).status).toBe(404);
    expect((await ops.get(`/api/account-documents/${uploaded.body.id}/download`)).status).toBe(404);
    expect((await ops.get(`/api/accounts/${account.id}/documents`)).body.map((d) => d.id)).toEqual([signature.body.id]);
    expect(await auditActions('account_document', uploaded.body.id)).toEqual(['create', 'download', 'delete']);
    const [log] = await rows("select after from audit_log where entity = 'account_document' and action = 'create' and entity_id = $1", [uploaded.body.id]);
    expect(Object.keys(log.after)).not.toContain('content');
  });

  it('rejects oversized, missing and unauthorised uploads', async () => {
    const pdfOf = (size) => { const b = Buffer.alloc(size, 1); b.write('%PDF-1.4'); return b; };
    const tooBig = await uploadTo(account.id, ops.token, pdfOf(5 * 1024 * 1024 + 1), 'big.pdf');
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toMatchObject({ code: 'validation', message: 'The file is larger than 5 MB' });
    const justFits = await uploadTo(account.id, ops.token, pdfOf(5 * 1024 * 1024), 'limit.pdf');
    expect(justFits.status).toBe(201);
    expect(justFits.body.size).toBe(5 * 1024 * 1024);

    const none = await request(app).post(`/api/accounts/${account.id}/documents`).set('Authorization', `Bearer ${ops.token}`).field('kind', 'kyc');
    expect(none.status).toBe(400);
    expect(none.body.error.details).toEqual([{ path: 'file', message: 'Required' }]);
    const wrongField = await request(app).post(`/api/accounts/${account.id}/documents`).set('Authorization', `Bearer ${ops.token}`)
      .attach('document', Buffer.from('x'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(wrongField.status).toBe(400);

    expect((await uploadTo(999999, ops.token, Buffer.from('x'))).status).toBe(404);
    const viewer = await createUser({ roles: ['viewer'] });
    expect((await uploadTo(account.id, viewer.token, Buffer.from('x'))).status).toBe(403);
    expect((await ops.get('/api/accounts/999999/documents')).status).toBe(404);
    expect((await rows('select count(*)::int as n from account_document where account_id = $1', [account.id]))[0].n).toBe(2); // the signature from the test above and limit.bin
  });
});
