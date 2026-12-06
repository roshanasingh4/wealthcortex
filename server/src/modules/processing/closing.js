// After a day is closed: reopening it, entries that were dated on it afterwards, running closed days again, and the
// history of runs with a retry. The steps themselves are in service.js; the checks before a close in closeChecks.js.

import { many, one } from '../../db.js';
import { badRequest, conflict, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { addDays, daysBetween, isDate } from '../../lib/dates.js';
import { getParam } from '../../lib/params.js';
import { registerActionKind } from '../../lib/secondApproval.js';
import { MAX_RANGE_DAYS, PROCESSING_JOBS, RUNNING_MINUTES, periodStart, runDay, runRange } from './service.js';

export const REOPEN_KIND = 'processing_reopen';
export const MAX_REASON = 1000;
/** The steps that are run again for a closed day: what depends on the books of that day and can safely be redone. */
export const REPROCESS_STEPS = ['accrue_income', 'accrue_fees', 'value_portfolios', 'compute_performance'];
const MAX_ENTRIES = 200;

const firmRow = (db, lock = false) => one(db, `select id, name, processing_date from firm order by id limit 1${lock ? ' for update' : ''}`);

function needDate(value, path = 'date') {
  if (!isDate(value)) throw badRequest(`${path} must be a date (YYYY-MM-DD)`, [{ path, message: 'Required date' }]);
  return value;
}

// ---------------------------------------------------------------- reopening a closed day

/**
 * Can this day be reopened as things stand? Returns where the processing date would move to.
 * @throws 400 bad date; 422 when the day is not closed, or lies further back than `reopen_max_days` allows
 */
export async function checkReopen(db, date) {
  needDate(date);
  const firm = await firmRow(db);
  if (!firm) throw rule('Set up the firm before reopening a day');
  if (!firm.processing_date || firm.processing_date < date) throw rule(`${date} is not closed, so there is nothing to reopen. The firm is processed up to ${firm.processing_date ?? 'no date yet'}`);
  const limit = Math.max(0, Number(await getParam(db, 'reopen_max_days', 31)) || 0);
  if (daysBetween(date, firm.processing_date) > limit) {
    throw rule(`${date} is more than ${limit} days before the processing date (${firm.processing_date}). Reopen a later day, or raise the parameter "reopen_max_days"`);
  }
  // The last business day before the one reopened; the day itself and every later day are then open again.
  const moveTo = addDays(await periodStart(db, date), -1);
  return { firm, processing_date: firm.processing_date, move_to: moveTo, days_reopened: daysBetween(moveTo, firm.processing_date) };
}

/**
 * Reopen a closed day: the firm's processing date moves back to the business day before it, and the close of that
 * day and of every later day is marked as not run, so the days can be processed and closed again. Nothing that was
 * posted is undone. Run inside withTx; writes `processing_reopen` and an audit row in the same transaction.
 *
 * This function does the reopening; it does not ask for a second approver. The route does (kind `processing_reopen`).
 * @returns the processing_reopen row
 */
export async function reopenDay(db, date, reason, user, { requestedBy = null } = {}) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) throw badRequest('Give the reason for reopening the day', [{ path: 'reason', message: 'Required' }]);
  if (why.length > MAX_REASON) throw badRequest('The reason is too long', [{ path: 'reason', message: `At most ${MAX_REASON} characters` }]);
  const running = await one(db, `
    select id from job_run where job = any($1) and status = 'running' and started_at > now() - make_interval(mins => $2) limit 1`, [PROCESSING_JOBS, RUNNING_MINUTES]);
  if (running) throw conflict('Daily processing is running. Wait for it to finish before reopening a day');
  await firmRow(db, true);
  const { firm, move_to: moveTo } = await checkReopen(db, date);
  await db.query('update firm set processing_date = $2, updated_at = now(), updated_by = $3 where id = $1', [firm.id, moveTo, user?.id ?? null]);
  const { rowCount } = await db.query(`
    update processing_step_run set status = 'pending', error = null, finished_at = null, updated_at = now(), updated_by = $2,
      summary = jsonb_build_object('text', 'Reopened: close this day again', 'reopened', true)
    where step = 'advance_processing_date' and business_date > $1`, [moveTo, user?.id ?? null]);
  const row = await one(db, `
    insert into processing_reopen (business_date, previous_processing_date, new_processing_date, reason, requested_by, reopened_by, created_by, updated_by)
    values ($1, $2, $3, $4, $5, $6, $6, $6) returning *`, [date, firm.processing_date, moveTo, why, requestedBy ?? user?.id ?? null, user?.id ?? null]);
  await audit(db, user, 'firm', firm.id, 'reopen_day', { processing_date: firm.processing_date },
    { processing_date: moveTo, reopened_from: date, reason: why, requested_by: requestedBy ?? user?.id ?? null, days_marked: rowCount });
  return row;
}

