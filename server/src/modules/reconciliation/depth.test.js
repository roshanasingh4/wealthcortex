// Tolerance rules, carrying breaks from run to run, ageing, assignment, comments, reasons and sign-off.
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import { loginAs, makeAccount, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { csvOf, uploadBatch } from '../imports/testkit.js';

const db = { query };
let ops; let checker; let viewer; let scoped; let helper; let a; let b; let ta; let tb; let alpha; let fund;

// Books
//  Account DEPA: 03-01 DEPOSIT 100000; 03-03 BUY 100 ALPHA @ 10 (1,000.00); 03-04 BUY 250.5 FUNDX @ 20
//  Account DEPB: 03-01 DEPOSIT 50000;  03-04 BUY 30 ALPHA @ 10 (300.00)
// Holdings from 03-04 on: DEPA ALPHA 100, FUNDX 250.5; DEPB ALPHA 30.
beforeAll(async () => {
  await resetDb();
  await seedBasics();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  helper = await loginAs('operations');
  a = await makeAccount({ code: 'DEPA', name: 'Depth A' });
  b = await makeAccount({ code: 'DEPB', name: 'Depth B' });
  alpha = await makeSecurity({ code: 'ALPHA', name: 'Alpha Industries', isin: 'INE000A01010' });
  fund = await makeSecurity({ code: 'FUNDX', name: 'Sample Equity Fund', subtype: 'MF_EQ_OPEN' });
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2025-03-01', gross_amount: '100000' });
  await postTxn({ account_id: a.id, type: 'BUY', trade_date: '2025-03-03', security_id: alpha.id, quantity: '100', price: '10' });
  await postTxn({ account_id: a.id, type: 'BUY', trade_date: '2025-03-04', security_id: fund.id, quantity: '250.5', price: '20' });
  await postTxn({ account_id: b.id, type: 'DEPOSIT', trade_date: '2025-03-01', gross_amount: '50000' });
  await postTxn({ account_id: b.id, type: 'BUY', trade_date: '2025-03-04', security_id: alpha.id, quantity: '30', price: '10' });
  // The same positions in two more accounts, for the tolerance tests, so their runs start no chain for DEPA and DEPB.
  ta = await makeAccount({ code: 'TOLA', name: 'Tolerance A' });
  tb = await makeAccount({ code: 'TOLB', name: 'Tolerance B' });
  for (const [acc, sec, quantity, price] of [[ta, alpha, '100', '10'], [ta, fund, '250.5', '20'], [tb, alpha, '30', '10']]) {
    await postTxn({ account_id: acc.id, type: 'DEPOSIT', trade_date: '2025-03-01', gross_amount: '100000' });
    await postTxn({ account_id: acc.id, type: 'BUY', trade_date: '2025-03-04', security_id: sec.id, quantity, price });
  }
  scoped = await loginAs('operations');
  await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: a.id });
});

