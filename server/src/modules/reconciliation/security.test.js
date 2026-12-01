// Security behaviour of reconciliation: roles, per-client isolation of runs and breaks, exports and audit.
import { parse } from 'csv-parse/sync';
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { loginAs, makeAccount, makeCustodian, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { csvOf, uploadBatch } from '../imports/testkit.js';

const db = { query };
let ops; let viewer; let scoped; let a; let b; let alpha; let batch; let run; let breakA; let breakB; let txnRun;

// Account A holds 100 ALPHA and account B holds 30; the custodian reports 90 and 25, so each account has one break.
beforeAll(async () => {
  await resetDb();
  await seedBasics();
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  a = await makeAccount({ code: 'SECA', name: 'Inside Client' });
  b = await makeAccount({ code: 'SECB', name: 'Outside Client' });
  alpha = await makeSecurity({ code: 'ALPHA', name: 'Alpha Industries', isin: 'INE000A01010' });
  const custodian = await makeCustodian();
  await query("insert into account_custody (account_id, custodian_id, client_id) values ($1, $3, '1200000000000001'), ($2, $3, '1200000000000002')", [a.id, b.id, custodian.id]);
  for (const [account, qty, ref] of [[a, '100', 'REF-A'], [b, '30', 'REF-B']]) {
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-03-01', gross_amount: '100000' });
    await postTxn({ account_id: account.id, type: 'BUY', trade_date: '2025-03-03', security_id: alpha.id, quantity: qty, price: '10', external_ref: ref });
  }
  const up = await uploadBatch(ops, 'custodian_holdings', csvOf([
    ['Account', 'Security', 'Quantity', 'As-of date'], ['SECA', 'ALPHA', '90', '2025-03-31'], ['SECB', 'ALPHA', '25', '2025-03-31'],
  ]), { fileName: 'holdings.csv' });
  batch = up.body;
  run = (await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id })).body;
  const rows = (await ops.get('/api/recon/breaks', { run_id: run.id })).body.rows;
  breakA = rows.find((r) => r.account_id === a.id);
  breakB = rows.find((r) => r.account_id === b.id);

  // A transactions statement whose references were typed by whoever made the file.
  const txns = await uploadBatch(ops, 'custodian_transactions', csvOf([
    ['Account', 'Security', 'Trade date', 'Quantity', 'Reference'],
    ['SECA', 'ALPHA', '2025-03-04', '5', '=HYPERLINK("http://example.invalid","x")'],
    ['SECA', 'ALPHA', '2025-03-05', '6', '-7'],
    ['SECB', 'ALPHA', '2025-03-06', '7', '@SUM(A1)'],
  ]), { fileName: 'txns.csv' });
  txnRun = (await ops.post('/api/recon/runs', { kind: 'transactions', batch_id: txns.body.id, from: '2025-03-04', to: '2025-03-06' })).body;

  scoped = await loginAs('operations');
  await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: a.id });
});

describe('roles', () => {
  it('a viewer starts, reruns and changes nothing', async () => {
    expect(run.break_count).toBe(2);
    const refused = [
      await viewer.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id }),
      await viewer.post(`/api/recon/runs/${run.id}/rerun`),
      await viewer.put(`/api/recon/breaks/${breakA.id}`, { status: 'resolved', note: 'x' }),
      await viewer.post('/api/recon/breaks/bulk', { ids: [breakA.id], status: 'resolved', note: 'x' }),
    ];
    expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    for (const role of ['checker', 'relationship_manager', 'fund_manager', 'dealer', 'compliance']) {
      const client = await loginAs(role);
      expect((await client.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id })).status, role).toBe(403);
      expect((await client.post('/api/recon/breaks/bulk', { ids: [breakA.id], status: 'resolved', note: 'x' })).status, role).toBe(403);
    }
    expect((await query("select count(*)::int as n from recon_break where status <> 'open'")).rows[0].n).toBe(0);
  });

  it('the reconciliation reports are for the people who do reconciliation', async () => {
    for (const code of ['recon-open-breaks', 'recon-holdings-statement']) {
      expect((await viewer.post(`/api/reports/${code}/run`, { from: '2025-01-01' })).status, code).toBe(403);
      expect((await ops.post(`/api/reports/${code}/run`, { from: '2025-01-01' })).status, code).toBe(200);
      // Every client's breaks: not for a user limited to some clients, whatever their role.
      expect((await scoped.post(`/api/reports/${code}/run`, { from: '2025-01-01' })).status, code).toBe(403);
    }
  });
});

