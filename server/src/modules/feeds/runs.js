// Feed runs: one uploaded or downloaded file each. A run is parsed and matched (a preview that stores what
// was found), unmatched rows are resolved, and committing hands the matched rows to the imports module as a
// batch. Posting, approval and undo are the imports module's.
//
// Functions that take `db` first expect a transaction client from withTx unless marked (pool ok).
import crypto from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { many, one, pool, withTx } from '../../db.js';
import { HttpError, badRequest, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { getParam } from '../../lib/params.js';
import { safeFileName, safeRows } from '../../lib/safeCell.js';
import { createBatch, postBatch, requiresApproval, submitBatch } from '../imports/service.js';
import { getTemplate } from '../imports/templates/registry.js';
import { bulkSetPrices } from '../securities/index.js';
import { SECURITY_HEADINGS, evaluate, exchangeCodes, securityLine } from './evaluate.js';
import { applyProfile } from './profiles.js';
import { allConnectors, getConnector, isStrict, publicConnector } from './registry.js';
import { FeedFormatError, LIMITS, readText } from './text.js';

const CHUNK = 1000;
const DEAD_BATCH = ['deleted', 'rejected', 'failed'];
const hashOf = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const cleanName = (name) => (name ? safeFileName(String(name).split(/[\\/]/).pop(), 'upload').slice(0, 200) : null);

/** A FeedFormatError is the uploader's problem (400), with the same shape as every other validation error. */
const asHttp = (err) => (err instanceof FeedFormatError ? badRequest(err.message, err.details) : err);

function cleanOptions(connector, value) {
  let o = value;
  if (typeof o === 'string' && o.trim()) {
    if (o.length > 4000) throw badRequest('options is too long', [{ path: 'options', message: 'Too long' }]);
    try {
      o = JSON.parse(o);
    } catch {
      throw badRequest('options is not valid JSON', [{ path: 'options', message: 'Not valid JSON' }]);
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  const out = {};
  for (const def of connector?.options || []) {
    const v = o[def.key];
    if (v === undefined || v === null || v === '') continue;
    if (!def.choices.some((c) => c.value === v)) throw badRequest(`"${String(v).slice(0, 40)}" is not a choice for ${def.label.toLowerCase()}`, [{ path: `options.${def.key}`, message: 'Not one of the choices' }]);
    out[def.key] = v;
  }
  return out;
}

// ---------------------------------------------------------------- reading and evaluating

/** Parse the file of a run and work out what it would load. Throws 400 when the file is not in a layout the feed reads. */
async function work(db, run, buffer, context = {}) {
  try {
    if (run.feed_code === 'profile') {
      const profile = await one(db, 'select * from feed_profile where id = $1', [run.profile_id]);
      if (!profile) throw rule('The layout profile this file was read with has been deleted. Discard this run and upload the file again with another profile.');
      const applied = await applyProfile(profile, buffer, run.file_name || '');
      return {
        template_code: profile.template_code, layout: { id: `profile:${profile.id}`, version: profile.name },
        headings: applied.headings, lines: applied.lines, items: [], notes: applied.notes,
        counts: { total: applied.total, matched: applied.lines.length, new: 0, unmatched: 0, ignored: 0, skipped: 0, error: 0 },
        sample: applied.lines.slice(0, 8).map((line) => Object.fromEntries(applied.headings.map((h, i) => [h, String(line[i] ?? '')]))),
        date_from: null, date_to: null,
      };
    }
    const connector = getConnector(run.feed_code);
    if (!connector) throw rule(`The feed "${run.feed_code}" is no longer available.`);
    const { text, name } = readText(buffer, run.file_name || '');
    const parsed = connector.parse(text, { fileName: name || run.file_name || '', options: run.options || {} });
    const evaluated = await evaluate(db, connector, parsed, context);
    return { template_code: connector.template, layout: { id: parsed.layout.id, version: parsed.layout.version, label: parsed.layout.label }, ...evaluated };
  } catch (err) {
    throw asHttp(err);
  }
}

const toCsv = (result) => Buffer.from(stringify([result.headings, ...result.lines]));

/**
 * What the import template itself makes of the rows, without keeping anything: the batch is created inside a
 * savepoint, read, and rolled back. For transactions this includes the dry run against the books.
 */
async function dryRun(db, result, user) {
  if (!result.lines.length || !result.template_code) return null;
  await db.query('savepoint feed_dry');
  try {
    const batch = await createBatch(db, { template_code: result.template_code, file_name: 'feed-preview.csv', buffer: toCsv(result) }, user);
    const bad = await many(db, "select raw, errors from import_row where batch_id = $1 and status = 'error' order by row_no limit 20", [batch.id]);
    const template = getTemplate(result.template_code);
    const labels = new Map((template?.columns || []).map((c) => [c.key, c.label]));
    return {
      valid_rows: batch.valid_rows, error_rows: batch.error_rows,
      first_errors: bad.map((r) => ({
        line: Number(r.raw?.Line) || null,
        messages: (r.errors || []).filter((e) => !e.warning).map((e) => (e.path && labels.has(e.path) ? `${labels.get(e.path)}: ${e.message}` : e.message)),
      })),
    };
  } catch (err) {
    if (err instanceof HttpError) return { failed: err.message };
    throw err;
  } finally {
    await db.query('rollback to savepoint feed_dry');
  }
}

async function replaceItems(db, runId, items, user) {
  await db.query('delete from feed_run_item where run_id = $1', [runId]);
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    await db.query(
      `insert into feed_run_item (run_id, line_no, kind, status, key, label, field, message, occurrences, data, created_by, updated_by)
       select $1, t.line_no, t.kind, t.status, t.key, t.label, t.field, t.message, t.occurrences, t.data::jsonb, $11, $11
       from unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::int[], $10::text[])
         as t(line_no, kind, status, key, label, field, message, occurrences, data)`,
      [runId, chunk.map((x) => x.line_no), chunk.map((x) => x.kind), chunk.map((x) => x.status), chunk.map((x) => x.key || ''), chunk.map((x) => x.label && String(x.label).slice(0, 400)),
        chunk.map((x) => x.field), chunk.map((x) => x.message && String(x.message).slice(0, 1000)), chunk.map((x) => x.occurrences), chunk.map((x) => JSON.stringify(x.data || {})), user?.id ?? null],
    );
  }
}

/** Store the outcome of an evaluation on the run. */
async function saveResult(db, run, result, validation, user) {
  await replaceItems(db, run.id, result.items, user);
  const summary = { ...(run.summary || {}), notes: result.notes, columns: result.headings, sample: result.sample, validation: validation || null, changed: result.changed || 0, layout_label: result.layout.label || null };
  return one(
    db,
    `update feed_run set layout = $2, layout_version = $3, template_code = $4, date_from = $5, date_to = $6,
            total_rows = $7, matched_rows = $8, new_rows = $9, unmatched_rows = $10, ignored_rows = $11, skipped_rows = $12, error_rows = $13,
            summary = $14::jsonb, updated_at = now(), updated_by = $15
     where id = $1 returning *`,
    [run.id, result.layout.id, result.layout.version, result.template_code, result.date_from, result.date_to, result.counts.total, result.counts.matched, result.counts.new,
      result.counts.unmatched, result.counts.ignored, result.counts.skipped, result.counts.error, JSON.stringify(summary), user?.id ?? null],
  );
}

// ---------------------------------------------------------------- creating a run

/** An earlier run of the same file that still stands: a preview, or a committed run whose batch has not been deleted or rejected. */
async function standingRun(db, feedCode, profileId, hash) {
  return one(
    db,
    `select r.id from feed_run r left join import_batch b on b.id = r.batch_id
     where r.feed_code = $1 and coalesce(r.profile_id, 0) = $2 and r.file_hash = $3
       and (r.status = 'preview' or (r.status = 'committed' and (b.id is null or b.status <> all($4::text[]))))
     order by r.id limit 1`,
    [feedCode, profileId || 0, hash, DEAD_BATCH],
  );
}

/**
 * Read a file as a feed and store the preview. Nothing reaches the books.
 * input: { feed_code | profile_id, file_name, buffer, options?, origin?, source_url? }
 * -> { run, already_loaded }: when the same file was loaded before and that load still stands, the earlier run
 * comes back with already_loaded = true and nothing new is stored.
 */
export async function createRun(db, input, user) {
  const buffer = input.buffer;
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw badRequest('The file is empty', [{ path: 'file', message: 'Empty' }]);
  if (buffer.length > LIMITS.fileBytes) throw new HttpError(413, 'too_large', 'This file is larger than 25 MB.', [{ path: 'file', message: 'Too large' }]);
  let feedCode = input.feed_code;
  let profileId = null;
  let connector = null;
  if (input.profile_id) {
    const profile = await one(db, 'select id, active, name from feed_profile where id = $1', [Number(input.profile_id) || 0]);
    if (!profile) throw badRequest('That layout profile does not exist', [{ path: 'profile_id', message: 'Not found' }]);
    if (!profile.active) throw rule(`The layout profile "${profile.name}" is switched off.`);
    feedCode = 'profile';
    profileId = profile.id;
  } else {
    connector = getConnector(feedCode);
    if (!connector) throw badRequest('Choose a feed', [{ path: 'feed_code', message: 'Unknown feed' }]);
  }
  const hash = hashOf(buffer);
  // Two uploads of the same file at the same moment must not both become runs.
  await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`feed:${feedCode}:${profileId || 0}:${hash}`]);
  const earlier = await standingRun(db, feedCode, profileId, hash);
  if (earlier) return { run: await getRun(db, earlier.id), already_loaded: true };

  let run = await one(
    db,
    `insert into feed_run (feed_code, profile_id, origin, source_url, file_name, file_hash, file_size, options, content, uploaded_by, created_by, updated_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $10, $10) returning *`,
    [feedCode, profileId, input.origin === 'download' ? 'download' : 'upload', input.source_url || null, cleanName(input.file_name), hash, buffer.length,
      JSON.stringify(cleanOptions(connector, input.options)), buffer, user?.id ?? null],
  );
  const result = await work(db, run, buffer, { ignoredKeys: [] });
  const validation = connector?.kind === 'master' ? null : await dryRun(db, result, user);
  run = await saveResult(db, run, result, validation, user);
  await audit(db, user, 'feed_run', run.id, 'upload', null, {
    feed_code: run.feed_code, profile_id: run.profile_id, file_name: run.file_name, file_hash: run.file_hash, origin: run.origin, layout: run.layout,
    total_rows: run.total_rows, matched_rows: run.matched_rows, unmatched_rows: run.unmatched_rows, error_rows: run.error_rows,
  });
  return { run: await getRun(db, run.id), already_loaded: false };
}

