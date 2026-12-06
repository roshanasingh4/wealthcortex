import { beforeAll, describe, expect, it } from 'vitest';
import { insert, pool, query } from '../../db.js';
import { api, loginAs, makeAccount, makeBond, makeOwner, makePrice, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { reverseTransaction } from '../transactions/service.js';
import { withTx } from '../../db.js';
import { closeChecks } from './closeChecks.js';
import { backdatedEntries, processingJobs, reprocessFrom, retryJob, REPROCESS_STEPS } from './closing.js';
import { processingStatus, runDay, runStep, STEP_NAMES } from './service.js';

const db = { query };
let admin; let admin2; let ops; let checker; let limitedOps; let base; let equity; let bond;

const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
const processingDate = async () => (await query('select processing_date from firm')).rows[0].processing_date;
const stepOf = (out, step) => out.steps.find((s) => s.step === step);
const valueOn = async (accountId, date) => (await query('select cash, net_value from account_value_daily where account_id = $1 and date = $2', [accountId, date])).rows[0];
const batch = (status, template = 'transactions') => insert(db, 'import_batch', { template_code: template, file_name: `${status}.csv`, file_hash: `hash-${status}-${template}-${Date.now()}`, status });

beforeAll(async () => {
  await resetDb();
  await query("update parameter set value = 'false' where key = 'block_on_missing_prices'");
  await query("update parameter set value = 'warn' where key like 'close_check_%' and key <> 'close_check_open_recon_breaks'");
  await setParam('second_approval_required', 'true');
  await setParam('reopen_max_days', '31');
  base = await seedBasics(); // firm.processing_date = 2025-03-31 (a Monday)
  equity = await makeSecurity({ name: 'Granite Tools' });
  bond = await makeBond({ maturity_date: '2031-03-31', day_count: 'ACT/365' });
  await postTxn({ account_id: base.account.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  await postTxn({ account_id: base.account.id, type: 'BUY', trade_date: '2025-03-03', security_id: equity.id, quantity: '100', price: '200' });
  await postTxn({ account_id: base.account.id, type: 'BUY', trade_date: '2025-03-03', security_id: bond.id, quantity: '10', price: '1000' });
  for (const date of ['2025-03-31', '2025-04-01', '2025-04-02', '2025-04-03', '2025-04-04', '2025-04-07', '2025-04-08']) {
    await makePrice(equity.id, date, '210');
    await makePrice(bond.id, date, '1001');
  }
  admin = await api();
  admin2 = await api();
  ops = await loginAs('operations');
  checker = await loginAs('checker');
  limitedOps = await loginAs('operations');
  await insert(db, 'user_scope', { user_id: limitedOps.user.id, scope_kind: 'account', scope_id: base.account.id });
});

describe('closing a day: what has to be finished first', () => {
  it('the close depends on every other step of the day', async () => {
    const alone = await runStep(pool, '2025-04-01', 'advance_processing_date', admin.user);
    expect(alone.status).toBe('failed');
    expect(alone.error).toMatch(/cannot be closed yet\. Run these steps first: Apply due corporate actions, Accrue income/);
    expect(alone.summary.waiting).toEqual(STEP_NAMES.filter((s) => s !== 'advance_processing_date'));
    expect(await processingDate()).toBe('2025-03-31');
    // A day whose steps were run one by one closes once the last of them is done.
    for (const step of STEP_NAMES.slice(0, -1)) expect([step, (await runStep(pool, '2025-04-01', step, admin.user)).status]).not.toEqual([step, 'failed']);
    expect((await runStep(pool, '2025-04-01', 'advance_processing_date', admin.user)).status).toBe('done');
    expect(await processingDate()).toBe('2025-04-01');
  });

  it('a finding is a warning, stops the close or is not looked at, as the parameter says', async () => {
    const waiting = await batch('pending_approval');
    await batch('pending_approval', 'custodian_holdings').catch(() => null); // a statement file: never counted, where that template exists
    await batch('validated'); // loaded but not submitted: not waiting for anyone

    // warn (the default): the day closes and the finding is noted on the step
    let checks = await closeChecks(pool, '2025-04-02');
    expect(checks.find((c) => c.key === 'pending_imports')).toMatchObject({ mode: 'warn', count: 1, status: 'warning', text: '1 import batch is waiting to be approved or posted', link: '/imports/batches' });
    expect(checks.find((c) => c.key === 'open_recon_breaks')).toMatchObject({ mode: 'off', count: null, status: 'off' });
    expect(checks.find((c) => c.key === 'unprocessed_days')).toMatchObject({ count: 0, status: 'ok' });
    let out = await runDay(pool, '2025-04-02', ops.user);
    expect(out.status).toBe('done');
    expect(stepOf(out, 'advance_processing_date').summary).toMatchObject({ processing_date: '2025-04-02', text: 'Processing date is now 2025-04-02, with 1 warning',
      warnings: [{ label: 'Import batches', reason: '1 import batch is waiting to be approved or posted' }] });

    // block: the close fails, the date stays, and the earlier steps are finished
    await setParam('close_check_pending_imports', 'block');
    out = await runDay(pool, '2025-04-03', ops.user);
    expect(out).toMatchObject({ status: 'failed', failed_step: 'advance_processing_date' });
    expect(out.error).toBe('The day cannot be closed: 1 import batch is waiting to be approved or posted. Clear it and rerun this step');
    expect(await processingDate()).toBe('2025-04-02');
    const status = await processingStatus(pool, '2025-04-03');
    expect(status).toMatchObject({ status: 'failed', closed: false });
    expect(status.steps.at(-1).summary.close_checks.find((c) => c.key === 'pending_imports').status).toBe('blocked');

    // once the batch is dealt with, rerunning the one step closes the day
    await query("update import_batch set status = 'rejected' where id = $1", [waiting.id]);
    expect((await runStep(pool, '2025-04-03', 'advance_processing_date', ops.user)).status).toBe('done');
    expect(await processingDate()).toBe('2025-04-03');

    // off: not counted at all
    await setParam('close_check_pending_imports', 'off');
    await batch('approved');
    checks = await closeChecks(pool, '2025-04-04');
    expect(checks.find((c) => c.key === 'pending_imports')).toMatchObject({ mode: 'off', count: null, status: 'off', text: 'Not checked' });
    // a value that is not one of the three falls back to the check's default
    await setParam('close_check_pending_imports', 'sometimes');
    expect((await closeChecks(pool, '2025-04-04')).find((c) => c.key === 'pending_imports')).toMatchObject({ mode: 'warn', count: 1 });
    await setParam('close_check_pending_imports', 'warn');
    await query("update import_batch set status = 'deleted' where status = 'approved'");
  });

  it('skipping a business day is found, and a check whose module is absent is left out', async () => {
    // 2025-04-07 is a Monday; Friday 4 April has not been closed.
    const checks = await closeChecks(pool, '2025-04-07');
    expect(checks.find((c) => c.key === 'unprocessed_days')).toMatchObject({ count: 1, status: 'warning', text: '1 earlier business day has not been closed' });
    const without = await closeChecks(pool, '2025-04-07', { tableExists: async () => false });
    expect(without.map((c) => c.key)).toEqual(['unprocessed_days', 'draft_transactions']);
    await setParam('close_check_unprocessed_days', 'block');
    const out = await runDay(pool, '2025-04-07', ops.user);
    expect(out).toMatchObject({ status: 'failed', failed_step: 'advance_processing_date' });
    expect(out.error).toMatch(/1 earlier business day has not been closed/);
    await setParam('close_check_unprocessed_days', 'warn');
    expect((await runDay(pool, '2025-04-04', ops.user)).status).toBe('done');
    expect((await runDay(pool, '2025-04-07', ops.user)).status).toBe('done');
    expect(await processingDate()).toBe('2025-04-07');
  });

  it('the close checks are read over HTTP by people who see the whole firm', async () => {
    const res = await ops.get('/api/processing/close-checks', { date: '2025-04-08' });
    expect(res.status).toBe(200);
    expect(res.body.checks.map((c) => c.key)).toContain('pending_imports');
    expect((await ops.get('/api/processing/close-checks')).status).toBe(400);
    expect((await limitedOps.get('/api/processing/close-checks', { date: '2025-04-08' })).status).toBe(403);
  });
});

describe('entries dated on a closed day', () => {
  let late;

  it('nothing is flagged while every entry was there when its day was valued', async () => {
    expect(await backdatedEntries(pool)).toMatchObject({ processing_date: '2025-04-07', needs_recalculation: false, entry_count: 0, dates: [], entries: [] });
  });

  it('an entry posted afterwards lists the closed days from its trade date on', async () => {
    const before = await valueOn(base.account.id, '2025-04-03');
    late = (await postTxn({ account_id: base.account.id, type: 'DEPOSIT', trade_date: '2025-04-03', gross_amount: '5000' }, ops.user)).txn;
    const found = await backdatedEntries(pool);
    expect(found).toMatchObject({ needs_recalculation: true, earliest_date: '2025-04-03', entry_count: 1, account_count: 1 });
    expect(found.dates).toEqual([{ date: '2025-04-03', entries: 1 }, { date: '2025-04-04', entries: 1 }, { date: '2025-04-07', entries: 1 }]);
    expect(found.entries).toHaveLength(1);
    expect(found.entries[0]).toMatchObject({ id: late.id, trade_date: '2025-04-03', account_id: base.account.id, type_code: 'DEPOSIT', reversal: false, source: 'manual' });
    // The stored value of the day has not moved by itself.
    expect(await valueOn(base.account.id, '2025-04-03')).toEqual(before);
    // An entry dated after the processing date is ordinary work, not a late one.
    await postTxn({ account_id: base.account.id, type: 'DEPOSIT', trade_date: '2025-04-08', gross_amount: '100' });
    expect((await backdatedEntries(pool)).entry_count).toBe(1);
  });

  it('running the closed days again brings the values up to date and clears the list', async () => {
    const before = await valueOn(base.account.id, '2025-04-03');
    const res = await ops.post('/api/processing/reprocess', { from: '2025-04-03' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: '2025-04-03', to: '2025-04-07', status: 'done', steps: REPROCESS_STEPS });
    expect(res.body.days.map((d) => d.date)).toEqual(['2025-04-03', '2025-04-04', '2025-04-07']);
    const after = await valueOn(base.account.id, '2025-04-03');
    // 5,000 more cash on the day and nothing else
    expect(Number(after.cash) - Number(before.cash)).toBe(5000);
    expect(Number(after.net_value) - Number(before.net_value)).toBe(5000);
    expect(await processingDate()).toBe('2025-04-07');
    expect((await query('select job, status, params from job_run where id = $1', [res.body.job_run_id])).rows[0])
      .toMatchObject({ job: 'daily_reprocess', status: 'done', params: { from: '2025-04-03', to: '2025-04-07', steps: REPROCESS_STEPS } });
    expect((await query("select user_id, after from audit_log where entity = 'processing' and action = 'reprocess' order by id desc limit 1")).rows[0])
      .toMatchObject({ user_id: ops.user.id, after: { from: '2025-04-03', status: 'done' } });
    expect((await backdatedEntries(pool)).needs_recalculation).toBe(false);
    // Running them once more changes nothing.
    await reprocessFrom(pool, '2025-04-03', ops.user);
    expect(await valueOn(base.account.id, '2025-04-03')).toEqual(after);
  });

  it('reversing an entry of a closed day is a late entry too', async () => {
    await withTx((tx) => reverseTransaction(tx, late.id, ops.user, 'Entered twice'));
    const found = await backdatedEntries(pool);
    expect(found).toMatchObject({ needs_recalculation: true, earliest_date: '2025-04-03', entry_count: 1 });
    expect(found.entries[0]).toMatchObject({ trade_date: '2025-04-03', reversal: true });
    const res = await ops.get('/api/processing/backdated');
    expect(res.body.dates.map((d) => d.date)).toEqual(['2025-04-03', '2025-04-04', '2025-04-07']);
    await reprocessFrom(pool, '2025-04-03', ops.user);
    expect((await backdatedEntries(pool)).needs_recalculation).toBe(false);
  });

  it('only closed days can be run again, by the people who run the day', async () => {
    expect((await ops.post('/api/processing/reprocess', { from: '2025-04-08' })).status).toBe(422);
    expect((await ops.post('/api/processing/reprocess', { from: '2023-01-01' })).status).toBe(422);
    expect((await ops.post('/api/processing/reprocess', {})).status).toBe(400);
    expect((await checker.post('/api/processing/reprocess', { from: '2025-04-03' })).status).toBe(403);
    expect((await limitedOps.post('/api/processing/reprocess', { from: '2025-04-03' })).status).toBe(403);
    expect((await limitedOps.get('/api/processing/backdated')).status).toBe(403);
  });
});

describe('reopening a closed day', () => {
  let request;

  it('is asked for by an administrator with a reason and changes nothing by itself', async () => {
    expect((await ops.post('/api/processing/reopen', { date: '2025-04-04', reason: 'Wrong prices' })).status).toBe(403);
    expect((await admin.post('/api/processing/reopen', { date: '2025-04-04' })).status).toBe(400);
    expect((await admin.post('/api/processing/reopen', { date: 'yesterday', reason: 'x' })).status).toBe(400);
    expect((await admin.post('/api/processing/reopen', { date: '2025-04-08', reason: 'Not closed yet' })).status).toBe(422);
    const res = await admin.post('/api/processing/reopen', { date: '2025-04-04', reason: 'Prices of 4 April were loaded from the wrong file' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pending_approval: true, action_request: { kind: 'processing_reopen', status: 'pending', target_path: '/processing', payload: { date: '2025-04-04' } } });
    expect(res.body.action_request.summary).toBe('Reopen 2025-04-04: move the processing date back from 2025-04-07 to 2025-04-03');
    request = res.body.action_request;
    expect(await processingDate()).toBe('2025-04-07');
    expect((await query('select count(*)::int as n from processing_reopen')).rows[0].n).toBe(0);
    // One open request at a time.
    expect((await admin2.post('/api/processing/reopen', { date: '2025-04-07', reason: 'Another one' })).status).toBe(409);
  });

  it('nobody approves their own request, and a user limited to some clients never sees it', async () => {
    expect((await admin.post(`/api/action-requests/${request.id}/approve`)).status).toBe(403);
    const limitedChecker = await loginAs('checker');
    await insert(db, 'user_scope', { user_id: limitedChecker.user.id, scope_kind: 'account', scope_id: base.account.id });
    expect((await limitedChecker.post(`/api/action-requests/${request.id}/approve`)).status).toBe(404);
    expect((await limitedChecker.get('/api/action-requests')).body.rows).toEqual([]);
    expect(await processingDate()).toBe('2025-04-07');
  });

  it('a second person approves: the processing date moves back and the days are open again', async () => {
    const res = await checker.post(`/api/action-requests/${request.id}/approve`);
    expect(res.status).toBe(200);
    expect(await processingDate()).toBe('2025-04-03');
    const row = (await query('select * from processing_reopen')).rows[0];
    expect(row).toMatchObject({ business_date: '2025-04-04', previous_processing_date: '2025-04-07', new_processing_date: '2025-04-03',
      reason: 'Prices of 4 April were loaded from the wrong file', requested_by: admin.user.id, reopened_by: checker.user.id });
    const log = (await query("select user_id, before, after from audit_log where entity = 'firm' and action = 'reopen_day'")).rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ user_id: checker.user.id, before: { processing_date: '2025-04-07' },
      after: { processing_date: '2025-04-03', reopened_from: '2025-04-04', requested_by: admin.user.id, days_marked: 2 } });
    for (const date of ['2025-04-04', '2025-04-07']) {
      const status = await processingStatus(pool, date);
      expect([date, status.status, status.closed, status.steps.at(-1).status]).toEqual([date, 'partial', false, 'pending']);
    }
    expect((await processingStatus(pool, '2025-04-03')).closed).toBe(true);
    const list = await ops.get('/api/processing/reopens');
    expect(list.body.rows[0]).toMatchObject({ business_date: '2025-04-04', requested_by_name: admin.user.name, reopened_by_name: checker.user.name });
    expect((await limitedOps.get('/api/processing/reopens')).status).toBe(403);
  });

  it('the reopened days are run and closed again without doing anything twice', async () => {
    const txns = (await query('select count(*)::int as n from txn')).rows[0].n;
    const value = await valueOn(base.account.id, '2025-04-04');
    const out = await ops.post('/api/processing/run-range', { from: '2025-04-04', to: '2025-04-07' });
    expect(out.body.status).toBe('done');
    expect(await processingDate()).toBe('2025-04-07');
    expect((await query('select count(*)::int as n from txn')).rows[0].n).toBe(txns);
    expect(await valueOn(base.account.id, '2025-04-04')).toEqual(value);
  });

  it('a day too far back is refused, and with the second approver switched off the reopening is done at once', async () => {
    await setParam('reopen_max_days', '2');
    expect((await admin.post('/api/processing/reopen', { date: '2025-04-01', reason: 'Too far' })).status).toBe(422);
    await setParam('second_approval_required', 'false');
    const res = await admin.post('/api/processing/reopen', { date: '2025-04-07', reason: 'Close again after the late file' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ pending_approval: false, reopen: { business_date: '2025-04-07', new_processing_date: '2025-04-04', reopened_by: admin.user.id } });
    expect(await processingDate()).toBe('2025-04-04');
    await setParam('second_approval_required', 'true');
    await setParam('reopen_max_days', '31');
    expect((await runDay(pool, '2025-04-07', ops.user)).status).toBe('done');
  });

  it('a request that can no longer be done is closed as out of date', async () => {
    const asked = await admin.post('/api/processing/reopen', { date: '2025-04-07', reason: 'Late corporate action' });
    expect(asked.status).toBe(202);
    await query("update firm set processing_date = '2025-04-04'"); // somebody moved it meanwhile
    const res = await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(res.status).toBe(422);
    expect((await query('select status from action_request where id = $1', [asked.body.action_request.id])).rows[0].status).toBe('stale');
    await query("update firm set processing_date = '2025-04-07'");
  });
});

describe('run history and trying a failed run again', () => {
  let failedId;

  it('lists runs with how long they took and what went wrong', async () => {
    const stuck = await batch('pending_approval');
    await setParam('close_check_pending_imports', 'block');
    const out = await runDay(pool, '2025-04-08', ops.user);
    expect(out.status).toBe('failed');
    failedId = out.job_run_id;
    const res = await ops.get('/api/processing/jobs', { limit: 5 });
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(5);
    expect(res.body.rows[0]).toMatchObject({ id: failedId, job: 'daily_processing', label: 'Day', business_date: '2025-04-08', status: 'failed', can_retry: true, stalled: false, started_by: ops.user.name });
    expect(res.body.rows[0].error).toMatch(/cannot be closed/);
    expect(res.body.rows[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(res.body.rows.find((r) => r.status === 'done').can_retry).toBe(false);
    expect((await ops.get('/api/processing/jobs', { status: 'failed' })).body.rows.every((r) => r.status === 'failed')).toBe(true);
    expect((await ops.get('/api/processing/jobs', { status: 'nope' })).status).toBe(400);
    expect((await limitedOps.get('/api/processing/jobs')).status).toBe(403);
    await query("update import_batch set status = 'rejected' where id = $1", [stuck.id]);
    await setParam('close_check_pending_imports', 'warn');
  });

  it('a failed run is tried again once, with what it was started with', async () => {
    expect((await checker.post(`/api/processing/jobs/${failedId}/retry`)).status).toBe(403);
    expect((await limitedOps.post(`/api/processing/jobs/${failedId}/retry`)).status).toBe(403);
    const res = await ops.post(`/api/processing/jobs/${failedId}/retry`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ job: 'daily_processing', retry_of: failedId, result: { date: '2025-04-08', status: 'done' } });
    expect(await processingDate()).toBe('2025-04-08');
    expect((await query('select retry_of, status from job_run where id = $1', [res.body.result.job_run_id])).rows[0]).toEqual({ retry_of: failedId, status: 'done' });
    expect((await query("select user_id, after from audit_log where entity = 'processing' and action = 'retry' order by id desc limit 1")).rows[0])
      .toMatchObject({ user_id: ops.user.id, after: { retry_of: failedId, status: 'done' } });
    const again = await ops.post(`/api/processing/jobs/${failedId}/retry`);
    expect(again.status).toBe(422);
    expect(again.body.error.message).toMatch(/already tried again/);
    expect((await ops.post(`/api/processing/jobs/${res.body.result.job_run_id}/retry`)).status).toBe(422);
    expect((await ops.post('/api/processing/jobs/999999/retry')).status).toBe(404);
    expect((await processingJobs(pool)).find((r) => r.id === failedId)).toMatchObject({ can_retry: false, retried_by: res.body.result.job_run_id });
  });

  it('a range that stopped is carried on from the day it stopped on', async () => {
    const calls = [];
    const failing = { runners: { verify_prices: async (_db, date) => { calls.push(date); if (date === '2025-04-10') throw new Error('Price feed is down'); return { text: 'ok' }; } } };
    const { runRange } = await import('./service.js');
    const out = await runRange(pool, '2025-04-09', '2025-04-11', ops.user, failing);
    expect(out.status).toBe('failed');
    expect((await query('select summary from job_run where id = $1', [out.job_run_id])).rows[0].summary).toMatchObject({ stopped_on: '2025-04-10', failed_step: 'verify_prices', done: 1 });
    calls.length = 0;
    const retried = await retryJob(pool, out.job_run_id, ops.user, { runners: { verify_prices: async (_db, date) => { calls.push(date); return { text: 'ok' }; } } });
    expect(retried.result).toMatchObject({ from: '2025-04-10', to: '2025-04-11', status: 'done' });
    expect(calls).toEqual(['2025-04-10', '2025-04-11']);
    expect(await processingDate()).toBe('2025-04-11');
  });

  it('a run that never recorded an end is shown as failed and can be tried again', async () => {
    const lost = await insert(db, 'job_run', { job: 'daily_processing', business_date: '2025-04-11', params: JSON.stringify({ date: '2025-04-11', steps: ['verify_prices'] }), status: 'running' });
    await query("update job_run set started_at = now() - interval '2 hours' where id = $1", [lost.id]);
    const listed = (await processingJobs(pool)).find((r) => r.id === lost.id);
    expect(listed).toMatchObject({ status: 'failed', stalled: true, can_retry: true });
    expect(listed.error).toMatch(/Did not finish/);
    const res = await ops.post(`/api/processing/jobs/${lost.id}/retry`);
    expect(res.body.result.steps.map((s) => s.step)).toEqual(['verify_prices']);
    expect((await query('select status, error, finished_at from job_run where id = $1', [lost.id])).rows[0]).toMatchObject({ status: 'failed' });
  });
});

describe('every step can be run twice', () => {
  const snapshot = async () => ({
    txns: (await query('select id, account_id, trade_date, status, net_amount, quantity from txn order by id')).rows,
    lots: (await query('select id, account_id, security_id, quantity_remaining from tax_lot order by id')).rows,
    accruals: (await query('select account_id, security_id, date, kind, amount, settled_txn_id from income_accrual order by account_id, security_id, date, kind')).rows,
    values: (await query('select account_id, date, cash, market_value, accrued, net_value from account_value_daily order by account_id, date')).rows,
    actions: (await query('select id, status from corporate_action order by id')).rows,
    firm: await processingDate(),
  });

  it('a second run of each step, in any state of the day, leaves the books as they were', async () => {
    // A day with something for the steps to do: a deposit that matures and interest to accrue.
    const owner = await makeOwner();
    const account = await makeAccount({ owner_id: owner.id });
    const deposit = await makeSecurity({ subtype: 'FD_BANK', name: 'Sample Bank deposit', coupon_rate: '7.3', coupon_frequency: 0, day_count: 'ACT/365', maturity_date: '2025-04-14' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-04-01', gross_amount: '500000' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT_PLACE', trade_date: '2025-04-11', security_id: deposit.id, quantity: '250000', price: '1' });
    await makePrice(equity.id, '2025-04-14', '212');
    await makePrice(bond.id, '2025-04-14', '1002');

    for (const step of STEP_NAMES) {
      const first = await runStep(pool, '2025-04-14', step, ops.user);
      expect([step, first.status]).not.toEqual([step, 'failed']);
      const before = await snapshot();
      const second = await runStep(pool, '2025-04-14', step, ops.user);
      expect([step, second.status]).toEqual([step, first.status]);
      expect([step, await snapshot()]).toEqual([step, before]);
    }
    expect(await processingDate()).toBe('2025-04-14');
    // The deposit was redeemed exactly once.
    expect((await query('select count(*)::int as n from tax_lot where security_id = $1 and quantity_remaining > 0', [deposit.id])).rows[0].n).toBe(0);
    const before = await snapshot();
    expect((await runDay(pool, '2025-04-14', ops.user)).status).toBe('done');
    expect(await snapshot()).toEqual(before);
    expect((await query('select count(*)::int as n from processing_step_run where business_date = $1', ['2025-04-14'])).rows[0].n).toBe(STEP_NAMES.length);
  });
});
