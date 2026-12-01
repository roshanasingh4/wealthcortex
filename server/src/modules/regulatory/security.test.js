// Security behaviour of the regulatory module: roles, firm-wide filings, per-client complaints, review, exports.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeFirm, makeOwner, postTxn, resetDb } from '../../../test/helpers.js';
import { runReport } from '../reports/runner.js';
import { safeResult } from './service.js';

const db = { query };
const FROM = '2024-10-01';
const TO = '2025-03-31';
const PACK = { kind: 'portfolio_manager', period_from: FROM, period_to: TO };
let admin; let preparer; let reviewer; let reviewer2; let ops; let viewer; let limited;
let mine; let other; let complaintMine; let complaintOther; let complaintNoAccount; let filing;
const binary = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};
const auditOf = async (id, action) => (await query("select * from audit_log where entity = 'regulatory_filing' and entity_id = $1 and action = $2 order by id", [id, action])).rows;

// Two clients with one account each and a complaint each, plus a complaint against no account.
// `limited` holds the compliance and operations roles but is limited to the first client.
beforeAll(async () => {
  await resetDb();
  await makeFirm({ name: 'Sample Capital Advisors', processing_date: TO });
  admin = await api();
  preparer = await loginAs('compliance');
  reviewer = await loginAs('compliance');
  reviewer2 = await loginAs('compliance');
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
  limited = await loginAs('compliance', 'operations');
  mine = await makeAccount({ name: 'Covered Account', owner_id: (await makeOwner({ name: 'Covered Client' })).id, service_type: 'discretionary' });
  other = await makeAccount({ name: 'Other Account', owner_id: (await makeOwner({ name: 'Other Client' })).id, service_type: 'discretionary' });
  await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: mine.id });
  for (const a of [mine, other]) await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '100000' });
  const complaint = async (body) => (await ops.post('/api/complaints', { received_date: '2025-01-10', category: 'service', description: 'Statement arrived late', ...body })).body;
  complaintMine = await complaint({ complainant_name: 'Covered Client', account_id: mine.id });
  complaintOther = await complaint({ complainant_name: 'Other Client', account_id: other.id });
  complaintNoAccount = await complaint({ complainant_name: 'A Member of the Public' });
  filing = (await preparer.post('/api/regulatory/filings', PACK)).body;
  expect(filing.status).toBe('draft');
});

