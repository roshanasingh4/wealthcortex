// Daily processing and income accruals.

import { requireRole } from '../../auth.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest } from '../../http.js';
import { isRestricted, requireUnrestricted } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { addDays, daysBetween, isDate, today } from '../../lib/dates.js';
import { accrueDividends, accrueInterest } from './accruals.js';
import { MAX_RANGE_DAYS, processingCalendar, processingStatus, runDay, runRange, runStep, STEP_NAMES } from './service.js';

export * from './service.js';
export * from './accruals.js';

// Who may start what:
// - The daily run, a range of days and a single step work on every client of the firm and move the firm's
//   processing date: administrators and operations only, and never a user whose access is limited to some
//   clients (requireUnrestricted).
// - Accruals for a coverage: administrators and operations, cut down to the accounts the user may see.
// Each of them writes an audit row naming the user. Reading the checklist is open to every signed-in user; a user
// limited to some clients gets the step statuses without the firm-wide summaries and error texts.
const WRITE = ['admin', 'operations'];
const MAX_STEPS = 50;

function needDate(value, path) {
  if (!isDate(value)) throw badRequest(`${path} must be a date (YYYY-MM-DD)`, [{ path, message: 'Required date' }]);
  return value;
}
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

export default {
  name: 'processing',
  register(router) {
    router.get('/processing/status', asyncHandler(async (req, res) => {
      if (req.query.date && !isDate(req.query.date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
      const status = await processingStatus(req.db, req.query.date || null);
      // Step summaries and errors name securities, accounts and corporate actions of the whole firm.
      if (await isRestricted(req.db, req.user)) status.steps = status.steps.map((s) => ({ ...s, summary: null, error: null }));
      res.json(status);
    }));

    router.get('/processing/calendar', asyncHandler(async (req, res) => {
      const to = req.query.to ? needDate(req.query.to, 'to') : today();
      const from = req.query.from ? needDate(req.query.from, 'from') : addDays(to, -20);
      res.json(await processingCalendar(req.db, from, to));
    }));

    router.post('/processing/run', requireRole(...WRITE), requireUnrestricted, asyncHandler(async (req, res) => {
      const body = bodyOf(req);
      const date = needDate(body.date, 'date');
      const steps = body.steps ?? null;
      if (steps !== null && (!Array.isArray(steps) || steps.length > MAX_STEPS)) throw badRequest('steps must be a list of step names', [{ path: 'steps', message: 'Not a list' }]);
      // Only the date and the step names are taken from the request; the service's other options are not reachable from here.
      const result = await runDay(req.db, date, req.user, { steps });
      await audit(req.db, req.user, 'processing', result.job_run_id, 'run_day', null,
        { date, steps: result.steps.map((s) => s.step), status: result.status, failed_step: result.failed_step, job_run_id: result.job_run_id });
      res.json(result);
    }));

    router.post('/processing/run-range', requireRole(...WRITE), requireUnrestricted, asyncHandler(async (req, res) => {
      const body = bodyOf(req);
      const result = await runRange(req.db, needDate(body.from, 'from'), needDate(body.to, 'to'), req.user);
      await audit(req.db, req.user, 'processing', result.job_run_id, 'run_range', null,
        { from: result.from, to: result.to, status: result.status, days: result.days.length, job_run_id: result.job_run_id });
      res.json(result);
    }));

    router.post('/processing/steps/:step/run', requireRole(...WRITE), requireUnrestricted, asyncHandler(async (req, res) => {
      const step = req.params.step;
      if (!STEP_NAMES.includes(step)) throw badRequest(`Unknown step "${String(step).slice(0, 60)}"`, [{ path: 'step', message: `Must be one of ${STEP_NAMES.join(', ')}` }]);
      const date = needDate(bodyOf(req).date, 'date');
      const result = await runStep(req.db, date, step, req.user);
      await audit(req.db, req.user, 'processing', null, 'run_step', null, { date, step, status: result.status });
      res.json(result);
    }));

    // Accruals on their own, for a coverage and a period (the daily run does this for one day at a time).
    router.post('/processing/accruals', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const body = bodyOf(req);
      const from = needDate(body.from, 'from');
      const to = needDate(body.to, 'to');
      if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
      // Worked out day by day for every holding: a long range is a lot of work in one request.
      if (daysBetween(from, to) >= MAX_RANGE_DAYS) throw badRequest(`Accrue at most ${MAX_RANGE_DAYS} days at a time`, [{ path: 'to', message: 'Range too long' }]);
      const accountIds = await accountsFromRequest(req.db, req, body);
      res.json(await withTx(async (tx) => {
        const result = {
          from, to, accounts: accountIds.length,
          interest: await accrueInterest(tx, accountIds, from, to),
          dividends: await accrueDividends(tx, accountIds, from, to),
        };
        await audit(tx, req.user, 'processing', null, 'accruals', null,
          { from, to, scope_kind: typeof body.scope_kind === 'string' ? body.scope_kind : 'firm', scope_id: Number(body.scope_id) || null, accounts: accountIds.length });
        return result;
      }));
    }));
  },
};
