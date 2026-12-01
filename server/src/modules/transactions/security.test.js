import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeBank, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';

const db = { query };
let admin; let ops; let limitedOps; let viewer; let base; let mine; let theirs; let theirTxn; let equity;

const deposit = (accountId, o = {}) => ({ account_id: accountId, type: 'DEPOSIT', trade_date: '2024-05-02', gross_amount: '1000', ...o });
const txnRow = async (id) => (await query('select * from txn where id = $1', [id])).rows[0];
const txnCount = async () => (await query('select count(*)::int as n from txn')).rows[0].n;
const auditOf = async (id) => (await query("select action, user_id, after from audit_log where entity = 'txn' and entity_id = $1 order by id", [id])).rows;

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  equity = base.equity;
  mine = base.account;
  theirs = await makeAccount({ name: 'Another Client', code: 'OTHER1' });
  theirTxn = (await postTxn(deposit(theirs.id, { gross_amount: '77777', narration: 'Private narration', external_ref: 'THEIR-REF-1' }))).txn;
  await postTxn(deposit(mine.id, { gross_amount: '500000', trade_date: '2024-05-01' }));
  admin = await api();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  // An operations user whose access is limited to one account.
  limitedOps = await loginAs('operations');
  await insert(db, 'user_scope', { user_id: limitedOps.user.id, scope_kind: 'account', scope_id: mine.id });
});

