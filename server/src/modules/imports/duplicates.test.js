// The same row in two batches, and versions of saved mappings.
import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, loginAs, resetDb, seedBasics } from '../../../test/helpers.js';
import { businessKeyOf } from './service.js';
import { getTemplate } from './templates/registry.js';
import { csvOf, loadApproved, removeBatch, rowsOf, uploadBatch } from './testkit.js';

let base; let ops; let checker; let admin; let viewer; let acct; let sec;

const TXN_HEAD = ['Account', 'Type', 'Security', 'Trade date', 'Quantity', 'Price', 'Gross amount', 'Brokerage', 'External ref'];
const txnFile = (rows) => csvOf([TXN_HEAD, ...rows]);
const deposit = (date, amount, ref = '') => [acct, 'DEPOSIT', '', date, '', '', amount, '', ref];
const duplicatesOf = (row) => (row.errors || []).filter((e) => e.duplicate);

beforeAll(async () => {
  await resetDb();
  await query("update parameter set value = 'true' where key = 'second_approval_required'");
  base = await seedBasics();
  acct = base.account.code;
  sec = base.equity.code;
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  admin = await api();
  viewer = await loginAs('viewer');
});

describe('the business key of a row', () => {
  it('is the same for the same posting however the figures are written, and absent when the row has a reference or an error', () => {
    const handler = getTemplate('transactions');
    const row = (parsed, errors = []) => ({ parsed: { account_id: 7, type: 'DEPOSIT', trade_date: '2024-06-03', gross_amount: '50000', ...parsed }, errors });
    const key = businessKeyOf(handler, row({}));
    expect(key).toMatch(/^[0-9a-f]{40}$/);
    expect(businessKeyOf(handler, row({ gross_amount: '50000.00' }))).toBe(key);
    expect(businessKeyOf(handler, row({ gross_amount: '50001' }))).not.toBe(key);
    expect(businessKeyOf(handler, row({ trade_date: '2024-06-04' }))).not.toBe(key);
    expect(businessKeyOf(handler, row({ account_id: 8 }))).not.toBe(key);
    expect(businessKeyOf(handler, row({ external_ref: 'UTR1' }))).toBeNull();
    expect(businessKeyOf(handler, row({}, [{ path: 'type', message: 'Unknown' }]))).toBeNull();
    expect(businessKeyOf(handler, row({}, [{ path: '', message: 'A note', warning: true }]))).toBe(key);
    // Templates without a business key are not compared at all.
    expect(businessKeyOf(getTemplate('benchmark_values'), row({}))).toBeNull();
  });
});

