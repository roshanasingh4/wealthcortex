// Parallel runs: the run record, its files and mapping profiles, running the comparison, results,
// drill-down, export and sign-off. The book itself lives only in the run's workspace schema (workspace.js).

import { stringify } from 'csv-stringify/sync';
import ExcelJS from 'exceljs';
import { insert, many, one, update, withTx } from '../../db.js';
import { badRequest, conflict, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { mayDecideOn } from '../../lib/params.js';
import { safeCell, safeRows } from '../../lib/safeCell.js';
import { openLots, realizedGains } from '../accounting/books.js';
import { computeReturns } from '../performance/service.js';
import { accountValue, valueSeries } from '../valuation/service.js';
import { CAUSES, compareBook, METRICS, summarise, tolerancesOf } from './compare.js';
import { DATASETS, DATASET_CODES, KNOWN_CODES } from './datasets.js';
import { loadBook } from './load.js';
import { parseDataset, readMatrix, suggestMapping, findHeaderRow } from './tabular.js';
import { createWorkspace, dropWorkspace, schemaName, withWorkspace, workspaceExists } from './workspace.js';

const LOT_METHODS = ['fifo', 'lifo', 'average', 'highest_cost'];
const RUN_COLS = 'id, name, source_system, opening_date, lot_method, status, tolerances, settings, summary, data_version, compared_version, compared_at, compared_by, notes, created_at, created_by, updated_at';
const FILE_COLS = 'id, run_id, dataset, file_name, sheet, header_row, headers, mapping, options, row_count, skipped, errors, created_at';
const idOf = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw notFound('Parallel run'); return n; };
const text = (v, max) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);

function cleanSettings(input = {}) {
  const out = {};
  const date = (k) => { if (input[k] !== undefined && input[k] !== null && input[k] !== '') { if (!isDate(input[k])) throw badRequest('A date in the settings is not valid', [{ path: `settings.${k}`, message: 'Use YYYY-MM-DD' }]); out[k] = input[k]; } };
  const num = (k) => { if (input[k] !== undefined && input[k] !== null && input[k] !== '') { if (!/^\d+(\.\d+)?$/.test(String(input[k]))) throw badRequest('A number in the settings is not valid', [{ path: `settings.${k}`, message: 'Must be a positive number' }]); out[k] = String(input[k]); } };
  ['as_of', 'realised_from', 'realised_to'].forEach(date);
  ['fee_rate_pct', 'fee_tax_pct'].forEach(num);
  if (input.default_account) out.default_account = text(input.default_account, 60);
  if (input.returns_from_is_close !== undefined) out.returns_from_is_close = input.returns_from_is_close === true;
  if (input.realised_by_security !== undefined) out.realised_by_security = input.realised_by_security !== false;
  if (input.type_map && typeof input.type_map === 'object' && !Array.isArray(input.type_map)) {
    out.type_map = {};
    for (const [k, v] of Object.entries(input.type_map).slice(0, 200)) {
      const code = String(v ?? '').toUpperCase();
      if (!KNOWN_CODES.has(code)) throw badRequest(`"${String(v).slice(0, 40)}" is not a transaction type`, [{ path: 'settings.type_map', message: 'Unknown type' }]);
      out.type_map[String(k).trim().toLowerCase().slice(0, 60)] = code;
    }
  }
  return out;
}

function cleanTolerances(input = {}) {
  const out = {};
  for (const [metric, t] of Object.entries(input ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(METRICS, metric) || !t || typeof t !== 'object') continue;
    out[metric] = {};
    for (const k of ['abs', 'rel']) {
      if (t[k] === undefined || t[k] === null || t[k] === '') continue;
      if (!/^\d{1,12}(\.\d{1,10})?$/.test(String(t[k]))) throw badRequest('A tolerance is not valid', [{ path: `tolerances.${metric}.${k}`, message: 'Must be zero or a positive number' }]);
      out[metric][k] = String(t[k]);
    }
  }
  return out;
}

export const listRuns = (db) => many(db, `
  select ${RUN_COLS.split(', ').map((c) => `r.${c}`).join(', ')}, u.name as compared_by_name, so.signed_by_name, so.signed_at
  from parallel_run r
  left join app_user u on u.id = r.compared_by
  left join lateral (select s.signed_by_name, s.signed_at from parallel_run_signoff s where s.run_id = r.id and not s.superseded order by s.id desc limit 1) so on true
  order by r.id desc`);

