import { requireRole, hasRole } from '../auth.js';
import { insert, one, update, withTx } from '../db.js';
import { asyncHandler, badRequest, forbidden, notFound, rule } from '../http.js';
import { audit } from './audit.js';
import { forgetVisibility, visibility } from './coverage.js';
import { isDate } from './dates.js';
import { everApproved, makersSinceApproval, mayDecideOn } from './params.js';
import { bidxColumn, encryptedColumns, isMasked, mask, revealRow, revealValue, searchKeys } from './sensitive.js';

const registry = new Map();

/** Every registered resource definition, for /api/meta/resources. */
export const allResources = () => [...registry.values()];
export const getResource = (name) => registry.get(name);
export const clearResources = () => registry.clear();

const DEFAULT_WRITE = ['admin', 'operations'];
const APPROVER = ['checker'];

function coerce(field, value, errors) {
  const fail = (message) => {
    errors.push({ path: field.name, message });
    return undefined;
  };
  if (value === '' || value === undefined) value = null;
  if (value === null) {
    if (field.required) return fail('Required');
    return null;
  }
  switch (field.type) {
    case 'integer':
    case 'ref': {
      const n = Number(value);
      return Number.isInteger(n) ? n : fail('Must be a whole number');
    }
    case 'decimal': {
      const s = String(value).trim();
      return /^-?\d+(\.\d+)?$/.test(s) ? s : fail('Must be a number');
    }
    case 'date':
      return isDate(value) ? value : fail('Must be a date (YYYY-MM-DD)');
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 'false') return value === 'true';
      return fail('Must be true or false');
    case 'select': {
      const allowed = (field.options || []).map((o) => String(o.value));
      return allowed.includes(String(value)) ? value : fail(`Must be one of: ${allowed.join(', ')}`);
    }
    case 'json':
      return typeof value === 'string' ? value : JSON.stringify(value);
    default:
      if (typeof value === 'object') return fail('Must be text');
      return String(value);
  }
}

// Columns the engine itself owns. A resource may list them only as read-only fields, so no request body can set them.
const ENGINE_COLUMNS = new Set(['id', 'created_at', 'created_by', 'updated_at', 'updated_by', 'approval_status', 'approved_by', 'approved_at', 'rejection_reason']);
const IDENT = /^[a-z_][a-z0-9_]*$/;

function checkDefinition(def) {
  if (!IDENT.test(def.table)) throw new Error(`Resource "${def.name}": unsafe table name`);
  if (!/^[a-z][a-z0-9-]*$/.test(def.name)) throw new Error(`Resource "${def.name}": unsafe resource name`);
  for (const f of def.fields) {
    if (!IDENT.test(f.name)) throw new Error(`Resource "${def.name}": unsafe field name "${f.name}"`);
    if (ENGINE_COLUMNS.has(f.name) && !f.readOnly) throw new Error(`Resource "${def.name}": field "${f.name}" is managed by the engine and must be readOnly`);
  }
  for (const f of [...(def.searchFields || []), def.labelField, def.defaultSort].filter(Boolean)) {
    if (!IDENT.test(f)) throw new Error(`Resource "${def.name}": unsafe column "${f}"`);
  }
  for (const name of Object.keys(def.computed || {})) if (!IDENT.test(name)) throw new Error(`Resource "${def.name}": unsafe computed column "${name}"`);
}

// ---- per-client isolation (see lib/access.js) ----

const SCOPE_TABLES = { account: 'account', owner: 'owner', family_group: 'family_group' };
const SCOPE_COLUMNS = { account_id: 'account', owner_id: 'owner', family_group_id: 'family_group' };
const VIS_KEY = { account: 'accountIds', owner: 'ownerIds', family_group: 'familyGroupIds' };

