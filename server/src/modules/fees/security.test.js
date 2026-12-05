// Security behaviour of the fees module: roles, per-client isolation, maker-checker, input handling, audit.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeFirm, makeOwner, postTxn, resetDb } from '../../../test/helpers.js';
import { askAndApprove } from '../../lib/secondApproval.testkit.js';
import { getReport } from '../../lib/reports.js';

const db = { query };
let admin; let ops; let checker; let viewer; let both; let limited;
let mine; let other; let template; let runMine; let runOther; let runMixed; let invoiceMine; let invoiceOther; let assignmentOther;
const Q1 = { from: '2024-04-01', to: '2024-06-30' };
const Q2 = { from: '2024-07-01', to: '2024-09-30' };
const auditOf = async (entity, id, action) => (await query('select * from audit_log where entity = $1 and entity_id = $2 and action = $3 order by id', [entity, id, action])).rows;

// Two clients with one account each, both on a 1% management fee. `limited` is an operations user and checker whose
// access rules cover the first client only.
beforeAll(async () => {
  await resetDb();
  await makeFirm({ name: 'Sample Capital Advisors', processing_date: '2025-01-15' });
  admin = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  both = await loginAs('operations', 'checker');
  limited = await loginAs('operations', 'checker');
  mine = await makeAccount({ name: 'Covered Account', owner_id: (await makeOwner({ name: 'Covered Client' })).id });
  other = await makeAccount({ name: 'Other Account', owner_id: (await makeOwner({ name: 'Other Client' })).id });
  await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: mine.id });
  for (const a of [mine, other]) await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  template = (await ops.post('/api/fees/templates', { name: 'One percent', slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '1' }] })).body;
  expect((await checker.post(`/api/fees/templates/${template.id}/approve`)).status).toBe(200);
  const assigned = await ops.post('/api/fees/assignments', { account_ids: [mine.id, other.id], fee_template_id: template.id, valid_from: '2024-04-01' });
  expect(assigned.status).toBe(201);
  assignmentOther = assigned.body.rows.find((r) => r.account_id === other.id);
  runMine = (await ops.post('/api/fees/runs', { scope_kind: 'account', scope_id: mine.id, ...Q1 })).body;
  runOther = (await ops.post('/api/fees/runs', { scope_kind: 'account', scope_id: other.id, ...Q1 })).body;
  runMixed = (await ops.post('/api/fees/runs', { ...Q2 })).body;
  expect([runMine.invoices.length, runOther.invoices.length, runMixed.invoices.length]).toEqual([1, 1, 2]);
  invoiceMine = runMine.invoices[0];
  invoiceOther = runOther.invoices[0];
});

describe('roles', () => {
  it('a viewer cannot change anything, and cannot start a fee calculation', async () => {
    const calls = [
      ['post', '/api/fees/templates', { name: 'X' }], ['put', `/api/fees/templates/${template.id}`, { name: 'X' }], ['post', `/api/fees/templates/${template.id}/clone`, {}],
      ['post', `/api/fees/templates/${template.id}/approve`], ['post', `/api/fees/templates/${template.id}/reject`, { reason: 'No' }],
      ['post', '/api/fees/assignments', { account_ids: [mine.id], fee_template_id: template.id, valid_from: '2024-04-01' }], ['delete', `/api/fees/assignments/${assignmentOther.id}`],
      ['post', '/api/fees/calculate', { ...Q1 }], ['post', '/api/fees/runs', { ...Q1 }], ['post', `/api/fees/runs/${runMine.id}/approve`], ['post', `/api/fees/runs/${runMine.id}/post`],
      ['post', `/api/fees/runs/${runMine.id}/cancel`, {}], ['post', `/api/fees/invoices/${invoiceMine.id}/credit-notes`, { amount: '1', reason: 'x' }], ['post', '/api/fees/accruals/run', { ...Q1 }],
    ];
    for (const [method, url, body] of calls) expect([method, url, (await viewer[method](url, body)).status]).toEqual([method, url, 403]);
    expect(getReport('fee-calculation-detail').roles).not.toContain('viewer');
  });

  it('operations cannot approve; a checker cannot create, post or cancel a run', async () => {
    expect((await ops.post(`/api/fees/runs/${runMine.id}/approve`)).status).toBe(403);
    expect((await checker.post('/api/fees/runs', { ...Q1 })).status).toBe(403);
    expect((await checker.post(`/api/fees/runs/${runMine.id}/post`)).status).toBe(403);
    expect((await checker.post(`/api/fees/runs/${runMine.id}/cancel`, {})).status).toBe(403);
  });
});

