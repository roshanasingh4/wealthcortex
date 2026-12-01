// Report schedules: when the next run is due (pure) and running everything that is due.

import { many, one } from '../../db.js';
import { publicUser } from '../../auth.js';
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
 * @returns { job_run_id, due, succeeded, failed, runs: [{ schedule_id, name, status, run_ids, error }] }
 */
export async function runDueSchedules(db, now = new Date(), user = null) {
  const due = await many(db, `
    select * from report_schedule where active and (next_run_at is null or next_run_at <= $1) order by next_run_at nulls first, id`, [now]);
  const job = await one(db, `
    insert into job_run (job, business_date, params, status, created_by) values ('report_schedules', $1, $2, 'running', $3) returning id`,
  [await processingDate(db), JSON.stringify({ as_of: now.toISOString() }), user?.id ?? null]);
  const runs = [];
  try {
    for (const s of due) {
      const next = nextRunAt(s, now);
      const claimed = await one(db, 'update report_schedule set next_run_at = $2 where id = $1 and active and (next_run_at is null or next_run_at <= $3) returning id', [s.id, next, now]);
      if (!claimed) continue; // another runner took it, or it was paused or deleted a moment ago
      const entry = { schedule_id: s.id, name: s.name, status: 'done', run_ids: [], error: null };
      try {
        const owner = s.run_as ? await one(db, 'select * from app_user where id = $1 and active', [s.run_as]) : null;
        if (!owner) throw new ScheduleError('The user this schedule runs as no longer exists or is inactive');
        const runAs = publicUser(owner);
        const coverage = { scope_kind: s.scope_kind, scope_id: s.scope_id };
        if (s.report_pack_id) {
          entry.run_ids = (await generatePackRuns(db, s.report_pack_id, { ...coverage, output: s.output }, runAs, { scheduleId: s.id })).map((r) => r.id);
        } else {
          const run = await generateRun(db, s.report_code, { ...s.params, ...coverage }, s.format, runAs, { scheduleId: s.id, recordFailure: true });
          entry.run_ids = [run.id];
        }
      } catch (err) {
        entry.status = 'failed';
        entry.error = err instanceof ScheduleError ? err.message : publicError(err);
        if (!(err instanceof ScheduleError) && !err?.status) console.error(`report schedule ${s.id}: ${err?.stack || err}`);
      }
      await db.query('update report_schedule set last_run_at = $2, last_status = $3, last_error = $4, updated_at = now() where id = $1',
        [s.id, now, entry.status, entry.error]);
      runs.push(entry);
    }
    const summary = { due: runs.length, succeeded: runs.filter((r) => r.status === 'done').length, failed: runs.filter((r) => r.status === 'failed').length, runs };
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