/** Reopenings, newest first (at most 50), with the names of who asked and who did it. */
export const listReopens = (db) => many(db, `
  select r.id, r.business_date, r.previous_processing_date, r.new_processing_date, r.reason, r.reopened_at,
    ru.name as requested_by_name, du.name as reopened_by_name
  from processing_reopen r left join app_user ru on ru.id = r.requested_by left join app_user du on du.id = r.reopened_by
  order by r.id desc limit 50`);

/** Reopening a day needs a second approver (lib/secondApproval.js). The request is about the firm; the day is in its payload. */
export function registerReopenAction() {
  registerActionKind({
    kind: REOPEN_KIND,
    label: 'Reopen a closed day',
    targetTable: 'firm',
    async target(db, id) {
      const firm = await one(db, 'select id, name from firm where id = $1', [id]);
      if (!firm) throw notFound('Firm');
      // Processing covers every client: never shown to a user limited to some of them.
      return { label: `Daily processing of ${firm.name}`, accountIds: null, what: 'Firm', path: '/processing' };
    },
    async check(db, { payload }) {
      const date = needDate(payload?.date);
      const { move_to: moveTo, processing_date: current } = await checkReopen(db, date);
      return { payload: { date }, summary: `Reopen ${date}: move the processing date back from ${current} to ${moveTo}` };
    },
    execute: (tx, request, user) => reopenDay(tx, request.payload?.date, request.reason, user, { requestedBy: request.requested_by }),
  });
}

// ---------------------------------------------------------------- entries dated on a closed day

// A posted or reversing entry counts as late for a closed day when it was written after that day was valued.
// The reversal of an entry is a row of its own with the same trade date, so it is found the same way.
const LATE = `
  with closed as (
    select business_date, finished_at from processing_step_run
    where step = 'value_portfolios' and status = 'done' and finished_at is not null and business_date <= $1
  ), late as (
    select t.id, t.account_id, t.trade_date, t.created_at, t.created_by, t.txn_type_id, t.net_amount, t.source, t.reverses_txn_id
    from txn t
    where t.status in ('posted', 'reversed') and t.trade_date <= $1 and t.created_at > (select min(finished_at) from closed)
      and exists (select 1 from closed c where c.business_date >= t.trade_date and c.finished_at < t.created_at)
  )`;

/**
 * Entries posted or reversed with a trade date on or before the firm's processing date, after that day had been
 * valued: the daily values, accruals and returns from the earliest such date are out of date until those days are
 * run again (reprocessFrom).
 *
 * @returns { processing_date, needs_recalculation, earliest_date, entry_count, account_count,
 *   dates: [{ date, entries }]                      closed days that have to be run again, oldest first
 *   entries: [{ id, trade_date, account_id, account_code, account_name, type_code, type_name, net_amount, source, reversal, entered_at, entered_by }] }
 * `entries` holds at most 200, oldest trade date first.
 */
export async function backdatedEntries(db) {
  const firm = await firmRow(db);
  const none = { processing_date: firm?.processing_date ?? null, needs_recalculation: false, earliest_date: null, entry_count: 0, account_count: 0, dates: [], entries: [] };
  if (!firm?.processing_date) return none;
  const params = [firm.processing_date];
  const totals = await one(db, `${LATE} select count(*)::int as n, count(distinct account_id)::int as accounts, min(trade_date) as earliest from late`, params);
  if (!totals?.n) return none;
  const dates = await many(db, `${LATE}
    select c.business_date as date, count(l.id)::int as entries
    from closed c join late l on l.trade_date <= c.business_date and l.created_at > c.finished_at
    group by c.business_date order by c.business_date`, params);
  const entries = await many(db, `${LATE}
    select l.id, l.trade_date, l.account_id, a.code as account_code, a.name as account_name, tt.code as type_code, tt.name as type_name,
      l.net_amount, l.source, (l.reverses_txn_id is not null) as reversal, l.created_at as entered_at, u.name as entered_by
    from late l join account a on a.id = l.account_id join txn_type tt on tt.id = l.txn_type_id left join app_user u on u.id = l.created_by
    order by l.trade_date, l.id limit ${MAX_ENTRIES}`, params);
  return {
    processing_date: firm.processing_date, needs_recalculation: true, earliest_date: dates[0]?.date ?? totals.earliest,
    entry_count: totals.n, account_count: totals.accounts, dates, entries,
  };
}

/**
 * Run the closed days from `from` to the firm's processing date again: income accruals, fee accruals, valuation and
 * returns (REPROCESS_STEPS), day by day in order. The processing date does not move. Every step is idempotent.
 * Records a job_run ('daily_reprocess'). Call it with the pool.
 *
 * @returns the runRange result plus { steps }
 * @throws 400 bad date; 422 when `from` is after the processing date or the range is longer than 366 days
 */
