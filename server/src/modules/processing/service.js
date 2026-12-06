// Daily processing: the start-of-day and end-of-day steps for one business date, each idempotent and recorded
// in processing_step_run. Call these functions with the pool; every step opens the transactions it needs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { many, one, withTx } from '../../db.js';
import { badRequest, conflict, rule } from '../../http.js';
import { addDays, daysBetween, eachDay, isDate, isWeekend } from '../../lib/dates.js';
import { D, ZERO, formatInr } from '../../lib/money.js';
import { getParam } from '../../lib/params.js';
import { expireLapsedKyc } from '../clients/accounts.js';
import { applyCorporateAction, dueCorporateActions } from '../corporate-actions/service.js';
import { findStalePrices } from '../securities/prices.js';
import { postTransaction } from '../transactions/service.js';
import { rebuildDaily } from '../valuation/service.js';
import { accrueDividends, accrueInterest } from './accruals.js';
import { closeBlockers, closeChecks, closeWarnings } from './closeChecks.js';

export const STEPS = [
  { step: 'apply_due_corporate_actions', label: 'Apply due corporate actions', phase: 'start_of_day' },
  { step: 'accrue_income', label: 'Accrue income', phase: 'start_of_day' },
  { step: 'debt_maturities', label: 'Redeem matured debt and deposits', phase: 'start_of_day' },
  { step: 'expire_derivatives', label: 'Close out expired derivatives', phase: 'start_of_day' },
  { step: 'expire_kyc', label: 'Mark lapsed KYC as expired', phase: 'start_of_day' },
  { step: 'expire_orders', label: 'Cancel orders past their validity date', phase: 'start_of_day', optional: true },
  { step: 'generate_plan_orders', label: 'Create orders for systematic plans', phase: 'start_of_day', optional: true },
  { step: 'verify_prices', label: 'Verify prices', phase: 'end_of_day' },
  { step: 'accrue_fees', label: 'Accrue management fees', phase: 'end_of_day', optional: true },
  { step: 'value_portfolios', label: 'Value portfolios', phase: 'end_of_day' },
  { step: 'compute_performance', label: 'Compute performance', phase: 'end_of_day', optional: true },
  { step: 'review_constraints', label: 'Review investment constraints', phase: 'end_of_day', optional: true },
  { step: 'evaluate_alerts', label: 'Evaluate alert rules', phase: 'end_of_day', optional: true },
  { step: 'advance_processing_date', label: 'Advance the processing date', phase: 'end_of_day' },
];
export const STEP_NAMES = STEPS.map((s) => s.step);
export const MAX_RANGE_DAYS = 366;
/** The jobs this module records in job_run. Only one of them runs at a time. */
export const PROCESSING_JOBS = ['daily_processing', 'daily_processing_range', 'daily_reprocess'];
/** A run that has shown no end for this long is taken to have been cut short (a restart of the server). */
export const RUNNING_MINUTES = 30;
const RUNNING_WINDOW = `interval '${RUNNING_MINUTES} minutes'`;
const JOB_LIST = PROCESSING_JOBS.map((j) => `'${j}'`).join(', ');

/** A step that cannot finish throws this; `summary` is kept on the step row beside the error. */
class StepFailure extends Error {
  constructor(message, summary) {
    super(message);
    this.summary = summary;
  }
}
const skipped = (note) => ({ skipped: true, text: note, note });
const plural = (n, one_, many_ = `${one_}s`) => `${n} ${n === 1 ? one_ : many_}`;

/** Accounts that take part in processing on a date: approved, active, and started on or before it. */
export async function processingAccounts(db, date) {
  const rows = await many(db, `
    select id from account where status = 'active' and approval_status = 'approved' and (inception_date is null or inception_date <= $1) order by id`, [date]);
  return rows.map((r) => r.id);
}

// ---- steps ----

async function stepCorporateActions(db, date, user) {
  const due = await dueCorporateActions(db, date);
  const items = [];
  let applied = 0;
  let failed = 0;
  for (const ca of due) {
    const item = { corporate_action_id: ca.id, kind: ca.kind, security_id: ca.security_id, posting_date: ca.posting_date };
    try {
      const res = await applyCorporateAction(db, ca.id, user);
      Object.assign(item, { status: res.status, applied: res.applied, skipped: res.skipped, failed: res.failed, errors: res.results.filter((r) => r.error).map((r) => ({ account_id: r.account_id, error: r.error })) });
      applied += res.applied;
      failed += res.failed;
    } catch (err) {
      if (!err.status) console.error(err);
      Object.assign(item, { status: 'failed', failed: 1, errors: [{ error: err.message }] });
      failed += 1;
    }
    items.push(item);
  }
  const summary = { actions: due.length, accounts_applied: applied, accounts_failed: failed, items,
    text: due.length ? `${plural(due.length, 'corporate action')} due, ${plural(applied, 'account')} applied${failed ? `, ${failed} failed` : ''}` : 'No corporate actions due' };
  if (failed) throw new StepFailure(`${plural(failed, 'account')} could not be applied. Open the corporate action to see why, fix it and rerun this step`, summary);
  return summary;
}