const holdings = async (date, lines) => {
  const up = await uploadBatch(ops, 'custodian_holdings', csvOf([['Account', 'Security', 'Quantity', 'As-of date'], ...lines.map((l) => [...l, date])]), { fileName: `holdings-${date}.csv` });
  expect(up.status).toBe(201);
  return up.body;
};
const run = async (body, client = ops) => {
  const res = await client.post('/api/recon/runs', body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const breaksOf = async (runId, client = ops) => (await client.get('/api/recon/breaks', { run_id: runId })).body.rows;
const brief = (rows) => rows.map((r) => [r.account_code, r.security_code, r.break_type, r.difference, r.status]);
const auditOf = async (entity, id) => (await query('select action, user_id from audit_log where entity = $1 and entity_id = $2 order by id', [entity, id])).rows;

describe('tolerance rules', () => {
  let batch; let fundRule;

  it('a run without a tolerance uses the approved rules; a pending rule counts for nothing', async () => {
    // The custodian reports 95 ALPHA (we hold 100) and 250.498 units of the fund (we hold 250.5).
    batch = await holdings('2025-03-20', [['TOLA', 'ALPHA', '95'], ['TOLA', 'FUNDX', '250.498'], ['TOLB', 'ALPHA', '30']]);
    const made = await ops.post('/api/recon-tolerances', { kind: 'holdings', security_type_id: fund.security_type_id, abs_tolerance: '0.005' });
    expect(made.status).toBe(201);
    fundRule = made.body;
    expect(fundRule.approval_status).toBe('pending');
    const before = await run({ kind: 'holdings', batch_id: batch.id });
    expect(before).toMatchObject({ compared_count: 3, matched_count: 1, break_count: 2 });
    expect(before.params).toMatchObject({ tolerance_source: 'rules', rules: { default: { abs: '0', pct: '0' }, by_type: {} } });

    // The person who wrote the rule cannot approve it; a checker can.
    expect((await ops.post(`/api/recon-tolerances/${fundRule.id}/approve`)).status).toBe(403);
    expect((await checker.post(`/api/recon-tolerances/${fundRule.id}/approve`)).status).toBe(200);
    const after = await run({ kind: 'holdings', batch_id: batch.id });
    expect(after).toMatchObject({ compared_count: 3, matched_count: 2, break_count: 1 });
    expect(after.params.rules.by_type).toEqual({ [fund.security_type_id]: { abs: '0.005', pct: '0' } });
    expect(brief(await breaksOf(after.id))).toEqual([['TOLA', 'ALPHA', 'quantity', '5.000000', 'open']]);
  });

  it('a percentage is taken of the statement figure, and a tolerance in the request overrides every rule', async () => {
    // 5 units against 95 on the statement is 5.26%: outside 5% (4.75 units), inside 6% (5.7 units).
    const share = await ops.post('/api/recon-tolerances', { kind: 'holdings', security_type_id: alpha.security_type_id, pct_tolerance: '5' });
    await checker.post(`/api/recon-tolerances/${share.body.id}/approve`);
    expect((await run({ kind: 'holdings', batch_id: batch.id })).break_count).toBe(1);
    await ops.put(`/api/recon-tolerances/${share.body.id}`, { pct_tolerance: '6' });
    expect((await run({ kind: 'holdings', batch_id: batch.id })).break_count).toBe(1); // the edit waits for approval
    await checker.post(`/api/recon-tolerances/${share.body.id}/approve`);
    expect((await run({ kind: 'holdings', batch_id: batch.id })).break_count).toBe(0);
    const exact = await run({ kind: 'holdings', batch_id: batch.id, tolerance: '0' });
    expect(exact).toMatchObject({ break_count: 2, tolerance: '0.000000' });
    expect(exact.params).toMatchObject({ tolerance_source: 'request', rules: { by_type: {} } });
    // Switched off, the rule no longer applies.
    await ops.put(`/api/recon-tolerances/${share.body.id}`, { active: false });
    await checker.post(`/api/recon-tolerances/${share.body.id}/approve`);
    expect((await run({ kind: 'holdings', batch_id: batch.id })).break_count).toBe(1);
  });

  it('checks a rule before it is saved, and keeps one rule per kind and security type', async () => {
    const bad = async (body) => (await ops.post('/api/recon-tolerances', body)).status;
    expect(await bad({ kind: 'holdings', pct_tolerance: '101' })).toBe(400);
    expect(await bad({ kind: 'holdings', abs_tolerance: '-1' })).toBe(400);
    expect(await bad({ kind: 'transactions', date_window_days: 11 })).toBe(400);
    expect(await bad({ kind: 'cash', security_type_id: fund.security_type_id })).toBe(400);
    expect(await bad({ kind: 'stock' })).toBe(400);
    expect(await bad({ kind: 'holdings', security_type_id: fund.security_type_id, abs_tolerance: '1' })).toBe(409);
    expect((await viewer.post('/api/recon-tolerances', { kind: 'cash' })).status).toBe(403);
    expect((await checker.post('/api/recon-tolerances', { kind: 'cash' })).status).toBe(403);
  });

  it('transactions: part fills add up to one book entry and dates may be a day apart, as the rule allows', async () => {
    // DEPA bought 100 ALPHA for 1,000.00 on 03-03: the custodian shows fills of 60 (600.00) and 40 (400.50).
    // DEPB bought 30 ALPHA on 03-04: the custodian dates it 03-05. The fund purchase is not on the statement.
    const up = await uploadBatch(ops, 'custodian_transactions', csvOf([
      ['Account', 'Security', 'Trade date', 'Type', 'Quantity', 'Amount'],
      ['DEPA', 'ALPHA', '2025-03-03', 'BUY', '60', '600.00'], ['DEPA', 'ALPHA', '2025-03-03', 'BUY', '40', '400.50'], ['DEPB', 'ALPHA', '2025-03-05', 'BUY', '30', '300.00'],
    ]), { fileName: 'txns.csv' });
    // Without a rule the amounts must agree exactly and so must the dates: 1,000.50 does not add up to 1,000.00,
    // so both fills and the book entry are breaks, the purchase dated a day later is two more, and the fund is the sixth.
    const exact = await run({ kind: 'transactions', batch_id: up.body.id });
    expect(exact).toMatchObject({ compared_count: 6, matched_count: 0, break_count: 6 });
    const rule = await ops.post('/api/recon-tolerances', { kind: 'transactions', abs_tolerance: '1', date_window_days: 1, group_matching: true });
    await checker.post(`/api/recon-tolerances/${rule.body.id}/approve`);
    const out = await run({ kind: 'transactions', batch_id: up.body.id });
    expect(out).toMatchObject({ compared_count: 3, matched_count: 2, break_count: 1, period_from: '2025-03-03', period_to: '2025-03-05' });
    expect(brief(await breaksOf(out.id))).toEqual([['DEPA', 'FUNDX', 'missing_theirs', '250.500000', 'open']]);
  });
});

describe('breaks from run to run', () => {
  let run1; let run2; let run3; let first; let lineage;

  it('assigns a break, keeps a comment thread and records why it was explained', async () => {
    run1 = await run({ kind: 'holdings', batch_id: (await holdings('2025-03-31', [['DEPA', 'ALPHA', '95'], ['DEPA', 'FUNDX', '250.5'], ['DEPB', 'ALPHA', '30']])).id });
    [first] = await breaksOf(run1.id);
    expect(first).toMatchObject({ account_code: 'DEPA', security_code: 'ALPHA', difference: '5.000000', first_seen_on: '2025-03-31', assigned_to: null, comment_count: 0, signed_off: false });
    expect(first.lineage_id).toBe(first.id);
    lineage = first.lineage_id;
    const today = (await query('select current_date::text as d, (current_date - date \'2025-03-31\')::int as n')).rows[0];
    expect(first.age_days).toBe(today.n);

    expect((await ops.post('/api/recon/breaks/assign', { ids: [first.id], assigned_to: 987654 })).status).toBe(400);
    const given = await ops.post('/api/recon/breaks/assign', { ids: [first.id], assigned_to: helper.user.id });
    expect(given.body).toMatchObject({ updated: 1 });
    expect((await ops.post(`/api/recon/breaks/${first.id}/comments`, { body: '   ' })).status).toBe(400);
    expect((await ops.post(`/api/recon/breaks/${first.id}/comments`, { body: 'x'.repeat(2001) })).status).toBe(400);
    const said = await ops.post(`/api/recon/breaks/${first.id}/comments`, { body: 'Asked the custodian about 5 units.' });
    expect(said.status).toBe(201);
    expect(said.body).toMatchObject({ body: 'Asked the custodian about 5 units.', created_by: ops.user.id });

    expect((await ops.put(`/api/recon/breaks/${first.id}`, { status: 'explained', note: 'In transit', reason_code: 'because' })).status).toBe(400);
    const explained = await ops.put(`/api/recon/breaks/${first.id}`, { status: 'explained', note: 'In transit', reason_code: 'timing' });
    expect(explained.body).toMatchObject({ status: 'explained', reason_code: 'timing', assigned_to: helper.user.id });
    expect((await ops.get('/api/recon/breaks', { run_id: run1.id, mine: '1' })).body.total).toBe(0);
    expect((await helper.get('/api/recon/breaks', { run_id: run1.id, mine: '1' })).body.total).toBe(1);
    expect((await ops.get('/api/recon/breaks', { run_id: run1.id, reason_code: 'timing' })).body.total).toBe(1);
    expect((await ops.get('/api/recon/breaks', { run_id: run1.id, unassigned: '1' })).body.total).toBe(0);
    expect((await auditOf('recon_break', first.id)).map((r) => r.action)).toEqual(['assign', 'comment', 'explain']);
  });

  it('the next statement carries an unchanged break forward with its first-seen date, status, assignee and comments', async () => {
    // Next day: still 95 ALPHA in DEPA, and now 28 in DEPB where we hold 30.
    run2 = await run({ kind: 'holdings', batch_id: (await holdings('2025-04-01', [['DEPA', 'ALPHA', '95'], ['DEPA', 'FUNDX', '250.5'], ['DEPB', 'ALPHA', '28']])).id });
    const rows = await breaksOf(run2.id);
    expect(brief(rows)).toEqual([['DEPA', 'ALPHA', 'quantity', '5.000000', 'explained'], ['DEPB', 'ALPHA', 'quantity', '2.000000', 'open']]);
    expect(rows[0]).toMatchObject({ first_seen_on: '2025-03-31', lineage_id: lineage, carried_from_run_id: run1.id, assigned_to: helper.user.id, assigned_to_name: 'Test User', reason_code: 'timing', note: 'In transit', comment_count: 1 });
    expect(rows[0].id).not.toBe(first.id);
    expect(rows[1]).toMatchObject({ first_seen_on: '2025-04-01', carried_from_run_id: null, assigned_to: null, reason_code: null, comment_count: 0 });
    const thread = await ops.get(`/api/recon/breaks/${rows[0].id}/comments`);
    expect(thread.body.map((c) => [c.body, c.created_by_name])).toEqual([['Asked the custodian about 5 units.', 'Test User']]);
    await ops.put(`/api/recon/breaks/${rows[1].id}`, { status: 'resolved', note: 'Custodian corrected', reason_code: 'statement_error' });
  });

  it('a break that changed size is open again but keeps its age; one marked resolved that is still there has recurred', async () => {
    run3 = await run({ kind: 'holdings', batch_id: (await holdings('2025-04-02', [['DEPA', 'ALPHA', '90'], ['DEPA', 'FUNDX', '250.5'], ['DEPB', 'ALPHA', '28']])).id });
    const rows = await breaksOf(run3.id);
    expect(brief(rows)).toEqual([['DEPA', 'ALPHA', 'quantity', '10.000000', 'open'], ['DEPB', 'ALPHA', 'quantity', '2.000000', 'open']]);
    expect(rows[0]).toMatchObject({ first_seen_on: '2025-03-31', lineage_id: lineage, carried_from_run_id: run2.id, assigned_to: helper.user.id, note: null, reason_code: null, comment_count: 1 });
    expect(rows[1]).toMatchObject({ first_seen_on: '2025-04-01', note: null, detail: { recurred: true } });
    expect(rows[0].detail.recurred).toBeUndefined();
  });

  it('a rerun keeps the chain, and an account not on a statement is not carried from it', async () => {
    const again = await ops.post(`/api/recon/runs/${run3.id}/rerun`);
    expect(again.status).toBe(200);
    const rows = await breaksOf(run3.id);
    expect(rows[0]).toMatchObject({ first_seen_on: '2025-03-31', lineage_id: lineage, carried_from_run_id: run2.id, assigned_to: helper.user.id, comment_count: 1 });
    expect(rows[1].detail.recurred).toBe(true);
    expect(again.body.account_ids.map(Number).sort()).toEqual([a.id, b.id].map(Number).sort());
  });

  it('counts open breaks by age, leaving out those a later run of the account replaced', async () => {
    // Open now: DEPA ALPHA (first seen 03-31) and DEPB ALPHA (04-01), both in run 3. Earlier holdings runs are replaced.
    const days = (await query("select (current_date - date '2025-03-31')::int as n")).rows[0].n;
    // The tolerance accounts still have one open break in their own latest run: settle it so that only DEPA and DEPB count.
    const stray = (await ops.get('/api/recon/breaks', { kind: 'holdings', status: 'open', current: '1', q: 'TOLA' })).body.rows;
    expect(stray).toHaveLength(1);
    await ops.put(`/api/recon/breaks/${stray[0].id}`, { status: 'resolved', note: 'Test data', reason_code: 'other' });
    let out = (await ops.get('/api/recon/ageing', { kind: 'holdings' })).body;
    expect(out.buckets.map((x) => x.key)).toEqual(['d0_1', 'd2_3', 'd4_7', 'd8_30', 'd31']);
    expect(out.rows).toEqual([{ kind: 'holdings', total: 2, oldest_days: days, unassigned: 1, d0_1: 0, d2_3: 0, d4_7: 0, d8_30: 0, d31: 2 }]);
    // Seen 3 days ago and 8 days ago instead: one in "2 to 3 days", one in "8 to 30 days".
    const rows = await breaksOf(run3.id);
    await query('update recon_break set first_seen_on = current_date - 3 where id = $1', [rows[0].id]);
    await query('update recon_break set first_seen_on = current_date - 8 where id = $1', [rows[1].id]);
    out = (await ops.get('/api/recon/ageing', { kind: 'holdings' })).body;
    expect(out.rows[0]).toMatchObject({ total: 2, oldest_days: 8, d2_3: 1, d8_30: 1, d31: 0 });
    expect(out.total).toBe(2);
    // The latest run of the transactions statement counts too: its break stands until dealt with.
    expect((await ops.get('/api/recon/ageing')).body.rows.map((r) => r.kind)).toEqual(['holdings', 'transactions']);
    expect((await ops.get('/api/recon/breaks', { kind: 'holdings', status: 'open', current: '1', sort: 'age' })).body.rows.map((r) => r.account_code)).toEqual(['DEPB', 'DEPA']);
    expect((await ops.get('/api/recon/breaks', { kind: 'holdings', status: 'open', current: '1', min_age: '5' })).body.rows.map((r) => r.account_code)).toEqual(['DEPB']);

    expect((await ops.post('/api/reports/recon-break-ageing/run', { kind: 'holdings' })).status).toBe(200);
    const report = await getReport('recon-break-ageing').run({ query }, { params: { kind: 'holdings' } });
    expect(report.subtitle).toBe('2 open breaks');
    expect(report.rows.map((r) => [r.account_code, r.age_days, r.assigned_to_name])).toEqual([['DEPB', 8, null], ['DEPA', 3, 'Test User']]);
    expect((await viewer.post('/api/reports/recon-break-ageing/run', {})).status).toBe(403);
    expect((await scoped.post('/api/reports/recon-break-ageing/run', {})).status).toBe(403);
  });

  describe('sign-off', () => {
    it('is refused while a break is open, and to the person who ran the reconciliation', async () => {
      const open = await ops.post(`/api/recon/runs/${run3.id}/sign-off`, { note: 'Day closed' });
      expect(open.status).toBe(422);
      expect(open.body.error.message).toBe('2 breaks are still open. Explain or resolve them before signing off');
      const rows = await breaksOf(run3.id);
      await ops.post('/api/recon/breaks/bulk', { ids: rows.map((r) => r.id), status: 'explained', note: 'Settles tomorrow', reason_code: 'timing' });
      const own = await ops.post(`/api/recon/runs/${run3.id}/sign-off`, { note: 'Day closed' });
      expect(own.status).toBe(403);
      expect(own.body.error.message).toBe('A reconciliation is signed off by someone other than the person who ran it');
      expect((await viewer.post(`/api/recon/runs/${run3.id}/sign-off`, {})).status).toBe(403);
      expect((await scoped.post(`/api/recon/runs/${run3.id}/sign-off`, {})).status).toBe(403);
      expect((await checker.post('/api/recon/runs/987654/sign-off', {})).status).toBe(404);
    });

    it('by somebody else locks the run until it is reopened with a reason, and both steps are audited', async () => {
      const done = await checker.post(`/api/recon/runs/${run3.id}/sign-off`, { note: 'Day closed' });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ signed_off_by: checker.user.id, sign_off_note: 'Day closed', signed_off_by_name: 'Test User' });
      expect(done.body.signed_off_at).toBeTruthy();
      expect((await checker.post(`/api/recon/runs/${run3.id}/sign-off`, {})).status).toBe(422);
      const [row] = await breaksOf(run3.id);
      expect(row.signed_off).toBe(true);
      const change = await ops.put(`/api/recon/breaks/${row.id}`, { status: 'open' });
      expect(change.status).toBe(422);
      expect(change.body.error.message).toBe('This reconciliation has been signed off. Reopen the run before changing its breaks');
      const rerun = await ops.post(`/api/recon/runs/${run3.id}/rerun`);
      expect(rerun.status).toBe(422);
      expect(rerun.body.error.message).toBe('This run has been signed off. Reopen it before running it again');

      expect((await checker.post(`/api/recon/runs/${run3.id}/reopen`, {})).status).toBe(400);
      expect((await viewer.post(`/api/recon/runs/${run3.id}/reopen`, { reason: 'x' })).status).toBe(403);
      const reopened = await ops.post(`/api/recon/runs/${run3.id}/reopen`, { reason: 'Custodian sent a corrected file' });
      expect(reopened.body).toMatchObject({ signed_off_by: null, signed_off_at: null, sign_off_note: null });
      expect((await ops.post(`/api/recon/runs/${run3.id}/reopen`, { reason: 'again' })).status).toBe(422);
      expect((await ops.put(`/api/recon/breaks/${row.id}`, { status: 'open' })).status).toBe(200);
      const log = await auditOf('recon_run', run3.id);
      expect(log.map((r) => r.action)).toEqual(['run', 'rerun', 'sign_off', 'reopen']);
      expect(log[2].user_id).toBe(checker.user.id);
      expect(log[3].user_id).toBe(ops.user.id);
    });
  });

  describe('per-client isolation of the new routes', () => {
    it('a user limited to one client assigns, comments on and counts only that client\'s breaks', async () => {
      const rows = await breaksOf(run3.id);
      const [mine, theirs] = [rows.find((r) => r.account_id === a.id), rows.find((r) => r.account_id === b.id)];
      expect((await scoped.get(`/api/recon/breaks/${theirs.id}`)).status).toBe(404);
      expect((await scoped.get(`/api/recon/breaks/${theirs.id}/comments`)).status).toBe(404);
      expect((await scoped.post(`/api/recon/breaks/${theirs.id}/comments`, { body: 'reach' })).status).toBe(404);
      expect((await scoped.post('/api/recon/breaks/assign', { ids: [mine.id, theirs.id], assigned_to: scoped.user.id })).status).toBe(404);
      expect((await query('select assigned_to from recon_break where id = $1', [mine.id])).rows[0].assigned_to).toBe(helper.user.id);
      expect((await query('select count(*)::int as n from recon_break_comment')).rows[0].n).toBe(1);

      expect((await scoped.get(`/api/recon/breaks/${mine.id}`)).body).toMatchObject({ id: mine.id, account_code: 'DEPA' });
      expect((await scoped.get(`/api/recon/breaks/${mine.id}/comments`)).body).toHaveLength(1);
      expect((await scoped.post('/api/recon/breaks/assign', { ids: [mine.id], assigned_to: null })).body.rows[0].assigned_to).toBeNull();
      // DEPA has one open holdings break (reopened above) and the fund purchase missing from the transactions statement.
      const ageing = (await scoped.get('/api/recon/ageing')).body;
      expect(ageing.rows.map((r) => [r.kind, r.total])).toEqual([['holdings', 1], ['transactions', 1]]);
      await ops.put(`/api/recon/breaks/${theirs.id}`, { status: 'open' });
      expect((await scoped.get('/api/recon/ageing')).body.total).toBe(ageing.total); // another client's break changes nothing for them
      const all = (await ops.get('/api/recon/ageing')).body;
      expect(all.total).toBeGreaterThan(ageing.total);
    });

    it('a viewer reads but never assigns or comments', async () => {
      const [row] = await breaksOf(run3.id);
      expect((await viewer.get(`/api/recon/breaks/${row.id}/comments`)).status).toBe(200);
      expect((await viewer.post(`/api/recon/breaks/${row.id}/comments`, { body: 'no' })).status).toBe(403);
      expect((await viewer.post('/api/recon/breaks/assign', { ids: [row.id], assigned_to: viewer.user.id })).status).toBe(403);
      expect((await viewer.get('/api/recon/meta')).body.reason_codes.map((r) => r.code)).toContain('timing');
    });
  });
});