async function lockRun(db, id) {
  const run = await one(db, 'select * from feed_run where id = $1 for update', [Number(id) || 0]);
  if (!run) throw notFound('Feed run');
  return run;
}

function expectPreview(run, verb) {
  if (run.status !== 'preview') throw rule(`This file has already been ${run.status === 'committed' ? 'loaded' : run.status}; it cannot be ${verb} again.`);
  if (!run.content) throw rule('The file of this run is no longer kept. Upload it again.');
}

/** Read the stored file again against the masters as they are now (after securities were added, say). */
export async function refreshRun(db, id, user) {
  const run = await lockRun(db, id);
  expectPreview(run, 'checked');
  const result = await work(db, run, run.content, { ignoredKeys: run.options?.ignored_keys || [] });
  const validation = getConnector(run.feed_code)?.kind === 'master' ? null : await dryRun(db, result, user);
  await saveResult(db, run, result, validation, user);
  return getRun(db, run.id);
}

// ---------------------------------------------------------------- resolving

const txnTypeExists = async (db, code) => !!(await one(db, 'select 1 as ok from txn_type where code = $1', [code]));

/**
 * Decide what unmatched items mean. `resolutions` is [{ item_id, action, security_id?, account_id?, txn_type_code? }]:
 *   instrument: 'map' (security_id) or 'ignore'      -> saved as an alias, used by every later file
 *   account:    'map' (account_id) or 'ignore'       -> saved as an alias
 *   txn_type:   'map' (txn_type_code) or 'ignore'    -> saved in the registrar transaction types
 *   row:        'ignore'                              -> this line of this file only
 * Then the file is read again. Returns the run.
 */