/**
 * The first calendar day a business date answers for: the day after the previous business day.
 * A Monday run therefore covers Saturday and Sunday too, so interest and daily values have no gaps.
 */
export async function periodStart(db, date) {
  const holidays = new Set((await many(db, 'select date from holiday where exchange_id is null and date between $1 and $2', [addDays(date, -31), date])).map((r) => r.date));
  let prev = addDays(date, -1);
  for (let i = 0; i < 30 && (isWeekend(prev) || holidays.has(prev)); i += 1) prev = addDays(prev, -1);
  return addDays(prev, 1);
}

async function stepAccrueIncome(db, date) {
  const accountIds = await processingAccounts(db, date);
  const from = await periodStart(db, date);
  const { interest, dividends } = await withTx(async (tx) => ({
    interest: await accrueInterest(tx, accountIds, from, date),
    dividends: await accrueDividends(tx, accountIds, from, date),
  }));
  return {
    from, to: date, accounts: accountIds.length, interest_rows: interest.rows, interest_amount: interest.amount, interest_settled: interest.settled,
    dividend_rows: dividends.rows, dividend_amount: dividends.amount,
    text: `${plural(interest.rows, 'interest accrual')}, ${plural(dividends.rows, 'dividend receivable')}`,
  };
}

async function stepDebtMaturities(db, date, user) {
  const matured = await many(db, `
    select s.id, s.code, s.name, s.maturity_date
    from security s join security_type st on st.id = s.security_type_id
    where st.family in ('debt', 'deposit', 'discounted') and s.maturity_date is not null and s.maturity_date <= $1
      and exists (select 1 from tax_lot l where l.security_id = s.id and l.side = 'long' and l.quantity_remaining > 0)
    order by s.maturity_date, s.id`, [date]);
  const items = [];
  const warnings = [];
  let failed = 0;
  let accounts = 0;
  for (const security of matured) {
    let ca = await one(db, `
      select * from corporate_action where security_id = $1 and kind = 'redemption' and system_generated and status in ('approved', 'applied')
      order by id desc limit 1`, [security.id]);
    if (ca?.status === 'applied') {
      // Redeemed already, yet something is still held (bought on or after the maturity date): a person has to look.
      warnings.push({ security_id: security.id, security_code: security.code, security_name: security.name, maturity_date: security.maturity_date,
        reason: 'Still held after its redemption was applied' });
      continue;
    }
    if (!ca) {
      ca = await one(db, `
        insert into corporate_action (security_id, kind, ex_date, record_date, payment_date, include_accrued, status, approval_status, approved_at,
                                      system_generated, notes, created_by, updated_by)
        values ($1, 'redemption', $2, $2, $2, true, 'approved', 'approved', now(), true, $3, $4, $4) returning *`,
      [security.id, security.maturity_date, `Maturity of ${security.code} on ${security.maturity_date}, created by daily processing`, user?.id ?? null]);
    }
    const item = { corporate_action_id: ca.id, security_id: security.id, security_code: security.code, security_name: security.name, maturity_date: security.maturity_date };
    try {
      const res = await applyCorporateAction(db, ca.id, user);
      Object.assign(item, { status: res.status, applied: res.applied, failed: res.failed, errors: res.results.filter((r) => r.error).map((r) => ({ account_id: r.account_id, error: r.error })) });
      accounts += res.applied;
      failed += res.failed;
    } catch (err) {
      if (!err.status) console.error(err);
      Object.assign(item, { status: 'failed', failed: 1, errors: [{ error: err.message }] });
      failed += 1;
    }
    items.push(item);
  }
  const summary = { securities: matured.length, accounts_redeemed: accounts, accounts_failed: failed, items, warnings,
    text: matured.length ? `${plural(matured.length, 'matured security', 'matured securities')}, ${plural(accounts, 'account')} redeemed${failed ? `, ${failed} failed` : ''}` : 'Nothing matured' };
  if (failed) throw new StepFailure(`${plural(failed, 'redemption')} could not be posted. Open the corporate action to see why, fix it and rerun this step`, summary);
  return summary;
}

