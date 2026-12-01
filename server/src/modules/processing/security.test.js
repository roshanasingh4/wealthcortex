import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import { api, loginAs, makeAccount, makeOwner, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { runDay, runStep } from './service.js';

const db = { query };
let admin; let ops; let limitedOps; let base; let other;

const WRITES = [
  ['/api/processing/run', { date: '2025-04-01' }],
  ['/api/processing/run-range', { from: '2025-04-01', to: '2025-04-01' }],
  ['/api/processing/steps/verify_prices/run', { date: '2025-04-01' }],
  ['/api/processing/accruals', { from: '2025-04-01', to: '2025-04-01' }],
];

beforeAll(async () => {
  await resetDb();
  await query("update parameter set value = 'false' where key = 'block_on_missing_prices'");
  base = await seedBasics(); // firm.processing_date = 2025-03-31
  other = await makeAccount({ owner_id: (await makeOwner({ name: 'Other Owner' })).id, name: 'Other Account' });
  await postTxn({ account_id: other.id, type: 'DEPOSIT', trade_date: '2025-03-03', gross_amount: '5000' });
  admin = await api();
  ops = await loginAs('operations');
  // An operations user whose access is limited to one account.
  limitedOps = await loginAs('operations');
  await insert(db, 'user_scope', { user_id: limitedOps.user.id, scope_kind: 'account', scope_id: base.account.id });
});

describe('processing: who may start the jobs', () => {
  it('only administrators and operations', async () => {
    for (const role of ['viewer', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance']) {
      const user = await loginAs(role);
      for (const [path, body] of WRITES) expect([role, path, (await user.post(path, body)).status]).toEqual([role, path, 403]);
    }
    expect((await query('select count(*)::int as n from processing_step_run')).rows[0].n).toBe(0);
    expect((await query("select count(*)::int as n from job_run where job like 'daily_processing%'")).rows[0].n).toBe(0);
  });

  it('the daily run covers every client, so a user limited to some clients cannot start it', async () => {
    for (const [path, body] of WRITES.slice(0, 3)) expect([path, (await limitedOps.post(path, body)).status]).toEqual([path, 403]);
    expect((await query('select count(*)::int as n from processing_step_run')).rows[0].n).toBe(0);
  });

  it('accruals for a coverage stay inside the user\'s own accounts', async () => {
    const mine = await limitedOps.post('/api/processing/accruals', { from: '2025-04-01', to: '2025-04-02' });
    expect(mine.body.accounts).toBe(1);
    const theirs = await limitedOps.post('/api/processing/accruals', { from: '2025-04-01', to: '2025-04-02', scope_kind: 'account', scope_id: other.id });
    expect(theirs.body.accounts).toBe(0);
    expect((await ops.post('/api/processing/accruals', { from: '2025-04-01', to: '2025-04-02' })).body.accounts).toBe(2);
  });
});

describe('processing: every run is recorded against the person who started it', () => {
  it('run, run-range, a single step and accruals each write an audit row', async () => {
    const before = (await query('select coalesce(max(id), 0) as id from audit_log')).rows[0].id;
    const actions = async () => (await query("select action, user_id, after from audit_log where entity = 'processing' and id > $1 order by id", [before])).rows;
    const day = await ops.post('/api/processing/run', { date: '2025-04-01' });
    expect(day.body.status).toBe('done');
    await admin.post('/api/processing/steps/verify_prices/run', { date: '2025-04-01' });
    await ops.post('/api/processing/run-range', { from: '2025-04-02', to: '2025-04-02' });
    await ops.post('/api/processing/accruals', { from: '2025-04-01', to: '2025-04-02' });
    const log = await actions();
    expect(log.map((r) => [r.action, r.user_id])).toEqual([
      ['run_day', ops.user.id], ['run_step', admin.user.id], ['run_range', ops.user.id], ['accruals', ops.user.id],
    ]);
    expect(log[0].after).toMatchObject({ date: '2025-04-01', status: 'done', job_run_id: day.body.job_run_id });
    expect(log[1].after).toMatchObject({ date: '2025-04-01', step: 'verify_prices' });
    // The move of the firm's processing date is itself on the audit trail.
    const moved = (await query("select user_id, before, after from audit_log where entity = 'firm' and action = 'processing_date' order by id")).rows;
    expect(moved[0]).toMatchObject({ user_id: ops.user.id, before: { processing_date: '2025-03-31' }, after: { processing_date: '2025-04-01' } });
  });
});

describe('processing: bounded and fixed inputs', () => {
  it('ranges are capped before any work is done', async () => {
    expect((await ops.post('/api/processing/accruals', { from: '0001-01-01', to: '9999-12-31' })).status).toBe(400);
    expect((await ops.post('/api/processing/accruals', { from: '2024-01-01', to: '2025-06-30' })).status).toBe(400);
    expect((await ops.post('/api/processing/run-range', { from: '0001-01-01', to: '9999-12-31' })).status).toBe(400);
    const started = Date.now();
    const calendar = await ops.get('/api/processing/calendar', { from: '0001-01-01', to: '9999-12-31' });
    expect([400, 422]).toContain(calendar.status);
    expect(Date.now() - started).toBeLessThan(1000);
    expect((await ops.get('/api/processing/calendar', { to: 'tomorrow' })).status).toBe(400);
    expect((await ops.get('/api/processing/calendar', { from: '2025-04-01', to: ['2025-04-02', '2025-04-03'] })).status).toBe(400);
    expect((await ops.get('/api/processing/status', { date: ['2025-04-01', '2025-04-02'] })).status).toBe(400);
  });

  it('step names come from the fixed list: inherited property names are not steps', async () => {
    for (const step of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect((await admin.post(`/api/processing/steps/${step}/run`, { date: '2025-04-01' })).status).toBe(400);
      expect((await admin.post('/api/processing/run', { date: '2025-04-01', steps: [step] })).status).toBe(400);
      await expect(runStep(db, '2025-04-01', step, admin.user)).rejects.toMatchObject({ status: 400 });
      await expect(runStep(db, '2025-04-01', step, admin.user, { runners: {} })).rejects.toMatchObject({ status: 400 });
    }
    expect((await admin.post('/api/processing/run', { date: '2025-04-01', steps: 'verify_prices' })).status).toBe(400);
    expect((await admin.post('/api/processing/run', { date: '2025-04-01', steps: [{ step: 'verify_prices' }] })).status).toBe(400);
    expect((await admin.post('/api/processing/run', { date: '2025-04-01', steps: Array.from({ length: 500 }, () => 'verify_prices') })).status).toBe(400);
    expect((await query("select count(*)::int as n from processing_step_run where step in ('constructor', '__proto__', 'toString', 'hasOwnProperty')")).rows[0].n).toBe(0);
  });

  it('options a request cannot set: other modules\' functions are looked up from fixed names only', async () => {
    // A body that tries to override a step runner or an optional module function is ignored.
    let called = false;
    const res = await admin.post('/api/processing/run', {
      date: '2025-04-01', steps: ['verify_prices'], runners: { verify_prices: 'x' }, performanceBatch: '../../../evil.js', evaluateAlerts: null,
    });
    expect(res.status).toBe(200);
    expect(res.body.steps.map((x) => x.step)).toEqual(['verify_prices']);
    // The same options do work for code that calls the service directly (tests, other modules).
    await runDay(db, '2025-04-01', admin.user, { steps: ['verify_prices'], runners: { verify_prices: async () => { called = true; return { text: 'stub' }; } } });
    expect(called).toBe(true);
  });
});

describe('processing: what a user limited to some clients reads', () => {
  it('the checklist shows step status but not the firm-wide detail', async () => {
    await runStep(db, '2025-04-03', 'verify_prices', admin.user, { runners: { verify_prices: async () => ({ text: '1 price missing', missing: [{ security: 'Other client holding' }] }) } });
    const full = (await ops.get('/api/processing/status', { date: '2025-04-03' })).body.steps.find((x) => x.step === 'verify_prices');
    expect(full.summary).toMatchObject({ text: '1 price missing', missing: [{ security: 'Other client holding' }] });
    const cut = (await limitedOps.get('/api/processing/status', { date: '2025-04-03' })).body.steps.find((x) => x.step === 'verify_prices');
    expect(cut.status).toBe('done');
    expect(cut.summary).toBeNull();
    expect(cut.error).toBeNull();
  });
});
