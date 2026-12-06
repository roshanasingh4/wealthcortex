// Reports: catalogue, running, exports, the library of generated files, packs and schedules.
// Report definitions come from the registry in lib/reports.js; this module's own are in ./definitions.

import { z } from 'zod';
import { requireRole, ROLES } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound, validate } from '../../http.js';
import { requireUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { SCOPE_KINDS, scopeLabel } from '../../lib/coverage.js';
import { getReport } from '../../lib/reports.js';
import { downloadHeaders } from '../../lib/safeCell.js';
import './definitions/index.js';
import { FORMATS } from './export/index.js';
import { canRun, catalogue, CONSOLIDATE_LEVELS, isFirmWide, resolveCoverage, resolveParams, resolvedDefaults, runReport } from './runner.js';
import { FREQUENCIES, MAX_SCHEDULES_PER_USER, nextRunAt, runDueSchedules, startScheduler } from './schedule.js';
import { deleteRun, generatePackRuns, generateRun, getPack, getRun, listPacks, listRuns, MAX_PACK_ITEMS, savePack } from './store.js';

export * from './runner.js';
export * from './store.js';
export * from './schedule.js';
export * from './format.js';
export { exportReport, exportContext, fileName, FORMATS, renderCsv, renderPdf, renderXlsx } from './export/index.js';
export { couponDates, projectCashFlows, yieldToMaturity } from './bond.js';

// Running a report is reading: every role may, and each report's own `roles` and the user's coverage decide the rest.
const RUN_ROLES = ROLES;
// Everything else changes something that outlives the request, so a viewer never gets there.
const LIBRARY_ROLES = ROLES.filter((r) => r !== 'viewer');
const PACK_ROLES = ['operations', 'relationship_manager', 'fund_manager', 'compliance'];
const SCHEDULE_ROLES = ['operations'];

const isAdmin = (user) => !!user?.roles?.includes('admin');
const NOT_OWNER = 'Only the person who made this, or an administrator, can change it';

const packSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(120),
  description: z.string().trim().max(500).nullish(),
  active: z.boolean().default(true),
  items: z.array(z.object({ report_code: z.string().min(1).max(100), params: z.record(z.string(), z.any()).default({}) })).min(1, 'Add at least one report').max(MAX_PACK_ITEMS, `At most ${MAX_PACK_ITEMS} reports`),
});

const scheduleSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(120),
  report_code: z.string().trim().min(1).max(100).nullish(),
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

/** Does the schedule's report (or pack) take a coverage at all? */
const takesCoverage = (s) => !s.report_code || getReport(s.report_code)?.coverage !== false;

/**
 * Cross-field rules of a schedule; returns the row to store. Only the fields of scheduleSchema are read: who a
 * schedule runs as, when it next runs and how its last run went are never taken from a request.
 */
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
    if (isFirmWide(def) && (await visibility(db, user)).restricted) throw badRequest('This report covers every client, and your access is limited to some of them', [{ path: 'report_code', message: 'Not allowed' }]);
    params = Object.fromEntries(Object.entries(s.params).filter(([k, v]) => v !== '' && v !== null && typeof v !== 'object' && (k === 'consolidate_by' || def.params.some((p) => p.name === k))));
    // What is stored is the typed value of each parameter that was given; defaults stay unresolved so that
    // "as of the processing date" still means the date of each run.
    const resolved = await resolveParams(db, def, params);
    for (const k of Object.keys(params)) if (k !== 'consolidate_by') params[k] = resolved[k];
    if (params.consolidate_by !== undefined && !CONSOLIDATE_LEVELS.includes(params.consolidate_by)) throw badRequest('consolidate_by is not valid', [{ path: 'consolidate_by', message: 'Unknown level' }]);
  } else {
    const pack = await getPack(db, s.report_pack_id);
    const denied = pack.items.find((i) => i.available && !canRun(getReport(i.report_code), user));
    if (denied) throw badRequest(`Your role does not allow running "${denied.report_name}"`, [{ path: 'report_pack_id', message: 'Not allowed for your role' }]);
  }
  // A user limited to some clients cannot aim a schedule at somebody else's account, owner or family (404).
  if (takesCoverage(s)) await resolveCoverage(db, user, s.scope_kind, s.scope_kind === 'firm' ? null : s.scope_id);
  return {
    name: s.name, report_code: s.report_code || null, report_pack_id: s.report_pack_id || null, params: JSON.stringify(params),
    scope_kind: s.scope_kind, scope_id: s.scope_kind === 'firm' ? null : s.scope_id, output: s.report_pack_id ? s.output : 'merged',
    frequency: s.frequency, run_day: s.frequency === 'daily' ? null : s.run_day, format: s.report_pack_id ? 'pdf' : s.format, active: s.active,
  };
}