/** Settlement value of an expired derivative: its own settle (or close) on the expiry date, else an option's intrinsic value. */
async function settlementPrice(db, security) {
  const own = await one(db, 'select coalesce(settle, close) as value from price where security_id = $1 and date = $2 order by id desc limit 1', [security.id, security.expiry_date]);
  if (own) return D(own.value);
  if (security.derivative_kind === 'future' || !security.underlying_id || security.strike === null) return null;
  const spot = await one(db, 'select close from price where security_id = $1 and date = $2 order by id desc limit 1', [security.underlying_id, security.expiry_date]);
  if (!spot) return null;
  const diff = security.derivative_kind === 'call' ? D(spot.close).minus(security.strike) : D(security.strike).minus(spot.close);
  return diff.gt(0) ? diff : ZERO;
}

async function stepExpireDerivatives(db, date, user) {
  const expired = await many(db, `
    select s.id, s.code, s.name, s.expiry_date, s.derivative_kind, s.underlying_id, s.strike
    from security s join security_type st on st.id = s.security_type_id
    where st.family in ('future', 'option') and s.expiry_date is not null and s.expiry_date <= $1
      and exists (select 1 from tax_lot l where l.security_id = s.id and l.quantity_remaining > 0)
    order by s.expiry_date, s.id`, [date]);
  const closed = [];
  const flagged = [];
  let failed = 0;
  for (const security of expired) {
    const price = await settlementPrice(db, security);
    const positions = await many(db, `
      select account_id, side, sum(quantity_remaining)::text as quantity from tax_lot
      where security_id = $1 and quantity_remaining > 0 group by account_id, side order by account_id`, [security.id]);
    for (const p of positions) {
      const item = { security_id: security.id, security_code: security.code, security_name: security.name, expiry_date: security.expiry_date, account_id: p.account_id, side: p.side, quantity: p.quantity };
      if (price === null) {
        flagged.push({ ...item, reason: 'No settlement price on the expiry date' });
        continue;
      }
      try {
        const { txn } = await withTx((tx) => postTransaction(tx, {
          account_id: p.account_id, type: p.side === 'short' ? 'BUY_CLOSE' : 'SELL_CLOSE', security_id: security.id, trade_date: security.expiry_date,
          quantity: p.quantity, price: price.toFixed(6), source: 'system', source_ref: `expiry:${security.id}`,
          narration: `Closed out at expiry, settlement price ${price.toFixed(2)}`,
        }, user));
        closed.push({ ...item, price: price.toFixed(6), txn_id: txn.id });
      } catch (err) {
        if (!err.status) console.error(err);
        flagged.push({ ...item, reason: err.message });
        failed += 1;
      }
    }
  }
  const summary = { closed: closed.length, flagged: flagged.length, items: closed, warnings: flagged,
    text: closed.length || flagged.length ? `${plural(closed.length, 'position')} closed out${flagged.length ? `, ${flagged.length} need attention` : ''}` : 'Nothing expired' };
  if (failed) throw new StepFailure(`${plural(failed, 'expired position')} could not be closed out`, summary);
  return summary;
}

async function stepVerifyPrices(db, date) {
  const accountIds = await processingAccounts(db, date);
  // Deposits are carried at cost and never priced, so they are not expected to have one.
  const held = await many(db, `
    select distinct l.security_id as id
    from tax_lot l join security s on s.id = l.security_id join security_type st on st.id = s.security_type_id
    left join lateral (select sum(c.quantity) as quantity from lot_closure c where c.tax_lot_id = l.id and c.close_date <= $2) c on true
    where l.account_id = any($1) and l.open_date <= $2 and l.quantity_open - coalesce(c.quantity, 0) > 0 and st.family <> 'deposit'`, [accountIds, date]);
  const missing = await findStalePrices(db, date, held.map((r) => r.id));
  const summary = {
    held: held.length, missing: missing.length,
    warnings: missing.map((m) => ({ security_id: m.id, security_code: m.code, security_name: m.name, last_price_date: m.last_price_date, days_stale: m.days_stale })),
    text: missing.length ? `${plural(missing.length, 'price')} missing` : `${plural(held.length, 'held security', 'held securities')} priced`,
  };
  if (missing.length && (await getParam(db, 'block_on_missing_prices', false))) {
    throw new StepFailure(`${plural(missing.length, 'held security has', 'held securities have')} no recent price. Enter the prices and rerun this step`, summary);
  }
  return summary;
}

async function stepValuePortfolios(db, date) {
  const accountIds = await processingAccounts(db, date);
  if (!accountIds.length) return { accounts: 0, positions: 0, text: 'No active accounts' };
  const from = await periodStart(db, date);
  const res = await withTx((tx) => rebuildDaily(tx, accountIds, from, date));
  return { from, to: date, accounts: accountIds.length, days: res?.days ?? null, positions: res?.positions ?? 0, text: `${plural(accountIds.length, 'account')} valued` };
}

const modulesDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Steps that belong to other modules. Each names the module folder, the files to look in and the exported function.
const OPTIONAL = {
  performanceBatch: { module: 'performance', files: ['index.js', 'service.js'], fn: 'runPerformanceBatch' },
  accrueFees: { module: 'fees', files: ['service.js', 'index.js'], fn: 'accrueFees' },
  reviewAll: { module: 'constraints', files: ['service.js', 'index.js'], fn: 'reviewAll' },
  evaluateAlerts: { module: 'alerts', files: ['evaluate.js', 'index.js'], fn: 'evaluateAlerts' },
  generatePlanOrders: { module: 'orders', files: ['plans.js', 'index.js'], fn: 'generatePlanOrders' },
  expireOrders: { module: 'orders', files: ['service.js', 'index.js'], fn: 'expireOrders' },
};

/**
 * Another module's function for a step, found with a guarded dynamic import, or null when that module is absent,
 * left out by WC_ONLY_MODULES, or does not load. `ctx[key]` overrides the lookup: a function to use instead, or
 * null to behave as if the module were not installed (tests use both).
 */
async function optionalFunction(key, ctx = {}) {
  // `key` is always one of the names written in OPTIONAL above, and the file that gets imported is built from that
  // table and this module's own folder: nothing from a request, the database or the environment reaches the path.
  if (!Object.prototype.hasOwnProperty.call(OPTIONAL, key)) throw new Error(`Unknown optional step function "${key}"`);
  if (Object.prototype.hasOwnProperty.call(ctx, key) && ctx[key] !== undefined) return ctx[key];
  const spec = OPTIONAL[key];
  const only = process.env.WC_ONLY_MODULES?.split(',').map((x) => x.trim());
  if (only && !only.includes(spec.module)) return null;
  for (const file of spec.files) {
    const full = path.join(modulesDir, spec.module, file);
    if (!fs.existsSync(full)) continue;
    try {
      const mod = await import(pathToFileURL(full).href);
      if (typeof mod[spec.fn] === 'function') return mod[spec.fn];
    } catch (err) {
      console.error(`${spec.module} module could not be loaded: ${err.message}`);
      return null;
    }
  }
  return null;
}

async function stepComputePerformance(db, date, user, ctx) {
  const run = await optionalFunction('performanceBatch', ctx);
  if (!run) return skipped('The performance module is not installed, so no returns were computed');
  const res = await run(db, { from: date, to: date, user });
  const failures = res?.failed?.length ?? 0;
  const summary = { accounts: res?.accounts ?? null, series_rows: res?.series_rows ?? null, job_run_id: res?.job_run_id ?? null, failed: res?.failed ?? [],
    text: `Returns computed${res?.accounts !== undefined ? ` for ${plural(res.accounts, 'account')}` : ''}${failures ? `, ${failures} failed` : ''}` };
  if (failures) throw new StepFailure(`Performance could not be computed for ${plural(failures, 'account')}`, summary);
  return summary;
}

/**
 * Accounts whose KYC validity date has passed stop showing as verified. Only the accounts taking part in the day
 * are touched, and an account already marked is left alone, so a rerun changes nothing.
 */
async function stepExpireKyc(db, date, user) {
  const accountIds = await processingAccounts(db, date);
  const res = accountIds.length ? await withTx((tx) => expireLapsedKyc(tx, date, user, accountIds)) : { expired: [] };
  const expired = res?.expired ?? [];
  return {
    expired: expired.length, accounts: expired.slice(0, 200),
    warnings: expired.slice(0, 200).map((a) => ({ account_id: a.account_id, account_code: a.code, reason: `KYC was valid until ${a.kyc_valid_until}` })),
    text: expired.length ? `KYC marked expired for ${plural(expired.length, 'account')}. Renew it before taking new investments` : 'No KYC lapsed',
  };
}

/** Draft and verified orders whose validity date has passed are cancelled, so a stale instruction is never dealt. */
async function stepExpireOrders(db, date, user, ctx) {
  const run = await optionalFunction('expireOrders', ctx);
  if (!run) return skipped('The orders module is not installed, so no orders were checked for validity');
  const res = await withTx((tx) => run(tx, date, user));
  const n = res?.expired ?? 0;
  return { expired: n, order_ids: res?.order_ids ?? [], text: n ? `${plural(n, 'order')} past ${n === 1 ? 'its' : 'their'} validity date cancelled` : 'No orders past their validity date' };
}

/** Orders for systematic plans (SIP, SWP, STP) that fall due. A plan that cannot be ordered is a warning, not a failure. */
async function stepGeneratePlanOrders(db, date, user, ctx) {
  const run = await optionalFunction('generatePlanOrders', ctx);
  if (!run) return skipped('The orders module is not installed, so no plan orders were created');
  const res = await withTx((tx) => run(tx, date, user));
  const failed = res?.failed ?? [];
  return {
    plans: res?.plans ?? 0, orders: res?.orders ?? 0, completed: res?.completed ?? 0, order_ids: res?.order_ids ?? [], job_run_id: res?.job_run_id ?? null,
    warnings: failed.map((f) => ({ plan_id: f.plan_id, reason: f.message })),
    text: res?.plans || failed.length
      ? `${plural(res?.orders ?? 0, 'draft order')} created for ${plural(res?.plans ?? 0, 'plan')}${failed.length ? `, ${plural(failed.length, 'plan')} could not be ordered` : ''}`
      : 'No systematic plans due',
  };
}

