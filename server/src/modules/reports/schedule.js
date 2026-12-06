// Report schedules: when the next run is due (pure) and running everything that is due.

import { many, one } from '../../db.js';
import { publicUser } from '../../auth.js';
import { getParam } from '../../lib/params.js';
import { generatePackRuns, generateRun, publicError } from './store.js';
import { processingDate } from './runner.js';

export const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly'];
/** One user may own this many schedules: each is a report (or a pack of them) produced unattended, at most daily. */
export const MAX_SCHEDULES_PER_USER = 100;

/** A reason for not running a schedule that is ours to show. */
class ScheduleError extends Error {}
/** Schedules fire at this hour (UTC) on the days they are due: 01:00 UTC is early morning in India. */
export const RUN_HOUR_UTC = 1;
const QUARTER_MONTHS = [0, 3, 6, 9];

/**
 * What to do with a schedule after a failed attempt (pure).
 * Only an unexpected failure is worth trying again: a refusal of ours (a parameter that is no longer valid, a report
 * the owner may no longer run, an inactive owner) fails the same way every time.
 * @param failure { expected: boolean } - expected = one of our own refusals
 * @param attempts failed attempts already made in this cycle
 * @param policy { retries, minutes }
 * @returns { retry: boolean, at: Date | null } - when to try again; never later than the schedule's regular next run
 */
export function retryPlan(failure, attempts, policy, now, regularNext) {
  const retries = Math.max(0, Math.min(10, Number(policy?.retries) || 0));
  const minutes = Math.max(1, Math.min(1440, Number(policy?.minutes) || 30));
  if (failure?.expected || attempts >= retries) return { retry: false, at: null };
  const at = new Date(now.getTime() + minutes * 60000);
  return at < regularNext ? { retry: true, at } : { retry: false, at: null };
}

const lastDayOfMonth = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

/** Does the schedule fire on this calendar day (a Date at any time of that UTC day)? */
export function firesOn({ frequency, run_day: runDay }, day) {
  const onDay = () => day.getUTCDate() === Math.min(Math.max(1, Number(runDay) || 1), lastDayOfMonth(day));
  switch (frequency) {
    case 'daily': return true;
    case 'weekly': return day.getUTCDay() === (Number(runDay) || 0) % 7;
    case 'monthly': return onDay();
    case 'quarterly': return QUARTER_MONTHS.includes(day.getUTCMonth()) && onDay();
    default: throw new Error(`Unknown frequency "${frequency}"`);
  }
}

/**
 * The first moment strictly after `after` at which a schedule fires.
 *   daily            every day
 *   weekly(run_day)  on that weekday, 0 = Sunday to 6 = Saturday
 *   monthly(run_day) on that day of every month; 29 to 31 fall on the last day of shorter months
 *   quarterly(run_day) on that day of January, April, July and October (same month-end rule)
 * Always at RUN_HOUR_UTC:00 UTC.
 * @param schedule { frequency, run_day }
 * @param after Date
 * @returns Date
 */
export function nextRunAt(schedule, after = new Date()) {
  const start = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), RUN_HOUR_UTC));
  for (let i = 0; i < 400; i += 1) {
    const candidate = new Date(start.getTime() + i * 86400000);
    if (candidate > after && firesOn(schedule, candidate)) return candidate;
  }
  throw new Error('No run date found within 400 days');
}

/**
 * Run every active schedule that is due at `now`, store the files in the library, set last_run_at and next_run_at,
 * and record one job_run row.
 *
 * A schedule runs as the user who owns it (run_as), never as whoever triggered this function. The owner is read
 * again at that moment: an inactive owner stops the schedule from producing anything, and the owner's roles and
 * access rules as they are now decide which reports may run and which accounts they cover (a report the owner
 * may no longer run fails; an owner cut down to some clients gets those clients only).
 * Each schedule is claimed (its next_run_at moved on) before it runs, so two runners never produce it twice.
 * A run that fails unexpectedly is tried again after `report_schedule_retry_minutes`, up to `report_schedule_retries`
 * times (status 'retrying'); see retryPlan.
 * @returns { job_run_id, due, succeeded, failed, retrying, runs: [{ schedule_id, name, status, run_ids, error, attempt, retry_at }] }
 */
