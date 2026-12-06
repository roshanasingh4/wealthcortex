// The report library (report_run), report packs and the code that turns a run into a stored file.

import { many, one } from '../../db.js';
import { badRequest, forbidden, HttpError, notFound } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { SCOPE_KINDS, visibility } from '../../lib/coverage.js';
import { getReport } from '../../lib/reports.js';
import { exportContext, exportReport, fileName, FORMATS } from './export/index.js';
import { slug } from './format.js';
import { canRun, CONSOLIDATE_LEVELS, resolveCoverage, resolveParams, runReport, STANDARD_KEYS } from './runner.js';

export const MAX_PACK_ITEMS = 50;
/** "One file per account" stops here: a pack run for more accounts than this has to be narrowed. */
export const MAX_PACK_TARGETS = 500;

const isFormat = (format) => typeof format === 'string' && Object.prototype.hasOwnProperty.call(FORMATS, format);

/** What a failed run may say about itself: our own messages, never the text of a database or library error. */
export const publicError = (err) => (err instanceof HttpError ? String(err.message).slice(0, 500) : 'The report could not be produced');

const RUN_COLUMNS = `r.id, r.code, r.title, r.params, r.scope_kind, r.scope_id, r.coverage_label, r.requested_by, r.report_pack_id, r.report_schedule_id,
  r.status, r.format, r.file_name, r.content_type, r.file_size, r.row_count, r.error, r.started_at, r.finished_at, r.duration_ms, r.created_at`;

/**
 * Operations staff and administrators see every stored run; everyone else sees their own. On top of that, a
 * user whose access is limited to some clients only ever sees a run whose every account is inside their
 * coverage today (see mayOpenRun), whoever produced it.
 */
export const seesAllRuns = (user) => !!user?.roles?.some((r) => r === 'admin' || r === 'operations');

/** May this user open this stored run (a report_run row with requested_by and account_ids)? */
export async function mayOpenRun(db, user, run) {
  if (!user?.id) return false;
  if (!seesAllRuns(user) && Number(run.requested_by) !== Number(user.id)) return false;
  const vis = await visibility(db, user);
  if (!vis.restricted) return true;
  // No recorded accounts means firm-wide (or produced before accounts were recorded): not for a restricted user.
  return Array.isArray(run.account_ids) && run.account_ids.every((id) => vis.accountSet.has(Number(id)));
}