/**
 * Management-fee accruals for the days this business date answers for. Runs before the valuation step so that the
 * day's values carry the accrued fee under payables (the fee basis is the value before payables, so the order
 * does not change the fee).
 */
async function stepAccrueFees(db, date, user, ctx) {
  const run = await optionalFunction('accrueFees', ctx);
  if (!run) return skipped('The fees module is not installed, so no fees were accrued');
  const accountIds = await processingAccounts(db, date);
  if (!accountIds.length) return { accounts: 0, rows: 0, total: '0.0000', text: 'No active accounts' };
  const from = await periodStart(db, date);
  const res = await withTx((tx) => run(tx, accountIds, from, date, user));
  return {
    from, to: date, accounts: res?.accounts ?? 0, rows: res?.rows ?? 0, total: res?.total ?? '0.0000',
    text: res?.rows ? `${formatInr(res.total)} accrued for ${plural(res.accounts, 'account')}` : 'No accounts with a fee template billed in arrears',
  };
}

/** Post-trade constraint review on the day's holdings: opens, refreshes and resolves breaches. */
async function stepReviewConstraints(db, date, user, ctx) {
  const run = await optionalFunction('reviewAll', ctx);
  if (!run) return skipped('The constraints module is not installed, so no constraints were reviewed');
  const res = await withTx((tx) => run(tx, date, user));
  return {
    accounts: res?.accounts ?? 0, rules: res?.rules ?? 0, violations: res?.violations ?? 0, opened: res?.opened ?? 0, updated: res?.updated ?? 0,
    resolved: res?.resolved ?? 0, job_run_id: res?.job_run_id ?? null,
    text: `${plural(res?.accounts ?? 0, 'account')} reviewed: ${plural(res?.opened ?? 0, 'breach', 'breaches')} opened, ${res?.updated ?? 0} continuing, ${res?.resolved ?? 0} resolved`,
  };
}

/** Alert rules due on the date. A rule that cannot be evaluated is a warning, not a failure. */
async function stepEvaluateAlerts(db, date, user, ctx) {
  const run = await optionalFunction('evaluateAlerts', ctx);
  if (!run) return skipped('The alerts module is not installed, so no alert rules were evaluated');
  const res = await run(db, date, user);
  const broken = (res?.rules ?? []).filter((r) => r.error);
  return {
    rules_evaluated: res?.rules_evaluated ?? 0, rules_skipped: res?.rules_skipped ?? 0, rules_failed: res?.rules_failed ?? 0,
    events_created: res?.events_created ?? 0, events_existing: res?.events_existing ?? 0, job_run_id: res?.job_run_id ?? null,
    warnings: broken.map((r) => ({ rule_id: r.id, rule_name: r.name, reason: r.error })),
    text: `${plural(res?.rules_evaluated ?? 0, 'rule')} evaluated, ${plural(res?.events_created ?? 0, 'new alert')}${res?.rules_failed ? `, ${plural(res.rules_failed, 'rule')} could not be evaluated` : ''}`,
  };
}

async function stepAdvanceDate(db, date, user) {
  const firm = await one(db, 'select id, processing_date from firm order by id limit 1');
  if (!firm) throw new StepFailure('Set up the firm before running daily processing', {});
  if (firm.processing_date && firm.processing_date >= date) {
    return { processing_date: firm.processing_date, previous: firm.processing_date, text: `Processing date stays at ${firm.processing_date}` };
  }
  // Closing a day depends on every other step of that day: none may be missing, running or failed.
  const state = new Map((await many(db, 'select step, status from processing_step_run where business_date = $1', [date])).map((r) => [r.step, r.status]));
  const waiting = STEPS.filter((s) => s.step !== 'advance_processing_date' && !['done', 'skipped'].includes(state.get(s.step)));
  if (waiting.length) {
    throw new StepFailure(`The day cannot be closed yet. Run ${waiting.length === 1 ? 'this step' : 'these steps'} first: ${waiting.map((s) => s.label).join(', ')}`,
      { waiting: waiting.map((s) => s.step) });
  }
  // Then the close checks (closeChecks.js): a finding of a check set to "block" stops the close, the others are noted.
  const checks = await closeChecks(db, date);
  const noted = closeWarnings(checks).map((c) => ({ label: c.title, reason: c.text }));
  const blockers = closeBlockers(checks);
  if (blockers.length) {
    throw new StepFailure(`The day cannot be closed: ${blockers.map((c) => c.text).join('; ')}. Clear ${blockers.length === 1 && blockers[0].count === 1 ? 'it' : 'them'} and rerun this step`,
      { close_checks: checks, warnings: [...blockers.map((c) => ({ label: c.title, reason: c.text })), ...noted] });
  }
  // The date and its audit row are written together, whether or not the caller already holds a transaction.
  await db.query(`
    with moved as (update firm set processing_date = $2, updated_at = now(), updated_by = $3 where id = $1 returning id)
    insert into audit_log (entity, entity_id, action, before, after, user_id)
    select 'firm', id, 'processing_date', $4::jsonb, $5::jsonb, $3 from moved`,
  [firm.id, date, user?.id ?? null, JSON.stringify({ processing_date: firm.processing_date }), JSON.stringify({ processing_date: date })]);
  return { processing_date: date, previous: firm.processing_date, close_checks: checks, warnings: noted,
    text: `Processing date is now ${date}${noted.length ? `, with ${plural(noted.length, 'warning')}` : ''}` };
}