describe('a user limited to one client', () => {
  it('sees only the fee runs that bill nothing but their accounts', async () => {
    const list = await limited.get('/api/fees/runs');
    expect(list.body.rows.map((r) => r.id)).toEqual([runMine.id]);
    expect(list.body.total).toBe(1);
    expect((await admin.get('/api/fees/runs')).body.total).toBe(3);
    expect((await limited.get(`/api/fees/runs/${runMine.id}`)).status).toBe(200);
    // Another client's run, and a run that mixes their client with another, look like runs that do not exist.
    for (const id of [runOther.id, runMixed.id, 999999]) {
      const res = await limited.get(`/api/fees/runs/${id}`);
      expect(res.status).toBe(404);
      expect(res.body.error.message).toBe((await limited.get('/api/fees/runs/999999')).body.error.message);
    }
  });

  it('cannot approve, post or cancel a run outside their coverage', async () => {
    for (const id of [runOther.id, runMixed.id]) {
      expect((await limited.post(`/api/fees/runs/${id}/approve`)).status).toBe(404);
      expect((await limited.post(`/api/fees/runs/${id}/post`)).status).toBe(404);
      expect((await limited.post(`/api/fees/runs/${id}/cancel`, { reason: 'No' })).status).toBe(404);
    }
    expect((await query('select status from fee_run where id = any($1)', [[runOther.id, runMixed.id]])).rows.map((r) => r.status)).toEqual(['draft', 'draft']);
  });

  it('cannot read another client\'s invoice, its PDF, fee summary or assignments, nor change them', async () => {
    expect((await limited.get(`/api/fees/invoices/${invoiceMine.id}`)).status).toBe(200);
    expect((await limited.get(`/api/fees/invoices/${invoiceOther.id}`)).status).toBe(404);
    expect((await limited.get(`/api/fees/invoices/${invoiceOther.id}/pdf`)).status).toBe(404);
    expect((await limited.post(`/api/fees/invoices/${invoiceOther.id}/credit-notes`, { amount: '10', reason: 'Goodwill' })).status).toBe(404);
    expect((await limited.get(`/api/fees/accounts/${other.id}/summary`)).status).toBe(404);
    expect((await limited.get(`/api/fees/accounts/${mine.id}/summary`)).status).toBe(200);
    expect([...new Set((await limited.get('/api/fees/invoices')).body.rows.map((r) => r.account_id))]).toEqual([mine.id]);
    expect((await limited.get('/api/fees/invoices', { fee_run_id: runOther.id })).body.rows).toEqual([]);
    expect((await limited.get('/api/fees/assignments')).body.rows.map((r) => r.account_id)).toEqual([mine.id]);
    expect((await limited.get('/api/fees/assignments/accounts')).body.rows.map((r) => r.account_id)).toEqual([mine.id]);
    expect((await limited.get('/api/fees/accruals', { ...Q1 })).body.rows.every((r) => r.account_id === mine.id)).toBe(true);
    expect((await limited.get('/api/fee-assignments')).body.rows.map((r) => r.account_id)).toEqual([mine.id]);
    // Removing another client's assignment answers like an assignment that does not exist, and removes nothing.
    expect((await limited.delete(`/api/fees/assignments/${assignmentOther.id}`)).status).toBe(404);
    expect((await limited.delete(`/api/fee-assignments/${assignmentOther.id}`)).status).toBe(404);
    expect((await query('select count(*)::int as n from account_fee_assignment where id = $1', [assignmentOther.id])).rows[0].n).toBe(1);
    expect((await limited.post('/api/fees/assignments', { account_ids: [other.id], fee_template_id: template.id, valid_from: '2025-01-01' })).status).toBe(403);
  });

  it('calculates, bills and accrues for their own accounts only, whatever coverage they ask for', async () => {
    const calc = await limited.post('/api/fees/calculate', { scope_kind: 'firm', from: '2024-10-01', to: '2024-12-31' });
    expect(calc.body.accounts.map((a) => a.account_id)).toEqual([mine.id]);
    expect((await limited.post('/api/fees/calculate', { scope_kind: 'account', scope_id: other.id, from: '2024-10-01', to: '2024-12-31' })).body.accounts).toEqual([]);
    const accrued = await limited.post('/api/fees/accruals/run', { scope_kind: 'firm', from: '2024-10-01', to: '2024-10-31' });
    expect(accrued.body.accounts).toBe(1);
    expect((await query('select distinct account_id from fee_accrual')).rows.map((r) => r.account_id)).toEqual([mine.id]);
  });
});

