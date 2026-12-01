// Reports: catalogue, running, exports, the library of generated files, packs and schedules.
// Report definitions come from the registry in lib/reports.js; this module's own are in ./definitions.

import { z } from 'zod';
import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound, validate } from '../../http.js';
import { SCOPE_KINDS, scopeLabel } from '../../lib/coverage.js';
import { getReport } from '../../lib/reports.js';
import './definitions/index.js';
import { FORMATS } from './export/index.js';
import { canRun, catalogue, CONSOLIDATE_LEVELS, resolveParams, resolvedDefaults, runReport } from './runner.js';
import { FREQUENCIES, nextRunAt, runDueSchedules, startScheduler } from './schedule.js';
import { deleteRun, generatePackRuns, generateRun, getPack, getRun, listPacks, listRuns, savePack } from './store.js';

export * from './runner.js';
export * from './store.js';
export * from './schedule.js';
export * from './format.js';
export { exportReport, exportContext, fileName, FORMATS, renderCsv, renderPdf, renderXlsx } from './export/index.js';
export { couponDates, projectCashFlows, yieldToMaturity } from './bond.js';

const PACK_ROLES = ['operations', 'relationship_manager', 'fund_manager', 'compliance'];
const SCHEDULE_ROLES = ['operations'];

const packSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(120),
  description: z.string().trim().max(500).nullish(),
  active: z.boolean().default(true),
  items: z.array(z.object({ report_code: z.string().min(1), params: z.record(z.string(), z.any()).default({}) })).min(1, 'Add at least one report'),
});

const scheduleSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(120),
  report_code: z.string().trim().min(1).nullish(),
  report_pack_id: z.coerce.number().int().positive().nullish(),
  params: z.record(z.string(), z.any()).default({}),
  scope_kind: z.enum(SCOPE_KINDS).default('firm'),
  scope_id: z.coerce.number().int().positive().nullish(),
  output: z.enum(['merged', 'per_account']).default('merged'),
  frequency: z.enum(FREQUENCIES),
  run_day: z.coerce.number().int().min(0).max(31).nullish(),
  format: z.enum(['pdf', 'xlsx', 'csv']).default('pdf'),
  active: z.boolean().default(true),
});

/** Cross-field rules of a schedule; returns the row to store. */
async function checkSchedule(db, input, user) {
  const s = validate(scheduleSchema, input);
  const details = [];
  if (!!s.report_code === !!s.report_pack_id) details.push({ path: 'report_code', message: 'Choose either a report or a pack' });
  if (s.scope_kind !== 'firm' && !s.scope_id) details.push({ path: 'scope_id', message: 'Required' });
  if (s.frequency === 'weekly' && !(s.run_day >= 0 && s.run_day <= 6)) details.push({ path: 'run_day', message: 'Choose a weekday (0 = Sunday to 6 = Saturday)' });
  if (['monthly', 'quarterly'].includes(s.frequency) && !(s.run_day >= 1 && s.run_day <= 31)) details.push({ path: 'run_day', message: 'Choose a day of the month (1 to 31)' });
  if (details.length) throw badRequest('The schedule is not valid', details);
  let params = {};
  if (s.report_code) {
    const def = getReport(s.report_code);
    if (!def) throw badRequest('Unknown report', [{ path: 'report_code', message: 'Unknown report' }]);
    if (!canRun(def, user)) throw badRequest('Your role does not allow running this report', [{ path: 'report_code', message: 'Not allowed for your role' }]);
    params = Object.fromEntries(Object.entries(s.params).filter(([k, v]) => v !== '' && v !== null && (k === 'consolidate_by' || def.params.some((p) => p.name === k))));
    await resolveParams(db, def, params);
    if (params.consolidate_by && !CONSOLIDATE_LEVELS.includes(params.consolidate_by)) throw badRequest('consolidate_by is not valid', [{ path: 'consolidate_by', message: 'Unknown level' }]);
  } else {
    await getPack(db, s.report_pack_id);
  }
  return {
    name: s.name, report_code: s.report_code || null, report_pack_id: s.report_pack_id || null, params: JSON.stringify(params),
    scope_kind: s.scope_kind, scope_id: s.scope_kind === 'firm' ? null : s.scope_id, output: s.report_pack_id ? s.output : 'merged',
    frequency: s.frequency, run_day: s.frequency === 'daily' ? null : s.run_day, format: s.report_pack_id ? 'pdf' : s.format, active: s.active,
  };
}