export async function resolveItems(db, id, resolutions, user) {
  const run = await lockRun(db, id);
  expectPreview(run, 'changed');
  if (!Array.isArray(resolutions) || !resolutions.length) throw badRequest('Say what to do with at least one row', [{ path: 'resolutions', message: 'Required' }]);
  if (resolutions.length > 2000) throw badRequest('Resolve at most 2,000 rows at a time', [{ path: 'resolutions', message: 'Too many' }]);
  const ignoredKeys = new Set(run.options?.ignored_keys || []);
  const done = [];
  for (const [i, r] of resolutions.entries()) {
    const path = `resolutions.${i}`;
    const item = await one(db, "select * from feed_run_item where id = $1 and run_id = $2 and status = 'unmatched'", [Number(r?.item_id) || 0, run.id]);
    if (!item) throw badRequest('One of these rows is no longer waiting to be resolved. Reload the page.', [{ path, message: 'Not an unmatched row of this file' }]);
    const action = r.action === 'ignore' ? 'ignore' : r.action === 'map' ? 'map' : null;
    if (!action) throw badRequest('Choose what to do with each row', [{ path, message: 'action must be map or ignore' }]);

    if (item.kind === 'row') {
      if (action !== 'ignore' || !item.data?.can_ignore) throw badRequest('This line can only be set aside', [{ path, message: 'Not allowed' }]);
      ignoredKeys.add(item.key);
      done.push({ item: item.key, action });
      continue;
    }
    if (item.kind === 'txn_type') {
      const code = action === 'map' ? String(r.txn_type_code || '').trim().toUpperCase() : null;
      if (action === 'map' && !(await txnTypeExists(db, code))) throw badRequest('Choose a transaction type', [{ path, message: 'Unknown transaction type' }]);
      await db.query(
        `insert into feed_txn_type_map (registrar, code, description, match, action, txn_type_code, created_by, updated_by) values ($1, $2, $3, 'exact', $4, $5, $6, $6)
         on conflict (registrar, upper(code)) do update set action = excluded.action, txn_type_code = excluded.txn_type_code, active = true, updated_at = now(), updated_by = excluded.updated_by`,
        [item.data.registrar, item.data.code, `Added while loading ${run.file_name || 'a file'}`, action === 'map' ? 'post' : 'ignore', code, user?.id ?? null],
      );
      done.push({ item: item.key, action, txn_type_code: code });
      continue;
    }
    const alias = item.data?.alias;
    if (!alias?.scheme || !alias?.value) throw badRequest('This row cannot be linked', [{ path, message: 'Nothing to link' }]);
    let securityId = null;
    let accountId = null;
    if (action === 'map' && item.kind === 'instrument') {
      if (item.data.group) throw badRequest('Contracts are matched by their terms. Add the contract in Securities, or set these aside.', [{ path, message: 'Cannot be linked' }]);
      securityId = (await one(db, 'select id from security where id = $1', [Number(r.security_id) || 0]))?.id;
      if (!securityId) throw badRequest('Choose a security', [{ path, message: 'Unknown security' }]);
    }
    if (action === 'map' && item.kind === 'account') {
      accountId = (await one(db, 'select id from account where id = $1', [Number(r.account_id) || 0]))?.id;
      if (!accountId) throw badRequest('Choose an account', [{ path, message: 'Unknown account' }]);
    }
    const saved = await one(
      db,
      `insert into feed_alias (kind, scheme, value, action, security_id, account_id, note, created_by, updated_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       on conflict (kind, scheme, upper(value)) do update set action = excluded.action, security_id = excluded.security_id, account_id = excluded.account_id, note = excluded.note,
         updated_at = now(), updated_by = excluded.updated_by
       returning *`,
      [item.kind, alias.scheme, alias.value, action, securityId, accountId, String(item.label || '').slice(0, 300), user?.id ?? null],
    );
    await audit(db, user, 'feed_alias', saved.id, action === 'map' ? 'link' : 'ignore', null, { kind: saved.kind, scheme: saved.scheme, value: saved.value, security_id: saved.security_id, account_id: saved.account_id });
    done.push({ item: item.key, action });
  }
  const options = { ...(run.options || {}), ignored_keys: [...ignoredKeys] };
  await db.query('update feed_run set options = $2::jsonb where id = $1', [run.id, JSON.stringify(options)]);
  await audit(db, user, 'feed_run', run.id, 'resolve', null, { resolved: done.slice(0, 200), count: done.length });
  const result = await work(db, { ...run, options }, run.content, { ignoredKeys: options.ignored_keys });
  const validation = getConnector(run.feed_code)?.kind === 'master' ? null : await dryRun(db, result, user);
  await saveResult(db, { ...run, options }, result, validation, user);
  return getRun(db, run.id);
}

