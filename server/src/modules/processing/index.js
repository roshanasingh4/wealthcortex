// Daily processing and income accruals.

import { requireRole } from '../../auth.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest } from '../../http.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { addDays, isDate, today } from '../../lib/dates.js';
import { accrueDividends, accrueInterest } from './accruals.js';
import { processingCalendar, processingStatus, runDay, runRange, runStep, STEP_NAMES } from './service.js';

export * from './service.js';
export * from './accruals.js';

const WRITE = ['admin', 'operations'];

function needDate(value, path) {
  if (!isDate(value)) throw badRequest(`${path} must be a date (YYYY-MM-DD)`, [{ path, message: 'Required date' }]);
  return value;
}

export default {
  name: 'processing',
  register(router) {
    router.get('/processing/status', asyncHandler(async (req, res) => {
      if (req.query.date && !isDate(req.query.date)) throw badRequest('date must be a date (YYYY-MM-DD)', [{ path: 'date', message: 'Not a date' }]);
      res.json(await processingStatus(req.db, req.query.date || null));
    }));

    router.get('/processing/calendar', asyncHandler(async (req, res) => {
      const to = req.query.to || today();
      const from = req.query.from || addDays(to, -20);
      res.json(await processingCalendar(req.db, from, to));
    }));

    router.post('/processing/run', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const date = needDate(req.body?.date, 'date');
      const steps = req.body?.steps ?? null;
      if (steps !== null && !Array.isArray(steps)) throw badRequest('steps must be a list of step names', [{ path: 'steps', message: 'Not a list' }]);
      res.json(await runDay(req.db, date, req.user, { steps }));
    }));

    router.post('/processing/run-range', requireRole(...WRITE), asyncHandler(async (req, res) => {
      res.json(await runRange(req.db, needDate(req.body?.from, 'from'), needDate(req.body?.to, 'to'), req.user));
    }));

    router.post('/processing/steps/:step/run', requireRole(...WRITE), asyncHandler(async (req, res) => {
      if (!STEP_NAMES.includes(req.params.step)) throw badRequest(`Unknown step "${req.params.step}"`, [{ path: 'step', message: `Must be one of ${STEP_NAMES.join(', ')}` }]);
      res.json(await runStep(req.db, needDate(req.body?.date, 'date'), req.params.step, req.user));
    }));

    // Accruals on their own, for a coverage and a period (the daily run does this for one day at a time).
    router.post('/processing/accruals', requireRole(...WRITE), asyncHandler(async (req, res) => {
      const from = needDate(req.body?.from, 'from');
      const to = needDate(req.body?.to, 'to');
      if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
      const accountIds = await accountsFromRequest(req.db, req, req.body);
      res.json(await withTx(async (tx) => ({
        from, to, accounts: accountIds.length,
        interest: await accrueInterest(tx, accountIds, from, to),
        dividends: await accrueDividends(tx, accountIds, from, to),
      })));
    }));
  },
};