export async function reprocessFrom(db, from, user = null, ctx = {}) {
  needDate(from, 'from');
  const firm = await firmRow(db);
  if (!firm?.processing_date) throw rule('No day has been closed yet, so there is nothing to run again');
  if (from > firm.processing_date) throw rule(`${from} is after the processing date (${firm.processing_date}). Only closed days are run again`);
  if (daysBetween(from, firm.processing_date) >= MAX_RANGE_DAYS) throw rule(`Run at most ${MAX_RANGE_DAYS} days again at a time. Start from a later date`);
  // Days that were run by hand although they are not business days are run again too.
  const also = (await many(db, "select distinct business_date from processing_step_run where step = 'value_portfolios' and business_date between $1 and $2", [from, firm.processing_date]))
    .map((r) => r.business_date);
  const out = await runRange(db, from, firm.processing_date, user, { ...ctx, steps: REPROCESS_STEPS, job: 'daily_reprocess', also });
  return { ...out, steps: REPROCESS_STEPS };
}

// ---------------------------------------------------------------- run history and retry

const JOB_LABELS = { daily_processing: 'Day', daily_processing_range: 'Range of days', daily_reprocess: 'Closed days run again' };

function shapeJob(row) {
  const ended = row.finished_at ? new Date(row.finished_at) : null;
  const stalled = row.status === 'running' && Date.now() - new Date(row.started_at).getTime() > RUNNING_MINUTES * 60000;
  return {
    id: row.id, job: row.job, label: JOB_LABELS[row.job] ?? row.job, business_date: row.business_date, params: row.params, status: stalled ? 'failed' : row.status,
    stalled, started_at: row.started_at, finished_at: row.finished_at, duration_ms: ended ? Math.max(0, ended - new Date(row.started_at)) : null,
    summary: row.summary, error: stalled ? `Did not finish: no end was recorded within ${RUNNING_MINUTES} minutes` : row.error, started_by: row.started_by ?? null,
    retry_of: row.retry_of, retried_by: row.retried_by ?? null,
    can_retry: (row.status === 'failed' || stalled) && !row.retried_by,
  };
}

const JOB_SELECT = `
  select j.*, u.name as started_by, (select min(r.id) from job_run r where r.retry_of = j.id) as retried_by
  from job_run j left join app_user u on u.id = j.created_by`;

/** The latest runs of daily processing, newest first, with how long each took and whether it can be tried again. */
export async function processingJobs(db, { limit = 20, status = null } = {}) {
  const n = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
  if (status !== null && !['running', 'done', 'failed'].includes(status)) throw badRequest('Unknown status', [{ path: 'status', message: 'One of: running, done, failed' }]);
  const rows = await many(db, `${JOB_SELECT} where j.job = any($1) and ($2::text is null or j.status = $2) order by j.id desc limit ${n}`, [PROCESSING_JOBS, status]);
  return rows.map(shapeJob);
}

/**
 * Start a failed run again with what it was started with: the same day and steps, the rest of a range from the day
 * it stopped on, or the same closed days. A run that never recorded an end is closed as failed first. Each failed
 * run can be retried once; the new run points at it (`retry_of`). Call it with the pool.
 *
 * @returns { job: the job name, retry_of, result: the runDay / runRange result }
 * @throws 404 unknown run; 422 when it did not fail, or was retried already; 409 when a run is in progress
 */
export async function retryJob(db, id, user = null, ctx = {}) {
  const row = await one(db, `${JOB_SELECT} where j.id = $1 and j.job = any($2)`, [Number(id) || 0, PROCESSING_JOBS]);
  if (!row) throw notFound('Run');
  const job = shapeJob(row);
  if (job.status !== 'failed') throw rule(job.status === 'running' ? 'This run is still in progress' : 'This run finished, so there is nothing to try again. Run the day again from the checklist if you need to');
  if (job.retried_by) throw rule(`This run was already tried again (run ${job.retried_by}). Try that one again instead`);
  const p = row.params && typeof row.params === 'object' ? row.params : {};
  if (job.stalled) {
    await db.query("update job_run set status = 'failed', error = $2, finished_at = now(), updated_at = now() where id = $1 and status = 'running'", [row.id, job.error]);
  }
  let result;
  if (row.job === 'daily_processing') {
    const date = needDate(p.date ?? row.business_date);
    result = await runDay(db, date, user, { ...ctx, steps: Array.isArray(p.steps) ? p.steps : null, retry_of: row.id });
  } else {
    const to = needDate(p.to ?? row.business_date, 'to');
    // Days before the one it stopped on are finished; carry on from there.
    const stopped = isDate(row.summary?.stopped_on) ? row.summary.stopped_on : null;
    const from = stopped && stopped <= to ? stopped : needDate(p.from, 'from');
    result = row.job === 'daily_reprocess'
      ? await reprocessFrom(db, from, user, { ...ctx, retry_of: row.id })
      : await runRange(db, from, to, user, { ...ctx, steps: Array.isArray(p.steps) ? p.steps : null, job: row.job, retry_of: row.id });
  }
  return { job: row.job, retry_of: row.id, result };
}