/**
 * How rows of a resource map to clients, as a list of { kind, column }.
 * `scope: false` on the definition switches isolation off (reference data). `scope: { kind, column }` (or an array
 * of them), or `scope: { where(vis, add, alias) }` for anything else, sets it explicitly. Otherwise it is inferred:
 * the account, owner and family_group tables themselves, and any resource with an account_id, owner_id or
 * family_group_id field. A row whose reference is empty belongs to no client and stays visible.
 */
export function scopeOf(def) {
  if (def.scope === false) return null;
  if (def.scope) return def.scope.where ? def.scope : [def.scope].flat();
  const own = Object.entries(SCOPE_TABLES).find(([, table]) => table === def.table);
  if (own) return [{ kind: own[0], column: 'id' }];
  const found = def.fields.filter((f) => SCOPE_COLUMNS[f.name]).map((f) => ({ kind: SCOPE_COLUMNS[f.name], column: f.name }));
  return found.length ? found : null;
}

/** SQL condition limiting rows of `def` to what `vis` covers, or null when nothing needs limiting. `add(value)` binds a parameter. */
export function scopeCondition(def, vis, add, alias = 't') {
  const scope = scopeOf(def);
  if (!scope || !vis.restricted) return null;
  if (scope.where) return scope.where(vis, add, alias);
  return scope.map(({ kind, column }) => {
    if (!VIS_KEY[kind] || !IDENT.test(column)) throw new Error(`Resource "${def.name}": bad scope`);
    const col = `${alias}."${column}"`;
    const inside = `${col} = any(${add(vis[VIS_KEY[kind]])}::bigint[])`;
    return column === 'id' ? inside : `(${col} is null or ${inside})`;
  }).join(' and ');
}

/**
 * True when the row with this id exists and is inside the user's coverage. `fresh` works the coverage out again
 * (inside the caller's transaction), for a row that was just created or changed.
 */
export async function rowVisible(db, def, user, id, { fresh = false } = {}) {
  if (!scopeOf(def)) return true;
  if (fresh) forgetVisibility(user);
  const vis = await visibility(db, user);
  const params = [id];
  const cond = scopeCondition(def, vis, (v) => { params.push(v); return `$${params.length}`; });
  if (!cond) return true;
  return !!(await one(db, `select 1 as ok from ${def.table} t where t.id = $1 and ${cond}`, params));
}

// ---- sensitive fields ----

/**
 * Fields marked `sensitive: true` (tax ids, bank account numbers...) are masked to their last four characters in
 * lists and lookups for everyone, and on the single-record route for users who cannot edit the resource.
 * Sensitive dates (dates of birth) are left out of lists and shown only to users who can edit.
 */
function maskRow(def, row, { full = false, list = false } = {}) {
  if (!def.sensitiveFields.length || !row) return row;
  for (const f of def.sensitiveFields) {
    if (!(f.name in row)) continue;
    if (f.type === 'text' || f.type === 'textarea') {
      if (list || !full) row[f.name] = mask(row[f.name]);
    } else if (!full) row[f.name] = null;
  }
  return row;
}

const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
/** Whole, bounded page numbers: these two values are written into the SQL text. */
export function paging(q, { maxPageSize = 500, defaultPageSize = 50 } = {}) {
  const whole = (v, fallback, max) => {
    const n = Number.parseInt(single(v), 10);
    return Number.isSafeInteger(n) && n >= 1 ? Math.min(max, n) : fallback;
  };
  return { page: whole(q.page, 1, 1000000), pageSize: whole(q.pageSize, defaultPageSize, maxPageSize) };
}

const escapeLike = (q) => String(q).replace(/[\\%_]/g, '\\$&');

/** Validate and coerce a request body against a resource's fields. */
export function parseBody(def, body, { partial = false } = {}) {
  const errors = [];
  const data = {};
  for (const field of def.fields) {
    if (field.readOnly) continue;
    const present = Object.prototype.hasOwnProperty.call(body ?? {}, field.name);
    if (!present) {
      if (partial) continue;
      if (field.default !== undefined) {
        data[field.name] = field.type === 'json' && typeof field.default !== 'string' ? JSON.stringify(field.default) : field.default;
        continue;
      }
      if (field.required) errors.push({ path: field.name, message: 'Required' });
      continue;
    }
    const v = coerce(field, body[field.name], errors);
    if (v !== undefined) data[field.name] = v;
  }
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  return data;
}

