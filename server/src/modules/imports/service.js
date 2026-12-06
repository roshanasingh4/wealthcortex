// The import framework: read a file, map its headings to a template, validate every row, hold
// the batch for approval, post it row by row, and undo a posted batch.
//
// Functions that take `db` as their first argument expect a transaction client from withTx.
import crypto from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { hasRole } from '../../auth.js';
import { many, one, pool, withTx } from '../../db.js';
import { HttpError, badRequest, conflict, forbidden, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { visibility } from '../../lib/coverage.js';
import { D } from '../../lib/money.js';
import { mayDecideOn } from '../../lib/params.js';
import { safeFileName, safeRows } from '../../lib/safeCell.js';
import { mask } from '../../lib/sensitive.js';
import { DELIMITERS, readFile } from './files.js';
import { LOOKUPS, loadLookups, resolveCode } from './lookups.js';
import { ParseError, matchHeaders, parseValue } from './parse.js';
import { allTemplates, getTemplate, publicColumn } from './templates/registry.js';

export const ROW_CHUNK = 1000;
const MAX_CELL_LENGTH = 2000;
const STANDING = "('deleted', 'rejected', 'failed')";
const EDITABLE = ['uploaded', 'validated'];

const isBlank = (v) => v === null || v === undefined || v === '';
const up = (v) => String(v).trim().toUpperCase();

function handlerFor(code) {
  const handler = getTemplate(code);
  if (!handler) throw new HttpError(404, 'not_found', `There is no import template called "${code}"`);
  return handler;
}

/** Problems of a thrown error as [{ path, message }]. */
export function describeError(err) {
  if (err instanceof HttpError) {
    const details = (err.details || []).filter((d) => d && d.message);
    if (details.length && details.every((d) => d.path)) return details.map((d) => ({ path: String(d.path), message: d.message }));
    return [{ path: '', message: err.message }];
  }
  if (err?.code === '23505') return [{ path: '', message: 'A record with the same unique value already exists' }];
  if (err?.code === '23503') return [{ path: '', message: 'This row refers to a record that does not exist, or is referred to by another record' }];
  if (err?.code === '23514') return [{ path: '', message: 'A value is outside the allowed set' }];
  // Anything else raised by the database (it carries a five-character SQLSTATE) is described without its own
  // text, which can name tables, constraints and other rows' values.
  if (typeof err?.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) return [{ path: '', message: 'The database refused this row' }];
  return [{ path: '', message: String(err?.message || 'Unexpected error').slice(0, 500) }];
}

// ---------------------------------------------------------------- templates

/** Does this template hold batches for approval before posting? (import_template.options wins over the handler.) */
export async function requiresApproval(db, handler) {
  if (handler.postable === false) return false;
  const row = await one(db, 'select options from import_template where code = $1', [handler.code]);
  const set = row?.options?.requires_approval;
  return typeof set === 'boolean' ? set : handler.requiresApproval !== false;
}

/** Templates as the API lists them. */
export async function listTemplates(db) {
  const stored = new Map((await many(db, 'select * from import_template')).map((r) => [r.code, r]));
  const out = [];
  for (const h of allTemplates()) {
    const row = stored.get(h.code);
    const unavailable = h.available ? await h.available(db) : null;
    const set = row?.options?.requires_approval;
    out.push({
      code: h.code,
      name: row?.name || h.name || h.code,
      target: h.target,
      description: row?.description || h.description || '',
      columns: h.columns.map(publicColumn),
      options: row?.options || {},
      requires_approval: h.postable === false ? false : typeof set === 'boolean' ? set : h.requiresApproval !== false,
      postable: h.postable !== false,
      system: row?.system ?? true,
      available: !unavailable,
      unavailable_reason: unavailable || null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Write each handler's columns to import_template so the table mirrors the code. */
export async function syncTemplates(db) {
  for (const h of allTemplates()) {
    await db.query(
      `insert into import_template (code, name, target, description, columns, options, system)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, true)
       on conflict (code) do update set columns = excluded.columns, target = excluded.target, updated_at = now()
       where import_template.columns is distinct from excluded.columns or import_template.target is distinct from excluded.target`,
      [h.code, h.name || h.code, h.target, h.description || null, JSON.stringify(h.columns.map(publicColumn)),
        JSON.stringify({ requires_approval: h.postable === false ? false : h.requiresApproval !== false })],
    );
  }
}

/** A one-row CSV with the template's headings and an example under each. */
export function sampleCsv(code) {
  const handler = handlerFor(code);
  return stringify([handler.columns.map((c) => c.label), handler.columns.map((c) => c.example ?? '')]);
}

// ---------------------------------------------------------------- validation

async function makeCtx(db, handler, batch, user) {
  // The routes refuse users whose access is limited to some clients; this is the second line of defence for
  // callers that use the service directly.
  const vis = await visibility(db, user);
  const allowedAccounts = vis.restricted ? new Set(vis.accountIds) : null;
  const ctx = {
    db, user, batch, handler,
    options: batch.options || {},
    approved: !!batch.approved_by,
    allowedAccounts,
    lookups: new Map(),
    state: {},
    /** The record a code resolved to during validation, or undefined. */
    record(lookup, value) {
      if (isBlank(value)) return undefined;
      const r = ctx.lookups.get(lookup)?.get(up(value));
      return typeof r === 'object' ? r : undefined;
    },
  };
  return ctx;
}

const invert = (mapping) => Object.fromEntries(Object.entries(mapping || {}).map(([heading, key]) => [key, heading]));

// ---------------------------------------------------------------- the same row in two batches

/**
 * What a row is in business terms, as a short hash, for templates that declare `businessKey(parsed)` (an array of
 * values: ids, dates, amounts). Null when the template has none, the row has errors, or the handler returns nothing.
 * Text is compared without case or surrounding spaces and numbers by value, so 100 and 100.00 are the same.
 */
export function businessKeyOf(handler, row) {
  if (typeof handler.businessKey !== 'function' || (row.errors || []).some((e) => !e.warning)) return null;
  const parts = handler.businessKey(row.parsed || {});
  if (!Array.isArray(parts) || !parts.length) return null;
  const norm = parts.map((v) => {
    if (isBlank(v)) return '';
    const text = String(v).trim();
    return /^-?\d+(\.\d+)?$/.test(text) && text.length <= 40 ? D(text).toFixed() : text.toUpperCase();
  });
  return crypto.createHash('sha256').update(JSON.stringify([handler.keySpace || handler.code, ...norm])).digest('hex').slice(0, 40);
}

const duplicateWarning = (message, of) => ({ path: '', message, warning: true, duplicate: true, duplicate_of: of });

/**
 * Fill row.business_key and warn about rows that say the same as a row an earlier batch already posted, or as an
 * earlier row of this file. A warning, not an error: two identical trades on one day do happen, so a person decides.
 * One query for the whole batch (two when a single row is checked); none for templates without a business key.
 */
async function flagDuplicates(ctx, rows, { single = false } = {}) {
  const { handler, batch, db } = ctx;
  for (const row of rows) row.business_key = businessKeyOf(handler, row);
  const keyed = rows.filter((r) => r.business_key);
  if (!keyed.length) return;
  const keys = [...new Set(keyed.map((r) => r.business_key))];
  const posted = new Map();
  for (let i = 0; i < keys.length; i += ROW_CHUNK * 5) {
    const found = await many(db, `
      select distinct on (r.business_key) r.business_key, r.batch_id, r.row_no, b.file_name
      from import_row r join import_batch b on b.id = r.batch_id
      where r.business_key = any($1) and r.status = 'posted' and b.status = 'posted' and r.batch_id <> $2
      order by r.business_key, r.batch_id, r.row_no`, [keys.slice(i, i + ROW_CHUNK * 5), batch.id]);
    for (const f of found) posted.set(f.business_key, f);
  }
  const sameFile = new Map();
  if (single) {
    const others = await many(db, `
      select business_key, min(row_no) as row_no from import_row
      where batch_id = $1 and business_key = any($2) and status <> 'deleted' and id <> all($3) group by business_key`,
    [batch.id, keys, rows.map((r) => r.id).filter(Boolean)]);
    for (const o of others) sameFile.set(o.business_key, o.row_no);
  }
  for (const row of [...keyed].sort((a, b) => a.row_no - b.row_no)) {
    const earlier = posted.get(row.business_key);
    if (earlier) {
      row.errors.push(duplicateWarning(
        `Looks the same as row ${earlier.row_no} of batch ${earlier.batch_id}${earlier.file_name ? ` ("${earlier.file_name}")` : ''}, which is already posted. Check that this is not a second copy before posting.`,
        { batch_id: earlier.batch_id, row_no: earlier.row_no }));
    }
    const first = sameFile.get(row.business_key);
    if (first !== undefined && first !== row.row_no) {
      row.errors.push(duplicateWarning(`Says the same as row ${Math.min(first, row.row_no)} of this file.`, { batch_id: batch.id, row_no: Math.min(first, row.row_no) }));
    } else if (first === undefined) sameFile.set(row.business_key, row.row_no);
  }
}

/**
 * Parse and check rows in place: fills row.parsed, row.errors and row.status.
 * `single` skips the handler's cross-row checks (used when one row is corrected).
 */
export async function validateRows(ctx, rows, { single = false } = {}) {
  const { handler, batch } = ctx;
  const keyToHeader = invert(batch.mapping);
  const wanted = new Map();

  for (const row of rows) {
    row.parsed = {};
    row.errors = [];
    for (const c of handler.columns) {
      const heading = keyToHeader[c.key];
      let value = null;
      let failed = false;
      try {
        value = parseValue(c, heading === undefined ? null : row.raw[heading]);
      } catch (err) {
        if (!(err instanceof ParseError)) throw err;
        row.errors.push({ path: c.key, message: err.message });
        failed = true;
      }
      if (value !== null && c.positive && !D(value).gt(0)) row.errors.push({ path: c.key, message: 'Must be greater than zero' });
      if (value === null && !failed && c.default !== undefined) value = c.default;
      if (value === null && !failed && c.required) row.errors.push({ path: c.key, message: 'Required' });
      row.parsed[c.key] = value;
      if (c.type === 'code' && value !== null) {
        if (!wanted.has(c.lookup)) wanted.set(c.lookup, new Set());
        wanted.get(c.lookup).add(value);
      }
    }
  }

  ctx.lookups = await loadLookups(ctx.db, wanted);

  for (const row of rows) {
    for (const c of handler.columns) {
      if (c.type !== 'code') continue;
      const value = row.parsed[c.key];
      if (value === null) continue;
      const { record, error } = resolveCode(ctx.lookups, c.lookup, value);
      if (error) {
        row.errors.push({ path: c.key, message: error });
        continue;
      }
      row.parsed[`${c.key}_id`] = record.id;
      if (LOOKUPS[c.lookup].account && ctx.allowedAccounts && !ctx.allowedAccounts.has(record.id)) {
        row.errors.push({ path: c.key, message: `Account ${record.code} is outside the accounts you cover` });
      }
    }
  }

  if (handler.prepare) await handler.prepare(ctx, rows);
  if (handler.validateRow) {
    for (const row of rows) {
      if (row.errors.length) continue;
      const extra = await handler.validateRow(ctx, row);
      if (extra?.length) row.errors.push(...extra);
    }
  }
  if (!single && handler.validateBatch) await handler.validateBatch(ctx, rows.filter((r) => !r.errors.some((e) => !e.warning)));
  await flagDuplicates(ctx, rows, { single });
  for (const row of rows) row.status = row.errors.some((e) => !e.warning) ? 'error' : 'valid';
  return rows;
}

async function insertRows(db, batchId, rows, user) {
  for (let i = 0; i < rows.length; i += ROW_CHUNK) {
    const chunk = rows.slice(i, i + ROW_CHUNK);
    await db.query(
      `insert into import_row (batch_id, row_no, raw, parsed, status, errors, business_key, created_by, updated_by)
       select $1, t.row_no, t.raw::jsonb, t.parsed::jsonb, t.status, t.errors::jsonb, t.business_key, $7, $7
       from unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $8::text[]) as t(row_no, raw, parsed, status, errors, business_key)`,
      [batchId, chunk.map((r) => r.row_no), chunk.map((r) => JSON.stringify(r.raw)), chunk.map((r) => JSON.stringify(r.parsed)),
        chunk.map((r) => r.status), chunk.map((r) => JSON.stringify(r.errors)), user?.id ?? null, chunk.map((r) => r.business_key ?? null)],
    );
  }
}

/** Write status, errors and (when given) parsed values and created_ref back to rows, a chunk per statement. */
async function updateRows(db, rows, user) {
  for (let i = 0; i < rows.length; i += ROW_CHUNK) {
    const chunk = rows.slice(i, i + ROW_CHUNK);
    await db.query(
      `update import_row r set status = t.status, errors = t.errors::jsonb, parsed = coalesce(t.parsed::jsonb, r.parsed),
              created_ref = case when t.keep_ref then r.created_ref else t.ref::jsonb end, updated_at = now(), updated_by = $7
       from unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[]) as t(id, status, errors, parsed, ref, keep_ref)
       where r.id = t.id`,
      [chunk.map((r) => r.id), chunk.map((r) => r.status), chunk.map((r) => JSON.stringify(r.errors || [])),
        chunk.map((r) => (r.parsed === undefined ? null : JSON.stringify(r.parsed))),
        chunk.map((r) => (r.created_ref ? JSON.stringify(r.created_ref) : null)), chunk.map((r) => r.created_ref === undefined), user?.id ?? null],
    );
  }
}

/** Write the business keys worked out by a validation pass back to rows that are stored already. */
async function saveKeys(db, rows) {
  for (let i = 0; i < rows.length; i += ROW_CHUNK) {
    const chunk = rows.slice(i, i + ROW_CHUNK);
    await db.query(
      `update import_row r set business_key = t.key from unnest($1::bigint[], $2::text[]) as t(id, key)
       where r.id = t.id and r.business_key is distinct from t.key`,
      [chunk.map((r) => r.id), chunk.map((r) => r.business_key ?? null)],
    );
  }
}

async function refreshCounts(db, batchId) {
  return one(
    db,
    `update import_batch b set total_rows = c.total, valid_rows = c.valid, error_rows = c.error, posted_rows = c.posted, skipped_rows = c.skipped, updated_at = now()
     from (select count(*)::int as total, count(*) filter (where status = 'valid')::int as valid, count(*) filter (where status = 'error')::int as error,
                  count(*) filter (where status = 'posted')::int as posted, count(*) filter (where status = 'skipped')::int as skipped
           from import_row where batch_id = $1) c
     where b.id = $1 returning b.*`,
    [batchId],
  );
}

// ---------------------------------------------------------------- reading a file

export const MAX_JSON_FIELD = 64 * 1024;
export const MAX_MAPPING_ENTRIES = 500;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A `mapping` or `options` field of an upload: JSON text (or an object already parsed from a JSON body) that must
 * be one flat, plain object of bounded size. Keys that could reach an object's prototype are refused.
 */
function parseJsonField(value, name) {
  if (isBlank(value)) return null;
  const fail = (message) => badRequest(`${name} is not valid`, [{ path: name, message }]);
  let parsed = value;
  if (typeof value === 'string') {
    if (value.length > MAX_JSON_FIELD) throw fail('Too long');
    try {
      parsed = JSON.parse(value);
    } catch {
      throw badRequest(`${name} is not valid JSON`, [{ path: name, message: 'Not valid JSON' }]);
    }
  }
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('Must be an object');
  const entries = Object.entries(parsed);
  if (entries.length > MAX_MAPPING_ENTRIES) throw fail('Too many entries');
  const out = {};
  for (const [k, v] of entries) {
    if (UNSAFE_KEYS.has(k) || k.length > 200) throw fail('Has a key that is not allowed');
    if (v !== null && typeof v === 'object') throw fail('Values must be text, numbers or true/false');
    if (typeof v === 'string' && v.length > 200) throw fail('Has a value that is too long');
    out[k] = v;
  }
  return out;
}

/** The upload options this framework understands; anything else in the field is dropped. */
function cleanOptions(value) {
  const o = parseJsonField(value, 'options') || {};
  const out = {};
  if (typeof o.sheet === 'string' && o.sheet.trim()) out.sheet = o.sheet.trim().slice(0, 100);
  if (typeof o.delimiter === 'string' && o.delimiter !== '') {
    if (!DELIMITERS.includes(o.delimiter)) throw badRequest('options is not valid', [{ path: 'options.delimiter', message: 'Must be a comma, semicolon, tab or |' }]);
    out.delimiter = o.delimiter;
  }
  if (o.force === true || o.force === 'true') out.force = true;
  if (o.dry_run === false || o.dry_run === 'false') out.dry_run = false;
  return out;
}

/** The name of an uploaded file as it is stored and shown: no path, no control characters, no quotes. */
export const cleanFileName = (name) => (isBlank(name) ? null : safeFileName(String(name).split(/[\\/]/).pop(), 'upload'));

const normalHeading = (h) => String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '');

async function resolveMapping(db, handler, headers, { mapping, mapping_id }) {
  let explicit = parseJsonField(mapping, 'mapping');
  let saved = null;
  if (mapping_id) {
    saved = await one(db, 'select * from import_mapping where id = $1 and template_code = $2', [Number(mapping_id) || 0, handler.code]);
    if (!saved) throw badRequest('That saved mapping does not exist for this template', [{ path: 'mapping_id', message: 'Not found' }]);
    if (!explicit) explicit = saved.mapping;
  }
  const matched = matchHeaders(headers, handler.columns, explicit);
  if (saved) {
    // Which saved mapping, and which version of it, the file was loaded with. `adjusted` says the mapping that was
    // applied differs from the saved one for a heading both of them name (somebody changed a choice on the screen).
    const want = new Map(Object.entries(saved.mapping || {}).map(([h, k]) => [normalHeading(h), k || '']));
    const applied = matched.mapping || {};
    const adjusted = headers.some((h) => want.has(normalHeading(h)) && want.get(normalHeading(h)) !== (applied[h] || ''));
    matched.saved = { id: saved.id, name: saved.name, version: saved.version, adjusted };
  }
  return matched;
}

async function earlierBatch(db, templateCode, hash) {
  return one(
    db,
    `select b.id, b.file_name, b.status, b.uploaded_at, u.name as uploaded_by_name from import_batch b left join app_user u on u.id = b.uploaded_by
     where b.template_code = $1 and b.file_hash = $2 and b.status not in ${STANDING} order by b.id limit 1`,
    [templateCode, hash],
  );
}

const hashOf = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Look at a file without storing anything: its headings, how they map to the template, the
 * first rows, and whether the same file was loaded before. Feeds the mapping step of the screen.
 */
export async function inspectFile(db, { template_code, file_name, buffer, mapping, mapping_id, options }) {
  const handler = handlerFor(template_code);
  const opts = cleanOptions(options);
  file_name = cleanFileName(file_name);
  const { headers, rows } = await readFile(buffer, file_name ?? '', { sheet: opts.sheet, delimiter: opts.delimiter });
  const matched = await resolveMapping(db, handler, headers, { mapping, mapping_id });
  const unavailable = handler.available ? await handler.available(db) : null;
  return {
    template_code: handler.code,
    file_name: file_name || null,
    headers,
    row_count: rows.length,
    sample: rows.slice(0, 5).map((r) => r.raw),
    columns: handler.columns.map(publicColumn),
    mapping: matched.mapping,
    missing_required: matched.missing_required.map((c) => c.key),
    unmapped_headers: matched.unmapped_headers,
    duplicate_of: await earlierBatch(db, handler.code, hashOf(buffer)),
    unavailable_reason: unavailable || null,
  };
}

/**
 * Store a file as a batch: every row parsed and validated, nothing posted. Status ends 'validated'.
 * input: { template_code, file_name, buffer, mapping?, mapping_id?, options? }.
 */
export async function createBatch(db, input, user) {
  const handler = handlerFor(input.template_code);
  const unavailable = handler.available ? await handler.available(db) : null;
  if (unavailable) throw rule(unavailable);
  const options = cleanOptions(input.options);
  const force = options.force === true;
  delete options.force;
  if (force && !user?.roles?.includes('admin')) throw forbidden('Only an administrator can load the same file again');
  input = { ...input, file_name: cleanFileName(input.file_name) };

  const hash = hashOf(input.buffer);
  const earlier = await earlierBatch(db, handler.code, hash);
  if (earlier && !force) {
    throw conflict(
      `This file was already loaded as batch ${earlier.id}${earlier.file_name ? ` ("${earlier.file_name}")` : ''}, which is ${earlier.status.replace('_', ' ')}. `
      + 'Delete that batch first, or ask an administrator to load the file again.',
    );
  }

  const { headers, rows } = await readFile(input.buffer, input.file_name ?? '', { sheet: options.sheet, delimiter: options.delimiter });
  if (!rows.length) throw badRequest('The file has headings but no rows', [{ path: 'file', message: 'No rows' }]);
  const matched = await resolveMapping(db, handler, headers, input);
  if (matched.missing_required.length) {
    const names = matched.missing_required.map((c) => c.label);
    throw badRequest(
      `The file has no column for: ${names.join(', ')}. Map a heading of the file to ${names.length === 1 ? 'this field' : 'each of these fields'} and upload it again.`,
      matched.missing_required.map((c) => ({ path: c.key, message: 'No column in the file is mapped to this field' })),
    );
  }

  options.requires_approval = await requiresApproval(db, handler);
  if (matched.saved?.adjusted) options.mapping_adjusted = true;
  let batch;
  try {
    await db.query('savepoint imp_batch');
    batch = await one(
      db,
      `insert into import_batch (template_code, file_name, file_hash, status, forced, uploaded_by, headers, mapping, options, mapping_id, mapping_name, mapping_version, created_by, updated_by)
       values ($1, $2, $3, 'uploaded', $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, $5, $5) returning *`,
      [handler.code, input.file_name || null, hash, !!(force && earlier), user?.id ?? null, JSON.stringify(headers), JSON.stringify(matched.mapping), JSON.stringify(options),
        matched.saved?.id ?? null, matched.saved?.name ?? null, matched.saved?.version ?? null],
    );
    await db.query('release savepoint imp_batch');
  } catch (err) {
    await db.query('rollback to savepoint imp_batch');
    if (err.code === '23505') throw conflict('This file is being loaded by someone else right now. Check the import history before trying again.');
    throw err;
  }

  const ctx = await makeCtx(db, handler, batch, user);
  await validateRows(ctx, rows);
  await insertRows(db, batch.id, rows, user);
  await db.query("update import_batch set status = 'validated' where id = $1", [batch.id]);
  batch = await refreshCounts(db, batch.id);
  await audit(db, user, 'import_batch', batch.id, 'upload', null, { template_code: batch.template_code, file_name: batch.file_name, total_rows: batch.total_rows, error_rows: batch.error_rows,
    ...(batch.mapping_id ? { mapping_id: batch.mapping_id, mapping_version: batch.mapping_version } : {}) });
  return batch;
}

async function lockBatch(db, id) {
  const batch = await one(db, 'select * from import_batch where id = $1 for update', [Number(id) || 0]);
  if (!batch) throw notFound('Import batch');
  return batch;
}

const expectStatus = (batch, allowed, verb) => {
  if (!allowed.includes(batch.status)) throw rule(`This batch is ${batch.status.replace('_', ' ')}; it can only be ${verb} when it is ${allowed.map((s) => s.replace('_', ' ')).join(' or ')}`);
};

/** Validate every unposted row of a batch again (after corrections, or after masters were added). */
export async function revalidateBatch(db, id, user) {
  const batch = await lockBatch(db, id);
  expectStatus(batch, EDITABLE, 'validated again');
  const handler = handlerFor(batch.template_code);
  const rows = await many(db, 'select id, row_no, raw from import_row where batch_id = $1 order by row_no', [batch.id]);
  const ctx = await makeCtx(db, handler, batch, user);
  await validateRows(ctx, rows);
  await updateRows(db, rows.map((r) => ({ ...r, created_ref: null })), user);
  if (handler.businessKey) await saveKeys(db, rows);
  await db.query("update import_batch set status = 'validated' where id = $1", [batch.id]);
  const updated = await refreshCounts(db, batch.id);
  await audit(db, user, 'import_batch', batch.id, 'revalidate', { valid_rows: batch.valid_rows, error_rows: batch.error_rows }, { valid_rows: updated.valid_rows, error_rows: updated.error_rows });
  return updated;
}

/** Correct cells of one row (`values` is { column key: text }) and validate that row again. */
export async function updateRow(db, rowId, values, user) {
  const found = await one(db, 'select batch_id from import_row where id = $1', [Number(rowId) || 0]);
  if (!found) throw notFound('Import row');
  let batch = await lockBatch(db, found.batch_id);
  expectStatus(batch, EDITABLE, 'corrected');
  const handler = handlerFor(batch.template_code);
  const row = await one(db, 'select id, row_no, raw, status from import_row where id = $1 and batch_id = $2 for update', [Number(rowId), batch.id]);
  if (!row) throw notFound('Import row');
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw badRequest('Send the corrected values as { values: { field: text } }', [{ path: 'values', message: 'Required' }]);
  const before = {};
  const after = {};

  const keyToHeader = invert(batch.mapping);
  const headers = [...batch.headers];
  const mapping = { ...batch.mapping };
  for (const [key, value] of Object.entries(values)) {
    const column = handler.columns.find((c) => c.key === key);
    if (!column) throw badRequest(`This template has no field called "${key}"`, [{ path: key, message: 'Unknown field' }]);
    let heading = keyToHeader[key];
    if (heading === undefined) {
      // The file had no column for this field: add one so the correction has somewhere to live.
      heading = column.label;
      while (headers.includes(heading) && mapping[heading] !== undefined) heading = `${heading} (added)`;
      if (!headers.includes(heading)) headers.push(heading);
      mapping[heading] = key;
      keyToHeader[key] = heading;
    }
    if (value !== null && typeof value === 'object') throw badRequest('Send each corrected value as text', [{ path: key, message: 'Must be text' }]);
    const text = isBlank(value) ? '' : String(value).trim();
    if (text.length > MAX_CELL_LENGTH) throw badRequest('A corrected value is too long', [{ path: key, message: `At most ${MAX_CELL_LENGTH} characters` }]);
    before[key] = row.raw[heading] ?? '';
    after[key] = text;
    row.raw[heading] = text;
  }
  if (headers.length !== batch.headers.length || Object.keys(mapping).length !== Object.keys(batch.mapping).length) {
    batch = await one(db, 'update import_batch set headers = $2::jsonb, mapping = $3::jsonb where id = $1 returning *', [batch.id, JSON.stringify(headers), JSON.stringify(mapping)]);
  }
  const ctx = await makeCtx(db, handler, batch, user);
  await validateRows(ctx, [row], { single: true });
  await db.query('update import_row set raw = $2::jsonb where id = $1', [row.id, JSON.stringify(row.raw)]);
  await updateRows(db, [{ ...row, created_ref: null }], user);
  if (handler.businessKey) await saveKeys(db, [row]);
  batch = await refreshCounts(db, batch.id);
  // Whoever corrects a row becomes one of the batch's makers (see makersOf): the correction is on record.
  await audit(db, user, 'import_batch', batch.id, 'update_row', { row_no: row.row_no, ...before }, { row_no: row.row_no, ...after });
  return { row: await one(db, 'select * from import_row where id = $1', [row.id]), batch };
}

// ---------------------------------------------------------------- lifecycle

/** validated -> pending_approval. */
export async function submitBatch(db, id, user) {
  const batch = await lockBatch(db, id);
  expectStatus(batch, ['validated'], 'submitted');
  if (handlerFor(batch.template_code).postable === false) throw rule('Statements are compared in Reconciliation; they are not submitted or posted');
  if (!batch.valid_rows) throw rule('This batch has no valid rows to post. Correct the rows with errors first.');
  const updated = await one(db, "update import_batch set status = 'pending_approval', submitted_at = now(), updated_at = now(), updated_by = $2 where id = $1 returning *", [batch.id, user?.id ?? null]);
  await audit(db, user, 'import_batch', batch.id, 'submit', { status: batch.status }, { status: updated.status });
  return updated;
}

/** Everyone whose work is in the batch: who uploaded it and who corrected any of its rows. */
async function makersOf(db, batch) {
  const editors = await many(
    db,
    "select distinct user_id from audit_log where entity = 'import_batch' and entity_id = $1 and action in ('upload', 'update_row') and user_id is not null",
    [batch.id],
  );
  return [batch.uploaded_by, batch.created_by, ...editors.map((e) => e.user_id)];
}

/**
 * Maker-checker for a batch. Call with the batch row locked (lockBatch) and its status already checked.
 * A checker may not decide on a batch they uploaded or corrected, whatever other roles they hold, unless the
 * firm has switched `allow_self_approval` on.
 */
async function assertChecker(db, batch, user) {
  if (!user?.id || !hasRole(user, 'checker')) throw forbidden('Only a checker can approve or reject an import batch');
  if (await mayDecideOn(db, user, await makersOf(db, batch))) return;
  throw forbidden(Number(batch.uploaded_by) === Number(user.id)
    ? 'You uploaded this batch, so someone else has to approve or reject it'
    : 'You corrected rows of this batch, so someone else has to approve or reject it');
}

/** pending_approval -> approved. Checker or admin, and not the person who uploaded it. */
export async function approveBatch(db, id, user) {
  const batch = await lockBatch(db, id);
  expectStatus(batch, ['pending_approval'], 'approved');
  await assertChecker(db, batch, user);
  const updated = await one(db, "update import_batch set status = 'approved', approved_by = $2, approved_at = now(), updated_at = now(), updated_by = $2 where id = $1 returning *", [batch.id, user.id]);
  await audit(db, user, 'import_batch', batch.id, 'approve', { status: batch.status }, { status: updated.status });
  return updated;
}

/** pending_approval | approved -> rejected. Nothing has been posted, so nothing is undone. */
export async function rejectBatch(db, id, reason, user) {
  const batch = await lockBatch(db, id);
  expectStatus(batch, ['pending_approval', 'approved'], 'rejected');
  if (!reason || !String(reason).trim()) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
  await assertChecker(db, batch, user);
  const updated = await one(
    db,
    "update import_batch set status = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = $3, updated_at = now(), updated_by = $2 where id = $1 returning *",
    [batch.id, user.id, String(reason).trim().slice(0, 1000)],
  );
  await audit(db, user, 'import_batch', batch.id, 'reject', { status: batch.status }, { status: updated.status, reason: updated.rejection_reason });
  return updated;
}

/**
 * Post the valid rows of a batch inside `db`. Each row runs in its own savepoint: a row that
 * fails becomes an error row and the rest carry on. Returns the batch with its final counts.
 */
export async function postBatchRows(db, id, user) {
  let batch = await lockBatch(db, id);
  if (batch.status !== 'posting') throw rule('This batch is not being posted');
  const handler = handlerFor(batch.template_code);
  const rows = await many(db, "select id, row_no, raw, parsed from import_row where batch_id = $1 and status = 'valid' order by row_no", [batch.id]);
  const ordered = handler.sortRows ? handler.sortRows([...rows]) : rows;
  const ctx = await makeCtx(db, handler, batch, user);
  if (handler.preparePost) await handler.preparePost(ctx, ordered);

  const done = [];
  for (const row of ordered) {
    await db.query('savepoint imp_row');
    try {
      const result = await handler.postRow(ctx, row);
      await db.query('release savepoint imp_row');
      const skipped = result?.status === 'skipped';
      done.push({
        id: row.id, status: skipped ? 'skipped' : 'posted',
        errors: result?.message ? [{ path: result.path || '', message: result.message, ...(skipped ? {} : { warning: true }) }] : [],
        created_ref: result?.created_ref ?? null,
      });
    } catch (err) {
      await db.query('rollback to savepoint imp_row');
      done.push({ id: row.id, status: 'error', errors: describeError(err), created_ref: null });
    }
  }
  await updateRows(db, done, user);
  await db.query("update import_batch set status = 'posted', posted_by = $2, posted_at = now(), error = null where id = $1", [batch.id, user?.id ?? null]);
  batch = await refreshCounts(db, batch.id);
  await audit(db, user, 'import_batch', batch.id, 'post', null, { posted_rows: batch.posted_rows, skipped_rows: batch.skipped_rows, error_rows: batch.error_rows });
  return batch;
}

/**
 * Post a batch. Runs in its own transactions (so the 'posting' state and the job_run are visible
 * while it works) and records a job_run named 'import_post'. Not for use inside withTx.
 */
export async function postBatch(id, user) {
  const { batch, job } = await withTx(async (tx) => {
    const b = await lockBatch(tx, id);
    const handler = handlerFor(b.template_code);
    if (handler.postable === false) throw rule('Statements are compared in Reconciliation; they are not posted');
    const needs = b.options?.requires_approval !== false;
    if (needs && !b.approved_by) {
      throw rule(b.status === 'pending_approval' ? 'This batch is waiting for approval and cannot be posted yet' : 'This batch has to be submitted and approved before it can be posted');
    }
    expectStatus(b, needs ? ['approved', 'failed'] : ['validated', 'approved', 'failed'], 'posted');
    if (!b.valid_rows) throw rule('This batch has no valid rows to post');
    const firm = await one(tx, 'select processing_date from firm where processing_date is not null order by id limit 1');
    const j = await one(
      tx,
      `insert into job_run (job, business_date, params, status, created_by, updated_by) values ('import_post', $1, $2::jsonb, 'running', $3, $3) returning *`,
      [firm?.processing_date ?? null, JSON.stringify({ batch_id: b.id, template: b.template_code, file_name: b.file_name, rows: b.valid_rows }), user?.id ?? null],
    );
    await tx.query("update import_batch set status = 'posting', updated_at = now() where id = $1", [b.id]);
    return { batch: b, job: j };
  });

  try {
    const posted = await withTx((tx) => postBatchRows(tx, batch.id, user));
    await pool.query(
      "update job_run set status = 'done', finished_at = now(), summary = $2::jsonb, updated_at = now() where id = $1",
      [job.id, JSON.stringify({ posted: posted.posted_rows, skipped: posted.skipped_rows, errors: posted.error_rows })],
    );
    return posted;
  } catch (err) {
    const message = describeError(err).map((e) => e.message).join('; ') || 'Posting failed';
    await pool.query("update import_batch set status = 'failed', error = $2, updated_at = now() where id = $1", [batch.id, message]);
    await audit(pool, user, 'import_batch', batch.id, 'post_failed', null, { error: message }).catch(() => {});
    await pool.query("update job_run set status = 'failed', finished_at = now(), error = $2, updated_at = now() where id = $1", [job.id, message]);
    throw err;
  }
}

/**
 * Delete a batch. Before posting this only discards it. For a posted batch every posted row is
 * undone (transactions reversed, prices removed, created masters deleted); if any row cannot be
 * undone nothing is changed and a 422 lists those rows.
 *
 * This function does the deleting; it does not ask for a second approver. The route does: deleting a posted batch
 * goes through lib/secondApproval.js (kind `import_batch_delete`, see index.js) and reaches this function on
 * approval. `unpostedOnly` refuses a posted batch (409), for callers that may only discard an unposted one.
 */
export async function deleteBatch(db, id, user, { unpostedOnly = false } = {}) {
  const batch = await lockBatch(db, id);
  if (batch.status === 'deleted') throw rule('This batch has already been deleted');
  if (batch.status === 'posting') throw conflict('This batch is being posted right now. Wait for it to finish.');
  if (unpostedOnly && batch.status === 'posted') throw conflict('This batch has been posted in the meantime. Deleting posted data needs a second approver: ask again.');
  const handler = handlerFor(batch.template_code);
  let undone = 0;
  if (batch.status === 'posted') {
    const rows = await many(db, "select id, row_no, parsed, created_ref from import_row where batch_id = $1 and status = 'posted' order by row_no desc", [batch.id]);
    const ordered = handler.undoOrder ? handler.undoOrder([...rows]) : rows;
    const ctx = await makeCtx(db, handler, batch, user);
    const failures = [];
    if (handler.undoBatch) {
      // The handler undoes every row in one go (transactions: one bulk reversal, lots rebuilt once per account and
      // security). It returns the rows it could not undo; anything it did is then rolled back.
      await db.query('savepoint imp_undo');
      const failed = (await handler.undoBatch(ctx, ordered)) || [];
      if (failed.length) await db.query('rollback to savepoint imp_undo');
      else await db.query('release savepoint imp_undo');
      for (const f of failed) failures.push({ path: `row ${f.row_no}`, message: f.message, row_no: f.row_no });
      undone = failed.length ? 0 : ordered.length;
    } else {
      for (const row of ordered) {
        await db.query('savepoint imp_undo');
        try {
          if (handler.undoRow) await handler.undoRow(ctx, row);
          await db.query('release savepoint imp_undo');
          undone++;
        } catch (err) {
          await db.query('rollback to savepoint imp_undo');
          failures.push({ path: `row ${row.row_no}`, message: describeError(err).map((e) => e.message).join('; '), row_no: row.row_no });
        }
      }
    }
    if (failures.length) {
      failures.sort((a, b) => a.row_no - b.row_no);
      const shown = failures.slice(0, 5).map((f) => f.row_no).join(', ');
      throw rule(
        `This batch cannot be deleted because ${failures.length === 1 ? 'row' : 'rows'} ${shown}${failures.length > 5 ? ` and ${failures.length - 5} more` : ''} could not be undone. Nothing was changed.`,
        failures,
      );
    }
  }
  await db.query("update import_row set status = 'deleted', updated_at = now(), updated_by = $2 where batch_id = $1 and status in ('posted', 'valid', 'skipped')", [batch.id, user?.id ?? null]);
  const updated = await one(
    db,
    "update import_batch set status = 'deleted', deleted_by = $2, deleted_at = now(), updated_at = now(), updated_by = $2 where id = $1 returning *",
    [batch.id, user?.id ?? null],
  );
  await audit(db, user, 'import_batch', batch.id, 'delete', { status: batch.status }, { status: 'deleted', undone });
  return { ...updated, undone };
}

// ---------------------------------------------------------------- reading batches

const BATCH_SELECT = `
  select b.*, t.name as template_name, t.target as template_target,
         uu.name as uploaded_by_name, au.name as approved_by_name, ru.name as rejected_by_name, pu.name as posted_by_name, du.name as deleted_by_name
  from import_batch b
  join import_template t on t.code = b.template_code
  left join app_user uu on uu.id = b.uploaded_by
  left join app_user au on au.id = b.approved_by
  left join app_user ru on ru.id = b.rejected_by
  left join app_user pu on pu.id = b.posted_by
  left join app_user du on du.id = b.deleted_by`;

const shapeBatch = (b) => {
  const handler = getTemplate(b.template_code);
  return { ...b, requires_approval: b.options?.requires_approval !== false && handler?.postable !== false, postable: handler ? handler.postable !== false : false };
};

/** Batches, newest first. Filters: template_code, status, uploaded_by, from, to (upload dates), q (file name). */
export async function listBatches(db, filters = {}) {
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (filters.template_code) where.push(`b.template_code = ${add(filters.template_code)}`);
  if (filters.target) where.push(`t.target = ${add(filters.target)}`);
  if (filters.status) where.push(`b.status = ${add(filters.status)}`);
  else if (!filters.include_deleted) where.push("b.status <> 'deleted'");
  if (filters.uploaded_by) where.push(`b.uploaded_by = ${add(Number(filters.uploaded_by) || 0)}`);
  if (filters.from) where.push(`b.uploaded_at >= ${add(filters.from)}::date`);
  if (filters.to) where.push(`b.uploaded_at < ${add(filters.to)}::date + 1`);
  if (filters.q) where.push(`b.file_name ilike ${add(`%${String(filters.q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`)}`);
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from import_batch b join import_template t on t.code = b.template_code ${w}`, params)).n;
  const rows = await many(db, `${BATCH_SELECT} ${w} order by b.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows: rows.map(shapeBatch), total, page, pageSize };
}

// Rows flagged by flagDuplicates carry a warning with `duplicate: true`.
const DUPLICATE = '[{"duplicate": true}]';

/** One batch with names, its template's columns, the first rows that have errors and how many rows look like duplicates. */
export async function getBatch(db, id, user = null) {
  const batch = await one(db, `${BATCH_SELECT} where b.id = $1`, [Number(id) || 0]);
  if (!batch) throw notFound('Import batch');
  const handler = getTemplate(batch.template_code);
  const first_errors = await many(db, "select id, row_no, errors from import_row where batch_id = $1 and status = 'error' order by row_no limit 20", [batch.id]);
  const hide = hiddenColumns(handler, user);
  const dup = await one(db, `select count(*)::int as n from import_row where batch_id = $1 and status <> 'deleted' and errors @> '${DUPLICATE}'::jsonb`, [batch.id]);
  return { ...shapeBatch(batch), columns: handler ? handler.columns.map(publicColumn) : [], first_errors: first_errors.map((r) => maskRow(batch, hide, r)), duplicate_rows: dup.n };
}

// Template columns that hold personal or financial identifiers. Uploaded rows keep them as they were in the file
// (the people who load and approve a batch have to read them); everyone else gets them masked.
const SENSITIVE_KEYS = new Set(['tax_id', 'date_of_birth', 'account_no', 'client_id', 'kyc_ref']);
const SENSITIVE_LOOKUPS = new Set(['account_or_bank', 'account_or_custody']);
const FULL_VALUE_ROLES = ['operations', 'checker'];

/** Keys of the template's sensitive columns when this user must not see them in full; `user` null means a trusted caller. */
function hiddenColumns(handler, user) {
  if (!user || hasRole(user, ...FULL_VALUE_ROLES)) return [];
  return (handler?.columns || []).filter((c) => SENSITIVE_KEYS.has(c.key) || SENSITIVE_LOOKUPS.has(c.lookup)).map((c) => c.key);
}

function maskRow(batch, keys, row) {
  if (!keys.length) return row;
  const keyToHeader = invert(batch.mapping);
  const out = { ...row };
  if (row.raw) out.raw = { ...row.raw };
  if (row.parsed) out.parsed = { ...row.parsed };
  for (const key of keys) {
    const heading = keyToHeader[key];
    if (out.raw && heading !== undefined && Object.prototype.hasOwnProperty.call(out.raw, heading)) out.raw[heading] = mask(out.raw[heading]);
    if (out.parsed && !isBlank(out.parsed[key])) out.parsed[key] = mask(out.parsed[key]);
  }
  // Messages repeat the value they complain about; what a posted row replaced is the full record before it.
  if (Array.isArray(row.errors)) out.errors = row.errors.map((e) => (keys.includes(e.path) ? { ...e, message: String(e.message).replace(/"[^"]*"/g, '"..."') } : e));
  if (row.created_ref?.before) out.created_ref = { ...row.created_ref, before: undefined };
  return out;
}

export async function listRows(db, batchId, { status, duplicates, page: p, pageSize: ps } = {}, user = null) {
  const params = [Number(batchId) || 0];
  let w = 'where batch_id = $1';
  if (status) {
    params.push(String(status).split(','));
    w += ' and status = any($2::text[])';
  }
  // Only the rows that look like a row of an earlier batch, or of this file.
  if (duplicates === '1' || duplicates === 'true' || duplicates === true) w += ` and errors @> '${DUPLICATE}'::jsonb`;
  const page = Math.max(1, Number(p) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(ps) || 50));
  const total = (await one(db, `select count(*)::int as n from import_row ${w}`, params)).n;
  const rows = await many(db, `select id, batch_id, row_no, raw, parsed, status, errors, created_ref from import_row ${w} order by row_no limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  let hide = [];
  if (user && rows.length) {
    const batch = await one(db, 'select template_code, mapping from import_batch where id = $1', [params[0]]);
    hide = batch ? hiddenColumns(getTemplate(batch.template_code), user) : [];
    if (hide.length) return { rows: rows.map((r) => maskRow(batch, hide, r)), total, page, pageSize };
  }
  return { rows, total, page, pageSize };
}

/** The rows that have errors, as they were in the file, plus an Errors column. */
export async function errorsCsv(db, batchId, user = null) {
  const batch = await one(db, 'select * from import_batch where id = $1', [Number(batchId) || 0]);
  if (!batch) throw notFound('Import batch');
  const handler = getTemplate(batch.template_code);
  const labels = new Map((handler?.columns || []).map((c) => [c.key, c.label]));
  const rows = await many(db, "select raw, errors from import_row where batch_id = $1 and status = 'error' order by row_no", [batch.id]);
  const hide = hiddenColumns(handler, user);
  const lines = [[...batch.headers, 'Errors']];
  for (const stored of rows) {
    const r = maskRow(batch, hide, stored);
    const text = (r.errors || []).filter((e) => !e.warning).map((e) => (e.path && labels.has(e.path) ? `${labels.get(e.path)}: ${e.message}` : e.message)).join('; ');
    lines.push([...batch.headers.map((h) => (Object.prototype.hasOwnProperty.call(r.raw, h) ? r.raw[h] ?? '' : '')), text]);
  }
  // Every cell here was typed by whoever made the file. Text that a spreadsheet would run as a formula is
  // neutralised; plain numbers, negative ones included, are left as they were.
  return stringify(safeRows(lines));
}

// ---------------------------------------------------------------- saved mappings

export const listMappings = (db, templateCode) => many(
  db,
  `select * from import_mapping where ($1::text is null or template_code = $1) order by template_code, lower(name)`,
  [templateCode || null],
);

function cleanMapping(handler, mapping) {
  const m = parseJsonField(mapping, 'mapping');
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw badRequest('Send the mapping as { "heading": "field" }', [{ path: 'mapping', message: 'Required' }]);
  const keys = new Set(handler.columns.map((c) => c.key));
  const out = {};
  for (const [heading, key] of Object.entries(m)) {
    if (isBlank(key)) out[heading] = '';
    else if (typeof key !== 'string') throw badRequest('Send the mapping as { "heading": "field" }', [{ path: 'mapping', message: 'Field names must be text' }]);
    else if (!keys.has(key)) throw badRequest(`This template has no field called "${key}"`, [{ path: 'mapping', message: `Unknown field ${key}` }]);
    else out[heading] = key;
  }
  return out;
}

const sameMapping = (a, b) => JSON.stringify(Object.entries(a || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) === JSON.stringify(Object.entries(b || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));

/** Keep a copy of a saved mapping as it stands (one row per version). */
const keepVersion = (db, saved, user) => db.query(
  `insert into import_mapping_version (mapping_id, template_code, name, version, mapping, created_by, updated_by) values ($1, $2, $3, $4, $5::jsonb, $6, $6)
   on conflict (mapping_id, version) do nothing`,
  [saved.id, saved.template_code, saved.name, saved.version, JSON.stringify(saved.mapping), user?.id ?? null],
);

/**
 * Save a mapping under a name. Saving under a name that exists replaces it: when the mapping itself changed, that is
 * a new version (the earlier ones are kept and batches loaded with them still say which one they used).
 */
export async function saveMapping(db, { template_code, name, mapping }, user) {
  const handler = handlerFor(template_code);
  if (isBlank(name) || typeof name === 'object' || !String(name).trim()) throw badRequest('Give the mapping a name', [{ path: 'name', message: 'Required' }]);
  if (String(name).trim().length > 120) throw badRequest('The name is too long', [{ path: 'name', message: 'At most 120 characters' }]);
  const clean = cleanMapping(handler, mapping);
  const existing = await one(db, 'select * from import_mapping where template_code = $1 and lower(name) = lower($2) for update', [handler.code, String(name).trim()]);
  if (existing && sameMapping(existing.mapping, clean)) return existing;
  const saved = await one(
    db,
    `insert into import_mapping (template_code, name, mapping, version, created_by, updated_by) values ($1, $2, $3::jsonb, 1, $4, $4)
     on conflict (template_code, lower(name)) do update set mapping = excluded.mapping, name = excluded.name, version = import_mapping.version + 1,
       updated_at = now(), updated_by = excluded.updated_by
     returning *`,
    [handler.code, String(name).trim(), JSON.stringify(clean), user?.id ?? null],
  );
  await keepVersion(db, saved, user);
  await audit(db, user, 'import_mapping', saved.id, 'save', existing ? { version: existing.version, mapping: existing.mapping } : null,
    { template_code: saved.template_code, name: saved.name, version: saved.version, mapping: saved.mapping });
  return saved;
}

export async function updateMapping(db, id, { name, mapping }, user) {
  const existing = await one(db, 'select * from import_mapping where id = $1 for update', [Number(id) || 0]);
  if (!existing) throw notFound('Saved mapping');
  const handler = handlerFor(existing.template_code);
  if (!isBlank(name) && (typeof name === 'object' || String(name).trim().length > 120)) throw badRequest('The name is not valid', [{ path: 'name', message: 'At most 120 characters of text' }]);
  const next = mapping === undefined ? existing.mapping : cleanMapping(handler, mapping);
  const changed = !sameMapping(existing.mapping, next);
  const updated = await one(
    db,
    'update import_mapping set name = $2, mapping = $3::jsonb, version = version + $5, updated_at = now(), updated_by = $4 where id = $1 returning *',
    [existing.id, isBlank(name) ? existing.name : String(name).trim(), JSON.stringify(next), user?.id ?? null, changed ? 1 : 0],
  );
  if (changed) await keepVersion(db, updated, user);
  await audit(db, user, 'import_mapping', existing.id, 'update', { name: existing.name, version: existing.version, mapping: existing.mapping }, { name: updated.name, version: updated.version, mapping: updated.mapping });
  return updated;
}

/** Every version a saved mapping has had, newest first, with who saved it. 404 for an unknown mapping. */
export async function listMappingVersions(db, id) {
  const existing = await one(db, 'select id, template_code, name, version from import_mapping where id = $1', [Number(id) || 0]);
  if (!existing) throw notFound('Saved mapping');
  const versions = await many(
    db,
    `select v.version, v.name, v.mapping, v.created_at as saved_at, u.name as saved_by,
            (select count(*)::int from import_batch b where b.mapping_id = v.mapping_id and b.mapping_version = v.version) as batches
     from import_mapping_version v left join app_user u on u.id = v.created_by where v.mapping_id = $1 order by v.version desc limit 200`,
    [existing.id],
  );
  return { ...existing, versions };
}

export async function deleteMapping(db, id, user = null) {
  const existing = await one(db, 'delete from import_mapping where id = $1 returning *', [Number(id) || 0]);
  if (!existing) throw notFound('Saved mapping');
  await audit(db, user, 'import_mapping', existing.id, 'delete', { template_code: existing.template_code, name: existing.name, mapping: existing.mapping }, null);
}
