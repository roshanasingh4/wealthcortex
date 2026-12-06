import { beforeAll, describe, expect, it } from 'vitest';
import { pool, query, withTx } from '../../db.js';
import {
  api, loginAs, makeAccount, makeBond, makeFuture, makeOwner, makePrice, makeSecurity, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { applyCorporateAction, reverseCorporateAction } from '../corporate-actions/service.js';
import { cashOf, makeCorporateAction, openLotsOf } from '../corporate-actions/testing.js';
import { reverseTransaction } from '../transactions/service.js';
import { accountValue } from '../valuation/service.js';
import { accrueDividends, accrueInterest } from './accruals.js';
import { businessDays, periodStart, processingStatus, runDay, runStep, STEP_NAMES } from './service.js';

const OPTIONAL_STEPS = ['expire_orders', 'generate_plan_orders', 'accrue_fees', 'compute_performance', 'review_constraints', 'evaluate_alerts'];

let admin; let viewer;
const user = () => admin.user;
const statuses = (out) => Object.fromEntries(out.steps.map((s) => [s.step, s.status]));
const stepOf = (out, step) => out.steps.find((s) => s.step === step);

async function fundedAccount(o = {}) {
  const account = await makeAccount({ owner_id: (await makeOwner()).id, ...o });
  await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  return account;
}
const accruals = async (accountId, kind = 'interest') => (await query(
  'select date, amount, settled_txn_id from income_accrual where account_id = $1 and kind = $2 order by date', [accountId, kind])).rows;
const txnCount = async () => (await query('select count(*)::int as n from txn')).rows[0].n;

beforeAll(async () => {
  await resetDb();
  await query("update parameter set value = 'false' where key = 'block_on_missing_prices'");
  await seedBasics(); // firm.processing_date = 2025-03-31
  admin = await api();
  viewer = await loginAs('viewer');
});

describe('interest accruals', () => {
  let account; let bond; let coupon;

  it('accrues day by day on the quantity held the day before, idempotently', async () => {
    bond = await makeBond({ maturity_date: '2030-06-30', day_count: 'ACT/365' });
    account = await fundedAccount();
    await postTxn({ account_id: account.id, type: 'BUY', security_id: bond.id, trade_date: '2024-07-01', quantity: '10', price: '980' });
    const first = await withTx((tx) => accrueInterest(tx, [account.id], '2024-07-01', '2024-07-31'));
    // Bought 1 Jul: the first accrual is dated 2 Jul. 30 rows of 800 / 365 = 2.1918 each = 65.7540
    expect(first).toEqual({ rows: 30, amount: '65.7540', settled: 0 });
    const rows = await accruals(account.id);
    expect(rows).toHaveLength(30);
    expect(rows[0]).toEqual({ date: '2024-07-02', amount: '2.1918', settled_txn_id: null });
    expect(rows[29]).toEqual({ date: '2024-07-31', amount: '2.1918', settled_txn_id: null });
    expect(await withTx((tx) => accrueInterest(tx, [account.id], '2024-07-01', '2024-07-31'))).toEqual(first);
    expect(await accruals(account.id)).toEqual(rows);
    expect((await accountValue(pool, [account.id], '2024-07-31'))[0].accrued).toBe('65.7540');
  });

  it('a coupon received settles the accruals up to its date', async () => {
    coupon = await postTxn({ account_id: account.id, type: 'INTEREST', security_id: bond.id, trade_date: '2024-07-20', gross_amount: '40' });
    const res = await withTx((tx) => accrueInterest(tx, [account.id], '2024-07-31', '2024-07-31'));
    // 2 Jul to 20 Jul = 19 rows settled; 21 Jul to 31 Jul = 11 rows of 2.1918 = 24.1098 still accrued
    expect(res.settled).toBe(19);
    const rows = await accruals(account.id);
    expect(rows.filter((r) => r.settled_txn_id === coupon.txn.id).map((r) => r.date)).toEqual(rows.slice(0, 19).map((r) => r.date));
    expect(rows.slice(19).every((r) => r.settled_txn_id === null)).toBe(true);
    expect((await accountValue(pool, [account.id], '2024-07-31'))[0].accrued).toBe('24.1098');
    // Before the coupon date the whole accrual was still outstanding: 18 rows to 19 Jul = 39.4524
    expect((await accountValue(pool, [account.id], '2024-07-19'))[0].accrued).toBe('39.4524');
  });

  it('reversing the coupon opens them again', async () => {
    await withTx((tx) => reverseTransaction(tx, coupon.txn.id, user(), 'Entered twice'));
    await withTx((tx) => accrueInterest(tx, [account.id], '2024-07-31', '2024-07-31'));
    expect((await accruals(account.id)).every((r) => r.settled_txn_id === null)).toBe(true);
  });

  it('a coupon corporate action settles them too, and selling out settles the rest', async () => {
    const ca = await makeCorporateAction({ security_id: bond.id, kind: 'coupon', record_date: '2024-07-24', payment_date: '2024-07-25' });
    await applyCorporateAction(pool, ca.id, user());
    const rows = await accruals(account.id);
    // 2 Jul to 25 Jul = 24 rows
    expect(rows.filter((r) => r.settled_txn_id !== null)).toHaveLength(24);
    const sale = await postTxn({ account_id: account.id, type: 'SELL', security_id: bond.id, trade_date: '2024-07-31', quantity: '10', price: '985', accrued_interest: '13.15' });
    await withTx((tx) => accrueInterest(tx, [account.id], '2024-08-01', '2024-08-02'));
    const after = await accruals(account.id);
    // Nothing accrues after the sale, and the six rows from 26 Jul to 31 Jul are settled by it.
    expect(after).toHaveLength(30);
    expect(after.filter((r) => r.settled_txn_id === sale.txn.id)).toHaveLength(6);
    expect((await accountValue(pool, [account.id], '2024-08-02'))[0].accrued).toBe('0.0000');
  });
});

describe('dividends receivable', () => {
  it('accrues from the ex-date and is settled when the action is applied', async () => {
    const equity = await makeSecurity({ name: 'Orchid Metals' });
    const account = await fundedAccount();
    await postTxn({ account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-02', quantity: '200', price: '50' });
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'dividend', ex_date: '2024-09-10', payment_date: '2024-09-25', rate: 2.5, tds_rate: 10 });
    expect(await withTx((tx) => accrueDividends(tx, [account.id], '2024-09-09', '2024-09-09'))).toEqual({ rows: 0, amount: '0.0000' });
    // 200 x 2.50 = 500 receivable from the ex-date
    expect(await withTx((tx) => accrueDividends(tx, [account.id], '2024-09-10', '2024-09-10'))).toEqual({ rows: 1, amount: '500.0000' });
    await withTx((tx) => accrueDividends(tx, [account.id], '2024-09-11', '2024-09-11'));
    expect(await accruals(account.id, 'dividend')).toEqual([{ date: '2024-09-10', amount: '500.0000', settled_txn_id: null }]);
    expect((await accountValue(pool, [account.id], '2024-09-09'))[0].accrued).toBe('0.0000');
    expect((await accountValue(pool, [account.id], '2024-09-20'))[0].accrued).toBe('500.0000');

    await applyCorporateAction(pool, ca.id, user());
    const [row] = await accruals(account.id, 'dividend');
    expect(row.settled_txn_id).not.toBeNull();
    // Still receivable before the payment date, gone from it.
    expect((await accountValue(pool, [account.id], '2024-09-24'))[0].accrued).toBe('500.0000');
    expect((await accountValue(pool, [account.id], '2024-09-25'))[0].accrued).toBe('0.0000');

    await reverseCorporateAction(pool, ca.id, user(), 'Withdrawn');
    expect(await accruals(account.id, 'dividend')).toEqual([]);
    // Sold out, so the day runs further down do not ask for a price for it.
    await postTxn({ account_id: account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-10-01', quantity: '200', price: '52' });
  });
});

describe('a day of processing', () => {
  let account; let equity; let bond; let deposit; let future; let dividend; let blocked; let blockedCa;

  beforeAll(async () => {
    account = await fundedAccount({ name: 'Processing account' });
    equity = await makeSecurity({ name: 'Pinnacle Motors' });
    bond = await makeBond({ maturity_date: '2031-03-31', day_count: 'ACT/365' });
    // A deposit of 2,50,000 at 7.3% (50 a day) maturing on Monday 7 Apr 2025.
    deposit = await makeSecurity({ subtype: 'FD_BANK', name: 'Sample Bank deposit', coupon_rate: '7.3', coupon_frequency: 0, day_count: 'ACT/365', maturity_date: '2025-04-07' });
    future = await makeFuture({ name: 'Pinnacle April future', expiry_date: '2025-04-03', underlying_id: equity.id });
    const post = (type, trade_date, o) => postTxn({ account_id: account.id, type, trade_date, ...o });
    await post('BUY', '2024-06-03', { security_id: equity.id, quantity: '100', price: '400' });
    await post('BUY', '2025-03-28', { security_id: bond.id, quantity: '10', price: '990' });
    await post('DEPOSIT_PLACE', '2025-03-28', { security_id: deposit.id, quantity: '250000', price: '1' });
    await post('BUY_OPEN', '2025-03-28', { security_id: future.id, quantity: '2', price: '410' });
    await makePrice(equity.id, '2025-03-31', '420');
    await makePrice(equity.id, '2025-04-01', '425');
    await makePrice(bond.id, '2025-03-31', '995');
    await makePrice(future.id, '2025-03-31', '421');
    dividend = await makeCorporateAction({ security_id: equity.id, kind: 'dividend', ex_date: '2025-03-25', payment_date: '2025-04-01', rate: 5 });
  });

  it('runs every step in order, values the portfolio and advances the processing date', async () => {
    const cash = await cashOf(account.id);
    const out = await runDay(pool, '2025-04-01', user());
    expect(out.status).toBe('done');
    expect(out.steps.map((s) => s.step)).toEqual(STEP_NAMES);
    expect(STEP_NAMES).toEqual([
      'apply_due_corporate_actions', 'accrue_income', 'debt_maturities', 'expire_derivatives', 'expire_kyc', 'expire_orders', 'generate_plan_orders',
      'verify_prices', 'accrue_fees', 'value_portfolios', 'compute_performance', 'review_constraints', 'evaluate_alerts', 'advance_processing_date',
    ]);
    // Steps of this module always run. Those that belong to other modules run when that module is installed and are
    // skipped with a note otherwise; either way they do not hold up the day.
    expect(statuses(out)).toMatchObject({
      apply_due_corporate_actions: 'done', accrue_income: 'done', debt_maturities: 'done', expire_derivatives: 'done',
      verify_prices: 'done', value_portfolios: 'done', advance_processing_date: 'done',
    });
    for (const step of OPTIONAL_STEPS) {
      const res = stepOf(out, step);
      expect(['done', 'skipped']).toContain(res.status);
      if (res.status === 'skipped') expect(res.summary.text).toMatch(/not installed/);
      else expect(typeof res.summary.text).toBe('string');
    }
    // The dividend due on 1 Apr was applied: 100 x 5 = 500
    expect(stepOf(out, 'apply_due_corporate_actions').summary).toMatchObject({ actions: 1, accounts_applied: 1, accounts_failed: 0 });
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(500);
    expect((await query('select status from corporate_action where id = $1', [dividend.id])).rows[0].status).toBe('applied');
    // One day of interest on the bond (800 / 365 = 2.1918) and on the deposit (50.0000)
    expect(stepOf(out, 'accrue_income').summary).toMatchObject({ interest_rows: 2, interest_amount: '52.1918' });
    expect(stepOf(out, 'verify_prices').summary).toMatchObject({ missing: 0 });
    expect(stepOf(out, 'value_portfolios').summary.text).toMatch(/accounts? valued/);

    const value = (await query('select * from account_value_daily where account_id = $1 and date = $2', [account.id, '2025-04-01'])).rows[0];
    // Market value: 100 x 425 + 10 x 995 + deposit at cost 2,50,000 + 2 futures x 421 x 50 = 3,44,550
    expect(value.market_value).toBe('344550.0000');
    expect(value.accrued).toBe('52.1918');
    expect(value.cash).toBe(await cashOf(account.id));
    expect((await query('select processing_date from firm')).rows[0].processing_date).toBe('2025-04-01');
    const job = (await query('select job, business_date, status, summary from job_run where id = $1', [out.job_run_id])).rows[0];
    expect(job).toMatchObject({ job: 'daily_processing', business_date: '2025-04-01', status: 'done' });
  });

  it('running the same day again changes nothing', async () => {
    const before = { txns: await txnCount(), values: (await query('select * from account_value_daily order by account_id, date')).rows,
      accruals: (await query('select account_id, security_id, date, kind, amount, settled_txn_id from income_accrual order by account_id, security_id, date, kind')).rows };
    const out = await runDay(pool, '2025-04-01', user());
    expect(out.status).toBe('done');
    expect(stepOf(out, 'apply_due_corporate_actions').summary).toMatchObject({ actions: 0 });
    expect(await txnCount()).toBe(before.txns);
    expect((await query('select * from account_value_daily order by account_id, date')).rows).toEqual(before.values);
    expect((await query('select account_id, security_id, date, kind, amount, settled_txn_id from income_accrual order by account_id, security_id, date, kind')).rows).toEqual(before.accruals);
    expect((await query('select count(*)::int as n from processing_step_run where business_date = $1', ['2025-04-01'])).rows[0].n).toBe(STEP_NAMES.length);
  });

  it('shows the checklist over HTTP and guards who can run it', async () => {
    const res = await viewer.get('/api/processing/status', { date: '2025-04-01' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ date: '2025-04-01', status: 'done', is_business_day: true, processing_date: '2025-04-01', next_date: '2025-04-02', running: false });
    expect(res.body.steps.map((s) => [s.step, s.phase])).toEqual([
      ['apply_due_corporate_actions', 'start_of_day'], ['accrue_income', 'start_of_day'], ['debt_maturities', 'start_of_day'],
      ['expire_derivatives', 'start_of_day'], ['expire_kyc', 'start_of_day'], ['expire_orders', 'start_of_day'], ['generate_plan_orders', 'start_of_day'], ['verify_prices', 'end_of_day'], ['accrue_fees', 'end_of_day'],
      ['value_portfolios', 'end_of_day'], ['compute_performance', 'end_of_day'], ['review_constraints', 'end_of_day'], ['evaluate_alerts', 'end_of_day'],
      ['advance_processing_date', 'end_of_day'],
    ]);
    expect(res.body.steps.every((s) => (OPTIONAL_STEPS.includes(s.step) ? ['done', 'skipped'] : ['done']).includes(s.status))).toBe(true);
    expect(res.body.steps.every((s) => s.label && s.label === s.label.trim())).toBe(true);
    expect(res.body.steps[0].duration_ms).toBeGreaterThanOrEqual(0);
    // With no date it shows the next day to process, not yet run.
    const next = await viewer.get('/api/processing/status');
    expect(next.body).toMatchObject({ date: '2025-04-02', status: 'not_run' });
    expect(next.body.steps.every((s) => s.status === 'pending')).toBe(true);
    expect((await viewer.post('/api/processing/run', { date: '2025-04-02' })).status).toBe(403);
    expect((await admin.post('/api/processing/run', {})).status).toBe(400);
    expect((await admin.post('/api/processing/steps/no_such_step/run', { date: '2025-04-02' })).status).toBe(400);
  });

  it('a failing step stops the chain, and the day completes once it is fixed and rerun', async () => {
    blocked = await fundedAccount({ name: 'Suspended account' });
    await postTxn({ account_id: blocked.id, type: 'BUY', security_id: equity.id, trade_date: '2024-06-03', quantity: '50', price: '400' });
    blockedCa = await makeCorporateAction({ security_id: equity.id, kind: 'bonus', ex_date: '2025-04-02', ratio_old: 1, ratio_new: 1 });
    await makePrice(equity.id, '2025-04-02', '212');
    await query("update account set status = 'suspended' where id = $1", [blocked.id]);

    const res = await admin.post('/api/processing/run', { date: '2025-04-02' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'failed', failed_step: 'apply_due_corporate_actions' });
    expect(res.body.steps).toHaveLength(1);
    expect(res.body.steps[0].summary).toMatchObject({ accounts_applied: 1, accounts_failed: 1 });
    expect(res.body.steps[0].summary.items[0].errors[0].error).toMatch(/suspended/);
    const status = await processingStatus(pool, '2025-04-02');
    expect(status.status).toBe('failed');
    expect(status.steps.map((s) => s.status)).toEqual(['failed', ...STEP_NAMES.slice(1).map(() => 'pending')]);
    expect(status.steps[0].error).toMatch(/could not be applied/);
    expect((await query('select processing_date from firm')).rows[0].processing_date).toBe('2025-04-01');
    expect((await query('select status from job_run order by id desc limit 1')).rows[0].status).toBe('failed');

    await query("update account set status = 'active' where id = $1", [blocked.id]);
    const rerun = await admin.post('/api/processing/steps/apply_due_corporate_actions/run', { date: '2025-04-02' });
    expect(rerun.body).toMatchObject({ step: 'apply_due_corporate_actions', status: 'done' });
    expect(rerun.body.summary).toMatchObject({ accounts_applied: 1, accounts_failed: 0 });
    // The account applied the first time was not given a second bonus.
    expect((await openLotsOf(account.id, equity.id)).map((l) => l.quantity)).toEqual(['100.000000', '100.000000']);
    expect((await openLotsOf(blocked.id, equity.id)).map((l) => l.quantity)).toEqual(['50.000000', '50.000000']);

    const out = await runDay(pool, '2025-04-02', user());
    expect(out.status).toBe('done');
    expect((await query('select processing_date from firm')).rows[0].processing_date).toBe('2025-04-02');
    expect((await processingStatus(pool, '2025-04-02')).status).toBe('done');
  });

  it('runs chosen steps only, in the standard order', async () => {
    const out = await runDay(pool, '2025-04-02', user(), { steps: ['value_portfolios', 'verify_prices'] });
    expect(out.steps.map((s) => s.step)).toEqual(['verify_prices', 'value_portfolios']);
    await expect(runDay(pool, '2025-04-02', user(), { steps: ['nope'] })).rejects.toMatchObject({ status: 400 });
  });

  it('missing prices are a warning, or a failure when the parameter says so', async () => {
    const unpriced = await makeSecurity({ name: 'Quartz Unlisted' });
    await postTxn({ account_id: account.id, type: 'BUY', security_id: unpriced.id, trade_date: '2025-04-01', quantity: '10', price: '100' });
    const warned = await runStep(pool, '2025-04-02', 'verify_prices', user());
    expect(warned.status).toBe('done');
    expect(warned.summary).toMatchObject({ missing: 1, text: '1 price missing' });
    expect(warned.summary.warnings[0]).toMatchObject({ security_name: 'Quartz Unlisted', last_price_date: null });
    await query("update parameter set value = 'true' where key = 'block_on_missing_prices'");
    const failed = await runStep(pool, '2025-04-02', 'verify_prices', user());
    expect(failed.status).toBe('failed');
    expect(failed.summary.missing).toBe(1);
    await query("update parameter set value = 'false' where key = 'block_on_missing_prices'");
    await makePrice(unpriced.id, '2025-04-02', '100');
    expect((await runStep(pool, '2025-04-02', 'verify_prices', user())).summary.missing).toBe(0);
  });

  it('runs a range of business days: skips the weekend and a holiday, expires the future and matures the deposit', async () => {
    await query("insert into holiday (date, description) values ('2025-04-04', 'Sample holiday')");
    expect(await businessDays(pool, '2025-04-03', '2025-04-08')).toEqual(['2025-04-03', '2025-04-07', '2025-04-08']);
    // Monday 7 Apr answers for the holiday and the weekend before it; an ordinary weekday only for itself.
    expect(await periodStart(pool, '2025-04-07')).toBe('2025-04-04');
    expect(await periodStart(pool, '2025-04-08')).toBe('2025-04-08');
    await makePrice(future.id, '2025-04-03', '215', { settle: '216' });
    for (const d of ['2025-04-03', '2025-04-07', '2025-04-08']) {
      await makePrice(equity.id, d, '213');
      await makePrice(bond.id, d, '996');
    }
    const cash = await cashOf(account.id);
    const res = await admin.post('/api/processing/run-range', { from: '2025-04-03', to: '2025-04-08' });
    expect(res.status).toBe(200);
    expect(res.body.days.filter((d) => d.status !== 'done')).toEqual([]);
    expect(res.body.status).toBe('done');
    expect(res.body.days.map((d) => [d.date, d.status])).toEqual([['2025-04-03', 'done'], ['2025-04-07', 'done'], ['2025-04-08', 'done']]);
    expect((await query('select processing_date from firm')).rows[0].processing_date).toBe('2025-04-08');

    // The future expired on 3 Apr: 2 contracts closed at the settlement price of 216 x 50 = 21,600.
    const expiry = (await processingStatus(pool, '2025-04-03')).steps.find((s) => s.step === 'expire_derivatives');
    expect(expiry.summary).toMatchObject({ closed: 1, flagged: 0 });
    expect(expiry.summary.items[0]).toMatchObject({ security_name: 'Pinnacle April future', quantity: '2.000000', price: '216.000000' });
    expect(await openLotsOf(account.id, future.id)).toEqual([]);

    // The deposit matured on 7 Apr: principal 2,50,000 plus the interest accrued by the daily runs.
    const maturity = (await processingStatus(pool, '2025-04-07')).steps.find((s) => s.step === 'debt_maturities');
    expect(maturity.summary).toMatchObject({ securities: 1, accounts_redeemed: 1, accounts_failed: 0 });
    expect(await openLotsOf(account.id, deposit.id)).toEqual([]);
    const system = (await query("select * from corporate_action where security_id = $1 and kind = 'redemption'", [deposit.id])).rows;
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ system_generated: true, status: 'applied', approval_status: 'approved', payment_date: '2025-04-07', include_accrued: true });
    // Interest accrued on every calendar day from 1 Apr to 7 Apr: Monday's run covers the holiday and the weekend before it.
    // 7 x 50 = 350 of interest paid with the principal.
    expect((await query("select date from income_accrual where account_id = $1 and security_id = $2 order by date", [account.id, deposit.id])).rows.map((r) => r.date)).toEqual(
      ['2025-04-01', '2025-04-02', '2025-04-03', '2025-04-04', '2025-04-05', '2025-04-06', '2025-04-07']);
    const matured = (await query(`
      select t.gross_amount, t.accrued_interest, t.net_amount from txn t join txn_type tt on tt.id = t.txn_type_id
      where t.account_id = $1 and tt.code = 'DEPOSIT_MATURE' and t.status = 'posted'`, [account.id])).rows;
    expect(matured).toEqual([{ gross_amount: '250000.0000', accrued_interest: '350.0000', net_amount: '250350.0000' }]);
    // Daily values are continuous as well: the days that were not run have rows from Monday's run.
    expect((await query("select date from account_value_daily where account_id = $1 and date between '2025-04-03' and '2025-04-08' order by date", [account.id])).rows.map((r) => r.date)).toEqual(
      ['2025-04-03', '2025-04-04', '2025-04-05', '2025-04-06', '2025-04-07', '2025-04-08']);
    expect((await query("select count(*)::int as n from income_accrual where account_id = $1 and security_id = $2 and settled_txn_id is null", [account.id, deposit.id])).rows[0].n).toBe(0);
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(21600 + 250350);

    const calendar = await viewer.get('/api/processing/calendar', { from: '2025-04-01', to: '2025-04-08' });
    expect(calendar.body.days.map((d) => [d.date, d.business_day, d.status])).toEqual([
      ['2025-04-01', true, 'done'], ['2025-04-02', true, 'done'], ['2025-04-03', true, 'done'], ['2025-04-04', false, 'not_run'],
      ['2025-04-05', false, 'not_run'], ['2025-04-06', false, 'not_run'], ['2025-04-07', true, 'done'], ['2025-04-08', true, 'done'],
    ]);
    expect(calendar.body.days[3].holiday).toBe('Sample holiday');
    expect((await query("select count(*)::int as n from job_run where job = 'daily_processing_range' and status = 'done'")).rows[0].n).toBe(1);
  });

  it('calls the performance batch when that module is there, and fails the step when it reports failures', async () => {
    const calls = [];
    const batch = async (db, opts) => { calls.push(opts); return { job_run_id: 77, status: 'done', accounts: 3, failed: [], days: 1, series_rows: 6 }; };
    const ok = await runStep(pool, '2025-04-08', 'compute_performance', user(), { performanceBatch: batch });
    expect(ok.status).toBe('done');
    expect(ok.summary).toMatchObject({ accounts: 3, series_rows: 6, text: 'Returns computed for 3 accounts' });
    expect(calls[0]).toMatchObject({ from: '2025-04-08', to: '2025-04-08' });
    const bad = await runStep(pool, '2025-04-08', 'compute_performance', user(), {
      performanceBatch: async () => ({ accounts: 3, failed: [{ account_id: 5, error: 'No valuation' }] }),
    });
    expect(bad).toMatchObject({ status: 'failed', error: 'Performance could not be computed for 1 account' });
    // Absent module: skipped with a note, which does not hold up the day.
    const none = await runStep(pool, '2025-04-08', 'compute_performance', user(), { performanceBatch: null });
    expect(none.status).toBe('skipped');
    expect(none.summary.note).toMatch(/not installed/);
  });

  it('marks KYC that lapsed before the business date as expired, once, and leaves valid KYC alone', async () => {
    const lapsed = await fundedAccount();
    const valid = await fundedAccount();
    await query("update account set kyc_status = 'verified', kyc_valid_until = '2025-04-07' where id = $1", [lapsed.id]);
    await query("update account set kyc_status = 'verified', kyc_valid_until = '2025-04-08' where id = $1", [valid.id]);
    const out = await runStep(pool, '2025-04-08', 'expire_kyc', user());
    expect(out).toMatchObject({ status: 'done', summary: { expired: 1, text: 'KYC marked expired for 1 account. Renew it before taking new investments' } });
    expect(out.summary.warnings).toEqual([{ account_id: lapsed.id, account_code: lapsed.code, reason: 'KYC was valid until 2025-04-07' }]);
    const status = async (id) => (await query('select kyc_status from account where id = $1', [id])).rows[0].kyc_status;
    expect([await status(lapsed.id), await status(valid.id)]).toEqual(['expired', 'verified']);
    expect((await query("select count(*)::int as n from audit_log where entity = 'account' and entity_id = $1 and action = 'kyc_expire'", [lapsed.id])).rows[0].n).toBe(1);
    const again = await runStep(pool, '2025-04-08', 'expire_kyc', user());
    expect(again).toMatchObject({ status: 'done', summary: { expired: 0, text: 'No KYC lapsed' } });
    expect((await query("select count(*)::int as n from audit_log where entity = 'account' and entity_id = $1 and action = 'kyc_expire'", [lapsed.id])).rows[0].n).toBe(1);
  });

  it('cancels orders past their validity date through the orders module', async () => {
    const calls = [];
    const out = await runStep(pool, '2025-04-08', 'expire_orders', user(), { expireOrders: async (tx, date) => { calls.push(date); return { expired: 2, order_ids: [4, 5] }; } });
    expect(out).toMatchObject({ status: 'done', summary: { expired: 2, order_ids: [4, 5], text: '2 orders past their validity date cancelled' } });
    expect(calls).toEqual(['2025-04-08']);
  });

  it('runs the other modules\' steps through their functions and skips each one when its module is absent', async () => {
    const date = '2025-04-08';
    const calls = [];
    const note = (name, result) => async (...args) => { calls.push([name, args]); return result; };
    // Present: the function is called with the business date and its summary is kept on the step.
    const plans = await runStep(pool, date, 'generate_plan_orders', user(), {
      generatePlanOrders: note('plans', { job_run_id: 5, date, plans: 2, orders: 3, completed: 1, failed: [{ plan_id: 9, message: 'The account is closed' }], order_ids: [1, 2, 3] }),
    });
    expect(plans).toMatchObject({ status: 'done', summary: { plans: 2, orders: 3, text: '3 draft orders created for 2 plans, 1 plan could not be ordered', warnings: [{ plan_id: 9, reason: 'The account is closed' }] } });
    expect(calls[0][1][1]).toBe(date);

    const fees = await runStep(pool, date, 'accrue_fees', user(), { accrueFees: note('fees', { accounts: 2, days: 1, rows: 2, total: '54.7945' }) });
    expect(fees).toMatchObject({ status: 'done', summary: { from: date, to: date, accounts: 2, rows: 2, total: '54.7945', text: '54.79 accrued for 2 accounts' } });
    const [, feeAccounts, feeFrom, feeTo] = calls[1][1];
    expect(feeAccounts).toContain(account.id);
    expect([feeFrom, feeTo]).toEqual([date, date]);

    const review = await runStep(pool, date, 'review_constraints', user(), { reviewAll: note('review', { job_run_id: 6, date, accounts: 2, rules: 4, violations: 1, opened: 1, updated: 0, resolved: 2 }) });
    expect(review).toMatchObject({ status: 'done', summary: { opened: 1, resolved: 2, text: '2 accounts reviewed: 1 breach opened, 0 continuing, 2 resolved' } });
    expect(calls[2][1][1]).toBe(date);

    const alerts = await runStep(pool, date, 'evaluate_alerts', user(), {
      evaluateAlerts: note('alerts', { job_run_id: 7, date, rules_evaluated: 3, rules_skipped: 1, rules_failed: 1, events_created: 2, events_existing: 0, rules: [{ id: 4, name: 'Low cash', error: 'Bad condition' }, { id: 5, name: 'Fine' }] }),
    });
    expect(alerts).toMatchObject({ status: 'done', summary: { events_created: 2, text: '3 rules evaluated, 2 new alerts, 1 rule could not be evaluated', warnings: [{ rule_id: 4, rule_name: 'Low cash', reason: 'Bad condition' }] } });
    expect(calls[3][1][1]).toBe(date);

    // Absent: skipped with a note that names the module, and the day still completes.
    const absent = { expireOrders: null, generatePlanOrders: null, accrueFees: null, performanceBatch: null, reviewAll: null, evaluateAlerts: null };
    const day = await runDay(pool, date, user(), absent);
    expect(day.status).toBe('done');
    expect(Object.fromEntries(OPTIONAL_STEPS.map((step) => [step, stepOf(day, step).status]))).toEqual({
      expire_orders: 'skipped', generate_plan_orders: 'skipped', accrue_fees: 'skipped', compute_performance: 'skipped', review_constraints: 'skipped', evaluate_alerts: 'skipped',
    });
    expect(OPTIONAL_STEPS.map((step) => stepOf(day, step).summary.text)).toEqual([
      'The orders module is not installed, so no orders were checked for validity',
      'The orders module is not installed, so no plan orders were created', 'The fees module is not installed, so no fees were accrued',
      'The performance module is not installed, so no returns were computed', 'The constraints module is not installed, so no constraints were reviewed',
      'The alerts module is not installed, so no alert rules were evaluated',
    ]);
    expect((await processingStatus(pool, date)).status).toBe('done');
    // A step of another module that throws fails the day at that step like any other.
    const broken = await runStep(pool, date, 'review_constraints', user(), { reviewAll: async () => { throw Object.assign(new Error('Rule 3 has no limit'), { status: 422 }); } });
    expect(broken).toMatchObject({ status: 'failed', error: 'Rule 3 has no limit' });
    expect((await runStep(pool, date, 'review_constraints', user(), { reviewAll: null })).status).toBe('skipped');
  });

  it('flags an expired derivative with no settlement price instead of guessing', async () => {
    const orphan = await makeFuture({ name: 'Pinnacle May future', expiry_date: '2025-04-08', underlying_id: equity.id });
    await postTxn({ account_id: account.id, type: 'SELL_OPEN', security_id: orphan.id, trade_date: '2025-04-07', quantity: '1', price: '214' });
    const out = await runStep(pool, '2025-04-08', 'expire_derivatives', user());
    expect(out.status).toBe('done');
    expect(out.summary).toMatchObject({ closed: 0, flagged: 1 });
    expect(out.summary.warnings[0]).toMatchObject({ security_name: 'Pinnacle May future', side: 'short', reason: 'No settlement price on the expiry date' });
    await makePrice(orphan.id, '2025-04-08', '210');
    const again = await runStep(pool, '2025-04-08', 'expire_derivatives', user());
    expect(again.summary).toMatchObject({ closed: 1, flagged: 0 });
    expect(await openLotsOf(account.id, orphan.id)).toEqual([]);
  });
});