export async function getRun(db, id) {
  const run = await one(db, `select ${RUN_COLS}, issues from parallel_run where id = $1`, [idOf(id)]);
  if (!run) throw notFound('Parallel run');
  run.files = await many(db, `select ${FILE_COLS} from parallel_run_file where run_id = $1 order by id`, [run.id]);
  run.signoffs = await many(db, 'select id, data_version, signed_by, signed_by_name, signed_at, comment, summary, superseded from parallel_run_signoff where run_id = $1 order by id desc', [run.id]);
  run.effective_tolerances = Object.fromEntries(Object.entries(tolerancesOf(run)).map(([m, t]) => [m, { abs: t.abs.toString(), rel: t.rel.toString(), label: METRICS[m].label }]));
  run.stale = run.compared_version !== null && run.compared_version !== run.data_version;
  return run;
}

export async function createRun(db, input, user) {
  const name = text(input.name, 120);
  if (!name) throw badRequest('Give the run a name', [{ path: 'name', message: 'Required' }]);
  if (input.lot_method && !LOT_METHODS.includes(input.lot_method)) throw badRequest('Unknown lot method', [{ path: 'lot_method', message: 'Choose one of the listed methods' }]);
  if (input.opening_date && !isDate(input.opening_date)) throw badRequest('The opening date is not valid', [{ path: 'opening_date', message: 'Use YYYY-MM-DD' }]);
  return withTx(async (tx) => {
    const run = await insert(tx, 'parallel_run', {
      name, source_system: text(input.source_system, 120), opening_date: input.opening_date || null, lot_method: input.lot_method || 'fifo',
      tolerances: JSON.stringify(cleanTolerances(input.tolerances)), settings: JSON.stringify(cleanSettings(input.settings)), notes: text(input.notes, 2000), created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await tx.query('update parallel_run set schema_name = $2 where id = $1', [run.id, schemaName(run.id)]);
    await audit(tx, user, 'parallel_run', run.id, 'create', null, { name });
    return getRun(tx, run.id);
  });
}

/** Change a run's name, notes, lot method, opening date, tolerances or settings. Anything that changes figures makes the last comparison stale. */
export async function updateRun(db, id, input, user) {
  const run = await getRun(db, id);
  const data = { updated_by: user?.id ?? null };
  let bump = false;
  if (input.name !== undefined) { data.name = text(input.name, 120); if (!data.name) throw badRequest('Give the run a name', [{ path: 'name', message: 'Required' }]); }
  if (input.source_system !== undefined) data.source_system = text(input.source_system, 120);
  if (input.notes !== undefined) data.notes = text(input.notes, 2000);
  if (input.lot_method !== undefined) { if (!LOT_METHODS.includes(input.lot_method)) throw badRequest('Unknown lot method', [{ path: 'lot_method', message: 'Choose one of the listed methods' }]); data.lot_method = input.lot_method; bump = bump || input.lot_method !== run.lot_method; }
  if (input.opening_date !== undefined) { if (input.opening_date && !isDate(input.opening_date)) throw badRequest('The opening date is not valid', [{ path: 'opening_date', message: 'Use YYYY-MM-DD' }]); data.opening_date = input.opening_date || null; bump = true; }
  if (input.tolerances !== undefined) { data.tolerances = JSON.stringify(cleanTolerances(input.tolerances)); bump = true; }
  if (input.settings !== undefined) { data.settings = JSON.stringify(cleanSettings(input.settings)); bump = true; }
  if (bump) data.data_version = run.data_version + 1;
  await update(db, 'parallel_run', run.id, data);
  return getRun(db, run.id);
}

export async function deleteRun(db, id, user) {
  const run = await getRun(db, id);
  if (run.signoffs.some((s) => !s.superseded)) throw rule('This run has been signed off and is kept as a record. It cannot be deleted.');
  await dropWorkspace(schemaName(run.id));
  await withTx(async (tx) => {
    await tx.query('delete from parallel_run where id = $1', [run.id]);
    await audit(tx, user, 'parallel_run', run.id, 'delete', { name: run.name }, null);
  });
}

// ---- mapping profiles ----

export const listProfiles = (db, dataset = null) => many(db, 'select id, name, dataset, mapping, options, updated_at from parallel_run_profile where ($1::text is null or dataset = $1) order by dataset, name', [dataset]);

function cleanMapping(dataset, mapping) {
  const def = DATASETS[dataset];
  const out = {};
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return out;
  for (const f of def.fields) if (typeof mapping[f.name] === 'string' && mapping[f.name].trim()) out[f.name] = mapping[f.name].trim().slice(0, 120);
  return out;
}
function cleanOptions(options) {
  const out = {};
  if (!options || typeof options !== 'object') return out;
  if (Number.isInteger(Number(options.header_row)) && Number(options.header_row) >= 1 && Number(options.header_row) <= 1000) out.header_row = Number(options.header_row);
  if (typeof options.sheet === 'string' && options.sheet.trim()) out.sheet = options.sheet.trim().slice(0, 60);
  return out;
}
const datasetOf = (code) => {
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(DATASETS, code)) throw badRequest('Choose what the file contains', [{ path: 'dataset', message: 'Unknown kind of file' }]);
  return DATASETS[code];
};

export async function saveProfile(db, input, user) {
  datasetOf(input.dataset);
  const name = text(input.name, 80);
  if (!name) throw badRequest('Give the mapping a name', [{ path: 'name', message: 'Required' }]);
  const row = await one(db, `
    insert into parallel_run_profile (name, dataset, mapping, options, created_by, updated_by) values ($1, $2, $3, $4, $5, $5)
    on conflict (dataset, name) do update set mapping = excluded.mapping, options = excluded.options, updated_by = excluded.updated_by, updated_at = now()
    returning id, name, dataset, mapping, options, updated_at`,
  [name, input.dataset, JSON.stringify(cleanMapping(input.dataset, input.mapping)), JSON.stringify(cleanOptions(input.options)), user?.id ?? null]);
  return row;
}

export async function deleteProfile(db, id) {
  const { rowCount } = await db.query('delete from parallel_run_profile where id = $1', [Number(id) || 0]);
  if (!rowCount) throw notFound('Mapping');
}

// ---- files ----

async function parseUpload(db, buffer, datasetCode, { mapping, options, profile_id: profileId } = {}) {
  const dataset = datasetOf(datasetCode);
  let map = cleanMapping(datasetCode, mapping);
  let opts = cleanOptions(options);
  if (profileId) {
    const p = await one(db, 'select mapping, options from parallel_run_profile where id = $1 and dataset = $2', [Number(profileId) || 0, datasetCode]);
    if (!p) throw notFound('Mapping');
    map = { ...p.mapping, ...map };
    opts = { ...p.options, ...opts };
  }
  const matrix = await readMatrix(buffer, { sheet: opts.sheet });
  const parsed = parseDataset(matrix.rows, dataset, Object.keys(map).length ? map : null, opts);
  return { dataset, parsed, matrix, options: opts };
}

/** Read a file without storing anything: headings, the suggested mapping, the first rows as they would be read, what would be skipped. */
export async function inspectFile(db, buffer, datasetCode, params = {}) {
  const dataset = datasetOf(datasetCode);
  const opts = cleanOptions(params.options);
  const matrix = await readMatrix(buffer, { sheet: opts.sheet });
  const at = opts.header_row ? opts.header_row - 1 : findHeaderRow(matrix.rows, dataset, null);
  if (at < 0) {
    // No heading row recognised: show the first lines so that the user can say which row holds the headings.
    return { dataset: datasetCode, fields: dataset.fields, sheets: matrix.sheets, sheet: matrix.sheet, header_row: null, headers: [], mapping: {}, preview: [], skipped: [], errors: [], unmapped_required: dataset.fields.filter((f) => f.required).map((f) => f.name),
      first_lines: matrix.rows.slice(0, 15).map((r, i) => ({ row_no: i + 1, cells: r.slice(0, 20) })), rows: 0 };
  }
  const { parsed } = await parseUpload(db, buffer, datasetCode, params);
  return {
    dataset: datasetCode, fields: dataset.fields, sheets: matrix.sheets, sheet: matrix.sheet, header_row: parsed.header_row, headers: parsed.headers, mapping: parsed.mapping,
    suggested: suggestMapping(parsed.headers, dataset), unmapped_required: parsed.unmapped_required, rows: parsed.records.length,
    preview: parsed.records.slice(0, 15).map(({ _raw, _bad, ...r }) => ({ ...r, bad: _bad })), skipped: parsed.skipped.slice(0, 50), skipped_count: parsed.skipped.length,
    errors: parsed.errors.slice(0, 50), error_count: parsed.errors.length,
  };
}

/** Store a file's records on the run. `replace` (default true) drops earlier files of the same kind. */
export async function addFile(db, runId, file, datasetCode, params = {}, user = null) {
  const run = await getRun(db, runId);
  const { parsed, matrix } = await parseUpload(db, file.buffer, datasetCode, params);
  if (parsed.unmapped_required.length) {
    const labels = parsed.unmapped_required.map((n) => DATASETS[datasetCode].fields.find((f) => f.name === n).label);
    throw badRequest(`Say which column holds: ${labels.join(', ')}`, parsed.unmapped_required.map((n) => ({ path: `mapping.${n}`, message: 'Choose a column' })));
  }
  if (!parsed.records.length) throw badRequest('No data rows were found under the heading row', [{ path: 'file', message: 'No rows' }]);
  return withTx(async (tx) => {
    if (params.replace !== false) await tx.query('delete from parallel_run_file where run_id = $1 and dataset = $2', [run.id, datasetCode]);
    const row = await one(tx, `
      insert into parallel_run_file (run_id, dataset, file_name, sheet, header_row, headers, mapping, options, row_count, skipped, errors, records, created_by, updated_by)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) returning ${FILE_COLS}`,
    [run.id, datasetCode, text(file.originalname, 200) ?? 'file', matrix.sheet, parsed.header_row, JSON.stringify(parsed.headers), JSON.stringify(parsed.mapping), JSON.stringify(cleanOptions(params.options)),
      parsed.records.length, JSON.stringify(parsed.skipped.slice(0, 500)), JSON.stringify(parsed.errors.slice(0, 500)), JSON.stringify(parsed.records), user?.id ?? null]);
    await tx.query('update parallel_run set data_version = data_version + 1, updated_at = now(), updated_by = $2 where id = $1', [run.id, user?.id ?? null]);
    await audit(tx, user, 'parallel_run', run.id, 'add_file', null, { dataset: datasetCode, rows: parsed.records.length });
    return row;
  });
}

export async function removeFile(db, runId, fileId, user) {
  const run = await getRun(db, runId);
  await withTx(async (tx) => {
    const { rowCount } = await tx.query('delete from parallel_run_file where id = $1 and run_id = $2', [Number(fileId) || 0, run.id]);
    if (!rowCount) throw notFound('File');
    await tx.query('update parallel_run set data_version = data_version + 1, updated_at = now(), updated_by = $2 where id = $1', [run.id, user?.id ?? null]);
  });
}

// ---- running ----

async function recordsOf(db, runId) {
  const files = {};
  for (const r of await many(db, 'select dataset, records from parallel_run_file where run_id = $1 order by id', [runId])) {
    files[r.dataset] = [...(files[r.dataset] ?? []), ...r.records];
  }
  return files;
}

/**
 * Build the workspace from scratch from the run's files, compute, compare and store the results.
 * Safe to repeat: every run starts from an empty workspace, so correcting a file and running again
 * gives the same answer as loading the corrected files into a new run.
 */
export async function runComparison(db, runId, user = null) {
  const run = await getRun(db, runId);
  const files = await recordsOf(db, run.id);
  if (!['positions', 'transactions', 'cash'].some((d) => files[d]?.length)) throw rule('Load the book first: opening positions or transactions.');
  if (!DATASET_CODES.some((d) => DATASETS[d].kind === 'reference' && files[d]?.length)) throw rule('Load at least one file of the other system\'s reported results to compare with.');
  const schema = schemaName(run.id);
  await createWorkspace(schema);
  const { book, results } = await withWorkspace(schema, async (ws) => {
    const loaded = await loadBook(ws, run, files);
    return { book: loaded, results: await compareBook(ws, run, files, loaded) };
  });
  const summary = { ...summarise(results), loaded: book.counts, first_date: book.first_date, last_date: book.last_date, lot_method: run.lot_method };
  await withTx(async (tx) => {
    await tx.query('delete from parallel_run_result where run_id = $1', [run.id]);
    for (let i = 0; i < results.length; i += 500) {
      await tx.query(`
        insert into parallel_run_result (run_id, metric, account, security, as_of, period_from, reference, computed, difference, status, cause, cause_detail, evidence, source, created_by)
        select $1, x.metric, x.account, x.security, x.as_of, x.period_from, x.reference, x.computed, x.difference, x.status, x.cause, x.cause_detail, x.evidence, x.source, $3
        from jsonb_to_recordset($2::jsonb) as x(metric text, account text, security text, as_of date, period_from date, reference numeric, computed numeric, difference numeric,
          status text, cause text, cause_detail text, evidence jsonb, source jsonb)`, [run.id, JSON.stringify(results.slice(i, i + 500)), user?.id ?? null]);
    }
    await tx.query(`
      update parallel_run set status = 'compared', summary = $2, issues = $3, compared_version = data_version, compared_at = now(), compared_by = $4, updated_at = now(), updated_by = $4 where id = $1`,
    [run.id, JSON.stringify(summary), JSON.stringify(book.issues.slice(0, 2000)), user?.id ?? null]);
    // A sign-off belongs to the data it was given for.
    await tx.query('update parallel_run_signoff set superseded = true where run_id = $1 and data_version <> (select data_version from parallel_run where id = $1)', [run.id]);
    await audit(tx, user, 'parallel_run', run.id, 'compare', null, { matched_pct: summary.matched_pct, breaks: summary.breaks, total: summary.total });
  });
  return getRun(db, run.id);
}

// ---- results ----

const RESULT_COLS = 'id, metric, account, security, as_of, period_from, reference, computed, difference, status, cause, cause_detail';
const STATUSES = ['match', 'break', 'not_in_reference', 'not_computed'];

export async function listResults(db, runId, q = {}) {
  const run = await getRun(db, runId);
  const where = ['run_id = $1'];
  const params = [run.id];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  const one1 = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
  const status = one1(q.status);
  if (status === 'breaks') where.push("status <> 'match'");
  else if (STATUSES.includes(status)) add('status = ?', status);
  if (typeof one1(q.metric) === 'string' && Object.prototype.hasOwnProperty.call(METRICS, one1(q.metric))) add('metric = ?', one1(q.metric));
  if (typeof one1(q.cause) === 'string' && Object.prototype.hasOwnProperty.call(CAUSES, one1(q.cause))) add('cause = ?', one1(q.cause));
  if (typeof one1(q.account) === 'string' && one1(q.account)) add('account = ?', one1(q.account).slice(0, 120));
  if (typeof one1(q.q) === 'string' && one1(q.q).trim()) {
    params.push(one1(q.q).trim().slice(0, 80).replace(/[\\%_]/g, '\\$&'));
    where.push(`(security ilike '%' || $${params.length} || '%' or account ilike '%' || $${params.length} || '%')`);
  }
  const page = Math.max(1, Number.parseInt(one1(q.page), 10) || 1);
  const pageSize = Math.min(500, Math.max(1, Number.parseInt(one1(q.pageSize), 10) || 100));
  const total = (await one(db, `select count(*)::int as n from parallel_run_result where ${where.join(' and ')}`, params)).n;
  const rows = await many(db, `
    select ${RESULT_COLS} from parallel_run_result where ${where.join(' and ')}
    order by (status = 'match'), account, as_of nulls last, security nulls first, metric, id limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows: rows.map((r) => ({ ...r, metric_label: METRICS[r.metric]?.label ?? r.metric, cause_label: r.cause ? (CAUSES[r.cause] ?? r.cause) : null })), total, page, pageSize };
}

/**
 * Both sides of one figure: the reference file rows it came from, and what stands behind the computed figure in
 * the workspace (lots and transactions for a holding, the bank book for cash, lot closures for realised gains,
 * daily values for a return, fee transactions for fees, the parts of net assets for a NAV).
 */
export async function drillDown(db, runId, resultId) {
  const run = await getRun(db, runId);
  const result = await one(db, `select ${RESULT_COLS}, evidence, source from parallel_run_result where id = $1 and run_id = $2`, [Number(resultId) || 0, run.id]);
  if (!result) throw notFound('Result');
  const out = { result: { ...result, metric_label: METRICS[result.metric]?.label, cause_label: result.cause ? CAUSES[result.cause] : null }, reference: { dataset: result.source?.dataset ?? null, rows: result.source?.rows ?? [] }, computed: {}, stale: run.stale };
  const schema = schemaName(run.id);
  if (!(await workspaceExists(schema))) return { ...out, computed: { unavailable: 'Run the comparison again to rebuild the workspace.' } };
  const accountId = result.source?.account_id;
  const securityId = result.source?.security_id ?? null;
  if (!accountId) return out;
  out.computed = await withWorkspace(schema, async (ws) => {
    const txnSql = `
      select t.id, t.trade_date, t.settle_date, tt.code as type_code, tt.name as type_name, s.name as security_name, t.quantity, t.price, t.gross_amount, t.brokerage, t.taxes, t.other_charges,
             t.accrued_interest, t.net_amount, t.narration, t.source_ref
      from txn t join txn_type tt on tt.id = t.txn_type_id left join security s on s.id = t.security_id
      where t.account_id = $1 and t.status = 'posted'`;
    const asOf = result.as_of;
    if (['quantity', 'cost', 'market_value', 'unrealised_gain', 'accrued_income'].includes(result.metric) && securityId) {
      const lots = await openLots(ws, [accountId], asOf, { securityId });
      const txns = await many(ws, `${txnSql} and t.security_id = $2 order by t.trade_date, t.id limit 1000`, [accountId, securityId]);
      const price = await many(ws, 'select date, close from price where security_id = $1 and date <= $2 order by date desc limit 5', [securityId, asOf]);
      return { kind: 'holding', lots: lots.rows, lot_totals: lots.totals, transactions: txns, prices: price };
    }
    if (result.metric === 'cash') {
      const txns = await many(ws, `${txnSql} and t.net_amount <> 0 and t.trade_date <= $2 order by t.trade_date desc, t.id desc limit 500`, [accountId, addDaysSafe(asOf, 10)]);
      return { kind: 'cash', transactions: txns.reverse() };
    }
    if (result.metric.startsWith('realised')) {
      const g = await realizedGains(ws, [accountId], result.period_from, result.source?.period_to ?? asOf, { securityId });
      return { kind: 'realised', closures: g.rows.slice(0, 1000), totals: g.totals };
    }
    if (['twr', 'xirr'].includes(result.metric)) {
      const from = addDaysSafe(result.period_from, run.settings?.returns_from_is_close ? 0 : -1);
      const to = result.source?.period_to ?? asOf;
      const r = await computeReturns(ws, [accountId], { from, to, method: result.metric === 'twr' ? 'twr_daily' : 'xirr' });
      const series = await valueSeries(ws, [accountId], from, to);
      const moving = series.filter((d, i) => i === 0 || i === series.length - 1 || Number(d.net_flow) !== 0 || Number(d.expenses) !== 0);
      return { kind: 'return', period: { from, to }, figures: r.rows[0], days: moving.slice(0, 400) };
    }
    if (result.metric === 'fees') {
      const txns = await many(ws, `${txnSql} and tt.expense_kind in ('management_fee', 'performance_fee', 'custody') and t.trade_date between $2 and $3 order by t.trade_date, t.id`, [accountId, result.period_from, result.source?.period_to ?? asOf]);
      return { kind: 'fees', transactions: txns };
    }
    const [value] = await accountValue(ws, [accountId], asOf);
    return { kind: 'net_assets', value };
  });
  return out;
}

function addDaysSafe(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const EXPORT_COLUMNS = [['account', 'Account'], ['security', 'Security'], ['as_of', 'As of'], ['period_from', 'Period from'], ['metric_label', 'Figure'], ['reference', 'Reference'], ['computed', 'WealthCortex'],
  ['difference', 'Difference'], ['status_label', 'Result'], ['cause_label', 'Likely cause'], ['cause_detail', 'Why']];
const STATUS_LABELS = { match: 'Matched', break: 'Differs', not_in_reference: 'Not in the reference', not_computed: 'Not computed' };

/** The whole comparison as a CSV or XLSX file. @returns { buffer, fileName, contentType } */
export async function exportResults(db, runId, format = 'csv') {
  const run = await getRun(db, runId);
  const rows = (await many(db, `select ${RESULT_COLS} from parallel_run_result where run_id = $1 order by (status = 'match'), account, as_of nulls last, security nulls first, metric, id`, [run.id]))
    .map((r) => ({ ...r, metric_label: METRICS[r.metric]?.label ?? r.metric, status_label: STATUS_LABELS[r.status], cause_label: r.cause ? (CAUSES[r.cause] ?? r.cause) : '' }));
  const table = rows.map((r) => EXPORT_COLUMNS.map(([k]) => (r[k] === null || r[k] === undefined ? '' : String(r[k]))));
  const header = EXPORT_COLUMNS.map(([, label]) => label);
  const base = `parallel-run-${run.id}`;
  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    const s = wb.addWorksheet('Summary');
    const sm = run.summary ?? {};
    for (const line of [['Parallel run', run.name], ['Other system', run.source_system ?? ''], ['Compared at', run.compared_at ? new Date(run.compared_at).toISOString() : ''], ['Lot method', run.lot_method],
      ['Figures compared', sm.total ?? 0], ['Matched', sm.matched ?? 0], ['Differences', sm.breaks ?? 0], ['Matched %', sm.matched_pct ?? ''], [], ['Differences by cause', ''],
      ...Object.entries(sm.by_cause ?? {}).map(([c, n]) => [CAUSES[c] ?? c, n]), [], ['By figure', 'Matched / total'], ...Object.entries(sm.by_metric ?? {}).map(([m, v]) => [METRICS[m]?.label ?? m, `${v.matched} / ${v.total}`])]) {
      s.addRow(line.map((c) => (typeof c === 'string' ? safeCell(c) : c)));
    }
    s.getColumn(1).width = 34; s.getColumn(2).width = 40;
    const ws = wb.addWorksheet('Comparison');
    ws.addRow(header).font = { bold: true };
    for (const r of safeRows(table)) ws.addRow(r);
    ws.columns.forEach((c, i) => { c.width = [16, 30, 12, 12, 26, 18, 18, 16, 18, 30, 80][i]; });
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), fileName: `${base}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  }
  return { buffer: Buffer.from(`﻿${stringify([header, ...safeRows(table)])}`, 'utf8'), fileName: `${base}.csv`, contentType: 'text/csv; charset=utf-8' };
}

// ---- sign-off ----

/**
 * Record that a person reviewed the comparison as it stands. Needs a comparison of the current data, a comment
 * (what was reviewed, and why any remaining differences are acceptable) and, under maker-checker, a user other
 * than the one who ran the comparison.
 */
export async function signOff(db, runId, input, user) {
  const run = await getRun(db, runId);
  const comment = text(input?.comment, 2000);
  if (!comment || comment.length < 10) throw badRequest('Say what you reviewed and why any remaining differences are acceptable (at least 10 characters)', [{ path: 'comment', message: 'Required' }]);
  if (run.compared_version === null) throw rule('Run the comparison before signing off.');
  if (run.stale) throw rule('The files or settings changed after the last comparison. Run it again, then sign off.');
  if (run.signoffs.some((s) => !s.superseded && s.signed_by === user.id)) throw conflict('You have already signed off this comparison.');
  if (!(await mayDecideOn(db, user, run.compared_by))) throw rule('The comparison must be signed off by someone other than the person who ran it.');
  return withTx(async (tx) => {
    await insert(tx, 'parallel_run_signoff', {
      run_id: run.id, data_version: run.data_version, signed_by: user.id, signed_by_name: user.name ?? user.login ?? null, comment,
      summary: JSON.stringify(run.summary ?? {}), created_by: user.id, updated_by: user.id,
    });
    await tx.query("update parallel_run set status = 'signed_off', updated_at = now(), updated_by = $2 where id = $1", [run.id, user.id]);
    await audit(tx, user, 'parallel_run', run.id, 'sign_off', null, { matched_pct: run.summary?.matched_pct ?? null, breaks: run.summary?.breaks ?? null, comment });
    return getRun(tx, run.id);
  });
}

export const meta = () => ({
  datasets: DATASET_CODES.map((code) => ({ code, label: DATASETS[code].label, kind: DATASETS[code].kind, help: DATASETS[code].help, fields: DATASETS[code].fields.map(({ name, label, type, required }) => ({ name, label, type, required: !!required })) })),
  metrics: Object.entries(METRICS).map(([code, m]) => ({ code, ...m })), causes: CAUSES, lot_methods: LOT_METHODS, txn_types: [...KNOWN_CODES].sort(),
});