const RUNNERS = {
  apply_due_corporate_actions: stepCorporateActions,
  accrue_income: stepAccrueIncome,
  debt_maturities: stepDebtMaturities,
  expire_derivatives: stepExpireDerivatives,
  expire_kyc: stepExpireKyc,
  expire_orders: stepExpireOrders,
  generate_plan_orders: stepGeneratePlanOrders,
  verify_prices: stepVerifyPrices,
  accrue_fees: stepAccrueFees,
  value_portfolios: stepValuePortfolios,
  compute_performance: stepComputePerformance,
  review_constraints: stepReviewConstraints,
  evaluate_alerts: stepEvaluateAlerts,
  advance_processing_date: stepAdvanceDate,
};

// ---- running ----

async function markStep(db, date, step, status, { summary, error = null, user } = {}) {
  const started = status === 'running';
  await db.query(`
    insert into processing_step_run (business_date, step, status, started_at, finished_at, summary, error, created_by, updated_by)
    values ($1, $2, $3, now(), ${started ? 'null' : 'now()'}, $4, $5, $6, $6)
    on conflict (business_date, step) do update set status = excluded.status, summary = excluded.summary, error = excluded.error, updated_at = now(),
      updated_by = excluded.updated_by, finished_at = excluded.finished_at,
      started_at = ${started ? 'excluded.started_at' : 'processing_step_run.started_at'}`,
  [date, step, status, summary === undefined ? null : JSON.stringify(summary), error, user?.id ?? null]);
}

/**
 * Run one step for a date and record the outcome. Never throws for a step failure: the result says so.
 * @returns { step, status: 'done' | 'failed' | 'skipped', summary, error }
 */
export async function runStep(db, date, step, user = null, ctx = {}) {
  if (!isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
  // Step names are looked up as own properties of fixed tables: `constructor`, `__proto__` and the like are not steps.
  const own = (table, key) => (table && typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
  const runner = STEP_NAMES.includes(step) ? own(ctx.runners, step) ?? own(RUNNERS, step) : null;
  if (typeof runner !== 'function') throw badRequest(`Unknown step "${step}"`, [{ path: 'step', message: `Must be one of ${STEP_NAMES.join(', ')}` }]);
  await markStep(db, date, step, 'running', { user });
  try {
    const summary = await runner(db, date, user, ctx);
    const status = summary?.skipped ? 'skipped' : 'done';
    await markStep(db, date, step, status, { summary, user });
    return { step, status, summary, error: null };
  } catch (err) {
    if (!(err instanceof StepFailure) && !err.status) console.error(err);
    const summary = err.summary ?? null;
    const error = err.message || 'The step failed';
    await markStep(db, date, step, 'failed', { summary, error, user });
    return { step, status: 'failed', summary, error };
  }
}

async function startJob(db, job, date, params, user, retryOf = null) {
  // Check for a running job and record the new one under one advisory lock, in a short transaction of its own, so
  // that two requests arriving together take turns: the second sees the first one's row and is refused.
  void db;
  return withTx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext('wc_daily_processing'))");
    const running = await one(tx, `
      select id from job_run where job in (${JOB_LIST}) and status = 'running' and started_at > now() - ${RUNNING_WINDOW} limit 1`);
    if (running) throw conflict('Daily processing is already running. Wait for it to finish');
    return one(tx, `
      insert into job_run (job, business_date, params, status, retry_of, created_by, updated_by) values ($1, $2, $3, 'running', $5, $4, $4) returning id`,
    [job, date, JSON.stringify(params), user?.id ?? null, retryOf]);
  });
}