// The columns checkSchedule returns, spelled out: column names in the statements below never come from a request.
const SCHEDULE_COLUMNS = ['name', 'report_code', 'report_pack_id', 'params', 'scope_kind', 'scope_id', 'output', 'frequency', 'run_day', 'format', 'active'];
const scheduleSummary = (s) => ({ name: s.name, report_code: s.report_code, report_pack_id: s.report_pack_id, scope_kind: s.scope_kind, scope_id: s.scope_id, frequency: s.frequency, run_day: s.run_day, format: s.format, active: s.active, run_as: s.run_as });

const SCHEDULE_SELECT = `
  select s.*, p.name as pack_name, u.name as run_as_name
  from report_schedule s left join report_pack p on p.id = s.report_pack_id left join app_user u on u.id = s.run_as`;
const decorate = async (db, s) => ({
  ...s, report_name: s.report_code ? getReport(s.report_code)?.name ?? s.report_code : null, coverage_label: await scopeLabel(db, s.scope_kind, s.scope_id),
});
const ownerOf = (s) => s.run_as ?? s.created_by;
const ownsSchedule = (s, user) => isAdmin(user) || (ownerOf(s) !== null && Number(ownerOf(s)) === Number(user.id));

// Stored and generated files always leave as downloads that a browser will not render or sniff.
function sendFile(res, { id, file_name: name, content_type: type, buffer }) {
  res.set(downloadHeaders(name, Object.values(FORMATS).some((f) => f.contentType === type) ? type : 'application/octet-stream'));
  res.set('Content-Length', String(buffer.length));
  if (id) res.set('X-Report-Run-Id', String(id));
  res.end(buffer);
}

/**
 * A report shown on screen carries at most SCREEN_ROWS table rows: a whole-firm holdings statement at 10,000
 * accounts is 176,000 rows and 134 MB of JSON, more than a browser can show. The row count, the totals and the
 * notes are those of the whole report; the downloads (Excel, CSV, PDF) always carry every row.
 */
export const SCREEN_ROWS = 10000;
export function forScreen(result) {
  let left = SCREEN_ROWS;
  const cut = new Map();
  for (const section of result.sections) {
    if (section.rows.length > left) cut.set(section, { ...section, rows: section.rows.slice(0, left) });
    left = Math.max(0, left - section.rows.length);
  }
  if (!cut.size) return result;
  const trim = (list) => list.map((section) => cut.get(section) ?? section);
  const shown = result.sections.reduce((n, section) => n + (cut.get(section) ?? section).rows.length, 0);
  const n = (v) => Number(v).toLocaleString('en-IN');
  return {
    ...result,
    sections: trim(result.sections),
    ...(result.groups ? { groups: result.groups.map((g) => ({ ...g, sections: trim(g.sections) })) } : {}),
    truncated: { shown_rows: shown, row_count: result.row_count },
    notes: [...result.notes, `Only the first ${n(shown)} lines are shown here. Download the report as Excel, CSV or PDF for all ${n(result.row_count)} rows.`],
  };
}

const flat = (source) => Object.fromEntries(Object.entries(source && typeof source === 'object' && !Array.isArray(source) ? source : {}).filter(([, v]) => v === null || typeof v !== 'object'));