describe('maker-checker', () => {
  it('the maker of a run cannot approve it, even when holding the checker role as well', async () => {
    const run = (await both.post('/api/fees/runs', { scope_kind: 'account', scope_id: mine.id, from: '2024-10-01', to: '2024-12-31' })).body;
    expect(run.status).toBe('draft');
    expect((await both.post(`/api/fees/runs/${run.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/fees/runs/${run.id}/post`)).status).toBe(422); // not approved, so it cannot be posted either
    expect((await checker.post(`/api/fees/runs/${run.id}/approve`)).body.status).toBe('approved');
    // A second approval finds the run already approved.
    expect((await checker.post(`/api/fees/runs/${run.id}/approve`)).status).toBe(422);
    expect((await both.post(`/api/fees/runs/${run.id}/cancel`, { reason: { $gt: '' } })).body.cancel_reason).toBe(`Fee run ${run.id} cancelled`);
  });

  it('two approvals sent together approve a run once', async () => {
    const results = await Promise.all([checker.post(`/api/fees/runs/${runMine.id}/approve`), admin.post(`/api/fees/runs/${runMine.id}/approve`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await auditOf('fee_run', runMine.id, 'approve')).length).toBe(1);
  });

  it('whoever wrote the slabs of a template cannot approve it after someone else touched the record', async () => {
    const made = (await both.post('/api/fees/templates', { name: 'Maker made', slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '2.5' }] })).body;
    expect((await both.post(`/api/fees/templates/${made.id}/approve`)).status).toBe(403);
    // Another user edits the name through the generic route: the slabs are still the first user's work.
    expect((await ops.put(`/api/fee-templates/${made.id}`, { name: 'Maker made, renamed' })).status).toBe(200);
    expect((await both.post(`/api/fees/templates/${made.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/fee-templates/${made.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/fees/templates/${made.id}/reject`, { reason: 'Mine' })).status).toBe(403);
    // A rejection needs a reason in words.
    expect((await checker.post(`/api/fees/templates/${made.id}/reject`, { reason: { a: 1 } })).status).toBe(400);
    expect((await checker.post(`/api/fees/templates/${made.id}/approve`)).body.approval_status).toBe('approved');
    expect((await checker.post(`/api/fees/templates/${made.id}/approve`)).status).toBe(422);
    // After that approval a new edit by somebody else is theirs alone: the first maker may now decide on it.
    expect((await ops.put(`/api/fees/templates/${made.id}`, { name: 'Edited again', slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '2' }] })).status).toBe(200);
    expect((await ops.post(`/api/fees/templates/${made.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/fees/templates/${made.id}/approve`)).body.approval_status).toBe('approved');
  });
});