const SCHEDULE_SELECT = `
  select s.*, p.name as pack_name, u.name as run_as_name
  from report_schedule s left join report_pack p on p.id = s.report_pack_id left join app_user u on u.id = s.run_as`;
const decorate = async (db, s) => ({
  ...s, report_name: s.report_code ? getReport(s.report_code)?.name ?? s.report_code : null, coverage_label: await scopeLabel(db, s.scope_kind, s.scope_id),
});

function sendFile(res, { id, file_name: name, content_type: type, buffer }) {
  res.set('Content-Type', type);
  res.set('Content-Disposition', `attachment; filename="${String(name).replace(/[^\w.\- ]/g, '_')}"`);
  res.set('Content-Length', String(buffer.length));
  if (id) res.set('X-Report-Run-Id', String(id));
  res.end(buffer);
}

export default {
  name: 'reports',
  register(router, ctx) {
    // ---- catalogue ----
    router.get('/reports', asyncHandler(async (req, res) => {
      res.json({ categories: catalogue(req.user), defaults: await resolvedDefaults(req.db), consolidate_levels: CONSOLIDATE_LEVELS, formats: Object.keys(FORMATS) });
    }));

    // ---- library (before /reports/:code so "runs" is never read as a report code) ----
    router.get('/reports/runs', asyncHandler(async (req, res) => res.json(await listRuns(req.db, req.query, req.user))));
    router.get('/reports/runs/:id/download', asyncHandler(async (req, res) => {
      const run = await getRun(req.db, req.params.id, req.user);
      if (run.status !== 'done' || !run.file) throw notFound('Report file');
      sendFile(res, { id: run.id, file_name: run.file_name, content_type: run.content_type, buffer: run.file });
    }));
    router.delete('/reports/runs/:id', asyncHandler(async (req, res) => {
      await deleteRun(req.db, req.params.id, req.user);
      res.status(204).end();
    }));

    // ---- run ----
    // POST takes the parameters in the body; GET takes them in the query string so that a browser download
    // (which can only GET with the app's download helper) uses the same endpoint.
    const run = asyncHandler(async (req, res) => {
      const raw = { ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) };
      delete raw.token;
      const format = raw.format;
      if (format === undefined || format === null || format === '' || format === 'json') return res.json(await runReport(req.db, req.params.code, raw, req.user));
      sendFile(res, await generateRun(req.db, req.params.code, raw, format, req.user));
    });
    router.post('/reports/:code/run', run);
    router.get('/reports/:code/run', run);
    router.get('/reports/:code', asyncHandler(async (req, res) => {
      const def = catalogue(req.user).flatMap((c) => c.reports).find((r) => r.code === req.params.code);
      if (!def) throw notFound('Report');
      res.json({ ...def, defaults: await resolvedDefaults(req.db) });
    }));

    // ---- packs ----
    router.get('/report-packs', asyncHandler(async (req, res) => {
      const rows = await listPacks(req.db);
      res.json({ rows, total: rows.length });
    }));
    router.get('/report-packs/:id', asyncHandler(async (req, res) => res.json(await getPack(req.db, req.params.id))));
    router.post('/report-packs', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const body = validate(packSchema, req.body);
      res.status(201).json(await withTx((tx) => savePack(tx, null, body, req.user)));
    }));
    router.put('/report-packs/:id', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const body = validate(packSchema, req.body);
      const pack = await getPack(req.db, req.params.id);
      res.json(await withTx((tx) => savePack(tx, pack.id, body, req.user)));
    }));
    router.delete('/report-packs/:id', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const pack = await getPack(req.db, req.params.id);
      await req.db.query('delete from report_pack where id = $1', [pack.id]);
      res.status(204).end();
    }));
    router.post('/report-packs/:id/run', asyncHandler(async (req, res) => {
      const body = { ...req.query, ...(req.body || {}) };
      const runs = await generatePackRuns(req.db, req.params.id, { scope_kind: body.scope_kind || 'firm', scope_id: body.scope_id || null, output: body.output || 'merged' }, req.user);
      res.status(201).json({ output: body.output || 'merged', runs, run_ids: runs.map((r) => r.id) });
    }));

    // ---- schedules ----
    router.get('/report-schedules', asyncHandler(async (req, res) => {
      const rows = [];
      for (const row of await many(req.db, `${SCHEDULE_SELECT} order by lower(s.name), s.id`)) rows.push(await decorate(req.db, row));
      res.json({ rows, total: rows.length });
    }));
    // Declared before /:id so "run-due" is not read as an id.
    router.post('/report-schedules/run-due', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      res.json(await runDueSchedules(req.db, new Date(), req.user));
    }));
    const loadSchedule = async (db, id) => {
      const row = Number.isSafeInteger(Number(id)) ? await one(db, `${SCHEDULE_SELECT} where s.id = $1`, [Number(id)]) : null;
      if (!row) throw notFound('Report schedule');
      return decorate(db, row);
    };
    router.get('/report-schedules/:id', asyncHandler(async (req, res) => res.json(await loadSchedule(req.db, req.params.id))));
    router.post('/report-schedules', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const row = await checkSchedule(req.db, req.body, req.user);
      const keys = Object.keys(row);
      const { id } = await one(req.db, `
        insert into report_schedule (${keys.join(', ')}, run_as, next_run_at, created_by, updated_by)
        values (${keys.map((_, i) => `$${i + 1}`).join(', ')}, $${keys.length + 1}, $${keys.length + 2}, $${keys.length + 1}, $${keys.length + 1}) returning id`,
      [...keys.map((k) => row[k]), req.user.id, row.active ? nextRunAt(row) : null]);
      res.status(201).json(await loadSchedule(req.db, id));
    }));
    router.put('/report-schedules/:id', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const existing = await loadSchedule(req.db, req.params.id);
      const row = await checkSchedule(req.db, req.body, req.user);
      const keys = Object.keys(row);
      await req.db.query(`
        update report_schedule set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, run_as = coalesce(run_as, $${keys.length + 2}), next_run_at = $${keys.length + 3},
          updated_at = now(), updated_by = $${keys.length + 2} where id = $1`,
      [existing.id, ...keys.map((k) => row[k]), req.user.id, row.active ? nextRunAt(row) : null]);
      res.json(await loadSchedule(req.db, existing.id));
    }));
    // Pause or resume without resending the whole schedule.
    for (const action of ['pause', 'resume']) {
      router.post(`/report-schedules/:id/${action}`, requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
        const existing = await loadSchedule(req.db, req.params.id);
        const active = action === 'resume';
        await req.db.query('update report_schedule set active = $2, next_run_at = $3, updated_at = now(), updated_by = $4 where id = $1',
          [existing.id, active, active ? nextRunAt(existing) : null, req.user.id]);
        res.json(await loadSchedule(req.db, existing.id));
      }));
    }
    router.delete('/report-schedules/:id', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const existing = await loadSchedule(req.db, req.params.id);
      await req.db.query('delete from report_schedule where id = $1', [existing.id]);
      res.status(204).end();
    }));

    if (!process.env.VITEST && !process.env.WC_DISABLE_SCHEDULER) startScheduler(ctx?.db?.pool ?? { query: (...a) => ctx.db.query(...a) });
  },
};