/**
 * Add unmatched instruments of a price file to the security master. They go in as an import batch of the
 * "securities" template, so a checker approves them like any other new security. Returns { batch_id, rows }.
 */
export async function addSecurities(db, id, itemIds, user) {
  const run = await lockRun(db, id);
  expectPreview(run, 'changed');
  if (!Array.isArray(itemIds) || !itemIds.length) throw badRequest('Choose at least one instrument to add', [{ path: 'item_ids', message: 'Required' }]);
  if (itemIds.length > 2000) throw badRequest('Add at most 2,000 securities at a time', [{ path: 'item_ids', message: 'Too many' }]);
  const items = await many(db, "select * from feed_run_item where run_id = $1 and id = any($2::bigint[]) and kind = 'instrument' and status = 'unmatched' order by line_no", [run.id, itemIds.map((v) => Number(v) || 0)]);
  const refused = items.filter((i) => !i.data?.draft);
  if (!items.length || refused.length) {
    throw rule(
      refused.length ? `${refused.length === 1 ? 'One of these' : `${refused.length} of these`} cannot be added from this file: ${refused[0].data?.cannot_add || 'the file does not say enough.'}` : 'None of these rows is waiting to be added.',
      refused.slice(0, 20).map((i) => ({ path: `line ${i.line_no}`, message: i.data?.cannot_add || 'Cannot be added from this file' })),
    );
  }
  const exchanges = await exchangeCodes(db);
  const csv = Buffer.from(stringify([SECURITY_HEADINGS, ...items.map((i) => securityLine(i.data.draft, i.line_no, exchanges))]));
  let batch = await createBatch(db, { template_code: 'securities', file_name: `feed-${run.id}-new-securities.csv`, buffer: csv }, user);
  if (!batch.error_rows && batch.valid_rows) batch = await submitBatch(db, batch.id, user);
  const summary = { ...(run.summary || {}), security_batches: [...(run.summary?.security_batches || []), batch.id] };
  await db.query('update feed_run set summary = $2::jsonb, updated_at = now() where id = $1', [run.id, JSON.stringify(summary)]);
  await audit(db, user, 'feed_run', run.id, 'add_securities', null, { batch_id: batch.id, rows: items.length });
  return { batch_id: batch.id, status: batch.status, rows: items.length, error_rows: batch.error_rows };
}