describe('per-client isolation', () => {
  it('a user limited to some clients cannot read, start or rerun runs: a run compares a whole statement', async () => {
    for (const url of ['/api/recon/runs', `/api/recon/runs/${run.id}`, `/api/recon/runs/${run.id}/breaks.csv`]) {
      const res = await scoped.get(url);
      expect(res.status, url).toBe(403);
      expect(JSON.stringify(res.body) + (res.text || '')).not.toContain('Outside Client');
    }
    expect((await scoped.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id })).status).toBe(403);
    expect((await scoped.post(`/api/recon/runs/${run.id}/rerun`)).status).toBe(403);
    expect((await query('select count(*)::int as n from recon_run')).rows[0].n).toBe(2);
  });

  it('they see and resolve the breaks of their own clients only', async () => {
    const list = await scoped.get('/api/recon/breaks', { run_id: run.id });
    expect(list.status).toBe(200);
    expect(list.body.rows.map((r) => r.account_code)).toEqual(['SECA']);
    expect(list.body.total).toBe(1);
    expect((await scoped.get('/api/recon/breaks')).body.rows.every((r) => r.account_id === a.id)).toBe(true);
    expect((await scoped.get('/api/recon/breaks', { account_id: b.id })).body).toMatchObject({ rows: [], total: 0 });
    expect((await scoped.get('/api/recon/breaks', { q: 'Outside' })).body).toMatchObject({ rows: [], total: 0 });

    // Somebody else's break answers exactly like one that does not exist, alone or hidden in a list of ids.
    expect((await scoped.put(`/api/recon/breaks/${breakB.id}`, { status: 'resolved', note: 'reach' })).status).toBe(404);
    expect((await scoped.put('/api/recon/breaks/987654321', { status: 'resolved', note: 'reach' })).status).toBe(404);
    expect((await scoped.post('/api/recon/breaks/bulk', { ids: [breakA.id, breakB.id], status: 'resolved', note: 'reach' })).status).toBe(404);
    expect((await query('select status, note from recon_break where id = any($1) order by id', [[breakA.id, breakB.id]])).rows).toEqual([{ status: 'open', note: null }, { status: 'open', note: null }]);

    const mine = await scoped.put(`/api/recon/breaks/${breakA.id}`, { status: 'explained', note: 'In transit' });
    expect(mine.body).toMatchObject({ status: 'explained', resolved_by: scoped.user.id });
    expect((await query("select action, user_id from audit_log where entity = 'recon_break' and entity_id = $1", [breakA.id])).rows).toEqual([{ action: 'explain', user_id: scoped.user.id }]);
    await ops.put(`/api/recon/breaks/${breakA.id}`, { status: 'open' });
  });
});