describe('the same row in two batches', () => {
  let first;

  it('nothing is flagged in a first file, except a row that says the same as an earlier row of that file', async () => {
    const up = await uploadBatch(ops, 'transactions', txnFile([deposit('2024-06-03', '50000'), deposit('2024-06-04', '75000'), deposit('2024-06-03', '50000.00'), deposit('2024-06-05', '100', 'UTR-1')]), { fileName: 'june.csv' });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ valid_rows: 4, error_rows: 0, duplicate_rows: 1 });
    const rows = await rowsOf(ops, up.body.id);
    expect(rows.map((r) => duplicatesOf(r).length)).toEqual([0, 0, 1, 0]);
    expect(duplicatesOf(rows[2])[0]).toMatchObject({ warning: true, message: 'Says the same as row 2 of this file.', duplicate_of: { batch_id: up.body.id, row_no: 2 } });
    // A warning does not stop the row: a person decides.
    expect(rows[2].status).toBe('valid');
    expect((await removeBatch(ops, checker, up.body.id)).status).toBe(200);
    first = await loadApproved(ops, checker, 'transactions', txnFile([deposit('2024-06-03', '50000'), deposit('2024-06-04', '75000'), deposit('2024-06-05', '100', 'UTR-1')]), { fileName: 'june-first.csv' });
    expect(first).toMatchObject({ status: 'posted', posted_rows: 3, duplicate_rows: 0 });
  });

  it('a later file that repeats a posted row is flagged on that row, naming the earlier batch and row', async () => {
    const up = await uploadBatch(ops, 'transactions', txnFile([deposit('2024-06-06', '20000'), deposit('2024-06-04', '75000.0'), deposit('2024-06-05', '100', 'UTR-2')]), { fileName: 'june-second.csv' });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ valid_rows: 3, duplicate_rows: 1 });
    const rows = await rowsOf(ops, up.body.id);
    expect(rows.map((r) => duplicatesOf(r).length)).toEqual([0, 1, 0]);
    expect(duplicatesOf(rows[1])[0]).toMatchObject({
      path: '', warning: true, duplicate_of: { batch_id: first.id, row_no: 3 },
      message: `Looks the same as row 3 of batch ${first.id} ("june-first.csv"), which is already posted. Check that this is not a second copy before posting.`,
    });
    const only = await ops.get(`/api/imports/batches/${up.body.id}/rows`, { duplicates: '1' });
    expect(only.body.rows.map((r) => r.row_no)).toEqual([3]);
    expect(only.body.total).toBe(1);

    // Correcting the row to another amount clears the flag; correcting it back raises it again.
    const fixed = await ops.put(`/api/imports/rows/${rows[1].id}`, { values: { gross_amount: '76000' } });
    expect(duplicatesOf(fixed.body.row)).toEqual([]);
    expect((await ops.get(`/api/imports/batches/${up.body.id}`)).body.duplicate_rows).toBe(0);
    const back = await ops.put(`/api/imports/rows/${rows[1].id}`, { values: { gross_amount: '75000' } });
    expect(duplicatesOf(back.body.row)).toHaveLength(1);
    // Correcting a row into a copy of another row of the same file is flagged too.
    const copy = await ops.put(`/api/imports/rows/${rows[1].id}`, { values: { gross_amount: '20000', trade_date: '2024-06-06' } });
    expect(duplicatesOf(copy.body.row)[0].message).toBe('Says the same as row 2 of this file.');
    await ops.put(`/api/imports/rows/${rows[1].id}`, { values: { gross_amount: '75000', trade_date: '2024-06-04' } });
    expect((await ops.post(`/api/imports/batches/${up.body.id}/delete`)).status).toBe(200);
  });

  it('another transaction template that would post the same thing is compared as well', async () => {
    const flows = csvOf([['Account', 'Date', 'Amount in', 'Amount out'], [acct, '2024-06-03', '50000', ''], [acct, '2024-06-03', '', '50000']]);
    const up = await uploadBatch(ops, 'capital_flows', flows, { fileName: 'flows.csv' });
    expect(up.status).toBe(201);
    const rows = await rowsOf(ops, up.body.id);
    // The deposit is the one in the transactions file; the withdrawal of the same amount is something else.
    expect(rows.map((r) => duplicatesOf(r).length)).toEqual([1, 0]);
    expect(duplicatesOf(rows[0])[0].duplicate_of).toEqual({ batch_id: first.id, row_no: 2 });
    expect((await ops.post(`/api/imports/batches/${up.body.id}/delete`)).status).toBe(200);
  });

  it('once the earlier batch is deleted the row is no longer a copy of anything', async () => {
    const up = await uploadBatch(ops, 'transactions', txnFile([deposit('2024-06-03', '50000'), deposit('2024-07-01', '1')]), { fileName: 'june-third.csv' });
    expect(up.body.duplicate_rows).toBe(1);
    expect((await removeBatch(ops, checker, first.id)).status).toBe(200);
    const again = await ops.post(`/api/imports/batches/${up.body.id}/validate`);
    expect(again.body).toMatchObject({ valid_rows: 2, duplicate_rows: 0 });
    expect((await rowsOf(ops, up.body.id)).every((r) => duplicatesOf(r).length === 0)).toBe(true);
    // Rows keep their key in the table, for the next batch to be compared with.
    const keys = (await query('select business_key from import_row where batch_id = $1 order by row_no', [up.body.id])).rows;
    expect(keys.every((r) => /^[0-9a-f]{40}$/.test(r.business_key))).toBe(true);
    expect((await ops.post(`/api/imports/batches/${up.body.id}/delete`)).status).toBe(200);
  });

  it('templates without a business key store none', async () => {
    const up = await uploadBatch(ops, 'benchmark_values', csvOf([['Benchmark', 'Date', 'Value'], ['NOPE', '2024-06-03', '100']]), { fileName: 'bm.csv' });
    expect(up.status).toBe(201);
    expect(up.body.duplicate_rows).toBe(0);
    expect((await query('select business_key from import_row where batch_id = $1', [up.body.id])).rows.every((r) => r.business_key === null)).toBe(true);
  });
});