// ---------------------------------------------------------------- commit and discard

/**
 * Load a previewed file: its matched rows become an import batch.
 * options: { accept_errors?, include_new?: 'all' | 'selected' | 'none', item_ids?, update_existing? }
 * - Rows that could not be read stop the commit until `accept_errors` says to go on without them.
 * - Transaction feeds stop while any row is unmatched: each has to be linked or set aside first.
 * - A batch whose template needs no approval (prices) is posted at once; any other is submitted for approval.
 * Not for use inside withTx: posting runs in the imports module's own transactions.
 */
export async function commitRun(id, options = {}, user) {
  const { run, batch, needsApproval } = await withTx(async (tx) => {
    const locked = await lockRun(tx, id);
    expectPreview(locked, 'loaded');
    const connector = getConnector(locked.feed_code);
    let selection = null;
    if (connector?.kind === 'master') {
      const include = ['all', 'selected', 'none'].includes(options.include_new) ? options.include_new : 'none';
      const ids = Array.isArray(options.item_ids) ? options.item_ids.slice(0, 50000).map((v) => Number(v) || 0) : [];
      const keys = include === 'selected' && ids.length
        ? (await many(tx, "select key from feed_run_item where run_id = $1 and id = any($2::bigint[]) and status = 'new'", [locked.id, ids])).map((r) => r.key)
        : [];
      selection = { include_new: include, keys, update_existing: options.update_existing === true };
    }
    const result = await work(tx, locked, locked.content, { ignoredKeys: locked.options?.ignored_keys || [], selection });
    if (connector && isStrict(connector) && result.counts.unmatched) {
      throw rule(`${result.counts.unmatched} ${result.counts.unmatched === 1 ? 'row is' : 'rows are'} not matched yet. Link each folio, scheme and transaction type, or set the row aside, before loading this file.`);
    }
    if (result.counts.error && options.accept_errors !== true) {
      throw rule(`${result.counts.error} ${result.counts.error === 1 ? 'line' : 'lines'} of this file could not be read. Correct the file and upload it again, or confirm that the rest should be loaded without ${result.counts.error === 1 ? 'it' : 'them'}.`);
    }
    if (!result.lines.length) {
      throw rule(connector?.kind === 'master'
        ? 'Nothing was chosen to add. Select the securities to add, or choose to update the ones that changed.'
        : 'This file has no rows that can be loaded: nothing in it matches the security master or the accounts here.');
    }
    if (!result.template_code) return { run: await commitPrices(tx, locked, result, options, user), batch: null, needsApproval: false };
    const template = getTemplate(result.template_code);
    const needs = await requiresApproval(tx, template);
    let created = await createBatch(tx, { template_code: result.template_code, file_name: `feed-${locked.id}-${(locked.file_name || 'file').replace(/\.[A-Za-z0-9]+$/, '')}.csv`, buffer: toCsv(result) }, user);
    // A batch with rows the template refused stays open for correction on the import screen.
    if (needs && template.postable !== false && created.valid_rows && !created.error_rows) created = await submitBatch(tx, created.id, user);
    const saved = await saveResult(tx, locked, result, { valid_rows: created.valid_rows, error_rows: created.error_rows, first_errors: [] }, user);
    const updated = await one(
      tx,
      "update feed_run set status = 'committed', batch_id = $2, committed_by = $3, committed_at = now(), content = null, updated_at = now(), updated_by = $3 where id = $1 returning *",
      [saved.id, created.id, user?.id ?? null],
    );
    await audit(tx, user, 'feed_run', updated.id, 'commit', null, {
      batch_id: created.id, template_code: result.template_code, rows: result.lines.length, unmatched_rows: result.counts.unmatched, ignored_rows: result.counts.ignored,
      skipped_rows: result.counts.skipped, error_rows: result.counts.error, accept_errors: options.accept_errors === true,
    });
    return { run: updated, batch: created, needsApproval: needs };
  });

  const template = getTemplate(run.template_code);
  if (batch && !needsApproval && template?.postable !== false && batch.valid_rows) {
    try {
      await postBatch(batch.id, user);
    } catch (err) {
      // The batch is marked failed by the imports module and can be posted again from Import history.
      await pool.query('update feed_run set error = $2 where id = $1', [run.id, String(err?.message || 'Posting failed').slice(0, 500)]);
    }
  }
  await purgeOldUnmatched(pool).catch(() => {});
  return getRun(pool, run.id);
}

