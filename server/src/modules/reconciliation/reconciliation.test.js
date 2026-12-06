// Reconciliation runs through their routes, against books built with postTransaction.
import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { loginAs, makeAccount, makeBank, makeCustodian, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { csvOf, uploadBatch } from '../imports/testkit.js';
import { runRecon } from './service.js';

let ops; let viewer; let a; let b; let alpha; let beta; let gamma;
const brk = (rows) => rows.map((r) => [r.account_code, r.security_code, r.break_type, r.ours, r.theirs, r.difference, r.status]);

// Books
//  Account A (custody id 1200000000000001, bank account 000111)        cash
//   03-01 DEPOSIT 100000                                               100000
//   03-03 BUY 100 ALPHA @ 10, brokerage 5         ref CN-1              98995
//   03-05 BUY 50 BETA @ 20                        ref CN-2              97995
//   03-10 SELL 40 ALPHA @ 12                      (no reference)        98475
//   03-12 BUY 10 GAMMA @ 5                        ref CN-4              98425
//  Account B (custody id 1200000000000002, bank account 000222)
//   03-01 DEPOSIT 5000                                                   5000
//   03-04 BUY 30 ALPHA @ 10                       ref CN-9               4700
// Holdings on 03-31: A: ALPHA 60, BETA 50, GAMMA 10.  B: ALPHA 30.
beforeAll(async () => {
  await resetDb();
  await seedBasics();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  a = await makeAccount({ code: 'RECA', name: 'Recon A' });
  b = await makeAccount({ code: 'RECB', name: 'Recon B' });
  alpha = await makeSecurity({ code: 'ALPHA', name: 'Alpha Industries', isin: 'INE000A01010' });
  beta = await makeSecurity({ code: 'BETA', name: 'Beta Works', isin: 'INE000B01018' });
  gamma = await makeSecurity({ code: 'GAMMA', name: 'Gamma Mills', isin: 'INE000C01016' });
  const custodian = await makeCustodian();
  const bank = await makeBank();
  await query("insert into account_custody (account_id, custodian_id, client_id) values ($1, $3, '1200000000000001'), ($2, $3, '1200000000000002')", [a.id, b.id, custodian.id]);
  await query("insert into account_bank (account_id, bank_id, account_no) values ($1, $3, '000111'), ($2, $3, '000222')", [a.id, b.id, bank.id]);
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  await post(a, 'DEPOSIT', '2025-03-01', { gross_amount: '100000' });
  await post(a, 'BUY', '2025-03-03', { security_id: alpha.id, quantity: '100', price: '10', brokerage: '5', external_ref: 'CN-1' });
  await post(a, 'BUY', '2025-03-05', { security_id: beta.id, quantity: '50', price: '20', external_ref: 'CN-2' });
  await post(a, 'SELL', '2025-03-10', { security_id: alpha.id, quantity: '40', price: '12' });
  await post(a, 'BUY', '2025-03-12', { security_id: gamma.id, quantity: '10', price: '5', external_ref: 'CN-4' });
  await post(b, 'DEPOSIT', '2025-03-01', { gross_amount: '5000' });
  await post(b, 'BUY', '2025-03-04', { security_id: alpha.id, quantity: '30', price: '10', external_ref: 'CN-9' });
});

const statement = async (template, lines, fileName) => {
  const up = await uploadBatch(ops, template, csvOf(lines), { fileName });
  expect(up.status).toBe(201);
  return up.body;
};

describe('statement templates', () => {
  it('are validated like any import but can never be submitted or posted', async () => {
    const batch = await statement('custodian_holdings', [['Client ID', 'ISIN', 'Free balance', 'Holding date'], ['1200000000000001', 'INE000A01010', '60', '31/03/2025'], ['9999', 'INE000A01010', '1', '31/03/2025']], 'never-posted.csv');
    expect(batch).toMatchObject({ status: 'validated', postable: false, requires_approval: false, valid_rows: 1, error_rows: 1 });
    expect(batch.first_errors[0].errors[0].message).toBe('Unknown account or custody client id "9999"');
    expect((await ops.post(`/api/imports/batches/${batch.id}/post`)).status).toBe(422);
    expect((await ops.post(`/api/imports/batches/${batch.id}/submit`)).status).toBe(422);
    await ops.post(`/api/imports/batches/${batch.id}/delete`);
  });
});

describe('holdings', () => {
  let run;

  it('compares quantities per account and security and records each kind of break', async () => {
    const batch = await statement('custodian_holdings', [
      ['Client ID', 'ISIN', 'Free balance', 'Holding date'],
      ['1200000000000001', 'INE000A01010', '60', '31/03/2025'], // matches
      ['1200000000000001', 'BETA', '45', '31/03/2025'], // we hold 50
      // GAMMA is missing from the statement; ALPHA in B is reported under the account code, in two lines
      ['RECB', 'INE000A01010', '20', '31/03/2025'],
      ['RECB', 'INE000A01010', '10', '31/03/2025'],
      ['RECB', 'INE000B01018', '7', '31/03/2025'], // we hold none
    ], 'custody-holdings.csv');

    expect((await viewer.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id })).status).toBe(403);
    expect((await ops.post('/api/recon/runs', { kind: 'cash', batch_id: batch.id })).status).toBe(422); // wrong kind of statement
    expect((await ops.post('/api/recon/runs', { kind: 'stock', batch_id: batch.id })).status).toBe(400);
    expect((await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: 999999 })).status).toBe(404);
    expect((await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id, tolerance: '-1' })).status).toBe(400);

    const res = await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id });
    expect(res.status).toBe(201);
    run = res.body;
    expect(run).toMatchObject({ kind: 'holdings', status: 'done', as_of: '2025-03-31', source_batch_id: batch.id, file_name: 'custody-holdings.csv', compared_count: 5, matched_count: 2, break_count: 3, open_count: 3, created_by_name: 'Test User' });
    expect(run.summary).toEqual([
      { break_type: 'missing_ours', total: 1, open: 1, explained: 0, resolved: 0 },
      { break_type: 'missing_theirs', total: 1, open: 1, explained: 0, resolved: 0 },
      { break_type: 'quantity', total: 1, open: 1, explained: 0, resolved: 0 },
    ]);
    const breaks = await viewer.get('/api/recon/breaks', { run_id: run.id });
    expect(brk(breaks.body.rows)).toEqual([
      ['RECA', 'BETA', 'quantity', '50.000000', '45.000000', '5.000000', 'open'],
      ['RECA', 'GAMMA', 'missing_theirs', '10.000000', null, '10.000000', 'open'],
      ['RECB', 'BETA', 'missing_ours', null, '7.000000', '-7.000000', 'open'],
    ]);
    expect(breaks.body.rows[0]).toMatchObject({ account_name: 'Recon A', security_name: 'Beta Works', isin: 'INE000B01018', detail: { date: '2025-03-31' } });
  });

  it('filters breaks', async () => {
    const get = (q) => viewer.get('/api/recon/breaks', { run_id: run.id, ...q }).then((r) => r.body.rows.map((x) => x.security_code));
    expect(await get({ break_type: 'quantity' })).toEqual(['BETA']);
    expect(await get({ account_id: b.id })).toEqual(['BETA']);
    expect(await get({ q: 'gamma' })).toEqual(['GAMMA']);
    expect(await get({ status: 'resolved' })).toEqual([]);
  });

  it('marks breaks explained or resolved with a note, one at a time or together, and reopens them', async () => {
    const rows = (await viewer.get('/api/recon/breaks', { run_id: run.id })).body.rows;
    const [qty, missingTheirs, missingOurs] = rows;
    expect((await ops.put(`/api/recon/breaks/${qty.id}`, { status: 'explained' })).status).toBe(400); // note required
    expect((await ops.put(`/api/recon/breaks/${qty.id}`, { status: 'closed', note: 'x' })).status).toBe(400);
    expect((await viewer.put(`/api/recon/breaks/${qty.id}`, { status: 'explained', note: 'x' })).status).toBe(403);

    const one = await ops.put(`/api/recon/breaks/${qty.id}`, { status: 'explained', note: '5 units in transit to the custodian' });
    expect(one.body).toMatchObject({ status: 'explained', note: '5 units in transit to the custodian', resolved_by: ops.user.id });
    expect(one.body.resolved_at).toBeTruthy();

    const bulk = await ops.post('/api/recon/breaks/bulk', { ids: [missingTheirs.id, missingOurs.id], status: 'resolved', note: 'Custodian confirmed by email' });
    expect(bulk.body.updated).toBe(2);
    expect((await ops.post('/api/recon/breaks/bulk', { ids: [], status: 'resolved', note: 'x' })).status).toBe(400);
    expect((await ops.post('/api/recon/breaks/bulk', { ids: [missingOurs.id, 99999999], status: 'resolved', note: 'x' })).status).toBe(404);

    const got = await viewer.get(`/api/recon/runs/${run.id}`);
    expect(got.body.open_count).toBe(0);
    expect(got.body.summary.map((s) => [s.break_type, s.open, s.explained, s.resolved])).toEqual([['missing_ours', 0, 0, 1], ['missing_theirs', 0, 0, 1], ['quantity', 0, 1, 0]]);

    const reopened = await ops.put(`/api/recon/breaks/${missingOurs.id}`, { status: 'open' });
    expect(reopened.body).toMatchObject({ status: 'open', resolved_by: null, resolved_at: null, note: 'Custodian confirmed by email' });
    const audit = (await query("select action from audit_log where entity = 'recon_break' and entity_id = $1 order by id", [missingOurs.id])).rows.map((r) => r.action);
    expect(audit).toEqual(['resolve', 'reopen']);
  });

  it('exports the breaks as CSV', async () => {
    const res = await viewer.get(`/api/recon/runs/${run.id}/breaks.csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(`reconciliation-${run.id}-breaks.csv`);
    expect(res.text.split('\n').slice(0, 3)).toEqual([
      'Account,Account name,Security,Security name,ISIN,Reference,Date,Break,Ours,Theirs,Difference,Status,Note,First seen,Reason,Assigned to',
      `RECA,Recon A,BETA,Beta Works,INE000B01018,${a.id}|${beta.id},2025-03-31,Quantity differs,50.000000,45.000000,5.000000,explained,5 units in transit to the custodian,2025-03-31,,`,
      `RECA,Recon A,GAMMA,Gamma Mills,INE000C01016,${a.id}|${gamma.id},2025-03-31,"In the books, not on the statement",10.000000,,10.000000,resolved,Custodian confirmed by email,2025-03-31,,`,
    ]);
  });

  it('runs again after the books change, keeping a note only where the break is unchanged', async () => {
    // The 5 BETA arrive nowhere, but GAMMA is sold: that break closes, the others stay.
    await postTxn({ account_id: a.id, type: 'SELL', security_id: gamma.id, trade_date: '2025-03-20', quantity: '10', price: '5' });
    await postTxn({ account_id: a.id, type: 'SELL', security_id: beta.id, trade_date: '2025-03-21', quantity: '1', price: '20' });
    const res = await ops.post(`/api/recon/runs/${run.id}/rerun`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: run.id, compared_count: 4, matched_count: 2, break_count: 2 });
    const rows = (await viewer.get('/api/recon/breaks', { run_id: run.id })).body.rows;
    expect(rows.map((r) => [r.security_code, r.break_type, r.difference, r.status, r.note])).toEqual([
      ['BETA', 'quantity', '4.000000', 'open', null], // 49 against 45 now: a different break, so the old explanation is dropped
      ['BETA', 'missing_ours', '-7.000000', 'open', null], // was reopened before the rerun
    ]);
    // Put the books back for the tests below.
    for (const ref of [gamma.id, beta.id]) {
      const t = (await query("select id from txn where account_id = $1 and security_id = $2 and status = 'posted' order by id desc limit 1", [a.id, ref])).rows[0];
      const { reverseTransaction } = await import('../transactions/service.js');
      await withTx((tx) => reverseTransaction(tx, t.id, null, 'test'));
    }
  });

  it('allows a tolerance and an as-of date that overrides the statement', async () => {
    const batch = await statement('custodian_holdings', [
      ['Account', 'Security', 'Quantity', 'As of'], ['RECA', 'ALPHA', '100.4', '31/03/2025'], ['RECA', 'BETA', '51', '31/03/2025'],
    ], 'early.csv');
    // On 5 March the books hold 100 ALPHA and 50 BETA, nothing else.
    const res = await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id, as_of: '2025-03-05', tolerance: '0.5' });
    expect(res.body).toMatchObject({ as_of: '2025-03-05', tolerance: '0.500000', compared_count: 2, matched_count: 1, break_count: 1, params: { as_of: '2025-03-05' } });
    expect(brk((await viewer.get('/api/recon/breaks', { run_id: res.body.id })).body.rows)).toEqual([['RECA', 'BETA', 'quantity', '50.000000', '51.000000', '-1.000000', 'open']]);
  });

  it('lists runs, newest first', async () => {
    const res = await viewer.get('/api/recon/runs', { kind: 'holdings' });
    expect(res.body.total).toBe(2);
    expect(res.body.rows[0].id).toBeGreaterThan(res.body.rows[1].id);
    expect((await viewer.get('/api/recon/runs', { kind: 'cash' })).body.total).toBe(0);
    expect((await viewer.get('/api/recon/runs/999999')).status).toBe(404);
  });

  it('produces the holdings statement and open breaks reports', async () => {
    const statementReport = getReport('recon-holdings-statement');
    expect(statementReport.category).toBe('Operations');
    const out = await statementReport.run({ query }, { params: { recon_run_id: run.id } });
    expect(out.rows.map((r) => [r.account_code, r.security_code, r.ours, r.theirs, r.difference, r.result])).toEqual([
      ['RECA', 'ALPHA', '60.000000', '60.000000', '0.000000', 'Matched'],
      ['RECA', 'BETA', '50.000000', '45.000000', '5.000000', 'Quantity differs'],
      ['RECA', 'GAMMA', '10.000000', null, '10.000000', 'In the books, not on the statement'],
      ['RECB', 'ALPHA', '30.000000', '30.000000', '0.000000', 'Matched'],
      ['RECB', 'BETA', null, '7.000000', '-7.000000', 'On the statement, not in the books'],
    ]);
    const open = await getReport('recon-open-breaks').run({ query }, { params: { from: '2000-01-01', kind: 'holdings' } });
    expect(open.rows.map((r) => [r.run_id, r.account_code, r.security_code, r.break])).toEqual(expect.arrayContaining([[run.id, 'RECB', 'BETA', 'On the statement, not in the books']]));
    const register = await getReport('import-batch-register').run({ query }, { params: { from: '2000-01-01', to: '2100-01-01' } });
    expect(register.rows.map((r) => r.file_name)).toEqual(expect.arrayContaining(['custody-holdings.csv', 'early.csv']));
    expect(register.totals.total_rows).toBe(register.rows.reduce((n, r) => n + r.total_rows, 0));
  });
});

describe('cash', () => {
  it('compares the bank balance of each account, by account code or bank account number', async () => {
    const batch = await statement('bank_balances', [
      ['Account number', 'Balance date', 'Closing balance'],
      ['000111', '31/03/2025', '98,425.00 Cr'], // equal
      ['RECB', '31/03/2025', '4,700.75'], // 0.75 more at the bank
    ], 'bank.csv');
    const strict = await ops.post('/api/recon/runs', { kind: 'cash', batch_id: batch.id });
    expect(strict.body).toMatchObject({ kind: 'cash', as_of: '2025-03-31', compared_count: 2, matched_count: 1, break_count: 1 });
    expect(brk((await viewer.get('/api/recon/breaks', { run_id: strict.body.id })).body.rows)).toEqual([['RECB', null, 'amount', '4700.000000', '4700.750000', '-0.750000', 'open']]);
    const loose = await ops.post('/api/recon/runs', { kind: 'cash', batch_id: batch.id, tolerance: '1' });
    expect(loose.body).toMatchObject({ matched_count: 2, break_count: 0, summary: [] });
    // On 4 March account A had 98,995.
    const early = await ops.post('/api/recon/runs', { kind: 'cash', batch_id: batch.id, as_of: '2025-03-04' });
    expect(brk((await viewer.get('/api/recon/breaks', { run_id: early.body.id, account_id: a.id })).body.rows)).toEqual([['RECA', null, 'amount', '98995.000000', '98425.000000', '570.000000', 'open']]);
  });
});

describe('transactions', () => {
  it('matches on reference, then on the attributes, and reports what is left on either side', async () => {
    const batch = await statement('custodian_transactions', [
      ['Client ID', 'ISIN', 'Trade date', 'Buy/Sell', 'Qty', 'Net amount', 'Contract note'],
      ['1200000000000001', 'INE000A01010', '03/03/2025', 'BUY', '100', '1,005.00', 'CN-1'], // reference, agrees
      ['1200000000000001', 'INE000B01018', '05/03/2025', 'BUY', '50', '1,010.00', 'CN-2'], // reference, amount differs by 10
      ['1200000000000001', 'INE000A01010', '10/03/2025', 'SELL', '-40', '480.00', ''], // no reference: attributes
      ['1200000000000001', 'INE000C01016', '12/03/2025', 'BUY', '12', '60.00', 'CN-4'], // reference, quantity differs
      ['1200000000000001', 'INE000C01016', '14/03/2025', 'BUY', '5', '25.00', 'CN-5'], // not in the books
      // CN-9 of account B is not on the statement, but B is not on the statement at all, so it is out of scope
    ], 'custody-txns.csv');
    const res = await ops.post('/api/recon/runs', { kind: 'transactions', batch_id: batch.id });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'transactions', period_from: '2025-03-03', period_to: '2025-03-14', as_of: null, compared_count: 5, matched_count: 2, break_count: 3 });
    const rows = (await viewer.get('/api/recon/breaks', { run_id: res.body.id })).body.rows;
    expect(rows.map((r) => [r.security_code, r.key, r.break_type, r.ours, r.theirs, r.difference])).toEqual([
      ['BETA', 'CN-2', 'amount', '1000.000000', '1010.000000', '-10.000000'],
      ['GAMMA', 'CN-4', 'quantity', '10.000000', '12.000000', '-2.000000'],
      ['GAMMA', 'CN-5', 'missing_ours', null, '5.000000', '-5.000000'],
    ]);
    expect(rows[0].detail).toMatchObject({ matched_by: 'reference', row_no: 3, date: '2025-03-05' });

    // With a tolerance of 10 the amount break goes; a statement that also names account B brings CN-9 into scope.
    const wider = await statement('custodian_transactions', [
      ['Client ID', 'ISIN', 'Trade date', 'Buy/Sell', 'Qty', 'Net amount', 'Contract note'],
      ['1200000000000001', 'INE000B01018', '05/03/2025', 'BUY', '50', '1,010.00', 'CN-2'],
      ['1200000000000002', 'INE000B01018', '06/03/2025', 'BUY', '1', '20.00', ''],
    ], 'custody-txns-2.csv');
    const second = await ops.post('/api/recon/runs', { kind: 'transactions', batch_id: wider.id, tolerance: '10', from: '2025-03-01', to: '2025-03-31' });
    expect(second.body).toMatchObject({ period_from: '2025-03-01', period_to: '2025-03-31', matched_count: 1 });
    const more = (await viewer.get('/api/recon/breaks', { run_id: second.body.id })).body.rows;
    expect(more.map((r) => [r.account_code, r.security_code, r.key, r.break_type]).sort()).toEqual([
      ['RECA', 'ALPHA', 'CN-1', 'missing_theirs'],
      ['RECA', 'ALPHA', expect.stringMatching(/^txn \d+$/), 'missing_theirs'], // the sale without a reference
      ['RECA', 'GAMMA', 'CN-4', 'missing_theirs'],
      ['RECB', 'ALPHA', 'CN-9', 'missing_theirs'],
      ['RECB', 'BETA', '2025-03-06 BUY 1', 'missing_ours'],
    ].sort());
  });

  it('refuses a statement with no valid rows, and one that has been deleted', async () => {
    const empty = await statement('custodian_transactions', [['Account', 'Security', 'Trade date', 'Quantity'], ['NOBODY', 'ALPHA', '03/03/2025', '1']], 'all-bad.csv');
    const res = await ops.post('/api/recon/runs', { kind: 'transactions', batch_id: empty.id });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/no valid rows/);
    expect((await query('select count(*)::int as n from recon_run where source_batch_id = $1', [empty.id])).rows[0].n).toBe(0);
    await ops.post(`/api/imports/batches/${empty.id}/delete`);
    await expect(withTx((tx) => runRecon(tx, { kind: 'transactions', batchId: empty.id }, null))).rejects.toThrow(/only a validated statement/);
  });
});