export default {
  name: 'reports',
  register(router, ctx) {
    // ---- catalogue ----
    router.get('/reports', asyncHandler(async (req, res) => {
      const { restricted } = await visibility(req.db, req.user);
      res.json({ categories: catalogue(req.user, { restricted }), defaults: await resolvedDefaults(req.db), consolidate_levels: CONSOLIDATE_LEVELS, formats: Object.keys(FORMATS) });
    }));

    // ---- library (before /reports/:code so "runs" is never read as a report code) ----
    // Who may open a stored run is decided in store.js (mayOpenRun): its creator, or operations and administrators,
    // and for a user limited to some clients only while every account in the file is inside their coverage.
    router.get('/reports/runs', asyncHandler(async (req, res) => res.json(await listRuns(req.db, flat(req.query), req.user))));
    router.get('/reports/runs/:id/download', asyncHandler(async (req, res) => {
      const run = await getRun(req.db, req.params.id, req.user);
      if (run.status !== 'done' || !run.file) throw notFound('Report file');
      sendFile(res, { id: run.id, file_name: run.file_name, content_type: run.content_type, buffer: run.file });
    }));
    router.delete('/reports/runs/:id', requireRole(...LIBRARY_ROLES), asyncHandler(async (req, res) => {
      await withTx((tx) => deleteRun(tx, req.params.id, req.user));
      res.status(204).end();
    }));

    // ---- run ----
    // POST takes the parameters in the body; GET takes them in the query string so that a browser download
    // (which can only GET with the app's download helper) uses the same endpoint. Only the parameters the report
    // declares, the coverage, consolidate_by and format are read from either; everything else is ignored.
    const run = asyncHandler(async (req, res) => {
      const raw = { ...flat(req.query), ...flat(req.body) };
      const format = Array.isArray(req.query.format) || Array.isArray(req.body?.format) ? 'unknown' : raw.format;
      if (format === undefined || format === null || format === '' || format === 'json') return res.json(forScreen(await runReport(req.db, req.params.code, raw, req.user)));
      sendFile(res, await generateRun(req.db, req.params.code, raw, format, req.user));
    });
    router.post('/reports/:code/run', requireRole(...RUN_ROLES), run);
    router.get('/reports/:code/run', run);
    router.get('/reports/:code', asyncHandler(async (req, res) => {
      const { restricted } = await visibility(req.db, req.user);
      const def = catalogue(req.user, { restricted }).flatMap((c) => c.reports).find((r) => r.code === req.params.code);
      if (!def) throw notFound('Report');
      res.json({ ...def, defaults: await resolvedDefaults(req.db) });
    }));

    // ---- packs ----
    // A pack is a named list of report codes with fixed parameters: configuration, not client data. Anyone may
    // read it; it is changed by its maker or an administrator, and run under the coverage and roles of whoever runs it.
    router.get('/report-packs', asyncHandler(async (req, res) => {
      const rows = await listPacks(req.db);
      res.json({ rows, total: rows.length });
    }));
    router.get('/report-packs/:id', asyncHandler(async (req, res) => res.json(await getPack(req.db, req.params.id))));
    router.post('/report-packs', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const body = validate(packSchema, req.body);
      res.status(201).json(await withTx((tx) => savePack(tx, null, body, req.user)));
    }));
    const ownPack = async (db, id, user) => {
      const pack = await getPack(db, id);
      if (!isAdmin(user) && (pack.created_by === null || Number(pack.created_by) !== Number(user.id))) throw forbidden(NOT_OWNER);
      return pack;
    };
    router.put('/report-packs/:id', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const body = validate(packSchema, req.body);
      const pack = await ownPack(req.db, req.params.id, req.user);
      res.json(await withTx((tx) => savePack(tx, pack.id, body, req.user)));
    }));
    router.delete('/report-packs/:id', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const pack = await ownPack(req.db, req.params.id, req.user);
      await withTx(async (tx) => {
        await tx.query('delete from report_pack where id = $1', [pack.id]);
        await audit(tx, req.user, 'report_pack', pack.id, 'delete', { name: pack.name, reports: pack.items.map((i) => i.report_code) }, null);
      });
      res.status(204).end();
    }));
    // Produces one PDF per coverage, or one per account: not for every role.
    router.post('/report-packs/:id/run', requireRole(...PACK_ROLES), asyncHandler(async (req, res) => {
      const body = { ...flat(req.query), ...flat(req.body) };
      const output = body.output || 'merged';
      const runs = await generatePackRuns(req.db, req.params.id, { scope_kind: body.scope_kind || 'firm', scope_id: body.scope_id || null, output }, req.user);
      res.status(201).json({ output, runs, run_ids: runs.map((r) => r.id) });
    }));

    // ---- schedules ----
    // Operations staff (and administrators) only, for reading too: a schedule names a client and the user it runs
    // as. A user limited to some clients sees their own schedules only. Changing one is for its owner or an
    // administrator; it always runs as its owner (see runDueSchedules).
    const reads = requireRole(...SCHEDULE_ROLES);
    const loadSchedule = async (db, id, user) => {
      const row = /^\d{1,15}$/.test(String(id)) ? await one(db, `${SCHEDULE_SELECT} where s.id = $1`, [Number(id)]) : null;
      if (!row) throw notFound('Report schedule');
      if (user && !ownsSchedule(row, user) && (await visibility(db, user)).restricted) throw notFound('Report schedule');
      return decorate(db, row);
    };
    const ownSchedule = async (db, id, user) => {
      const row = await loadSchedule(db, id, user);
      if (!ownsSchedule(row, user)) throw forbidden(NOT_OWNER);
      return row;
    };
    router.get('/report-schedules', reads, asyncHandler(async (req, res) => {
      const { restricted } = await visibility(req.db, req.user);
      const rows = [];
      for (const row of await many(req.db, `${SCHEDULE_SELECT} where ($1::bigint is null or coalesce(s.run_as, s.created_by) = $1) order by lower(s.name), s.id`, [restricted && !isAdmin(req.user) ? req.user.id : null])) {
        rows.push(await decorate(req.db, row));
      }
      res.json({ rows, total: rows.length });
    }));
    // Declared before /:id so "run-due" is not read as an id. It runs whatever is due, each schedule as its own
    // owner; the caller chooses nothing. Firm-wide work, so not for a user limited to some clients.
    router.post('/report-schedules/run-due', requireRole(...SCHEDULE_ROLES), requireUnrestricted, asyncHandler(async (req, res) => {
      res.json(await runDueSchedules(req.db, new Date(), req.user));
    }));
    router.get('/report-schedules/:id', reads, asyncHandler(async (req, res) => res.json(await loadSchedule(req.db, req.params.id, req.user))));
    // What the schedule has produced, newest first: one row per file or failed attempt, without the file bytes.
    router.get('/report-schedules/:id/runs', reads, asyncHandler(async (req, res) => {
      const schedule = await loadSchedule(req.db, req.params.id, req.user);
      const rows = await many(req.db, `
        select r.id, r.code, r.title, r.status, r.format, r.file_name, r.file_size, r.row_count, r.coverage_label, r.error, r.started_at, r.finished_at, r.duration_ms
        from report_run r where r.report_schedule_id = $1 order by r.started_at desc, r.id desc limit 200`, [schedule.id]);
      res.json({
        schedule_id: schedule.id, attempts: schedule.attempts, last_status: schedule.last_status, next_run_at: schedule.next_run_at, rows,
        totals: { done: rows.filter((r) => r.status === 'done').length, failed: rows.filter((r) => r.status === 'failed').length },
      });
    }));
    router.post('/report-schedules', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const row = await checkSchedule(req.db, req.body, req.user);
      const id = await withTx(async (tx) => {
        const { n } = await one(tx, 'select count(*)::int as n from report_schedule where run_as = $1', [req.user.id]);
        if (n >= MAX_SCHEDULES_PER_USER) throw badRequest(`You already have ${MAX_SCHEDULES_PER_USER} schedules. Delete one you no longer need first.`);
        const keys = SCHEDULE_COLUMNS;
        const created = await one(tx, `
          insert into report_schedule (${keys.join(', ')}, run_as, next_run_at, created_by, updated_by)
          values (${keys.map((_, i) => `$${i + 1}`).join(', ')}, $${keys.length + 1}, $${keys.length + 2}, $${keys.length + 1}, $${keys.length + 1}) returning *`,
        [...keys.map((k) => row[k]), req.user.id, row.active ? nextRunAt(row) : null]);
        await audit(tx, req.user, 'report_schedule', created.id, 'create', null, scheduleSummary(created));
        return created.id;
      });
      res.status(201).json(await loadSchedule(req.db, id, req.user));
    }));
    router.put('/report-schedules/:id', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const existing = await ownSchedule(req.db, req.params.id, req.user);
      const row = await checkSchedule(req.db, req.body, req.user);
      const keys = SCHEDULE_COLUMNS;
      await withTx(async (tx) => {
        const updated = await one(tx, `
          update report_schedule set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, run_as = coalesce(run_as, $${keys.length + 2}), next_run_at = $${keys.length + 3},
            updated_at = now(), updated_by = $${keys.length + 2} where id = $1 returning *`,
        [existing.id, ...keys.map((k) => row[k]), req.user.id, row.active ? nextRunAt(row) : null]);
        if (!updated) throw notFound('Report schedule');
        await audit(tx, req.user, 'report_schedule', existing.id, 'update', scheduleSummary(existing), scheduleSummary(updated));
      });
      res.json(await loadSchedule(req.db, existing.id, req.user));
    }));
    // Pause or resume without resending the whole schedule.
    for (const action of ['pause', 'resume']) {
      router.post(`/report-schedules/:id/${action}`, requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
        const existing = await ownSchedule(req.db, req.params.id, req.user);
        const active = action === 'resume';
        await withTx(async (tx) => {
          await tx.query('update report_schedule set active = $2, next_run_at = $3, updated_at = now(), updated_by = $4 where id = $1',
            [existing.id, active, active ? nextRunAt(existing) : null, req.user.id]);
          await audit(tx, req.user, 'report_schedule', existing.id, action, { active: existing.active }, { active });
        });
        res.json(await loadSchedule(req.db, existing.id, req.user));
      }));
    }
    router.delete('/report-schedules/:id', requireRole(...SCHEDULE_ROLES), asyncHandler(async (req, res) => {
      const existing = await ownSchedule(req.db, req.params.id, req.user);
      await withTx(async (tx) => {
        await tx.query('delete from report_schedule where id = $1', [existing.id]);
        await audit(tx, req.user, 'report_schedule', existing.id, 'delete', scheduleSummary(existing), null);
      });
      res.status(204).end();
    }));

    if (!process.env.VITEST && !process.env.WC_DISABLE_SCHEDULER) startScheduler(ctx?.db?.pool ?? { query: (...a) => ctx.db.query(...a) });
  },
};