function listQuery(def, rawQuery, vis) {
  const q = Object.fromEntries(Object.entries(rawQuery).map(([k, v]) => [k, single(v)]));
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  const fieldNames = new Set(def.fields.map((f) => f.name));
  const sensitive = new Set(def.sensitiveFields.map((f) => f.name));
  const encrypted = new Set(def.encryptedFields);
  // An encrypted column is found through its blind index: the whole value, ignoring case and surrounding spaces.
  // Rows that are not encrypted yet (no index) are compared as text, so a search works before and after db:encrypt.
  const matchEncrypted = (f, value) => {
    const text = String(value).slice(0, 200);
    return `(t."${bidxColumn(f)}" = any(${add(searchKeys(def.table, f, text))}::text[]) or (t."${bidxColumn(f)}" is null and lower(t."${f}"::text) = ${add(text.trim().toLowerCase())}))`;
  };
  if (q.q && def.searchFields?.length) {
    const term = String(q.q).slice(0, 200);
    let like = null;
    let exact = null;
    // A masked column is only ever matched in full, so that it cannot be read out one character at a time.
    where.push(`(${def.searchFields.map((f) => {
      if (encrypted.has(f)) return matchEncrypted(f, term);
      if (sensitive.has(f)) return `lower(t."${f}"::text) = ${(exact ??= add(term.trim().toLowerCase()))}`;
      return `t."${f}"::text ilike ${(like ??= add(`%${escapeLike(term)}%`))}`;
    }).join(' or ')})`);
  }
  for (const [k, v] of Object.entries(q)) {
    if (v === '' || v === undefined) continue;
    if (k === 'approval_status' && def.approval) where.push(`t.approval_status = ${add(v)}`);
    else if (k === 'id') where.push(`t.id = ${add(Number.isSafeInteger(Number(v)) ? Number(v) : 0)}`);
    else if (encrypted.has(k)) where.push(matchEncrypted(k, v));
    else if (fieldNames.has(k)) where.push(`t."${k}" = ${add(v)}`);
  }
  if (def.baseWhere) where.push(def.baseWhere);
  const scoped = scopeCondition(def, vis, add);
  if (scoped) where.push(scoped);
  const sortable = new Set(['id', 'created_at', 'updated_at', ...[...fieldNames].filter((f) => !sensitive.has(f))]);
  const fallbackSort = def.defaultSort || def.labelField || 'id';
  // Encrypted text has no meaningful order.
  const sort = sortable.has(q.sort) ? q.sort : encrypted.has(fallbackSort) ? 'id' : fallbackSort;
  const dir = String(q.dir).toLowerCase() === 'desc' ? 'desc' : 'asc';
  return { where: where.length ? `where ${where.join(' and ')}` : '', params, order: `order by t."${sort}" ${dir}, t.id ${dir}` };
}

/** SQL expression giving a human label for a row of this resource. */
export function labelExpr(def, alias = 't') {
  if (def.labelSql) return def.labelSql.replaceAll('t.', `${alias}.`);
  return `${alias}."${def.labelField || 'name'}"::text`;
}

/**
 * Register CRUD routes for a resource definition (see docs/architecture.md).
 * Hooks (all optional, all async): beforeSave(db, data, { user, existing }),
 * afterSave(db, row, { user, existing }), beforeDelete(db, row, { user }),
 * beforeDecide(db, row, { user, decision }) (approve and reject, after the maker check), afterApprove(db, row, { user }).
 * Every create or edit of a maker-checker record must be audited with action 'create' or 'update': that is how
 * the engine knows who the makers are (see makersSinceApproval in lib/params.js).
 * `scope` (per-client isolation, see scopeOf), `readRoles` (who may read; default everyone signed in), and
 * `sensitive: true` on a field (masked in lists, see maskRow) are the security-relevant options.
 * Other optional keys: hidden (no navigation link; the routes and the generic screens still work),
 * computed ({ column: sql } read-only columns added to reads), baseWhere, defaultSort, labelSql, noDelete.
 */