describe('input handling', () => {
  it('a template cannot be created approved, and absurd rates are refused', async () => {
    const res = await ops.post('/api/fees/templates', { name: 'Sneaky', approval_status: 'approved', approved_by: admin.user.id, created_by: admin.user.id, id: 9999, slabs: [] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ approval_status: 'pending', approved_by: null, created_by: ops.user.id });
    expect(res.body.id).not.toBe(9999);
    const viaCrud = await ops.post('/api/fee-templates', { name: 'Sneaky two', valid_from: '2024-04-01', approval_status: 'approved', approved_by: admin.user.id });
    expect(viaCrud.body).toMatchObject({ approval_status: 'pending', approved_by: null });
    const big = await ops.post('/api/fees/templates', { name: 'Big', tax_rate_pct: '1e9', slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '99999999999999999999' }] });
    expect(big.status).toBe(400);
    expect((await ops.post('/api/fees/templates', { name: 'Over', slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '150' }] })).body.error.details).toEqual([{ path: 'slabs.0.rate_pct', message: 'Must be between 0 and 100' }]);
    expect((await ops.post(`/api/fees/templates/${template.id}/clone`, { name: { toString: 1 } })).status).toBe(201);
  });

  it('odd shapes in queries and bodies are a 400 or ignored, never a server error', async () => {
    expect((await ops.post('/api/fees/calculate', { ...Q1, components: { length: 1 } })).status).toBe(400);
    expect((await ops.post('/api/fees/calculate', { ...Q1, components: ['management; drop table invoice'] })).status).toBe(400);
    expect((await ops.post('/api/fees/example', { basis: '100', days: 30, slabs: [null, 5, { rate_pct: '1' }] })).status).toBe(200);
    expect((await ops.post('/api/fees/example', { basis: '100', days: 30, slabs: Array.from({ length: 201 }, () => ({ rate_pct: '1' })) })).status).toBe(400);
    expect((await ops.get('/api/fees/runs?status=draft&status=posted&page=-5&pageSize=1e9')).status).toBe(200);
    expect((await ops.get("/api/fees/runs?status=draft'%20or%201=1--")).body.rows).toEqual([]);
    expect((await ops.get('/api/fees/invoices?q=a&q=b&status=1&status=2&page=abc')).status).toBe(200);
    expect((await ops.get('/api/fees/templates?q=a&q=b&approval_status=b&approval_status=c')).status).toBe(200);
    expect((await ops.get("/api/fees/invoices?sort=id;drop%20table%20invoice&dir=desc,(select%201)")).status).toBe(200);
  });

  it('a credit note takes its amount, reason and date from the caller and nothing else', async () => {
    expect((await checker.post(`/api/fees/runs/${runOther.id}/approve`)).status).toBe(200);
    expect((await ops.post(`/api/fees/runs/${runOther.id}/post`)).body.status).toBe('posted');
    const url = `/api/fees/invoices/${invoiceOther.id}/credit-notes`;
    expect((await ops.post(url, { amount: '10', reason: { text: 'x' } })).status).toBe(400);
    expect((await ops.post(url, { amount: '10', reason: 'x'.repeat(1001) })).status).toBe(400);
    expect((await ops.post(url, { amount: '-10', reason: 'Negative' })).status).toBe(400);
    expect((await ops.post(url, { amount: '1'.repeat(40), reason: 'Huge' })).status).toBe(400);
    const asked = await ops.post(url, { amount: '100', reason: 'Goodwill', number: 'CN/FAKE/1', tax: '0', total: '1', invoice_id: invoiceMine.id, posted_txn_id: 1, created_by: admin.user.id });
    expect(asked.status).toBe(202);
    // Only the amount (and a date, when given) is kept with the request.
    expect(asked.body.action_request).toMatchObject({ kind: 'fee_credit_note', target_table: 'invoice', target_id: invoiceOther.id, payload: { amount: '100.00' }, reason: 'Goodwill', requested_by: ops.user.id });
    const res = { body: (await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`)).body.result };
    // The note is issued by the approver; who asked is on the request and in the audit log.
    expect(res.body).toMatchObject({ invoice_id: invoiceOther.id, amount: '100.0000', tax: '18.0000', total: '118.0000', created_by: checker.user.id });
    expect(res.body.number).toMatch(/^CN\/\d{4}-\d{2}\/\d{4}$/);
    expect((await auditOf('credit_note', res.body.id, 'create')).map((r) => r.user_id)).toEqual([checker.user.id]);
    expect((await auditOf('action_request', asked.body.action_request.id, 'request')).map((r) => r.user_id)).toEqual([ops.user.id]);
    // Two requests sent together for the same invoice: one waits, the other is told so.
    const left = (await ops.get(`/api/fees/invoices/${invoiceOther.id}`)).body.open_to_credit;
    const twice = await Promise.all([ops.post(url, { amount: left, reason: 'All of it' }), admin.post(url, { amount: left, reason: 'All of it' })]);
    expect(twice.map((r) => r.status).sort()).toEqual([202, 409]);
    const waiting = twice.find((r) => r.status === 202).body.action_request;
    expect((await checker.post(`/api/action-requests/${waiting.id}/approve`)).status).toBe(200);
    // Nothing is left to credit: a further request is refused when it is made.
    expect((await askAndApprove(ops, checker, url, { amount: '1', reason: 'One more' })).status).toBe(422);
  });
});

describe('second approver', () => {
  let run; let invoice; let other2;

  it('a draft run is cancelled at once; a posted run only when a second person approves', async () => {
    const Q3 = { from: '2024-10-01', to: '2024-12-31' };
    const draft = (await ops.post('/api/fees/runs', { scope_kind: 'account', scope_id: mine.id, ...Q3 })).body;
    expect((await ops.post(`/api/fees/runs/${draft.id}/cancel`)).body.status).toBe('cancelled'); // no reason, no request
    run = (await ops.post('/api/fees/runs', { scope_kind: 'account', scope_id: mine.id, ...Q3 })).body;
    invoice = run.invoices[0];
    expect((await checker.post(`/api/fees/runs/${run.id}/approve`)).status).toBe(200);
    expect((await ops.post(`/api/fees/runs/${run.id}/post`)).body.status).toBe('posted');

    expect((await ops.post(`/api/fees/runs/${run.id}/cancel`, { reason: '  ' })).status).toBe(400);
    const asked = await ops.post(`/api/fees/runs/${run.id}/cancel`, { reason: 'Billed on the wrong template' });
    expect(asked.status).toBe(202);
    expect(asked.body.action_request).toMatchObject({ kind: 'fee_run_cancel', target_table: 'fee_run', target_id: run.id, target_path: `/fees/runs/${run.id}`, status: 'pending', requested_by: ops.user.id, summary: expect.stringMatching(/^Reverse 1 posted invoice, /) });
    expect((await ops.post(`/api/fees/runs/${run.id}/cancel`, { reason: 'Again' })).status).toBe(409);
    expect((await ops.get(`/api/fees/runs/${run.id}`)).body.status).toBe('posted');
    expect((await auditOf('fee_run', run.id, 'cancel')).length).toBe(0);
    // The page of the run finds the request by its target.
    const shown = (await viewer.get('/api/action-requests', { target_table: 'fee_run', target_id: run.id })).body.rows;
    expect(shown).toEqual([expect.objectContaining({ id: asked.body.action_request.id, reason: 'Billed on the wrong template', requested_by_name: ops.user.name, can_decide: false })]);
  });

  it('who asked cannot approve; a user limited to other clients cannot see or decide it', async () => {
    const [request] = (await ops.get('/api/action-requests', { target_table: 'fee_run', target_id: run.id })).body.rows;
    expect((await ops.post(`/api/action-requests/${request.id}/approve`)).status).toBe(403);
    other2 = await loginAs('operations', 'checker');
    await insert(db, 'user_scope', { user_id: other2.user.id, scope_kind: 'account', scope_id: other.id });
    expect((await other2.get('/api/action-requests')).body.rows.find((r) => r.id === request.id)).toBeUndefined();
    expect((await other2.post(`/api/action-requests/${request.id}/approve`)).status).toBe(404);
    expect((await other2.post(`/api/action-requests/${request.id}/reject`, { reason: 'No' })).status).toBe(404);
    // `limited` covers this client, holds the checker role and did not ask: they see it and may decide.
    expect((await limited.get('/api/action-requests')).body.rows.find((r) => r.id === request.id)).toMatchObject({ can_decide: true });
  });

  it('a request that the books have overtaken is closed as stale instead of being carried out', async () => {
    const [request] = (await ops.get('/api/action-requests', { target_table: 'fee_run', target_id: run.id })).body.rows;
    // While the cancellation waits, a credit note against the run's invoice is asked for and approved.
    const note = await askAndApprove(ops, limited, `/api/fees/invoices/${invoice.id}/credit-notes`, { amount: '50', reason: 'Goodwill' });
    expect(note.status).toBe(200);
    expect(note.body.result).toMatchObject({ invoice_id: invoice.id, amount: '50.0000', created_by: limited.user.id });
    const res = await checker.post(`/api/action-requests/${request.id}/approve`);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/^This can no longer be done: This run has credit notes .* The request was closed as out of date/);
    expect((await ops.get(`/api/action-requests/${request.id}`)).body.status).toBe('stale');
    expect((await ops.get(`/api/fees/runs/${run.id}`)).body.status).toBe('posted');
  });

  it('a credit note request can be withdrawn by who asked, or rejected with a reason, and then nothing is issued', async () => {
    const url = `/api/fees/invoices/${invoice.id}/credit-notes`;
    const count = async () => (await query('select count(*)::int as n from credit_note where invoice_id = $1', [invoice.id])).rows[0].n;
    const first = (await ops.post(url, { amount: '10', reason: 'Typed too early' })).body.action_request;
    expect((await checker.post(`/api/action-requests/${first.id}/withdraw`)).status).toBe(403);
    expect((await ops.post(`/api/action-requests/${first.id}/withdraw`)).body.status).toBe('withdrawn');
    const second = (await ops.post(url, { amount: '10', reason: 'Client asked' })).body.action_request;
    expect((await checker.post(`/api/action-requests/${second.id}/reject`, { reason: 'Not in the fee agreement' })).body).toMatchObject({ status: 'rejected', decision_reason: 'Not in the fee agreement' });
    expect(await count()).toBe(1); // only the one approved above
    expect((await checker.post(`/api/action-requests/${second.id}/approve`)).status).toBe(409);
  });
});

describe('downloads and audit', () => {
  it('sends the invoice PDF as an attachment with a safe file name', async () => {
    const res = await ops.get(`/api/fees/invoices/${invoiceOther.id}/pdf`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="INV-\d{4}-\d{2}-\d{4}\.pdf"$/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('records who created, approved, posted and cancelled a run, who accrued and who assigned', async () => {
    expect((await auditOf('fee_run', runOther.id, 'create')).map((r) => r.user_id)).toEqual([ops.user.id]);
    expect((await auditOf('fee_run', runOther.id, 'approve')).map((r) => r.user_id)).toEqual([checker.user.id]);
    expect((await auditOf('fee_run', runOther.id, 'post')).map((r) => r.user_id)).toEqual([ops.user.id]);
    const before = (await query("select count(*)::int as n from audit_log where entity = 'fee_accrual' and action = 'accrue'")).rows[0].n;
    expect((await ops.post('/api/fees/accruals/run', { scope_kind: 'account', scope_id: other.id, from: '2024-11-01', to: '2024-11-30' })).status).toBe(200);
    const rows = (await query("select * from audit_log where entity = 'fee_accrual' and action = 'accrue' order by id")).rows;
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ user_id: ops.user.id, after: { from: '2024-11-01', to: '2024-11-30', account_ids: [other.id], accounts: 1 } });
    expect((await query("select user_id from audit_log where entity = 'account_fee_assignment' and action = 'assign'")).rows.map((r) => r.user_id)).toEqual([ops.user.id]);
  });
});