/**
 * Derivative prices carry a settlement price, which no import template has a column for: they are saved with the
 * securities module's bulk price service (an upsert per security, date and source, audited there) instead of
 * becoming an import batch. There is therefore no batch to approve or to undo for these.
 */
async function commitPrices(tx, run, result, options, user) {
  const at = Object.fromEntries(result.headings.map((h, i) => [h, i]));
  const saved = await bulkSetPrices(tx, result.lines.map((line) => ({
    security_code: line[at['Security code']], date: line[at.Date], close: line[at.Close], settle: line[at['Settlement price']] || undefined, source: line[at.Source],
  })), user);
  const failed = (saved.errors || []).slice(0, 20).map((e) => ({ line: Number(result.lines[e.index]?.[at.Line]) || null, messages: [e.message] }));
  const stored = await saveResult(tx, run, result, { valid_rows: saved.inserted + saved.updated, error_rows: saved.failed, first_errors: failed }, user);
  const summary = { ...stored.summary, posted: { inserted: saved.inserted, updated: saved.updated, failed: saved.failed } };
  const updated = await one(
    tx,
    "update feed_run set status = 'committed', committed_by = $2, committed_at = now(), content = null, summary = $3::jsonb, updated_at = now(), updated_by = $2 where id = $1 returning *",
    [run.id, user?.id ?? null, JSON.stringify(summary)],
  );
  await audit(tx, user, 'feed_run', run.id, 'commit', null, {
    saved_to: 'price', inserted: saved.inserted, updated: saved.updated, failed: saved.failed, unmatched_rows: result.counts.unmatched, ignored_rows: result.counts.ignored,
    skipped_rows: result.counts.skipped, error_rows: result.counts.error, accept_errors: options.accept_errors === true,
  });
  return updated;
}