describe('roles', () => {
  it('a viewer cannot read or change filings, complaints or statements', async () => {
    const calls = [
      ['get', '/api/regulatory/filings'], ['post', '/api/regulatory/filings', PACK], ['get', `/api/regulatory/filings/${filing.id}`], ['put', `/api/regulatory/filings/${filing.id}`, { notes: 'x' }],
      ['delete', `/api/regulatory/filings/${filing.id}`], ['post', `/api/regulatory/filings/${filing.id}/rebuild`], ['post', `/api/regulatory/filings/${filing.id}/review`],
      ['post', `/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' }], ['get', `/api/regulatory/filings/${filing.id}/export`], ['get', `/api/regulatory/filings/${filing.id}/compare/${filing.id}`],
      ['get', '/api/regulatory/complaints'], ['post', `/api/regulatory/complaints/${complaintMine.id}/resolve`, { resolved_date: '2025-01-20', resolution: 'x' }],
      ['post', '/api/regulatory/disclosure/generate-all', { from: FROM, to: TO }], ['post', '/api/complaints', { received_date: '2025-01-10', complainant_name: 'X', description: 'Y' }],
      ['post', '/api/related-parties', { relationship: 'x' }],
    ];
    for (const [method, url, body] of calls) expect([method, url, (await viewer[method](url, body)).status]).toEqual([method, url, 403]);
  });

  it('operations can prepare but not review or file', async () => {
    expect((await ops.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    expect((await ops.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' })).status).toBe(403);
  });
});

describe('a user limited to one client', () => {
  it('cannot read, build, change, review, file or export a filing, whatever roles they hold', async () => {
    const calls = [
      ['get', '/api/regulatory/filings'], ['post', '/api/regulatory/filings', PACK], ['get', `/api/regulatory/filings/${filing.id}`], ['put', `/api/regulatory/filings/${filing.id}`, { notes: 'x' }],
      ['delete', `/api/regulatory/filings/${filing.id}`], ['post', `/api/regulatory/filings/${filing.id}/rebuild`], ['post', `/api/regulatory/filings/${filing.id}/review`],
      ['post', `/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' }], ['get', `/api/regulatory/filings/${filing.id}/export`], ['get', `/api/regulatory/filings/${filing.id}/compare/${filing.id}`],
    ];
    for (const [method, url, body] of calls) expect([method, url, (await limited[method](url, body)).status]).toEqual([method, url, 403]);
    expect((await query('select count(*)::int as n from regulatory_filing')).rows[0].n).toBe(1);
    expect((await query('select status, notes from regulatory_filing where id = $1', [filing.id])).rows[0]).toEqual({ status: 'draft', notes: null });
  });

  it('sees the complaints of their own client (and those against no account) and cannot resolve another client\'s', async () => {
    const names = (rows) => rows.map((r) => r.complainant_name).sort();
    const list = await limited.get('/api/regulatory/complaints');
    expect(names(list.body.rows)).toEqual(['A Member of the Public', 'Covered Client']);
    expect(list.body.open).toBe(2);
    expect(names((await preparer.get('/api/regulatory/complaints')).body.rows)).toEqual(['A Member of the Public', 'Covered Client', 'Other Client']);
    expect(names((await limited.get('/api/regulatory/complaints', { q: 'Other' })).body.rows)).toEqual([]);
    expect(names((await limited.get('/api/complaints')).body.rows)).toEqual(['A Member of the Public', 'Covered Client']);
    expect((await limited.get(`/api/complaints/${complaintOther.id}`)).status).toBe(404);
    const refused = await limited.post(`/api/regulatory/complaints/${complaintOther.id}/resolve`, { resolved_date: '2025-01-20', resolution: 'Closed quietly' });
    expect(refused.status).toBe(404);
    expect(refused.body.error.message).toBe((await limited.post('/api/regulatory/complaints/999999/resolve', { resolved_date: '2025-01-20', resolution: 'x' })).body.error.message);
    expect((await query('select status from complaint where id = $1', [complaintOther.id])).rows[0].status).toBe('open');
    expect((await limited.post(`/api/regulatory/complaints/${complaintMine.id}/resolve`, { resolved_date: '2025-01-20', resolution: 'Sent again', status: 'open', complainant_name: 'Changed' })).body)
      .toMatchObject({ status: 'resolved', complainant_name: 'Covered Client', resolution: 'Sent again' });
  });

  it('gets compliance reports for their own client only', async () => {
    const summary = await runReport(db, 'reg-complaints-summary', { from: FROM, to: TO }, limited.user);
    const text = JSON.stringify(summary.sections);
    expect(text).toContain('A Member of the Public');
    expect(text).not.toContain('Other Client');
    expect(JSON.stringify((await runReport(db, 'reg-complaints-summary', { from: FROM, to: TO }, preparer.user)).sections)).toContain('Other Client');
    const funds = await runReport(db, 'reg-aif-fund-summary', { from: FROM, to: TO }, limited.user);
    expect(funds.sections).toEqual([]);
    const assets = await runReport(db, 'reg-client-assets-summary', { from: FROM, to: TO }, limited.user);
    expect(JSON.stringify(assets.sections)).toContain('100000.00');
    expect(JSON.stringify(assets.sections)).not.toContain('200000.00');
  });

  it('generates disclosure statements for their own accounts only, and the job is recorded', async () => {
    const res = await limited.post('/api/regulatory/disclosure/generate-all', { from: FROM, to: TO, scope_kind: 'firm' });
    expect(res.status).toBe(201);
    expect(res.body.runs.map((r) => r.account_id)).toEqual([mine.id]);
    expect((await limited.post('/api/regulatory/disclosure/generate-all', { from: FROM, to: TO, scope_kind: 'account', scope_id: other.id })).body.accounts).toBe(0);
    const rows = (await query("select * from audit_log where entity = 'job_run' and entity_id = $1", [res.body.job_run_id])).rows;
    expect(rows).toMatchObject([{ action: 'generate_disclosure_statements', user_id: limited.user.id, after: { accounts: 1, generated: 1, failed: 0 } }]);
  });
});

describe('review of a filing', () => {
  it('takes only its own fields from the request when a filing is prepared', async () => {
    const res = await preparer.post('/api/regulatory/filings', { ...PACK, notes: 'Half-year pack', status: 'filed', prepared_by: reviewer.user.id, reviewed_by: reviewer.user.id, filed_on: '2025-04-01', snapshot: { sections: [] }, id: 4242 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'draft', prepared_by: preparer.user.id, reviewed_by: null, filed_on: null, notes: 'Half-year pack' });
    expect(res.body.id).not.toBe(4242);
    expect(res.body.snapshot.sections.length).toBeGreaterThan(1);
    expect((await preparer.delete(`/api/regulatory/filings/${res.body.id}`)).status).toBe(204);
    for (const bad of [{ kind: 'constructor' }, { kind: '__proto__' }, { kind: ['portfolio_manager'] }, { strategy_id: 'abc' }, { strategy_id: { id: 1 } }, { notes: { a: 1 } }, { notes: 'x'.repeat(5001) }]) {
      expect([JSON.stringify(bad).slice(0, 40), (await preparer.post('/api/regulatory/filings', { ...PACK, ...bad })).status]).toEqual([JSON.stringify(bad).slice(0, 40), 400]);
    }
    expect((await preparer.put(`/api/regulatory/filings/${filing.id}`, { notes: ['a'] })).status).toBe(400);
    expect((await preparer.get('/api/regulatory/filings?status=draft&status=filed&kind=a&kind=b')).status).toBe(200);
  });

  it('nobody with a hand in the draft can review it: not the preparer, and not whoever changed its notes or rebuilt it', async () => {
    expect((await preparer.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    // A second compliance user changes the notes: part of the draft is now theirs.
    expect((await reviewer.put(`/api/regulatory/filings/${filing.id}`, { notes: 'Checked the totals' })).body.notes).toBe('Checked the totals');
    expect((await reviewer.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    expect((await preparer.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    // Two reviews sent together review it once.
    const results = await Promise.all([reviewer2.post(`/api/regulatory/filings/${filing.id}/review`), admin.post(`/api/regulatory/filings/${filing.id}/review`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect((await auditOf(filing.id, 'review')).length).toBe(1);
    expect((await auditOf(filing.id, 'notes')).map((r) => r.user_id)).toEqual([reviewer.user.id]);
  });

  it('changing the notes of a reviewed filing sends it back for review', async () => {
    const changed = await preparer.put(`/api/regulatory/filings/${filing.id}`, { notes: 'Added after the review' });
    expect(changed.body).toMatchObject({ status: 'draft', reviewed_by: null, reviewed_at: null, notes: 'Added after the review' });
    expect((await reviewer.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' })).status).toBe(422);
    expect((await preparer.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    // The earlier note of `reviewer` was covered by the first review, so they may review this change.
    expect((await reviewer.post(`/api/regulatory/filings/${filing.id}/review`)).body.status).toBe('reviewed');
  });

  it('whoever rebuilds a filing cannot review the rebuilt figures', async () => {
    const both = await loginAs('compliance', 'operations');
    expect((await both.post(`/api/regulatory/filings/${filing.id}/rebuild`)).body).toMatchObject({ status: 'draft', prepared_by: both.user.id });
    expect((await both.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    expect((await reviewer2.post(`/api/regulatory/filings/${filing.id}/review`)).body.status).toBe('reviewed');
    expect((await reviewer2.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20', status: 'draft', filed_by: both.user.id })).body).toMatchObject({ status: 'filed', filed_by: reviewer2.user.id });
    expect((await both.put(`/api/regulatory/filings/${filing.id}`, { notes: 'After filing' })).status).toBe(409);
  });
});

describe('exports', () => {
  it('sends a filing as an attachment with a safe file name', async () => {
    const res = await preparer.get(`/api/regulatory/filings/${filing.id}/export`, { format: 'xlsx' }).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="regulatory-filing-${filing.id}_portfolio-manager_${TO}.xlsx"`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body.subarray(0, 2).toString()).toBe('PK');
    expect((await preparer.get(`/api/regulatory/filings/${filing.id}/export?format=pdf&format=../../etc/passwd`)).status).toBe(400);
    expect((await preparer.get(`/api/regulatory/filings/${filing.id}/export`, { format: 'pdf"\r\nX-Injected: 1' })).status).toBe(400);
  });

  it('text cells that would run as a formula in a spreadsheet get an apostrophe; numbers are left alone', () => {
    const columns = [{ key: 'name', label: 'Complainant', type: 'text' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'date', label: 'Date', type: 'date' }];
    const safe = safeResult({
      title: '=1+1', subtitle: 'Plain', notes: ['@SUM(A1)', 'Fine'],
      sections: [{ title: '+Title', columns, rows: [{ name: '=HYPERLINK("http://example.invalid","Open")', amount: '-1250.50', date: '2025-01-10' }, { name: 'Asha Example', amount: '10.00', date: null }], totals: { name: '-Total', amount: '-1240.50' } }],
    });
    expect(safe.title).toBe("'=1+1");
    expect(safe.notes).toEqual(["'@SUM(A1)", 'Fine']);
    expect(safe.sections[0].title).toBe("'+Title");
    expect(safe.sections[0].rows).toEqual([{ name: '\'=HYPERLINK("http://example.invalid","Open")', amount: '-1250.50', date: '2025-01-10' }, { name: 'Asha Example', amount: '10.00', date: null }]);
    expect(safe.sections[0].totals).toEqual({ name: "'-Total", amount: '-1240.50' });
  });
});
