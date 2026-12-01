// The import framework end to end through its routes: mapping, lifecycle, approval, failure
// isolation, undo, corrections and volume.
import ExcelJS from 'exceljs';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import { createBatch, listRows } from './service.js';
import { api, loginAs, makeAccount, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { cashBalance, holdingsAsOf } from '../valuation/service.js';
import { csvOf, loadApproved, rowsOf, sendFile, uploadBatch } from './testkit.js';

const db = { query };
let base; let ops; let ops2; let checker; let admin; let viewer; let acct; let sec;

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  acct = base.account.code;
  sec = base.equity.code;
  ops = await loginAs('operations');
  ops2 = await loginAs('operations');
  checker = await loginAs('checker');
  admin = await api();
  viewer = await loginAs('viewer');
});

const priceFile = (rows, head = ['Security', 'Date', 'Close']) => csvOf([head, ...rows]);
const TXN_HEAD = ['Account', 'Type', 'Security', 'Trade date', 'Quantity', 'Price', 'Gross amount', 'Brokerage', 'External ref'];
const txnFile = (rows) => csvOf([TXN_HEAD, ...rows]);

describe('templates', () => {
  it('lists every template with its columns and whether it needs approval', async () => {
    const res = await viewer.get('/api/imports/templates');
    expect(res.status).toBe(200);
    const byCode = Object.fromEntries(res.body.map((t) => [t.code, t]));
    expect(Object.keys(byCode).sort()).toEqual([
      'account_banks', 'account_custody', 'accounts', 'bank_balances', 'benchmark_values', 'capital_flows', 'corporate_actions', 'custodian_holdings',
      'custodian_transactions', 'dividends_interest', 'family_groups', 'opening_cash', 'opening_holdings', 'owners', 'prices', 'securities', 'transactions',
    ]);
    expect(byCode.prices).toMatchObject({ name: 'Prices and NAVs', target: 'price', requires_approval: false, postable: true, available: true });
    expect(byCode.prices.columns.map((c) => [c.key, c.required])).toEqual([['security', true], ['date', true], ['close', true], ['source', false]]);
    expect(byCode.transactions.requires_approval).toBe(true);
    expect(byCode.accounts.requires_approval).toBe(true);
    expect(byCode.custodian_holdings).toMatchObject({ target: 'statement', postable: false, requires_approval: false });
    // Whether corporate actions can be loaded depends on that module being installed; templates.test.js covers both cases.
    expect(typeof byCode.corporate_actions.available).toBe('boolean');
    expect(byCode.corporate_actions.available ? byCode.corporate_actions.unavailable_reason : 'x').toBe(byCode.corporate_actions.available ? null : 'x');
    // The table mirrors the handlers.
    const stored = await query("select columns from import_template where code = 'prices'");
    expect(stored.rows[0].columns.map((c) => c.key)).toEqual(['security', 'date', 'close', 'source']);
  });

  it('gives a sample file built from the column examples', async () => {
    const res = await viewer.get('/api/imports/templates/prices/sample.csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toContain('prices-sample.csv');
    expect(res.text).toBe('Security code or ISIN,Date,Close,Source\nALPHAIND,2025-04-15,251.40,exchange\n');
    expect((await viewer.get('/api/imports/templates/nope/sample.csv')).status).toBe(404);
  });
});

describe('heading matching and saved mappings', () => {
  it('matches headings by alias whatever their case and punctuation', async () => {
    const res = await uploadBatch(ops, 'prices', priceFile([[sec, '02/01/2025', '10']], ['SCRIP_CODE', 'Price Date', 'closing-price']), { fileName: 'alias.csv' });
    expect(res.status).toBe(201);
    expect(res.body.mapping).toEqual({ SCRIP_CODE: 'security', 'Price Date': 'date', 'closing-price': 'close' });
    expect(res.body).toMatchObject({ status: 'validated', total_rows: 1, valid_rows: 1, error_rows: 0, posted_rows: 0 });
    expect((await query('select count(*)::int as n from price')).rows[0].n).toBe(0); // nothing posted by an upload
  });

  it('refuses a file with no column for a required field and names the fields', async () => {
    const res = await uploadBatch(ops, 'prices', priceFile([[sec, '2025-01-02', '10']], ['Instrument', 'Dt', 'Px']), { fileName: 'unmapped.csv' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/no column for: Security code or ISIN, Date, Close/);
    expect(res.body.error.details.map((d) => d.path)).toEqual(['security', 'date', 'close']);
    expect((await query("select count(*)::int as n from import_batch where file_name = 'unmapped.csv'")).rows[0].n).toBe(0);
  });

  it('inspects a file without storing it', async () => {
    const before = (await query('select count(*)::int as n from import_batch')).rows[0].n;
    const res = await sendFile(ops, '/api/imports/inspect', { template: 'prices', content: priceFile([[sec, '2025-01-03', '10'], [sec, '2025-01-04', '11']], ['Instrument', 'Date', 'Px']), fileName: 'look.csv' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ headers: ['Instrument', 'Date', 'Px'], row_count: 2, mapping: { Date: 'date' }, missing_required: ['security', 'close'], unmapped_headers: ['Instrument', 'Px'], duplicate_of: null });
    expect(res.body.sample[0]).toEqual({ Instrument: sec, Date: '2025-01-03', Px: '10' });
    expect((await query('select count(*)::int as n from import_batch')).rows[0].n).toBe(before);
  });

  it('applies an explicit mapping sent with the file', async () => {
    const res = await uploadBatch(ops, 'prices', priceFile([[sec, '2025-01-05', '10']], ['Instrument', 'Dt', 'Px']), { fileName: 'explicit.csv', mapping: { Instrument: 'security', Dt: 'date', Px: 'close' } });
    expect(res.status).toBe(201);
    expect(res.body.valid_rows).toBe(1);
  });

  it('saves a mapping under a name, replaces it under the same name, and applies it by id', async () => {
    const save = await ops.post('/api/imports/mappings', { template_code: 'prices', name: 'Vendor feed', mapping: { Instrument: 'security', Dt: 'date' } });
    expect(save.status).toBe(201);
    const again = await ops.post('/api/imports/mappings', { template_code: 'prices', name: 'vendor FEED', mapping: { Instrument: 'security', Dt: 'date', Px: 'close', Junk: '' } });
    expect(again.body.id).toBe(save.body.id);
    expect((await ops.post('/api/imports/mappings', { template_code: 'prices', name: 'Bad', mapping: { A: 'nope' } })).status).toBe(400);
    expect((await ops.post('/api/imports/mappings', { template_code: 'prices', name: '', mapping: {} })).status).toBe(400);
    expect((await viewer.post('/api/imports/mappings', { template_code: 'prices', name: 'X', mapping: {} })).status).toBe(403);

    const list = await viewer.get('/api/imports/mappings', { template_code: 'prices' });
    expect(list.body.map((m) => m.name)).toEqual(['vendor FEED']);
    expect((await viewer.get('/api/imports/mappings', { template_code: 'transactions' })).body).toEqual([]);

    const res = await uploadBatch(ops, 'prices', priceFile([[sec, '2025-01-06', '10']], ['Instrument', 'Dt', 'Px']), { fileName: 'saved.csv', mappingId: save.body.id });
    expect(res.status).toBe(201);
    expect(res.body.mapping).toEqual({ Instrument: 'security', Dt: 'date', Px: 'close' });

    const put = await ops.put(`/api/imports/mappings/${save.body.id}`, { name: 'Vendor feed v2' });
    expect(put.body).toMatchObject({ name: 'Vendor feed v2', mapping: { Instrument: 'security', Dt: 'date', Px: 'close', Junk: '' } });
    expect((await ops.delete(`/api/imports/mappings/${save.body.id}`)).status).toBe(204);
    expect((await ops.delete(`/api/imports/mappings/${save.body.id}`)).status).toBe(404);
  });

  it('reads semicolon files with a BOM and Excel workbooks', async () => {
    const semi = await uploadBatch(ops, 'prices', `﻿Security;Date;Close\n${sec};07.01.2025;"1.234,50"\n${sec};08-Jan-2025;12,5\n`, { fileName: 'semi.csv' });
    expect(semi.status).toBe(201);
    expect(semi.body).toMatchObject({ total_rows: 2, valid_rows: 0, error_rows: 2 }); // 1.234,50 and 12,5 are not numbers in this product

    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Notes').addRow(['ignore me']);
    const ws = wb.addWorksheet('Px');
    ws.addRow(['Security', 'Date', 'Close']);
    ws.addRow([sec, new Date(Date.UTC(2025, 0, 9)), 251.4]);
    ws.addRow([sec, 45667, 252]); // 10 January 2025 as a bare serial
    const res = await uploadBatch(ops, 'prices', Buffer.from(await wb.xlsx.writeBuffer()), { fileName: 'book.xlsx', options: { sheet: 'px' } });
    expect(res.status).toBe(201);
    const rows = await rowsOf(ops, res.body.id);
    expect(rows.map((r) => [r.row_no, r.status, r.parsed.date, r.parsed.close])).toEqual([[2, 'valid', '2025-01-09', '251.4'], [3, 'valid', '2025-01-10', '252']]);
  });

  it('turns away empty files, unknown templates, missing files and people who may not import', async () => {
    expect((await uploadBatch(ops, 'prices', 'Security,Date,Close\n', { fileName: 'empty.csv' })).status).toBe(400);
    expect((await uploadBatch(ops, 'nope', 'a,b\n1,2\n')).status).toBe(404);
    expect((await ops.raw().post('/api/imports/batches').set('Authorization', `Bearer ${ops.token}`).field('template_code', 'prices')).status).toBe(400);
    expect((await uploadBatch(viewer, 'prices', priceFile([[sec, '2025-01-02', '10']]))).status).toBe(403);
  });
});

describe('the same file twice', () => {
  it('is refused with the earlier batch named, unless an administrator forces it or the earlier batch is deleted', async () => {
    const file = priceFile([[sec, '2025-02-03', '20']]);
    const first = await uploadBatch(ops, 'prices', file, { fileName: 'dup.csv' });
    expect(first.status).toBe(201);

    const second = await uploadBatch(ops2, 'prices', file, { fileName: 'dup-renamed.csv' });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toContain(`already loaded as batch ${first.body.id} ("dup.csv")`);

    // Same bytes under another template are a different thing.
    expect((await sendFile(ops, '/api/imports/inspect', { template: 'prices', content: file })).body.duplicate_of).toMatchObject({ id: first.body.id, file_name: 'dup.csv' });

    expect((await uploadBatch(ops, 'prices', file, { options: { force: true } })).status).toBe(403);
    const forced = await uploadBatch(admin, 'prices', file, { fileName: 'dup.csv', options: { force: true } });
    expect(forced.status).toBe(201);
    expect(forced.body.forced).toBe(true);

    expect((await ops.post(`/api/imports/batches/${first.body.id}/delete`)).status).toBe(200);
    expect((await ops.post(`/api/imports/batches/${forced.body.id}/delete`)).status).toBe(200);
    const third = await uploadBatch(ops, 'prices', file, { fileName: 'dup.csv' });
    expect(third.status).toBe(201);
    expect(third.body.forced).toBe(false);
  });
});

describe('lifecycle and approval', () => {
  it('posts a price batch without approval, records a job run, and leaves error rows behind', async () => {
    const res = await uploadBatch(ops, 'prices', priceFile([[sec, '31/03/2025', '1,234.50'], ['NOPE', '2025-03-31', '5'], [sec, 'soon', '-1'], [sec, '31/03/2025', '9']]), { fileName: 'march.csv' });
    expect(res.body).toMatchObject({ status: 'validated', requires_approval: false, total_rows: 4, valid_rows: 1, error_rows: 3, uploaded_by_name: 'Test User' });
    expect(res.body.first_errors.map((e) => [e.row_no, e.errors.map((x) => `${x.path}: ${x.message}`)])).toEqual([
      [3, ['security: Unknown security "NOPE"']],
      [4, ['date: "soon" is not a date. Use YYYY-MM-DD or DD/MM/YYYY', 'close: Must be greater than zero']],
      [5, ['date: A price for this security, date and source is already on row 2 of this file']],
    ]);
    expect((await ops.post(`/api/imports/batches/${res.body.id}/submit`)).status).toBe(200); // optional for prices
    const back = await query("update import_batch set status = 'validated', submitted_at = null where id = $1", [res.body.id]);
    expect(back.rowCount).toBe(1);

    const post = await ops.post(`/api/imports/batches/${res.body.id}/post`);
    expect(post.status).toBe(200);
    expect(post.body).toMatchObject({ status: 'posted', posted_rows: 1, error_rows: 3, valid_rows: 0, skipped_rows: 0 });
    const price = (await query("select close, source from price where security_id = $1 and date = '2025-03-31'", [base.equity.id])).rows;
    expect(price).toEqual([{ close: '1234.500000', source: 'import' }]);
    const job = (await query("select status, params, summary from job_run where job = 'import_post' order by id desc limit 1")).rows[0];
    expect(job).toMatchObject({ status: 'done', params: { batch_id: res.body.id, template: 'prices' }, summary: { posted: 1, skipped: 0, errors: 3 } });
    expect((await ops.post(`/api/imports/batches/${res.body.id}/post`)).status).toBe(422); // already posted
  });

  it('holds a transaction batch until someone other than the uploader approves it', async () => {
    const up = await uploadBatch(ops, 'transactions', txnFile([[acct, 'DEPOSIT', '', '2024-06-03', '', '', '50000', '', 'LC-1']]), { fileName: 'lc.csv' });
    expect(up.body).toMatchObject({ status: 'validated', requires_approval: true, valid_rows: 1 });
    const id = up.body.id;
    const act = (who, step, body) => who.post(`/api/imports/batches/${id}/${step}`, body);

    expect((await act(ops, 'post')).status).toBe(422); // not approved
    expect((await act(checker, 'approve')).status).toBe(422); // not submitted
    expect((await act(viewer, 'submit')).status).toBe(403);
    expect((await act(ops, 'submit')).body.status).toBe('pending_approval');
    expect((await act(ops, 'post')).body.error.message).toMatch(/waiting for approval/);
    expect((await ops.put(`/api/imports/rows/${(await rowsOf(ops, id))[0].id}`, { values: { narration: 'x' } })).status).toBe(422); // frozen once submitted
    expect((await act(ops2, 'approve')).status).toBe(403); // not a checker
    expect((await act(checker, 'reject')).status).toBe(400); // needs a reason
    const approved = await act(checker, 'approve');
    expect(approved.body).toMatchObject({ status: 'approved', approved_by: checker.user.id, approved_by_name: 'Test User' });
    expect((await query('select count(*)::int as n from txn where batch_id = $1', [id])).rows[0].n).toBe(0);
    const posted = await act(ops, 'post');
    expect(posted.body).toMatchObject({ status: 'posted', posted_rows: 1, posted_by: ops.user.id });
    const txn = (await query('select source, external_ref, net_amount, status from txn where batch_id = $1', [id])).rows;
    expect(txn).toEqual([{ source: 'import', external_ref: 'LC-1', net_amount: '50000.0000', status: 'posted' }]);
    const actions = (await query("select action from audit_log where entity = 'import_batch' and entity_id = $1 order by id", [id])).rows.map((r) => r.action);
    expect(actions).toEqual(['upload', 'submit', 'approve', 'post']);
  });

  it('does not let the uploader approve their own batch, even an administrator, unless self-approval is switched on', async () => {
    const up = await uploadBatch(admin, 'transactions', txnFile([[acct, 'DEPOSIT', '', '2024-06-04', '', '', '100', '', 'SELF-1']]), { fileName: 'self.csv' });
    const id = up.body.id;
    await admin.post(`/api/imports/batches/${id}/submit`);
    const mine = await admin.post(`/api/imports/batches/${id}/approve`);
    expect(mine.status).toBe(403);
    expect(mine.body.error.message).toMatch(/You uploaded this batch/);
    await query("update parameter set value = 'true' where key = 'allow_self_approval'");
    try {
      expect((await admin.post(`/api/imports/batches/${id}/approve`)).status).toBe(200);
    } finally {
      await query("update parameter set value = 'false' where key = 'allow_self_approval'");
    }
    await admin.post(`/api/imports/batches/${id}/delete`);
  });

  it('rejects with a reason, after which the batch cannot be posted and the file can be loaded again', async () => {
    const file = txnFile([[acct, 'DEPOSIT', '', '2024-06-05', '', '', '100', '', 'REJ-1']]);
    const up = await uploadBatch(ops, 'transactions', file, { fileName: 'rej.csv' });
    const id = up.body.id;
    await ops.post(`/api/imports/batches/${id}/submit`);
    const rej = await checker.post(`/api/imports/batches/${id}/reject`, { reason: 'Wrong value date' });
    expect(rej.body).toMatchObject({ status: 'rejected', rejection_reason: 'Wrong value date', rejected_by_name: 'Test User' });
    expect((await ops.post(`/api/imports/batches/${id}/post`)).status).toBe(422);
    expect((await checker.post(`/api/imports/batches/${id}/approve`)).status).toBe(422);
    const again = await uploadBatch(ops, 'transactions', file, { fileName: 'rej.csv' });
    expect(again.status).toBe(201);
    await ops.post(`/api/imports/batches/${again.body.id}/delete`);
  });

  it('lists batches with filters and hides deleted ones unless asked', async () => {
    const all = await viewer.get('/api/imports/batches');
    expect(all.status).toBe(200);
    expect(all.body.rows.every((b) => b.status !== 'deleted')).toBe(true);
    expect(all.body.rows[0].id).toBeGreaterThan(all.body.rows.at(-1).id);
    const posted = await viewer.get('/api/imports/batches', { status: 'posted', template_code: 'transactions' });
    expect(posted.body.rows.map((b) => b.file_name)).toEqual(['lc.csv']);
    expect(posted.body.rows[0]).toMatchObject({ template_name: 'Transactions', uploaded_by_name: 'Test User', posted_rows: 1 });
    expect((await viewer.get('/api/imports/batches', { status: 'deleted' })).body.total).toBeGreaterThan(0);
    expect((await viewer.get('/api/imports/batches', { q: 'march' })).body.rows.map((b) => b.file_name)).toEqual(['march.csv']);
    expect((await viewer.get('/api/imports/batches/999999')).status).toBe(404);
  });
});

describe('failure isolation and undo', () => {
  let account; let equity; let batch;

  it('keeps posting when one row fails, and marks only that row', async () => {
    account = await makeAccount({ name: 'Isolation account' });
    equity = await makeSecurity({ name: 'Beta Works' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-07-01', gross_amount: '10000' });
    await postTxn({ account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-07-02', quantity: '10', price: '100' });
    // Before: 10 held, cash 9000.

    const file = txnFile([
      [account.code, 'SELL', equity.code, '2024-08-20', '500', '12', '', '', 'ISO-3'], // more than is held: fails at posting
      [account.code, 'BUY', equity.code, '2024-08-10', '100', '10', '', '5', 'ISO-2'],
      [account.code, 'DEPOSIT', '', '2024-08-01', '', '', '5000', '', 'ISO-1'],
      [account.code, 'SELL', equity.code, '2024-08-25', '-40', '12', '', '', 'ISO-4'],
    ]);
    // dry_run off, so the problem is only found while posting.
    batch = await loadApproved(ops, checker, 'transactions', file, { fileName: 'iso.csv', options: { dry_run: false } });
    expect(batch).toMatchObject({ status: 'posted', posted_rows: 3, error_rows: 1, skipped_rows: 0 });
    const rows = await rowsOf(ops, batch.id);
    expect(rows.map((r) => [r.row_no, r.status])).toEqual([[2, 'error'], [3, 'posted'], [4, 'posted'], [5, 'posted']]);
    expect(rows[0].errors[0].message).toMatch(/held/);
    expect(rows[1].created_ref).toMatchObject({ entity: 'txn' });

    // Posted in trade-date order whatever the file order: deposit, buy, sell.
    const txns = (await query('select external_ref, trade_date, quantity, net_amount from txn where batch_id = $1 order by id', [batch.id])).rows;
    expect(txns).toEqual([
      { external_ref: 'ISO-1', trade_date: '2024-08-01', quantity: '0.000000', net_amount: '5000.0000' },
      { external_ref: 'ISO-2', trade_date: '2024-08-10', quantity: '100.000000', net_amount: '-1005.0000' },
      { external_ref: 'ISO-4', trade_date: '2024-08-25', quantity: '40.000000', net_amount: '480.0000' },
    ]);
    const held = await holdingsAsOf(db, [account.id], '2024-12-31');
    expect(held.map((h) => h.quantity)).toEqual(['70.000000']);
    expect((await cashBalance(db, [account.id], '2024-12-31'))[0].balance).toBe('13475.0000'); // 9000 + 5000 - 1005 + 480
  });

  it('finds the same problem at validation when the dry run is on', async () => {
    const up = await uploadBatch(ops, 'transactions', txnFile([[account.code, 'SELL', equity.code, '2024-09-20', '500', '12', '', '', 'DRY-1'], [account.code, 'SELL', equity.code, '2024-09-21', '5', '12', '', '', 'ISO-4']]), { fileName: 'dry.csv' });
    expect(up.body).toMatchObject({ valid_rows: 1, error_rows: 1 });
    const rows = await rowsOf(ops, up.body.id);
    expect(rows[0]).toMatchObject({ status: 'error' });
    expect(rows[0].errors[0].message).toMatch(/held/);
    // A reference that is already in the books is a warning, not an error: the row will be skipped.
    expect(rows[1].status).toBe('valid');
    expect(rows[1].errors).toEqual([expect.objectContaining({ path: 'external_ref', warning: true })]);
    expect((await query("select count(*)::int as n from txn where external_ref = 'DRY-1'")).rows[0].n).toBe(0); // the dry run left nothing
    await ops.post(`/api/imports/batches/${up.body.id}/delete`);
  });

  it('deleting the posted batch reverses its transactions: holdings and cash are back to before', async () => {
    expect((await viewer.post(`/api/imports/batches/${batch.id}/delete`)).status).toBe(403);
    const del = await ops.post(`/api/imports/batches/${batch.id}/delete`);
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ status: 'deleted', undone: 3, deleted_by: ops.user.id });
    const held = await holdingsAsOf(db, [account.id], '2024-12-31');
    expect(held.map((h) => [h.quantity, h.cost])).toEqual([['10.000000', '1000.0000']]);
    expect((await cashBalance(db, [account.id], '2024-12-31'))[0].balance).toBe('9000.0000');
    const left = (await query("select count(*)::int as n from txn where batch_id = $1 and status = 'posted'", [batch.id])).rows[0].n;
    expect(left).toBe(0);
    expect((await rowsOf(ops, batch.id)).map((r) => r.status)).toEqual(['error', 'deleted', 'deleted', 'deleted']);
    expect((await ops.post(`/api/imports/batches/${batch.id}/delete`)).status).toBe(422);
  });

  it('refuses to delete, changing nothing, when a later sale depends on an imported purchase', async () => {
    const file = txnFile([[account.code, 'BUY', equity.code, '2024-10-01', '50', '10', '', '', 'DEP-1'], [account.code, 'DEPOSIT', '', '2024-10-01', '', '', '100', '', 'DEP-2']]);
    const b = await loadApproved(ops, checker, 'transactions', file, { fileName: 'dep.csv' });
    expect(b.posted_rows).toBe(2);
    const sale = await postTxn({ account_id: account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-10-05', quantity: '55', price: '11' });
    const del = await ops.post(`/api/imports/batches/${b.id}/delete`);
    expect(del.status).toBe(422);
    expect(del.body.error.message).toMatch(/row 2 could not be undone\. Nothing was changed/);
    expect(del.body.error.details).toEqual([expect.objectContaining({ path: 'row 2', row_no: 2 })]);
    expect((await query("select count(*)::int as n from txn where batch_id = $1 and status = 'posted'", [b.id])).rows[0].n).toBe(2); // the deposit was not reversed either
    expect((await ops.get(`/api/imports/batches/${b.id}`)).body.status).toBe('posted');
    // Take the sale away and the delete goes through.
    const { withTx } = await import('../../db.js');
    const { reverseTransaction } = await import('../transactions/service.js');
    await withTx((tx) => reverseTransaction(tx, sale.txn.id, null, 'test'));
    expect((await ops.post(`/api/imports/batches/${b.id}/delete`)).body).toMatchObject({ status: 'deleted', undone: 2 });
  });

  it('deleting a posted price batch removes new prices and puts replaced ones back', async () => {
    const s2 = await makeSecurity({ name: 'Gamma Mills' });
    await query("insert into price (security_id, date, source, close) values ($1, '2025-05-02', 'import', 77)", [s2.id]);
    const up = await uploadBatch(ops, 'prices', priceFile([[s2.code, '2025-05-02', '80'], [s2.code, '2025-05-03', '81']]), { fileName: 'undo-px.csv' });
    await ops.post(`/api/imports/batches/${up.body.id}/post`);
    const prices = () => query('select date, close from price where security_id = $1 order by date', [s2.id]).then((r) => r.rows);
    expect(await prices()).toEqual([{ date: '2025-05-02', close: '80.000000' }, { date: '2025-05-03', close: '81.000000' }]);
    expect((await rowsOf(ops, up.body.id)).map((r) => r.created_ref.action)).toEqual(['updated', 'created']);
    expect((await ops.post(`/api/imports/batches/${up.body.id}/delete`)).body.undone).toBe(2);
    expect(await prices()).toEqual([{ date: '2025-05-02', close: '77.000000' }]);
  });
});

describe('errors and corrections', () => {
  let id;

  it('downloads the rows with errors as they were in the file, with an Errors column', async () => {
    const up = await uploadBatch(ops, 'prices', csvOf([
      ['Security', 'Date', 'Close', 'Comment'],
      [sec, '2025-06-02', '10', 'fine'],
      ['MISSING1', '2025-06-02', '1,00', 'bad, twice'],
      [sec, '', '12', ''],
    ]), { fileName: 'fix.csv' });
    id = up.body.id;
    expect(up.body).toMatchObject({ valid_rows: 1, error_rows: 2 });
    const res = await viewer.get(`/api/imports/batches/${id}/errors.csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(`import-${id}-errors.csv`);
    expect(res.text).toBe(
      'Security,Date,Close,Comment,Errors\n'
      + 'MISSING1,2025-06-02,"1,00","bad, twice","Close: ""1,00"" is not a number; Security code or ISIN: Unknown security ""MISSING1"""\n'
      + `${sec},,12,,Date: Required\n`,
    );
  });

  it('filters rows by status and pages them', async () => {
    const errors = await ops.get(`/api/imports/batches/${id}/rows`, { status: 'error' });
    expect(errors.body).toMatchObject({ total: 2, page: 1 });
    expect(errors.body.rows.map((r) => r.row_no)).toEqual([3, 4]);
    const page2 = await ops.get(`/api/imports/batches/${id}/rows`, { pageSize: 2, page: 2 });
    expect(page2.body.rows.map((r) => r.row_no)).toEqual([4]);
  });

  it('corrects a row in place and validates it again', async () => {
    const [bad, blank] = await rowsOf(ops, id, 'error');
    const half = await ops.put(`/api/imports/rows/${bad.id}`, { values: { close: '100' } });
    expect(half.status).toBe(200);
    expect(half.body.row).toMatchObject({ status: 'error', errors: [{ path: 'security', message: 'Unknown security "MISSING1"' }] });
    expect(half.body.batch).toMatchObject({ valid_rows: 1, error_rows: 2 });

    const fixed = await ops.put(`/api/imports/rows/${bad.id}`, { values: { security: sec, date: '03/06/2025' } });
    expect(fixed.body.row).toMatchObject({ status: 'valid', errors: [], raw: { Security: sec, Date: '03/06/2025', Close: '100', Comment: 'bad, twice' } });
    expect(fixed.body.row.parsed).toMatchObject({ security_id: base.equity.id, date: '2025-06-03', close: '100' });
    expect(fixed.body.batch).toMatchObject({ valid_rows: 2, error_rows: 1 });

    // A field the file had no column for gets a heading of its own.
    const src = await ops.put(`/api/imports/rows/${blank.id}`, { values: { date: '2025-06-04', source: 'vendor' } });
    expect(src.body.row).toMatchObject({ status: 'valid', raw: { Source: 'vendor' }, parsed: { source: 'vendor' } });
    expect(src.body.batch.headers).toEqual(['Security', 'Date', 'Close', 'Comment', 'Source']);
    expect(src.body.batch.mapping).toMatchObject({ Source: 'source' });

    expect((await ops.put(`/api/imports/rows/${bad.id}`, { values: { nope: '1' } })).status).toBe(400);
    expect((await viewer.put(`/api/imports/rows/${bad.id}`, { values: { close: '1' } })).status).toBe(403);
    expect((await ops.put('/api/imports/rows/99999999', { values: { close: '1' } })).status).toBe(404);

    const post = await ops.post(`/api/imports/batches/${id}/post`);
    expect(post.body).toMatchObject({ posted_rows: 3, error_rows: 0 });
    const stored = (await query("select date, close, source from price where security_id = $1 and date between '2025-06-02' and '2025-06-04' order by date", [base.equity.id])).rows;
    expect(stored).toEqual([
      { date: '2025-06-02', close: '10.000000', source: 'import' }, { date: '2025-06-03', close: '100.000000', source: 'import' }, { date: '2025-06-04', close: '12.000000', source: 'vendor' },
    ]);
    expect((await ops.put(`/api/imports/rows/${bad.id}`, { values: { close: '1' } })).status).toBe(422); // posted batches are closed
  });

  it('validates a whole batch again once the missing master exists', async () => {
    const up = await uploadBatch(ops, 'prices', priceFile([['LATECODE', '2025-06-10', '5'], [sec, '2025-06-10', '6']]), { fileName: 'late.csv' });
    expect(up.body).toMatchObject({ valid_rows: 1, error_rows: 1 });
    await makeSecurity({ code: 'LATECODE', name: 'Late Listing' });
    const res = await ops.post(`/api/imports/batches/${up.body.id}/validate`);
    expect(res.body).toMatchObject({ status: 'validated', valid_rows: 2, error_rows: 0, first_errors: [] });
  });

  it('refuses the import routes to a user with a restricted coverage, and the service still marks rows outside it', async () => {
    const other = await makeAccount({ name: 'Out of reach' });
    const scoped = await loginAs('operations');
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [scoped.user.id, base.account.id]);
    const file = csvOf([['Account', 'Date', 'Amount'], [acct, '2024-06-20', '10'], [other.code, '2024-06-20', '10']]);
    expect((await uploadBatch(scoped, 'opening_cash', file, { fileName: 'scope.csv' })).status).toBe(403);
    // Called directly (not through a route), the framework still refuses rows for accounts outside the coverage.
    const batch = await withTx((tx) => createBatch(tx, { template_code: 'opening_cash', file_name: 'scope.csv', buffer: Buffer.from(file) }, scoped.user));
    expect(batch).toMatchObject({ valid_rows: 1, error_rows: 1 });
    const { rows } = await listRows(db, batch.id, { status: 'error' });
    expect(rows[0].errors[0].message).toBe(`Account ${other.code} is outside the accounts you cover`);
  });
});

describe('volume', () => {
  it('validates and posts a 5,000-row price file with a bounded number of queries', async () => {
    const codes = Array.from({ length: 50 }, (_, i) => `VOL${String(i).padStart(3, '0')}`);
    await query(
      `insert into security (code, name, security_type_id, security_subtype_id)
       select c, 'Volume ' || c, st.security_type_id, st.id from unnest($1::text[]) c, security_subtype st where st.code = 'EQ_LISTED'`,
      [codes],
    );
    const lines = [['Security', 'Date', 'Close']];
    for (let d = 0; d < 100; d++) {
      const date = new Date(Date.UTC(2023, 0, 1 + d)).toISOString().slice(0, 10);
      for (const [i, c] of codes.entries()) lines.push([c, date, (100 + i + d / 100).toFixed(2)]);
    }
    expect(lines.length).toBe(5001);

    let count = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function counted(...args) {
      count++;
      return original.apply(this, args);
    };
    let uploadQueries; let postQueries; let up; let post;
    const started = Date.now();
    try {
      up = await uploadBatch(ops, 'prices', csvOf(lines), { fileName: 'volume.csv' });
      uploadQueries = count;
      count = 0;
      post = await ops.post(`/api/imports/batches/${up.body.id}/post`);
      postQueries = count;
    } finally {
      pg.Client.prototype.query = original;
    }
    const elapsed = Date.now() - started;

    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ total_rows: 5000, valid_rows: 5000, error_rows: 0 });
    expect(post.body).toMatchObject({ status: 'posted', posted_rows: 5000, error_rows: 0 });
    expect((await query("select count(*)::int as n from price p join security s on s.id = p.security_id where s.code like 'VOL%'")).rows[0].n).toBe(5000);
    // Validation: one lookup query for 5,000 rows and five row inserts of 1,000, plus fixed overhead. Nothing per row.
    expect(uploadQueries).toBeLessThan(40);
    // Posting: savepoint, upsert, release per row; row statuses written back in chunks.
    expect(postQueries).toBeLessThan(5000 * 3 + 60);
    expect(elapsed).toBeLessThan(60000);
  }, 120000);
});