/** Throw a preview away. The file can be uploaded again. */
export async function discardRun(db, id, user) {
  const run = await lockRun(db, id);
  if (run.status === 'committed') {
    throw rule(run.batch_id
      ? `This file was loaded as import batch ${run.batch_id}. To undo it, delete that batch in Import history.`
      : 'This file has been loaded. Its prices were saved directly; correct a price on the price screen or load a corrected file.');
  }
  if (run.status !== 'preview') throw rule('This run has already been discarded.');
  await db.query("update feed_run set status = 'discarded', content = null, discarded_by = $2, discarded_at = now(), updated_at = now(), updated_by = $2 where id = $1", [run.id, user?.id ?? null]);
  await audit(db, user, 'feed_run', run.id, 'discard', { status: 'preview' }, { status: 'discarded' });
  return getRun(db, run.id);
}

/**
 * The list of instruments a committed price file had that are not in the master is kept for a while and then
 * dropped (the counts on the run stay): three daily files are some twenty thousand such rows a day.
 */
export async function purgeOldUnmatched(db) {
  const days = Number(await getParam(db, 'feeds_unmatched_keep_days', 30)) || 30;
  const priceFeeds = allConnectors().filter((c) => c.kind === 'price' || c.kind === 'derivative_price').map((c) => c.code);
  const { rowCount } = await db.query(
    `delete from feed_run_item i using feed_run r
     where r.id = i.run_id and r.status in ('committed', 'discarded') and r.feed_code = any($1::text[]) and i.kind = 'instrument' and i.status = 'unmatched'
       and coalesce(r.committed_at, r.discarded_at) < now() - make_interval(days => $2)`,
    [priceFeeds, days],
  );
  return rowCount;
}

// ---------------------------------------------------------------- reading

const RUN_COLUMNS = `r.id, r.feed_code, r.profile_id, r.layout, r.layout_version, r.origin, r.source_url, r.file_name, r.file_hash, r.file_size, r.date_from, r.date_to, r.status,
  r.total_rows, r.matched_rows, r.new_rows, r.unmatched_rows, r.ignored_rows, r.skipped_rows, r.error_rows, r.template_code, r.batch_id, r.options, r.summary, r.error,
  r.uploaded_by, r.uploaded_at, r.committed_by, r.committed_at, r.discarded_by, r.discarded_at, (r.content is not null) as has_file`;

const RUN_SELECT = `
  select ${RUN_COLUMNS}, uu.name as uploaded_by_name, cu.name as committed_by_name, p.name as profile_name,
         b.status as batch_status, b.valid_rows as batch_valid_rows, b.error_rows as batch_error_rows, b.posted_rows as batch_posted_rows, b.skipped_rows as batch_skipped_rows,
         t.name as template_name, t.target as template_target
  from feed_run r
  left join app_user uu on uu.id = r.uploaded_by
  left join app_user cu on cu.id = r.committed_by
  left join feed_profile p on p.id = r.profile_id
  left join import_batch b on b.id = r.batch_id
  left join import_template t on t.code = r.template_code`;

function shapeRun(r) {
  const connector = getConnector(r.feed_code);
  return {
    ...r,
    feed_name: connector ? connector.name : r.profile_name ? `Profile: ${r.profile_name}` : r.feed_code,
    kind: connector ? connector.kind : 'profile',
    strict: connector ? isStrict(connector) : false,
    // A committed run whose batch was deleted or rejected no longer stands: the same file may be loaded again.
    stands: r.status === 'preview' || (r.status === 'committed' && !DEAD_BATCH.includes(r.batch_status)),
  };
}

/** (pool ok) One run with names, its batch's status and counts of its items by kind and status. 404. */
export async function getRun(db, id) {
  const run = await one(db, `${RUN_SELECT} where r.id = $1`, [Number(id) || 0]);
  if (!run) throw notFound('Feed run');
  const item_counts = await many(db, 'select kind, status, count(*)::int as items, sum(occurrences)::int as lines from feed_run_item where run_id = $1 group by kind, status order by kind, status', [run.id]);
  const connector = getConnector(run.feed_code);
  return { ...shapeRun(run), item_counts, connector: connector ? publicConnector(connector) : null };
}