describe('versions of a saved mapping', () => {
  const HEAD = ['Client', 'Kind', 'Scrip', 'Dt', 'Qty', 'Px', 'Value'];
  const v1 = { Client: 'account', Kind: 'type', Dt: 'trade_date', Value: 'gross_amount' };
  const v2 = { ...v1, Scrip: 'security', Qty: 'quantity', Px: 'price' };
  const file = (rows) => csvOf([HEAD, ...rows]);
  let saved;

  it('saving a changed mapping under the same name is a new version, and the earlier one is kept', async () => {
    saved = (await ops.post('/api/imports/mappings', { template_code: 'transactions', name: 'Broker file', mapping: v1 })).body;
    expect(saved.version).toBe(1);
    const same = await ops.post('/api/imports/mappings', { template_code: 'transactions', name: 'broker FILE', mapping: v1 });
    expect(same.body).toMatchObject({ id: saved.id, version: 1 });
    const renamed = await ops.put(`/api/imports/mappings/${saved.id}`, { name: 'Broker contract file' });
    expect(renamed.body).toMatchObject({ version: 1, name: 'Broker contract file' });

    const first = await uploadBatch(ops, 'transactions', file([[acct, 'DEPOSIT', '', '2024-08-01', '', '', '1000']]), { fileName: 'm1.csv', mappingId: saved.id });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ mapping_id: saved.id, mapping_name: 'Broker contract file', mapping_version: 1 });
    expect(first.body.options.mapping_adjusted).toBeUndefined();

    const changed = await ops.post('/api/imports/mappings', { template_code: 'transactions', name: 'Broker contract file', mapping: v2 });
    expect(changed.body).toMatchObject({ id: saved.id, version: 2 });
    const put = await ops.put(`/api/imports/mappings/${saved.id}`, { mapping: { ...v2, Px: '' } });
    expect(put.body.version).toBe(3);

    const second = await uploadBatch(ops, 'transactions', file([[acct, 'DEPOSIT', '', '2024-08-02', '', '', '2000']]), { fileName: 'm2.csv', mappingId: saved.id });
    expect(second.body).toMatchObject({ mapping_id: saved.id, mapping_version: 3 });
    // The first batch still says which version it was loaded with.
    expect((await ops.get(`/api/imports/batches/${first.body.id}`)).body.mapping_version).toBe(1);

    const versions = await ops.get(`/api/imports/mappings/${saved.id}/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body).toMatchObject({ id: saved.id, name: 'Broker contract file', version: 3 });
    expect(versions.body.versions.map((v) => [v.version, v.batches, v.saved_by])).toEqual([[3, 1, ops.user.name], [2, 0, ops.user.name], [1, 1, ops.user.name]]);
    expect(versions.body.versions[2].mapping).toEqual(v1);
    expect(versions.body.versions[0].mapping).toEqual({ ...v2, Px: '' });
    const log = (await query("select action, before, after from audit_log where entity = 'import_mapping' and entity_id = $1 order by id", [saved.id])).rows;
    expect(log.map((l) => [l.action, l.after.version])).toEqual([['save', 1], ['update', 1], ['save', 2], ['update', 3]]);
    expect(log[2].before).toMatchObject({ version: 1, mapping: v1 });
    const upload = (await query("select after from audit_log where entity = 'import_batch' and entity_id = $1 and action = 'upload'", [second.body.id])).rows[0];
    expect(upload.after).toMatchObject({ mapping_id: saved.id, mapping_version: 3 });
  });

  it('a file loaded with a saved mapping that was changed on the screen says so', async () => {
    const adjusted = await uploadBatch(ops, 'transactions', file([[acct, 'DEPOSIT', '', '2024-08-03', '', '', '3000']]), {
      fileName: 'm3.csv', mappingId: saved.id, mapping: { Client: 'account', Kind: 'type', Scrip: '', Dt: 'trade_date', Qty: '', Px: '', Value: 'gross_amount' },
    });
    expect(adjusted.status).toBe(201);
    expect(adjusted.body).toMatchObject({ mapping_id: saved.id, mapping_version: 3, options: { mapping_adjusted: true } });
    const exact = await uploadBatch(ops, 'transactions', file([[acct, 'DEPOSIT', '', '2024-08-04', '', '', '4000']]), {
      fileName: 'm4.csv', mappingId: saved.id, mapping: { Client: 'account', Kind: 'type', Scrip: 'security', Dt: 'trade_date', Qty: 'quantity', Px: '', Value: 'gross_amount' },
    });
    expect(exact.body.options.mapping_adjusted).toBeUndefined();
    const none = await uploadBatch(ops, 'transactions', file([[acct, 'DEPOSIT', '', '2024-08-05', '', '', '5000']]), { fileName: 'm5.csv', mapping: v1 });
    expect(none.body).toMatchObject({ mapping_id: null, mapping_version: null });
  });

  it('a mapping of another template, or one that does not exist, is refused; versions are for people who see the whole firm', async () => {
    const other = await uploadBatch(ops, 'prices', csvOf([['Security', 'Date', 'Close'], [sec, '2024-08-01', '10']]), { fileName: 'p.csv', mappingId: saved.id });
    expect(other.status).toBe(400);
    expect((await ops.get('/api/imports/mappings/999999/versions')).status).toBe(404);
    expect((await viewer.get(`/api/imports/mappings/${saved.id}/versions`)).status).toBe(200);
    const limited = await loginAs('operations');
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [limited.user.id, base.account.id]);
    expect((await limited.get(`/api/imports/mappings/${saved.id}/versions`)).status).toBe(403);
    // Deleting the mapping keeps its history for the batches that used it.
    expect((await admin.delete(`/api/imports/mappings/${saved.id}`)).status).toBe(204);
    expect((await query('select count(*)::int as n from import_mapping_version where mapping_id = $1', [saved.id])).rows[0].n).toBe(3);
  });
});
