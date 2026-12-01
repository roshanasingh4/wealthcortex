// The report library (report_run), report packs and the code that turns a run into a stored file.

import { many, one } from '../../db.js';
import { badRequest, forbidden, notFound } from '../../http.js';
import { resolveAccounts, scopeLabel } from '../../lib/coverage.js';
import { getReport } from '../../lib/reports.js';
import { exportContext, exportReport, fileName, FORMATS } from './export/index.js';
import { slug } from './format.js';
import { canRun, resolveParams, runReport, STANDARD_KEYS } from './runner.js';

const RUN_COLUMNS = `r.id, r.code, r.title, r.params, r.scope_kind, r.scope_id, r.coverage_label, r.requested_by, r.report_pack_id, r.report_schedule_id,
  r.status, r.format, r.file_name, r.content_type, r.file_size, r.row_count, r.error, r.started_at, r.finished_at, r.duration_ms, r.created_at`;

/** Operations staff and administrators see every stored run; everyone else sees their own. */
export const seesAllRuns = (user) => !!user?.roles?.some((r) => r === 'admin' || r === 'operations');

async function insertRun(db, row) {
  const keys = Object.keys(row);
  return one(db, `insert into report_run (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, keys.map((k) => row[k]));
}

const withoutStandard = (raw) => Object.fromEntries(Object.entries(raw || {}).filter(([k]) => !STANDARD_KEYS.includes(k) || k === 'consolidate_by'));

/**
 * Run a report, render it and store the file in the library.
 * @param extra { scheduleId, packId, recordFailure } - with recordFailure a failing run is stored with status 'failed' before the error is rethrown
 * @returns { id, file_name, content_type, buffer, result }
 */
export async function generateRun(db, code, rawParams, format, user, extra = {}) {
  if (!FORMATS[format]) throw badRequest('format must be csv, xlsx or pdf', [{ path: 'format', message: 'Unknown format' }]);
  const started = new Date();
  const base = {
    code, format, requested_by: user?.id ?? null, created_by: user?.id ?? null, report_schedule_id: extra.scheduleId ?? null, report_pack_id: extra.packId ?? null,
    scope_kind: rawParams?.scope_kind ?? null, scope_id: rawParams?.scope_id ?? null, started_at: started,
  };
  try {
    const result = await runReport(db, code, rawParams, user);
    const buffer = await exportReport(result, format, await exportContext(db));
    const name = fileName(result, format);
    const finished = new Date();
    const { id } = await insertRun(db, {
      ...base, title: result.title, params: JSON.stringify({ ...result.params, ...(result.consolidate_by ? { consolidate_by: result.consolidate_by } : {}) }),
      scope_kind: result.coverage?.scope_kind ?? null, scope_id: result.coverage?.scope_id ?? null, coverage_label: result.coverage_label,
      status: 'done', file: buffer, file_name: name, content_type: FORMATS[format].contentType, file_size: buffer.length, row_count: result.row_count,
      finished_at: finished, duration_ms: finished - started,
    });
    return { id, file_name: name, content_type: FORMATS[format].contentType, buffer, result };
  } catch (err) {
    if (extra.recordFailure) {
      const finished = new Date();
      await insertRun(db, {
        ...base, title: getReport(code)?.name ?? code, params: JSON.stringify(withoutStandard(rawParams)), status: 'failed', error: err.message,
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
  if (!seesAllRuns(user)) add('r.requested_by = ?', user?.id ?? 0);
  if (filters.code) add('r.code = ?', filters.code);
  if (filters.requested_by) add('r.requested_by = ?', Number(filters.requested_by));
  if (filters.status) add('r.status = ?', filters.status);
  if (filters.from) add('r.created_at >= ?::date', filters.from);
  if (filters.to) add("r.created_at < ?::date + interval '1 day'", filters.to);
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
  if (!run || (!seesAllRuns(user) && run.requested_by !== user?.id)) throw notFound('Report run');
  return run;
}

export async function deleteRun(db, id, user) {
  const run = await getRun(db, id, user);
  await db.query('delete from report_run where id = $1', [run.id]);
}

// ---- packs ----

/** Check a pack's items: every code must be a report the user may run and the fixed params must be valid for it. */
export async function validatePackItems(db, items, user) {
  const details = [];
  const clean = [];
  for (const [i, item] of (items || []).entries()) {
    const def = getReport(item?.report_code);
    if (!def) {
      details.push({ path: `items.${i}.report_code`, message: `Unknown report "${item?.report_code ?? ''}"` });
      continue;
    }
    if (!canRun(def, user)) details.push({ path: `items.${i}.report_code`, message: `Your role does not allow running "${def.name}"` });
    const params = withoutStandard(Object.fromEntries(Object.entries(item.params || {}).filter(([, v]) => v !== '' && v !== null && v !== undefined)));
    try {
      await resolveParams(db, def, params);
    } catch (err) {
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
 * @returns [{ id, file_name, account_id? }]
 */
export async function generatePackRuns(db, packId, { scope_kind: scopeKind = 'firm', scope_id: scopeId = null, output = 'merged' } = {}, user = null, extra = {}) {
  if (!['merged', 'per_account'].includes(output)) throw badRequest('output must be merged or per_account', [{ path: 'output', message: 'Unknown output' }]);
  const pack = await getPack(db, packId);
  if (!pack.items.length) throw badRequest('This pack has no reports');
  const missing = pack.items.find((i) => !i.available);
  if (missing) throw badRequest(`The pack refers to a report that no longer exists: ${missing.report_code}`);
  const denied = pack.items.find((i) => !canRun(getReport(i.report_code), user));
  if (denied) throw forbidden(`Your role does not allow running "${denied.report_name}"`);
  const id = scopeKind === 'firm' || !scopeId ? null : Number(scopeId);
  const ctx = await exportContext(db);

  const targets = [];
  if (output === 'merged') {
    await resolveAccounts(db, user, scopeKind, id); // validates the coverage before any work
    targets.push({ scope_kind: scopeKind, scope_id: id, label: await scopeLabel(db, scopeKind, id) });
  } else {
    const ids = await resolveAccounts(db, user, scopeKind, id);
    if (!ids.length) throw badRequest('There are no accounts in this coverage');
    for (const a of await many(db, 'select id, code, name from account where id = any($1) order by code', [ids])) {
      targets.push({ scope_kind: 'account', scope_id: a.id, label: `${a.code} - ${a.name}`, account_id: a.id, code: a.code });
    }
  }

  const out = [];
  for (const target of targets) {
    const started = new Date();
    const results = [];
    for (const item of pack.items) results.push(await runReport(db, item.report_code, { ...item.params, scope_kind: target.scope_kind, scope_id: target.scope_id }, user));
    const buffer = await exportReport(results, 'pdf', ctx);
    const finished = new Date();
    const name = `${[slug(pack.name), slug(target.code ?? target.label), finished.toISOString().slice(0, 10)].filter(Boolean).join('_')}.pdf`;
    const { id: runId } = await insertRun(db, {
      code: `pack:${pack.id}`, title: pack.name, params: JSON.stringify({ output, reports: pack.items.map((i) => i.report_code) }),
      scope_kind: target.scope_kind, scope_id: target.scope_id, coverage_label: target.label, requested_by: user?.id ?? null, created_by: user?.id ?? null,
      report_pack_id: pack.id, report_schedule_id: extra.scheduleId ?? null, status: 'done', format: 'pdf', file: buffer, file_name: name,
      content_type: FORMATS.pdf.contentType, file_size: buffer.length, row_count: results.reduce((n, r) => n + r.row_count, 0),
      started_at: started, finished_at: finished, duration_ms: finished - started,
    });
    out.push({ id: runId, file_name: name, coverage_label: target.label, ...(target.account_id ? { account_id: target.account_id } : {}) });
  }
  return out;
}