describe('transactions: roles', () => {
  it('only administrators and operations change the books', async () => {
    const own = (await ops.post('/api/transactions', deposit(mine.id))).body.txn;
    const before = await txnCount();
    for (const role of ['viewer', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance']) {
      const user = await loginAs(role);
      for (const call of [
        user.post('/api/transactions', deposit(mine.id)), user.post('/api/transactions/preview', deposit(mine.id)),
        user.post('/api/transactions/batch', { transactions: [deposit(mine.id)] }),
        user.post(`/api/transactions/${own.id}/reverse`, { reason: 'No' }), user.put(`/api/transactions/${own.id}`, { ...deposit(mine.id), reason: 'No' }),
      ]) expect([role, (await call).status]).toEqual([role, 403]);
    }
    expect(await txnCount()).toBe(before);
    expect((await viewer.get(`/api/transactions/${own.id}`)).status).toBe(200);
  });
});

describe('transactions: per-client isolation', () => {
  it('another client\'s transaction answers 404 on every route that takes its id', async () => {
    for (const id of [theirTxn.id, 99999999]) {
      expect((await limitedOps.get(`/api/transactions/${id}`)).status).toBe(404);
      expect((await limitedOps.post(`/api/transactions/${id}/reverse`, { reason: 'Mine now' })).status).toBe(404);
      expect((await limitedOps.put(`/api/transactions/${id}`, { ...deposit(mine.id), reason: 'Moved to my account' })).status).toBe(404);
      expect((await limitedOps.post('/api/transactions/preview', { ...deposit(mine.id), amends_txn_id: id })).status).toBe(404);
    }
    expect(await txnRow(theirTxn.id)).toMatchObject({ status: 'posted', account_id: theirs.id });
  });

  it('writing to an account outside the coverage answers exactly like an account that does not exist', async () => {
    const outside = await limitedOps.post('/api/transactions', deposit(theirs.id));
    const missing = await limitedOps.post('/api/transactions', deposit(99999999));
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(missing.body);
    expect(JSON.stringify(outside.body)).not.toMatch(/OTHER1|Another Client/);
    for (const path of ['/api/transactions/preview']) {
      const a = await limitedOps.post(path, deposit(theirs.id));
      const b = await limitedOps.post(path, deposit(99999999));
      expect(a.status).toBe(404);
      expect(a.body).toEqual(b.body);
    }
    // A batch with one row for another client is refused as a whole, without naming that client.
    const before = await txnCount();
    const batch = await limitedOps.post('/api/transactions/batch', { transactions: [deposit(mine.id), deposit(theirs.id)] });
    expect(batch.status).toBe(404);
    expect(JSON.stringify(batch.body)).not.toMatch(/OTHER1|Another Client/);
    expect(await txnCount()).toBe(before);
    // An amendment cannot move a transaction into another client's account.
    const own = (await limitedOps.post('/api/transactions', deposit(mine.id))).body.txn;
    expect((await limitedOps.put(`/api/transactions/${own.id}`, { ...deposit(theirs.id), reason: 'Move' })).status).toBe(404);
    expect((await limitedOps.post('/api/transactions/preview', { ...deposit(theirs.id), amends_txn_id: own.id })).status).toBe(404);
    expect((await txnRow(own.id)).status).toBe('posted');
  });

  it('the list is limited to the coverage, and no filter widens it', async () => {
    for (const filters of [{}, { account_id: theirs.id }, { scope_kind: 'account', scope_id: theirs.id }, { scope_kind: 'firm' }, { q: 'private' }, { q: 'THEIR-REF' }, { q: '%' }, { source: 'manual' }, { pageSize: 500 }]) {
      const res = await limitedOps.get('/api/transactions', filters);
      expect(res.status).toBe(200);
      expect(res.body.rows.every((t) => t.account_id === mine.id)).toBe(true);
      expect(JSON.stringify(res.body)).not.toMatch(/77777|Private narration|THEIR-REF/);
    }
    expect((await limitedOps.get('/api/transactions', { account_id: theirs.id })).body.total).toBe(0);
    expect((await admin.get('/api/transactions', { account_id: theirs.id })).body.total).toBe(1);
  });

  it('a transaction cannot point at another account\'s bank or custody record', async () => {
    const bank = await makeBank();
    const theirBank = await insert(db, 'account_bank', { account_id: theirs.id, bank_id: bank.id, account_no: '000111222333' });
    const myBank = await insert(db, 'account_bank', { account_id: mine.id, bank_id: bank.id, account_no: '000444555666' });
    const bad = await ops.post('/api/transactions', deposit(mine.id, { account_bank_id: theirBank.id }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].path).toBe('account_bank_id');
    expect((await ops.post('/api/transactions', deposit(mine.id, { account_bank_id: 99999999 }))).status).toBe(422);
    expect((await ops.post('/api/transactions', deposit(mine.id, { account_bank_id: myBank.id }))).status).toBe(201);
  });
});

describe('transactions: what a body may set', () => {
  it('status, ids, authors and reversal links are never taken from a request', async () => {
    const res = await ops.post('/api/transactions', deposit(mine.id, {
      id: 31337, status: 'reversed', created_by: admin.user.id, updated_by: admin.user.id, reverses_txn_id: theirTxn.id, reversed_by_txn_id: theirTxn.id,
      txn_type_id: 1, fx_rate: '99', created_at: '2001-01-01T00:00:00Z',
    }));
    expect(res.status).toBe(201);
    const row = await txnRow(res.body.txn.id);
    expect(row).toMatchObject({ status: 'posted', created_by: ops.user.id, updated_by: ops.user.id, reverses_txn_id: null, reversed_by_txn_id: null, net_amount: '1000.0000' });
    expect(row.id).not.toBe(31337);
    expect(new Date(row.created_at).getFullYear()).toBeGreaterThan(2020);
  });

  it('where a transaction came from is set by the server: a request cannot pose as an import, a fee run or a corporate action', async () => {
    const res = await ops.post('/api/transactions', deposit(mine.id, { source: 'corporate_action', source_ref: 'CA-17', batch_id: 4242 }));
    expect(res.status).toBe(201);
    expect(await txnRow(res.body.txn.id)).toMatchObject({ source: 'manual', source_ref: null, batch_id: null });
    const batch = await ops.post('/api/transactions/batch', { transactions: [deposit(mine.id, { source: 'fee', source_ref: 'INV-9', batch_id: 7 })] });
    expect(await txnRow(batch.body.rows[0].txn.id)).toMatchObject({ source: 'manual', source_ref: null, batch_id: null });
    // Amending keeps the original's origin, whatever the body says.
    const imported = (await postTxn(deposit(mine.id, { source: 'import', source_ref: 'FILE-1' }))).txn;
    const amended = await ops.put(`/api/transactions/${imported.id}`, { ...deposit(mine.id, { gross_amount: '1200', source: 'system', source_ref: 'X', batch_id: 9 }), reason: 'Wrong amount' });
    expect(amended.status).toBe(200);
    expect(await txnRow(amended.body.txn.id)).toMatchObject({ source: 'import', source_ref: 'FILE-1', batch_id: null, gross_amount: '1200.0000' });
  });

  it('the reason for a reversal or an amendment is short text', async () => {
    const t = (await ops.post('/api/transactions', deposit(mine.id))).body.txn;
    for (const reason of [{ $gt: '' }, ['a'], 5, 'x'.repeat(501), '   ']) {
      expect((await ops.post(`/api/transactions/${t.id}/reverse`, { reason })).status).toBe(400);
    }
    for (const reason of [{ a: 1 }, ['a'], 'x'.repeat(501)]) {
      expect((await ops.put(`/api/transactions/${t.id}`, { ...deposit(mine.id), reason })).status).toBe(400);
    }
    expect((await txnRow(t.id)).status).toBe('posted');
  });
});

describe('transactions: audit', () => {
  it('post, batch, reverse and amend each leave an audit row naming the user, in the same transaction', async () => {
    const posted = (await ops.post('/api/transactions', deposit(mine.id))).body.txn;
    expect(await auditOf(posted.id)).toMatchObject([{ action: 'post', user_id: ops.user.id, after: { account_id: mine.id, type: 'DEPOSIT', net_amount: '1000.0000', source: 'manual' } }]);

    const batch = (await ops.post('/api/transactions/batch', { transactions: [deposit(mine.id), deposit(mine.id, { gross_amount: '5' })] })).body.rows;
    for (const r of batch) expect((await auditOf(r.txn.id)).map((a) => [a.action, a.user_id])).toEqual([['post', ops.user.id]]);

    await admin.post(`/api/transactions/${posted.id}/reverse`, { reason: 'Entered twice' });
    expect((await auditOf(posted.id)).map((a) => [a.action, a.user_id])).toEqual([['post', ops.user.id], ['reverse', admin.user.id]]);

    const amended = (await admin.put(`/api/transactions/${batch[0].txn.id}`, { ...deposit(mine.id, { gross_amount: '900' }), reason: 'Wrong amount' })).body;
    expect((await auditOf(batch[0].txn.id)).map((a) => a.action)).toEqual(['post', 'amend']);
    expect((await auditOf(amended.txn.id)).map((a) => [a.action, a.user_id])).toEqual([['post', admin.user.id]]);

    // A refused posting leaves nothing behind, and a preview is not a posting.
    const before = (await query("select count(*)::int as n from audit_log where entity = 'txn'")).rows[0].n;
    expect((await ops.post('/api/transactions', { account_id: mine.id, type: 'SELL', security_id: equity.id, trade_date: '2024-05-03', quantity: '10', price: '5' })).status).toBe(422);
    expect((await ops.post('/api/transactions/preview', deposit(mine.id))).status).toBe(200);
    expect((await query("select count(*)::int as n from audit_log where entity = 'txn'")).rows[0].n).toBe(before);
  });
});

describe('transactions: bounded and fixed inputs', () => {
  it('the sort column and direction come from fixed lists', async () => {
    for (const sort of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 't.id; drop table txn', 'id desc, (select 1)']) {
      const res = await admin.get('/api/transactions', { sort, dir: 'asc; drop table txn' });
      expect([sort, res.status]).toEqual([sort, 200]);
    }
    expect((await admin.get('/api/transactions?sort=id&sort=net_amount')).status).toBe(200);
    const sorted = (await admin.get('/api/transactions', { sort: 'net_amount', dir: 'asc', account_id: mine.id })).body.rows.map((t) => Number(t.net_amount));
    expect(sorted).toEqual([...sorted].sort((a, b) => a - b));
  });

  it('paging and filters are clamped or refused, never passed through', async () => {
    for (const page of ['Infinity', '1e300', '-3', 'x', '1.5']) {
      const res = await admin.get('/api/transactions', { page, pageSize: page });
      expect([page, res.status]).toEqual([page, 200]);
      expect(res.body.pageSize).toBeLessThanOrEqual(500);
    }
    expect((await admin.get('/api/transactions', { pageSize: '100000' })).body.pageSize).toBe(500);
    expect((await admin.get('/api/transactions', { account_id: "1 or 1=1" })).status).toBe(400);
    expect((await admin.get('/api/transactions', { security_id: 'abc' })).status).toBe(400);
    expect((await admin.get('/api/transactions', { batch_id: '1e3' })).status).toBe(400);
    expect((await admin.get('/api/transactions', { status: 'anything' })).status).toBe(400);
    expect((await admin.get('/api/transactions', { source: 'nowhere' })).status).toBe(400);
    // A repeated parameter is one value (the last), never a list handed to the query.
    const repeated = await admin.get('/api/transactions?status=posted&status=reversed&sort=id&sort=net_amount');
    expect(repeated.status).toBe(200);
    expect(repeated.body.rows.every((t) => t.status === 'reversed')).toBe(true);
    expect((await admin.get('/api/transactions', { from: '2024-02-31' })).status).toBe(400);
    // Search text is matched literally.
    await postTxn(deposit(mine.id, { narration: 'Top-up 100% of the limit' }));
    await postTxn(deposit(mine.id, { narration: 'Top-up 1000 units' }));
    expect((await admin.get('/api/transactions', { q: '100%' })).body.total).toBe(1);
    expect((await admin.get('/api/transactions', { q: '_' })).body.total).toBe(0);
  });

  it('a batch takes a bounded number of rows', async () => {
    const before = await txnCount();
    const tooMany = await ops.post('/api/transactions/batch', { transactions: Array.from({ length: 501 }, () => deposit(mine.id, { gross_amount: '1' })) });
    expect(tooMany.status).toBe(400);
    expect((await ops.post('/api/transactions/batch', { transactions: 'all of them' })).status).toBe(400);
    expect((await ops.post('/api/transactions/batch', { transactions: [null] })).status).toBe(400);
    expect((await ops.post('/api/transactions/batch', { transactions: [['DEPOSIT']] })).status).toBe(400);
    expect(await txnCount()).toBe(before);
  });

  it('text and numbers in a posting are bounded', async () => {
    expect((await ops.post('/api/transactions', deposit(mine.id, { narration: 'x'.repeat(2001) }))).status).toBe(400);
    expect((await ops.post('/api/transactions', deposit(mine.id, { external_ref: 'x'.repeat(201) }))).status).toBe(400);
    expect((await ops.post('/api/transactions', deposit(mine.id, { gross_amount: '9'.repeat(30) }))).status).toBe(400);
    expect((await ops.post('/api/transactions', deposit(mine.id, { gross_amount: '1e5' }))).status).toBe(400);
    expect((await ops.post('/api/transactions', deposit(mine.id, { type: { $ne: null } }))).status).toBe(400);
    expect((await ops.post('/api/transactions', deposit(mine.id, { type: 'x'.repeat(500) }))).status).toBe(400);
    expect((await ops.post('/api/transactions', ['DEPOSIT'])).status).toBe(400);
  });

  it('transaction ids in the path are plain record ids', async () => {
    for (const id of ['1e2', '0x10', '-1', '1.0', ' 1', 'abc', '99999999999999999999']) {
      expect([id, (await admin.get(`/api/transactions/${encodeURIComponent(id)}`)).status]).toEqual([id, 404]);
    }
  });
});