export function registerResource(router, def) {
  if (registry.has(def.name)) throw new Error(`Duplicate resource "${def.name}"`);
  checkDefinition(def);
  def.sensitiveFields = def.fields.filter((f) => f.sensitive);
  // Sensitive text is stored encrypted (lib/sensitive.js). A new sensitive text field must be added there, with its
  // blind-index column, before it can be used: this stops one from being stored in clear by oversight.
  def.encryptedFields = def.sensitiveFields.filter((f) => f.type === 'text' || f.type === 'textarea').map((f) => f.name);
  for (const name of def.encryptedFields) {
    if (!encryptedColumns(def.table).includes(name)) throw new Error(`Resource "${def.name}": sensitive field "${name}" is not listed in ENCRYPTED_COLUMNS (lib/sensitive.js)`);
  }
  const reveal = (row) => revealRow(def.table, row);
  registry.set(def.name, def);
  const writeRoles = def.writeRoles || DEFAULT_WRITE;
  const outsideCoverage = () => forbidden('This is outside your coverage');
  // Sensitive text that comes back still masked (a form filled from a list row) means "unchanged", never a new value.
  const dropMasked = (data, existing) => {
    for (const f of def.sensitiveFields) {
      if (!isMasked(data[f.name])) continue;
      if (existing && data[f.name] === mask(existing[f.name])) delete data[f.name];
      else throw badRequest('Some fields are not valid', [{ path: f.name, message: 'Enter the full value' }]);
    }
  };
  const base = `/${def.name}`;
  const refJoins = def.fields.filter((f) => f.type === 'ref');

  const selectWithLabels = () => {
    const cols = ['t.*'];
    const joins = [];
    const hiddenLabels = []; // labels that come from an encrypted column of the referenced table
    refJoins.forEach((f, i) => {
      const target = registry.get(f.resource);
      if (!target) return;
      const labelColumn = target.labelField || 'name';
      if (!target.labelSql && target.encryptedFields?.includes(labelColumn)) hiddenLabels.push({ field: f.name, table: target.table, column: labelColumn });
      // `<field>_label` is what the frontend reads; `<field>__label` is kept for older callers.
      cols.push(`${labelExpr(target, `r${i}`)} as "${f.name}_label"`);
      cols.push(`${labelExpr(target, `r${i}`)} as "${f.name}__label"`);
      joins.push(`left join ${target.table} r${i} on r${i}.id = t."${f.name}"`);
    });
    // `computed: { name: 'sql using t.' }` adds read-only columns to list and single reads (e.g. a label for a
    // reference that is not a plain `ref`, such as a scope that may point at different tables).
    for (const [name, sql] of Object.entries(def.computed || {})) cols.push(`(${sql}) as "${name}"`);
    return { cols: cols.join(', '), joins: joins.join(' '), hiddenLabels };
  };
  /** A row as read from the database, made readable: own columns decrypted, labels of encrypted columns masked. */
  const readable = (row, hiddenLabels = []) => {
    if (!row) return row;
    reveal(row);
    for (const { field, table, column } of hiddenLabels) {
      const label = mask(revealValue(table, column, row[`${field}_label`]));
      row[`${field}_label`] = label;
      row[`${field}__label`] = label;
    }
    return row;
  };

  // `readRoles` limits who may read a resource at all (default: every signed-in user).
  const readGuard = def.readRoles ? requireRole(...def.readRoles) : (req, res, next) => next();

  router.get(base, readGuard, asyncHandler(async (req, res) => {
    const db = req.db;
    const { where, params, order } = listQuery(def, req.query, await visibility(db, req.user));
    if (req.query.lookup) {
      const labelColumn = def.labelField || 'name';
      const hidden = !def.labelSql && def.encryptedFields.includes(labelColumn);
      const { rows } = await db.query(`select t.id, ${labelExpr(def)} as label from ${def.table} t ${where} order by ${hidden ? 1 : 2} limit 50`, params);
      if (hidden) rows.forEach((r) => { r.label = revealValue(def.table, labelColumn, r.label); });
      if (!def.labelSql && def.sensitiveFields.some((f) => f.name === labelColumn)) rows.forEach((r) => { r.label = mask(r.label); });
      return res.json(rows);
    }
    const { page, pageSize } = paging(req.query);
    const { cols, joins, hiddenLabels } = selectWithLabels();
    const total = (await db.query(`select count(*)::int as n from ${def.table} t ${where}`, params)).rows[0].n;
    const { rows } = await db.query(
      `select ${cols} from ${def.table} t ${joins} ${where} ${order} limit ${pageSize} offset ${(page - 1) * pageSize}`,
      params,
    );
    rows.forEach((r) => maskRow(def, readable(r, hiddenLabels), { list: true }));
    res.json({ rows, total, page, pageSize });
  }));

  router.get(`${base}/:id`, asyncHandler(async (req, res, next) => {
    // Let module routes such as /securities/search or /prices/missing through.
    if (!/^\d+$/.test(req.params.id)) return next();
    if (def.readRoles && !hasRole(req.user, ...def.readRoles)) throw forbidden();
    const { cols, joins, hiddenLabels } = selectWithLabels();
    const id = Number(req.params.id) || 0;
    const row = readable(await one(req.db, `select ${cols} from ${def.table} t ${joins} where t.id = $1`, [id]), hiddenLabels);
    // Outside the user's coverage looks exactly like "does not exist".
    if (!row || !(await rowVisible(req.db, def, req.user, id))) throw notFound(def.label);
    res.json(maskRow(def, row, { full: hasRole(req.user, ...writeRoles) }));
  }));

  router.post(base, requireRole(...writeRoles), asyncHandler(async (req, res) => {
    const data = parseBody(def, req.body);
    dropMasked(data, null);
    const row = await withTx(async (tx) => {
      if (def.beforeSave) await def.beforeSave(tx, data, { user: req.user, existing: null });
      data.created_by = req.user.id;
      data.updated_by = req.user.id;
      if (def.approval) data.approval_status = 'pending';
      const created = await insert(tx, def.table, data);
      // A user limited to some clients cannot create records for anyone else.
      if (!(await rowVisible(tx, def, req.user, created.id, { fresh: true }))) throw outsideCoverage();
      if (def.afterSave) await def.afterSave(tx, created, { user: req.user, existing: null });
      await audit(tx, req.user, def.table, created.id, 'create', null, created);
      return created;
    });
    res.status(201).json(row);
  }));

  router.put(`${base}/:id`, requireRole(...writeRoles), asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const data = parseBody(def, req.body, { partial: true });
    const row = await withTx(async (tx) => {
      const existing = reveal(await one(tx, `select * from ${def.table} where id = $1 for update`, [id]));
      if (!existing || !(await rowVisible(tx, def, req.user, id))) throw notFound(def.label);
      dropMasked(data, existing);
      if (def.beforeSave) await def.beforeSave(tx, data, { user: req.user, existing });
      data.updated_by = req.user.id;
      if (def.approval) {
        data.approval_status = 'pending';
        data.approved_by = null;
        data.approved_at = null;
        data.rejection_reason = null;
      }
      const updated = await update(tx, def.table, id, data);
      // ...and cannot move a record to a client outside their coverage.
      if (!(await rowVisible(tx, def, req.user, id, { fresh: true }))) throw outsideCoverage();
      if (def.afterSave) await def.afterSave(tx, updated, { user: req.user, existing });
      await audit(tx, req.user, def.table, id, 'update', existing, updated);
      return updated;
    });
    res.json(row);
  }));

  router.delete(`${base}/:id`, requireRole(...writeRoles), asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    await withTx(async (tx) => {
      const existing = reveal(await one(tx, `select * from ${def.table} where id = $1 for update`, [id]));
      if (!existing || !(await rowVisible(tx, def, req.user, id))) throw notFound(def.label);
      if (def.noDelete) throw rule(`${def.labelPlural || def.label} cannot be deleted`);
      if (def.beforeDelete) await def.beforeDelete(tx, existing, { user: req.user });
      await tx.query(`delete from ${def.table} where id = $1`, [id]);
      await audit(tx, req.user, def.table, id, 'delete', existing, null);
    });
    res.status(204).end();
  }));

  if (def.approval) {
    const decide = (decision) => asyncHandler(async (req, res) => {
      const id = Number(req.params.id) || 0;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
      if (decision === 'rejected' && !reason) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
      const row = await withTx(async (tx) => {
        const existing = reveal(await one(tx, `select * from ${def.table} where id = $1 for update`, [id]));
        if (!existing || !(await rowVisible(tx, def, req.user, id))) throw notFound(def.label);
        if (existing.approval_status !== 'pending') throw rule(`This ${def.label.toLowerCase()} is not waiting for approval`);
        // Nobody who created or edited the record since it was last approved may decide on it: not the last
        // editor, and not an earlier one whose change is still part of what is being approved.
        const makers = [existing.updated_by, ...((await everApproved(tx, def.table, id)) ? [] : [existing.created_by]), ...(await makersSinceApproval(tx, def.table, id))];
        if (!(await mayDecideOn(tx, req.user, makers))) throw forbidden('You cannot approve or reject your own change');
        if (def.beforeDecide) await def.beforeDecide(tx, existing, { user: req.user, decision });
        const updated = reveal(await one(
          tx,
          `update ${def.table} set approval_status = $2, approved_by = $3, approved_at = now(), rejection_reason = $4 where id = $1 returning *`,
          [id, decision, req.user.id, decision === 'rejected' ? reason : null],
        ));
        if (decision === 'approved' && def.afterApprove) await def.afterApprove(tx, updated, { user: req.user });
        await audit(tx, req.user, def.table, id, decision === 'approved' ? 'approve' : 'reject', existing, updated);
        return updated;
      });
      res.json(row);
    });
    const approverOnly = (req, res, next) => (hasRole(req.user, ...APPROVER) ? next() : next(forbidden('Only a checker can approve or reject')));
    approverOnly.roles = ['admin', ...APPROVER];
    router.post(`${base}/:id/approve`, approverOnly, decide('approved'));
    router.post(`${base}/:id/reject`, approverOnly, decide('rejected'));
  }
}

/** Shape sent to the frontend: definitions without functions or SQL. */
export function publicResource(def) {
  return {
    name: def.name,
    label: def.label,
    labelPlural: def.labelPlural || `${def.label}s`,
    group: def.group || 'Reference',
    labelField: def.labelField || 'name',
    approval: !!def.approval,
    noDelete: !!def.noDelete,
    hidden: !!def.hidden,
    writeRoles: def.writeRoles || DEFAULT_WRITE,
    fields: def.fields.map(({ name, label, type, required, options, resource, readOnly, list, help, sensitive, priority, default: dflt }) => ({
      name, label, type, required: !!required, options, resource, readOnly: !!readOnly, list: list !== false, help, default: dflt,
      ...(sensitive ? { sensitive: true } : {}),
      // Where the column stands when a list has more columns than fit (lower is kept first); see docs/architecture.md.
      ...(Number.isFinite(priority) ? { priority } : {}),
    })),
  };
}