const finishJob = (db, id, status, summary, error = null) => db.query(
  'update job_run set status = $2, summary = $3, error = $4, finished_at = now(), updated_at = now() where id = $1', [id, status, JSON.stringify(summary), error]);

async function runSteps(db, date, user, steps, ctx) {
  const results = [];
  for (const step of steps) {
    const res = await runStep(db, date, step, user, ctx);
    results.push(res);
    if (res.status === 'failed') break;
  }
  const failed = results.find((r) => r.status === 'failed');
  return { date, status: failed ? 'failed' : 'done', failed_step: failed?.step ?? null, error: failed?.error ?? null, steps: results };
}

/**
 * Run the steps of one business date in order, stopping at the first failure. Every step is idempotent, so running
 * a finished day again changes nothing. Records a job_run ('daily_processing'). Call it with the pool.
 *
 * @param options { steps?: string[] } a subset of STEP_NAMES; they still run in the standard order
 * @returns { date, status: 'done' | 'failed', failed_step, error, job_run_id, steps: [{ step, status, summary, error }] }
 * @throws 400 bad date or unknown step; 409 when a run is already in progress
 */
export async function runDay(db, date, user = null, { steps = null, retry_of: retryOf = null, ...ctx } = {}) {
  if (!isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
  if (steps !== null && !Array.isArray(steps)) throw badRequest('steps must be a list of step names', [{ path: 'steps', message: 'Not a list' }]);
  const unknown = (steps || []).filter((s) => typeof s !== 'string' || !STEP_NAMES.includes(s));
  if (unknown.length) throw badRequest(`Unknown step "${String(unknown[0]).slice(0, 60)}"`, [{ path: 'steps', message: `Must be among ${STEP_NAMES.join(', ')}` }]);
  const chosen = steps?.length ? STEP_NAMES.filter((s) => steps.includes(s)) : STEP_NAMES;
  const job = await startJob(db, 'daily_processing', date, { date, steps: chosen }, user, retryOf);
  try {
    const out = await runSteps(db, date, user, chosen, ctx);
    const summary = { date, steps: Object.fromEntries(out.steps.map((s) => [s.step, s.status])), text: out.status === 'done' ? `${date} processed` : `${date} stopped at ${out.failed_step}` };
    await finishJob(db, job.id, out.status, summary, out.error);
    return { ...out, job_run_id: job.id };
  } catch (err) {
    await finishJob(db, job.id, 'failed', { date }, err.message);
    throw err;
  }
}

/** Weekends and firm-wide holidays (holiday rows with no exchange) are not business days. */
export async function businessDays(db, from, to) {
  const holidays = new Set((await many(db, 'select date from holiday where exchange_id is null and date between $1 and $2', [from, to])).map((r) => r.date));
  return eachDay(from, to).filter((d) => !isWeekend(d) && !holidays.has(d));
}

/**
 * Run every business day from `from` to `to` in order (weekends and firm-wide holidays are skipped), stopping at the
 * first day that fails. Records one job_run for the range ('daily_processing_range'). Call it with the pool.
 *
 * Options for code that calls the service directly (the routes pass none): `steps` (a subset of STEP_NAMES, kept in
 * the standard order), `job` (the job_run name), `also` (dates to run although they are not business days) and
 * `retry_of` (the job_run this one repeats).
 *
 * @returns { from, to, status: 'done' | 'failed', job_run_id, days: [{ date, status, failed_step, error }] }
 */
export async function runRange(db, from, to, user = null, { steps = null, job: jobName = 'daily_processing_range', also = [], retry_of: retryOf = null, ...ctx } = {}) {
  for (const [k, v] of Object.entries({ from, to })) if (!isDate(v)) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Not a date' }]);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  if (daysBetween(from, to) >= MAX_RANGE_DAYS) throw badRequest(`Run at most ${MAX_RANGE_DAYS} days at a time`, [{ path: 'to', message: 'Range too long' }]);
  if (!PROCESSING_JOBS.includes(jobName)) throw badRequest('Unknown job');
  const unknown = (steps || []).filter((s) => typeof s !== 'string' || !STEP_NAMES.includes(s));
  if (unknown.length) throw badRequest(`Unknown step "${String(unknown[0]).slice(0, 60)}"`, [{ path: 'steps', message: `Must be among ${STEP_NAMES.join(', ')}` }]);
  const chosen = steps?.length ? STEP_NAMES.filter((s) => steps.includes(s)) : STEP_NAMES;
  const extra = (Array.isArray(also) ? also : []).filter((d) => isDate(d) && d >= from && d <= to);
  const dates = [...new Set([...(await businessDays(db, from, to)), ...extra])].sort();
  const job = await startJob(db, jobName, to, { from, to, ...(steps?.length ? { steps: chosen } : {}) }, user, retryOf);
  const days = [];
  try {
    for (const date of dates) {
      const out = await runSteps(db, date, user, chosen, ctx);
      days.push({ date, status: out.status, failed_step: out.failed_step, error: out.error });
      if (out.status === 'failed') break;
    }
    const failed = days.find((d) => d.status === 'failed');
    const status = failed ? 'failed' : 'done';
    const done = days.filter((d) => d.status === 'done').length;
    await finishJob(db, job.id, status, { from, to, business_days: dates.length, done, ...(failed ? { stopped_on: failed.date, failed_step: failed.failed_step } : {}),
      text: failed ? `Stopped on ${failed.date} at ${failed.failed_step}` : `${plural(done, 'day')} processed` }, failed?.error ?? null);
    return { from, to, status, job_run_id: job.id, days };
  } catch (err) {
    await finishJob(db, job.id, 'failed', { from, to }, err.message);
    throw err;
  }
}

/** Overall status of a day from its step rows. */
function dayStatus(rows) {
  if (!rows.length) return 'not_run';
  if (rows.some((r) => r.status === 'running')) return 'running';
  if (rows.some((r) => r.status === 'failed')) return 'failed';
  const finished = rows.filter((r) => ['done', 'skipped'].includes(r.status)).length;
  return finished === STEPS.length ? 'done' : 'partial';
}

/** The date the screen should offer: the day after the firm's processing date, moved on to a business day. */
export async function nextBusinessDate(db) {
  const firm = await one(db, 'select processing_date from firm order by id limit 1');
  if (!firm?.processing_date) return null;
  const start = addDays(firm.processing_date, 1);
  return (await businessDays(db, start, addDays(start, 14)))[0] ?? start;
}

/**
 * The checklist for one date: every step with its status, times, summary and error.
 * @returns { date, status, is_business_day, holiday, processing_date, next_date, closed, running, steps: [...] }
 * `closed` is true when the firm's processing date has reached the day.
 */
export async function processingStatus(db, date) {
  const firm = await one(db, 'select processing_date from firm order by id limit 1');
  const next = await nextBusinessDate(db);
  const day = date || next || firm?.processing_date;
  if (!day || !isDate(day)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Required' }]);
  const rows = await many(db, 'select * from processing_step_run where business_date = $1', [day]);
  const byStep = new Map(rows.map((r) => [r.step, r]));
  const holiday = await one(db, 'select description from holiday where exchange_id is null and date = $1', [day]);
  const running = await one(db, `
    select id, job, business_date from job_run where job in (${JOB_LIST}) and status = 'running' and started_at > now() - ${RUNNING_WINDOW}
    order by id desc limit 1`);
  return {
    date: day,
    status: dayStatus(rows),
    is_business_day: !isWeekend(day) && !holiday,
    holiday: holiday?.description ?? null,
    processing_date: firm?.processing_date ?? null,
    next_date: next,
    closed: Boolean(firm?.processing_date && firm.processing_date >= day),
    running: !!running,
    steps: STEPS.map((s) => {
      const r = byStep.get(s.step);
      const ms = r?.started_at && r?.finished_at ? Math.max(0, new Date(r.finished_at) - new Date(r.started_at)) : null;
      return { ...s, status: r?.status ?? 'pending', started_at: r?.started_at ?? null, finished_at: r?.finished_at ?? null, duration_ms: ms, summary: r?.summary ?? null, error: r?.error ?? null };
    }),
  };
}

/** One entry per calendar day in the range: { date, weekend, holiday, business_day, status, steps_done, steps_failed }. */
export async function processingCalendar(db, from, to) {
  for (const [k, v] of Object.entries({ from, to })) if (!isDate(v)) throw badRequest(`${k} must be a date (YYYY-MM-DD)`, [{ path: k, message: 'Required date' }]);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  if (daysBetween(from, to) >= MAX_RANGE_DAYS) throw rule(`Ask for at most ${MAX_RANGE_DAYS} days`);
  const rows = await many(db, 'select business_date, step, status from processing_step_run where business_date between $1 and $2', [from, to]);
  const holidays = new Map((await many(db, 'select date, description from holiday where exchange_id is null and date between $1 and $2', [from, to])).map((r) => [r.date, r.description]));
  const firm = await one(db, 'select processing_date from firm order by id limit 1');
  return {
    from, to, processing_date: firm?.processing_date ?? null,
    days: eachDay(from, to).map((date) => {
      const mine = rows.filter((r) => r.business_date === date);
      const weekend = isWeekend(date);
      return {
        date, weekend, holiday: holidays.get(date) ?? null, business_day: !weekend && !holidays.has(date), status: dayStatus(mine),
        steps_done: mine.filter((r) => ['done', 'skipped'].includes(r.status)).length, steps_failed: mine.filter((r) => r.status === 'failed').length,
      };
    }),
  };
}