async function insertRun(db, row) {
  const keys = Object.keys(row);
  return one(db, `insert into report_run (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, keys.map((k) => row[k]));
}

/** The request values a definition declares (plus consolidate_by), as scalars: what is worth keeping of a request. */
function declaredParams(def, raw) {
  const names = new Set([...(def?.params || []).map((p) => p.name), 'consolidate_by']);
  return Object.fromEntries(Object.entries(raw && typeof raw === 'object' ? raw : {})
    .filter(([k, v]) => names.has(k) && !STANDARD_KEYS.filter((s) => s !== 'consolidate_by').includes(k) && v !== '' && v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 500) : v]));
}

/**
 * Run a report, render it and store the file in the library.
 * @param extra { scheduleId, packId, recordFailure } - with recordFailure a failing run is stored with status 'failed' before the error is rethrown
 * @returns { id, file_name, content_type, buffer, result }
 */
export async function generateRun(db, code, rawParams, format, user, extra = {}) {
  if (!isFormat(format)) throw badRequest('format must be csv, xlsx or pdf', [{ path: 'format', message: 'Unknown format' }]);
  const started = new Date();
  const scopeKind = SCOPE_KINDS.includes(rawParams?.scope_kind) ? rawParams.scope_kind : null;
  const base = {
    code, format, requested_by: user?.id ?? null, created_by: user?.id ?? null, report_schedule_id: extra.scheduleId ?? null, report_pack_id: extra.packId ?? null,
    scope_kind: scopeKind, scope_id: scopeKind && Number.isSafeInteger(Number(rawParams.scope_id)) && Number(rawParams.scope_id) > 0 ? Number(rawParams.scope_id) : null, started_at: started,
  };
  try {
    const result = await runReport(db, code, rawParams, user);
    const buffer = await exportReport(result, format, await exportContext(db));
    const name = fileName(result, format);
    const finished = new Date();
    const { id } = await insertRun(db, {
      ...base, title: result.title, params: JSON.stringify({ ...result.params, ...(result.consolidate_by ? { consolidate_by: result.consolidate_by } : {}) }),
      scope_kind: result.coverage?.scope_kind ?? null, scope_id: result.coverage?.scope_id ?? null, coverage_label: result.coverage_label,
      account_ids: result.accountIds ?? null, status: 'done', file: buffer, file_name: name, content_type: FORMATS[format].contentType, file_size: buffer.length, row_count: result.row_count,
      finished_at: finished, duration_ms: finished - started,
    });
    return { id, file_name: name, content_type: FORMATS[format].contentType, buffer, result };
  } catch (err) {
    if (extra.recordFailure) {
      const finished = new Date();
      await insertRun(db, {
        ...base, code: getReport(code)?.code ?? String(code).slice(0, 100), title: getReport(code)?.name ?? String(code).slice(0, 100),
        params: JSON.stringify(declaredParams(getReport(code), rawParams)), account_ids: [], status: 'failed', error: publicError(err),
        finished_at: finished, duration_ms: finished - started,
      });
    }
    throw err;
  }
}

/**
 * The library: stored runs without their file bytes.
 * @param filters { code, requested_by, from, to (created dates), status, page, pageSize }
 * @returns { rows, total, page, pageSize }
 */
export async function listRuns(db, filters = {}, user = null) {
  const where = [];
  const params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  const text = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
  if (!seesAllRuns(user)) add('r.requested_by = ?', user?.id ?? 0);
  const vis = await visibility(db, user);
  if (vis.restricted) add('(r.account_ids is not null and r.account_ids <@ ?::bigint[])', vis.accountIds);
  if (text(filters.code)) add('r.code = ?', text(filters.code));
  if (text(filters.requested_by)) add('r.requested_by = ?', Number.isSafeInteger(Number(filters.requested_by)) ? Number(filters.requested_by) : 0);
  if (text(filters.status)) add('r.status = ?', text(filters.status));
  if (text(filters.from)) add('r.created_at >= ?::date', text(filters.from));
  if (text(filters.to)) add("r.created_at < ?::date + interval '1 day'", text(filters.to));
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  const { total } = await one(db, `select count(*)::int as total from report_run r ${clause}`, params);
  const rows = await many(db, `
    select ${RUN_COLUMNS}, u.name as requested_by_name, p.name as pack_name, s.name as schedule_name
    from report_run r left join app_user u on u.id = r.requested_by left join report_pack p on p.id = r.report_pack_id
      left join report_schedule s on s.id = r.report_schedule_id
    ${clause} order by r.created_at desc, r.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

/** One stored run with its file, checked against who may see it. Throws 404. */
export async function getRun(db, id, user) {
  const run = Number.isSafeInteger(Number(id)) ? await one(db, 'select * from report_run where id = $1', [Number(id)]) : null;
  // Not theirs, or about a client outside their coverage: the same answer as "does not exist".
  if (!run || !(await mayOpenRun(db, user, run))) throw notFound('Report run');
  return run;
}

/** Delete a stored run the user may open. Call inside withTx: the audit row is written with it. */
export async function deleteRun(db, id, user) {
  const run = await getRun(db, id, user);
  await db.query('delete from report_run where id = $1', [run.id]);
  await audit(db, user, 'report_run', run.id, 'delete', { code: run.code, title: run.title, file_name: run.file_name, requested_by: run.requested_by, format: run.format }, null);
}

// ---- packs ----

/** Check a pack's items: every code must be a report the user may run and the fixed params must be valid for it. */
export async function validatePackItems(db, items, user) {
  const details = [];
  const clean = [];
  if ((items || []).length > MAX_PACK_ITEMS) throw badRequest('The pack is not valid', [{ path: 'items', message: `At most ${MAX_PACK_ITEMS} reports` }]);
  for (const [i, item] of (items || []).entries()) {
    const def = typeof item?.report_code === 'string' ? getReport(item.report_code) : null;
    if (!def) {
      details.push({ path: `items.${i}.report_code`, message: `Unknown report "${String(item?.report_code ?? '').slice(0, 60)}"` });
      continue;
    }
    if (!canRun(def, user)) details.push({ path: `items.${i}.report_code`, message: `Your role does not allow running "${def.name}"` });
    // Only what the report declares is kept, and as the typed value: nothing else of the request is stored.
    const params = declaredParams(def, item.params);
    if (params.consolidate_by !== undefined && !CONSOLIDATE_LEVELS.includes(params.consolidate_by)) details.push({ path: `items.${i}.params.consolidate_by`, message: `${def.name}: Unknown level` });
    try {
      const resolved = await resolveParams(db, def, params);
      for (const k of Object.keys(params)) if (k !== 'consolidate_by') params[k] = resolved[k];
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      for (const d of err.details || [{ path: '', message: err.message }]) details.push({ path: `items.${i}.params.${d.path}`, message: `${def.name}: ${d.message}` });
    }
    clean.push({ report_code: def.code, params });
  }
  if (!clean.length && !details.length) details.push({ path: 'items', message: 'Add at least one report' });
  if (details.length) throw badRequest('The pack is not valid', details);
  return clean;
}

export async function getPack(db, id) {
  const pack = Number.isSafeInteger(Number(id)) ? await one(db, 'select * from report_pack where id = $1', [Number(id)]) : null;
  if (!pack) throw notFound('Report pack');
  const items = await many(db, 'select id, position, report_code, params from report_pack_item where report_pack_id = $1 order by position, id', [pack.id]);
  return { ...pack, items: items.map((i) => ({ ...i, report_name: getReport(i.report_code)?.name ?? i.report_code, available: !!getReport(i.report_code) })) };
}

export async function listPacks(db) {
  const packs = await many(db, 'select * from report_pack order by lower(name)');
  const items = await many(db, 'select id, report_pack_id, position, report_code, params from report_pack_item order by position, id');
  return packs.map((p) => ({
    ...p, items: items.filter((i) => i.report_pack_id === p.id).map((i) => ({ ...i, report_name: getReport(i.report_code)?.name ?? i.report_code, available: !!getReport(i.report_code) })),
  }));
}

/** Create or replace a pack and its ordered items. Call inside withTx. */
export async function savePack(db, id, { name, description = null, active = true, items }, user) {
  const clean = await validatePackItems(db, items, user);
  const pack = id
    ? await one(db, 'update report_pack set name = $2, description = $3, active = $4, updated_at = now(), updated_by = $5 where id = $1 returning id', [id, name, description, active, user?.id ?? null])
    : await one(db, 'insert into report_pack (name, description, active, created_by, updated_by) values ($1, $2, $3, $4, $4) returning id', [name, description, active, user?.id ?? null]);
  if (!pack) throw notFound('Report pack');
  await audit(db, user, 'report_pack', pack.id, id ? 'update' : 'create', null, { name, active, reports: clean.map((c) => c.report_code) });
  await db.query('delete from report_pack_item where report_pack_id = $1', [pack.id]);
  for (const [i, item] of clean.entries()) {
    await db.query('insert into report_pack_item (report_pack_id, position, report_code, params, created_by) values ($1, $2, $3, $4, $5)',
      [pack.id, i + 1, item.report_code, JSON.stringify(item.params), user?.id ?? null]);
  }
  return getPack(db, pack.id);
}

/**
 * Run a pack for a coverage and store the output in the library.
 *   output 'merged'      one PDF holding every report of the pack for the whole coverage
 *   output 'per_account' one merged PDF per account in the coverage, stored as separate runs
 * @param extra { scheduleId, recordFailure, accountIds }
 *   recordFailure (unattended runs): a file that cannot be produced is stored as a failed run with the reason; with
 *     per_account the other accounts are still produced and the failures come back in the list (status 'failed'),
 *     with merged the error is rethrown after it is recorded. Without it the first failure is thrown.
 *   accountIds (per_account only): produce the files of these accounts of the coverage only (a retry of the ones
 *     that failed).
 * @returns [{ id, file_name, coverage_label, account_id?, status?, error? }]
 */
export async function generatePackRuns(db, packId, { scope_kind: scopeKind = 'firm', scope_id: scopeId = null, output = 'merged' } = {}, user = null, extra = {}) {
  if (typeof output !== 'string' || !['merged', 'per_account'].includes(output)) throw badRequest('output must be merged or per_account', [{ path: 'output', message: 'Unknown output' }]);
  const pack = await getPack(db, packId);
  if (!pack.items.length) throw badRequest('This pack has no reports');
  const missing = pack.items.find((i) => !i.available);
  if (missing) throw badRequest(`The pack refers to a report that no longer exists: ${missing.report_code}`);
  const denied = pack.items.find((i) => !canRun(getReport(i.report_code), user));
  if (denied) throw forbidden(`Your role does not allow running "${denied.report_name}"`);
  const ctx = await exportContext(db);

  // Validates the coverage before any work; an account, owner or family outside a restricted user's clients is a 404.
  const chosen = await resolveCoverage(db, user, scopeKind, scopeId);
  const targets = [];
  if (output === 'merged') {
    targets.push({ scope_kind: chosen.scopeKind, scope_id: chosen.scopeId, label: chosen.label });
  } else {
    const ids = chosen.accountIds;
    if (!ids.length) throw badRequest('There are no accounts in this coverage');
    if (ids.length > MAX_PACK_TARGETS) throw badRequest(`This would produce ${ids.length} files. Choose a coverage of at most ${MAX_PACK_TARGETS} accounts.`, [{ path: 'scope_id', message: 'Too many accounts' }]);
    const only = Array.isArray(extra.accountIds) ? ids.filter((id) => extra.accountIds.includes(id)) : ids;
    for (const a of await many(db, 'select id, code, name from account where id = any($1) order by code', [only])) {
      targets.push({ scope_kind: 'account', scope_id: a.id, label: `${a.code} - ${a.name}`, account_id: a.id, code: a.code });
    }
  }

  const out = [];
  for (const target of targets) {
    const started = new Date();
    // One target at a time: its results and file are dropped before the next is worked on, so a pack over many
    // accounts holds one account's reports in memory, not all of them.
    const results = [];
    let buffer;
    try {
      for (const item of pack.items) results.push(await runReport(db, item.report_code, { ...item.params, scope_kind: target.scope_kind, scope_id: target.scope_id }, user));
      buffer = await exportReport(results, 'pdf', ctx);
    } catch (err) {
      if (!extra.recordFailure) throw err;
      const finished = new Date();
      const { id: failedId } = await insertRun(db, {
        code: `pack:${pack.id}`, title: pack.name, params: JSON.stringify({ output, reports: pack.items.map((i) => i.report_code) }),
        scope_kind: target.scope_kind, scope_id: target.scope_id, coverage_label: target.label, requested_by: user?.id ?? null, created_by: user?.id ?? null,
        report_pack_id: pack.id, report_schedule_id: extra.scheduleId ?? null, account_ids: target.account_id ? [target.account_id] : [], status: 'failed', format: 'pdf',
        error: publicError(err), started_at: started, finished_at: finished, duration_ms: finished - started,
      });
      if (output === 'merged') throw err;
      out.push({ id: failedId, file_name: null, coverage_label: target.label, account_id: target.account_id, status: 'failed', error: publicError(err), cause: err });
      continue;
    }
    const finished = new Date();
    const name = `${[slug(pack.name), slug(target.code ?? target.label), finished.toISOString().slice(0, 10)].filter(Boolean).join('_')}.pdf`;
    // Every account any of the reports was about; null as soon as one of them is firm-wide.
    const accountIds = results.some((r) => !Array.isArray(r.accountIds)) ? null : [...new Set(results.flatMap((r) => r.accountIds))];
    const { id: runId } = await insertRun(db, {
      code: `pack:${pack.id}`, title: pack.name, params: JSON.stringify({ output, reports: pack.items.map((i) => i.report_code) }),
      scope_kind: target.scope_kind, scope_id: target.scope_id, coverage_label: target.label, requested_by: user?.id ?? null, created_by: user?.id ?? null,
      report_pack_id: pack.id, report_schedule_id: extra.scheduleId ?? null, account_ids: accountIds, status: 'done', format: 'pdf', file: buffer, file_name: name,
      content_type: FORMATS.pdf.contentType, file_size: buffer.length, row_count: results.reduce((n, r) => n + r.row_count, 0),
      started_at: started, finished_at: finished, duration_ms: finished - started,
    });
    out.push({ id: runId, file_name: name, coverage_label: target.label, ...(target.account_id ? { account_id: target.account_id } : {}) });
  }
  return out;
}