describe('input handling', () => {
  it('changes a break through status and note only, with bounded input', async () => {
    const res = await ops.put(`/api/recon/breaks/${breakA.id}`, {
      status: 'explained', note: 'Timing', resolved_by: viewer.user.id, account_id: b.id, recon_run_id: txnRun.id, difference: '0', break_type: 'price', created_by: viewer.user.id, id: breakB.id,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: breakA.id, status: 'explained', resolved_by: ops.user.id, account_id: a.id, recon_run_id: run.id, break_type: 'quantity', difference: '10.000000' });
    expect((await query('select status from recon_break where id = $1', [breakB.id])).rows[0].status).toBe('open');
    expect((await ops.put(`/api/recon/breaks/${breakA.id}`, { status: 'explained', note: 'x'.repeat(5000) })).status).toBe(400);
    expect((await ops.put(`/api/recon/breaks/${breakA.id}`, { status: 'explained', note: { text: 'x' } })).status).toBe(400);
    expect((await ops.put(`/api/recon/breaks/${breakA.id}`, { status: ['open'], note: 'x' })).status).toBe(400);
    expect((await ops.post('/api/recon/breaks/bulk', { ids: Array.from({ length: 6000 }, (_, i) => i + 1), status: 'open' })).status).toBe(400);
    expect((await ops.post('/api/recon/breaks/bulk', { ids: 'all', status: 'open' })).status).toBe(400);
    await ops.put(`/api/recon/breaks/${breakA.id}`, { status: 'open' });
  });

  it('starts a run from its declared fields only, and treats % and _ in a search as text', async () => {
    const res = await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id, status: 'failed', created_by: viewer.user.id, break_count: 99, id: 4242, tolerance: '0' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'done', created_by: ops.user.id, break_count: 2 });
    expect(res.body.id).not.toBe(4242);
    expect((await ops.post('/api/recon/runs', { kind: 'holdings', batch_id: batch.id, tolerance: '9'.repeat(60) })).status).toBe(400);
    expect((await ops.post('/api/recon/runs', { kind: 'constructor', batch_id: batch.id })).status).toBe(400);
    expect((await ops.post('/api/recon/runs', { kind: ['holdings'], batch_id: batch.id })).status).toBe(400);
    expect((await ops.get('/api/recon/breaks', { run_id: run.id, q: '%' })).body.total).toBe(0);
    expect((await ops.get('/api/recon/breaks', { run_id: run.id, q: 'SEC_' })).body.total).toBe(0);
    expect((await ops.get('/api/recon/breaks', { run_id: run.id, q: 'SECA' })).body.total).toBe(1);
    expect((await ops.get(`/api/recon/breaks?run_id=${run.id}&status=open&status=resolved&q=a&q=b`)).status).toBe(200);
    const audit = (await query("select action, user_id from audit_log where entity = 'recon_run' and entity_id = $1", [res.body.id])).rows;
    expect(audit).toEqual([{ action: 'run', user_id: ops.user.id }]);
  });
});

describe('exports', () => {
  it('breaks.csv is a download in which statement references and notes cannot run as formulas', async () => {
    const breaks = (await ops.get('/api/recon/breaks', { run_id: txnRun.id })).body.rows;
    expect(breaks.map((r) => r.key)).toEqual(expect.arrayContaining(['=HYPERLINK("http://example.invalid","x")', '-7', '@SUM(A1)']));
    const noted = breaks.find((r) => r.key === '-7');
    await ops.put(`/api/recon/breaks/${noted.id}`, { status: 'explained', note: '+SUM(1,2) see file' });
    const res = await viewer.get(`/api/recon/runs/${txnRun.id}/breaks.csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="reconciliation-${txnRun.id}-breaks.csv"`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const cells = parse(res.text, { relax_column_count: true });
    const flat = cells.flat();
    for (const cell of flat) expect(/^[=+@\t\r]/.test(cell), cell).toBe(false);
    for (const cell of flat) expect(cell.startsWith('-') && !/^-\d+(\.\d+)?$/.test(cell), cell).toBe(false);
    expect(flat).toContain('\'=HYPERLINK("http://example.invalid","x")');
    expect(flat).toContain("'@SUM(A1)");
    expect(flat).toContain("'+SUM(1,2) see file");
    // Negative figures are still figures: "what the statement has and the books do not" is a negative difference.
    const header = cells[0];
    const difference = cells.slice(1).map((row) => row[header.indexOf('Difference')]);
    expect(difference).toEqual(expect.arrayContaining(['-5.000000', '-6.000000', '-7.000000']));
  });
});