export async function runDueSchedules(db, now = new Date(), user = null) {
  const due = await many(db, `
    select * from report_schedule where active and (next_run_at is null or next_run_at <= $1) order by next_run_at nulls first, id`, [now]);
  const job = await one(db, `
    insert into job_run (job, business_date, params, status, created_by) values ('report_schedules', $1, $2, 'running', $3) returning id`,
  [await processingDate(db), JSON.stringify({ as_of: now.toISOString() }), user?.id ?? null]);
  const runs = [];
  const policy = { retries: await getParam(db, 'report_schedule_retries', 2), minutes: await getParam(db, 'report_schedule_retry_minutes', 30) };
  try {
    for (const s of due) {
      const next = nextRunAt(s, now);
      const claimed = await one(db, 'update report_schedule set next_run_at = $2 where id = $1 and active and (next_run_at is null or next_run_at <= $3) returning id', [s.id, next, now]);
      if (!claimed) continue; // another runner took it, or it was paused or deleted a moment ago
      const entry = { schedule_id: s.id, name: s.name, status: 'done', run_ids: [], error: null, attempt: (s.attempts ?? 0) + 1, retry_at: null };
      let plan = { retry: false, at: null };
      try {
        const owner = s.run_as ? await one(db, 'select * from app_user where id = $1 and active', [s.run_as]) : null;
        if (!owner) throw new ScheduleError('The user this schedule runs as no longer exists or is inactive');
        const runAs = publicUser(owner);
        const coverage = { scope_kind: s.scope_kind, scope_id: s.scope_id };
        if (s.report_pack_id) {
          // A retry of a pack per account produces only the accounts that failed last time.
          const retryOnly = s.attempts > 0 && s.output === 'per_account' && Array.isArray(s.retry_account_ids) ? s.retry_account_ids.map(Number) : undefined;
          const produced = await generatePackRuns(db, s.report_pack_id, { ...coverage, output: s.output }, runAs, { scheduleId: s.id, recordFailure: true, accountIds: retryOnly });
          const failures = produced.filter((r) => r.status === 'failed');
          entry.run_ids = produced.filter((r) => r.status !== 'failed').map((r) => r.id);
          entry.files = entry.run_ids.length;
          if (failures.length) {
            entry.failed_account_ids = failures.map((r) => r.account_id);
            const message = `${failures.length} of ${produced.length} account files could not be produced. First: ${failures[0].coverage_label}: ${failures[0].error}`;
            throw failures.every((r) => r.cause instanceof ScheduleError || (Number(r.cause?.status) >= 400 && Number(r.cause?.status) < 500))
              ? Object.assign(new ScheduleError(message), { partial: true })
              : Object.assign(new Error(message), { partial: true });
          }
        } else {
          const run = await generateRun(db, s.report_code, { ...s.params, ...coverage }, s.format, runAs, { scheduleId: s.id, recordFailure: true });
          entry.run_ids = [run.id];
        }
      } catch (err) {
        entry.status = 'failed';
        entry.error = err instanceof ScheduleError || err?.partial ? err.message : publicError(err);
        const expected = err instanceof ScheduleError || (Number(err?.status) >= 400 && Number(err?.status) < 500);
        if (!expected && !err?.partial) console.error(`report schedule ${s.id}: ${err?.stack || err}`);
        plan = retryPlan({ expected }, s.attempts ?? 0, policy, now, next);
        if (plan.retry) {
          entry.status = 'retrying';
          entry.retry_at = plan.at.toISOString();
        }
      }
      // A retry brings the next run forward; anything else leaves it on the regular date set when the schedule was claimed.
      // A retry of a pack per account remembers which accounts to produce again; anything else forgets.
      await db.query(`update report_schedule set last_run_at = $2, last_status = $3, last_error = $4, attempts = $5,
        next_run_at = case when $6::timestamptz is not null and active then $6 else next_run_at end, retry_account_ids = $7, updated_at = now() where id = $1`,
      [s.id, now, entry.status, entry.error, plan.retry ? (s.attempts ?? 0) + 1 : 0, plan.at, plan.retry && entry.failed_account_ids?.length ? entry.failed_account_ids : null]);
      runs.push(entry);
    }
    const summary = { due: runs.length, succeeded: runs.filter((r) => r.status === 'done').length, failed: runs.filter((r) => r.status === 'failed').length, retrying: runs.filter((r) => r.status === 'retrying').length, runs };
    await db.query("update job_run set status = 'done', finished_at = now(), summary = $2, updated_at = now() where id = $1", [job.id, JSON.stringify(summary)]);
    return { job_run_id: job.id, ...summary };
  } catch (err) {
    await db.query("update job_run set status = 'failed', finished_at = now(), error = $2, updated_at = now() where id = $1", [job.id, publicError(err)]);
    throw err;
  }
}

let timer = null;
/** Start the in-process timer that runs due schedules every five minutes. Returns the timer (already unref'd). */
export function startScheduler(db, { intervalMs = 5 * 60 * 1000, log = console.error } = {}) {
  if (timer) return timer;
  let busy = false;
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      // Skip the job_run row when nothing is due, so the Jobs screen is not filled with empty runs.
      const { n } = await one(db, 'select count(*)::int as n from report_schedule where active and (next_run_at is null or next_run_at <= now())');
      if (n) await runDueSchedules(db, new Date());
    } catch (err) {
      log(`report scheduler: ${err.message}`);
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return timer;
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