/** (pool ok) Runs, newest first. Filters: feed_code, status, origin, from, to (upload dates), q (file name). */
export async function listRuns(db, filters = {}) {
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (filters.feed_code) where.push(`r.feed_code = ${add(String(filters.feed_code).slice(0, 100))}`);
  if (filters.status) where.push(`r.status = ${add(String(filters.status).slice(0, 20))}`);
  if (filters.origin) where.push(`r.origin = ${add(String(filters.origin).slice(0, 20))}`);
  if (filters.from) where.push(`r.uploaded_at >= ${add(filters.from)}::date`);
  if (filters.to) where.push(`r.uploaded_at < ${add(filters.to)}::date + 1`);
  if (filters.q) where.push(`r.file_name ilike ${add(`%${String(filters.q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`)}`);
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from feed_run r ${w}`, params)).n;
  const rows = await many(db, `${RUN_SELECT} ${w} order by r.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows: rows.map((r) => ({ ...shapeRun(r), summary: undefined })), total, page, pageSize };
}

/** (pool ok) Items of a run. Filters: status (comma list), kind, q (label), page, pageSize. */
export async function listItems(db, runId, filters = {}) {
  const params = [Number(runId) || 0];
  let w = 'where run_id = $1';
  if (filters.status) {
    params.push(String(filters.status).split(',').slice(0, 10));
    w += ` and status = any($${params.length}::text[])`;
  }
  if (filters.kind) {
    params.push(String(filters.kind).split(',').slice(0, 10));
    w += ` and kind = any($${params.length}::text[])`;
  }
  if (filters.q) {
    params.push(`%${String(filters.q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`);
    w += ` and (label ilike $${params.length} or key ilike $${params.length})`;
  }
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from feed_run_item ${w}`, params)).n;
  const rows = await many(db, `select id, run_id, line_no, kind, status, key, label, field, message, occurrences, data from feed_run_item ${w} order by line_no nulls last, id limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

const STATUS_WORDS = { unmatched: 'Not matched', new: 'Not in the master', error: 'Could not be read', ignored: 'Set aside', skipped: 'Left out', loaded: 'Chosen to add' };

/** (pool ok) Every item of a run as CSV text: what was not loaded and why. Cells are made safe for spreadsheets. */
export async function itemsCsv(db, runId) {
  const run = await one(db, 'select id from feed_run where id = $1', [Number(runId) || 0]);
  if (!run) throw notFound('Feed run');
  const rows = await many(db, 'select line_no, kind, status, key, label, field, message, occurrences from feed_run_item where run_id = $1 order by line_no nulls last, id', [run.id]);
  return stringify(safeRows([
    ['Line', 'What', 'Outcome', 'Identifier', 'Description', 'Field', 'Reason', 'Lines affected'],
    ...rows.map((r) => [r.line_no ?? '', r.kind.replace('_', ' '), STATUS_WORDS[r.status] || r.status, r.key, r.label ?? '', r.field ?? '', r.message ?? '', r.occurrences]),
  ]));
}

// ---------------------------------------------------------------- aliases

/** (pool ok) Saved links between feed identifiers and securities or accounts. */
export async function listAliases(db, filters = {}) {
  const params = [];
  const where = [];
  if (filters.kind) {
    params.push(String(filters.kind));
    where.push(`fa.kind = $${params.length}`);
  }
  if (filters.q) {
    params.push(`%${String(filters.q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(fa.value ilike $${params.length} or fa.note ilike $${params.length} or s.code ilike $${params.length} or a.code ilike $${params.length})`);
  }
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
  const from = 'from feed_alias fa left join security s on s.id = fa.security_id left join account a on a.id = fa.account_id left join app_user u on u.id = fa.updated_by';
  const total = (await one(db, `select count(*)::int as n ${from} ${w}`, params)).n;
  const rows = await many(
    db,
    `select fa.id, fa.kind, fa.scheme, fa.value, fa.action, fa.security_id, fa.account_id, fa.note, fa.updated_at, s.code as security_code, s.name as security_name,
            a.code as account_code, a.name as account_name, u.name as updated_by_name
     ${from} ${w} order by fa.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`,
    params,
  );
  return { rows, total, page, pageSize };
}

/** Remove a saved link. Later files show that identifier as unmatched again. */
export async function deleteAlias(db, id, user) {
  const existing = await one(db, 'delete from feed_alias where id = $1 returning *', [Number(id) || 0]);
  if (!existing) throw notFound('Saved link');
  await audit(db, user, 'feed_alias', existing.id, 'delete', { kind: existing.kind, scheme: existing.scheme, value: existing.value, action: existing.action, security_id: existing.security_id, account_id: existing.account_id }, null);
}
