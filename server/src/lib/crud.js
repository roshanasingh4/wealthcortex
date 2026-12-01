import { requireRole, hasRole } from '../auth.js';
import { insert, one, update, withTx } from '../db.js';
import { asyncHandler, badRequest, forbidden, notFound, rule } from '../http.js';
import { audit } from './audit.js';
import { isDate } from './dates.js';
import { mayDecideOn } from './params.js';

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
      return String(value);
  }
}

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

function listQuery(def, q) {
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  const fieldNames = new Set(def.fields.map((f) => f.name));
  if (q.q && def.searchFields?.length) {
    const p = add(`%${q.q}%`);
    where.push(`(${def.searchFields.map((f) => `t."${f}"::text ilike ${p}`).join(' or ')})`);
  }
  for (const [k, v] of Object.entries(q)) {
    if (v === '' || v === undefined) continue;
    if (k === 'approval_status' && def.approval) where.push(`t.approval_status = ${add(v)}`);
    else if (k === 'id') where.push(`t.id = ${add(Number(v))}`);
    else if (fieldNames.has(k)) where.push(`t."${k}" = ${add(v)}`);
  }
  if (def.baseWhere) where.push(def.baseWhere);
  const sortable = new Set(['id', 'created_at', 'updated_at', ...fieldNames]);
  const sort = sortable.has(q.sort) ? q.sort : def.defaultSort || def.labelField || 'id';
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
 * afterSave(db, row, { user, existing }), beforeDelete(db, row, { user }).
 * Other optional keys: hidden (no navigation link; the routes and the generic screens still work),
 * computed ({ column: sql } read-only columns added to reads), baseWhere, defaultSort, labelSql, noDelete.
 */
export function registerResource(router, def) {
  if (registry.has(def.name)) throw new Error(`Duplicate resource "${def.name}"`);
  registry.set(def.name, def);
  const writeRoles = def.writeRoles || DEFAULT_WRITE;
  const base = `/${def.name}`;
  const refJoins = def.fields.filter((f) => f.type === 'ref');

  const selectWithLabels = () => {
    const cols = ['t.*'];
    const joins = [];
    refJoins.forEach((f, i) => {
      const target = registry.get(f.resource);
      if (!target) return;
      // `<field>_label` is what the frontend reads; `<field>__label` is kept for older callers.
      cols.push(`${labelExpr(target, `r${i}`)} as "${f.name}_label"`);
      cols.push(`${labelExpr(target, `r${i}`)} as "${f.name}__label"`);
      joins.push(`left join ${target.table} r${i} on r${i}.id = t."${f.name}"`);
    });
    // `computed: { name: 'sql using t.' }` adds read-only columns to list and single reads (e.g. a label for a
    // reference that is not a plain `ref`, such as a scope that may point at different tables).
    for (const [name, sql] of Object.entries(def.computed || {})) cols.push(`(${sql}) as "${name}"`);
    return { cols: cols.join(', '), joins: joins.join(' ') };
  };

  router.get(base, asyncHandler(async (req, res) => {
    const db = req.db;
    const { where, params, order } = listQuery(def, req.query);
    if (req.query.lookup) {
      const { rows } = await db.query(`select t.id, ${labelExpr(def)} as label from ${def.table} t ${where} order by 2 limit 50`, params);
      return res.json(rows);
    }
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 50));
    const { cols, joins } = selectWithLabels();
    const total = (await db.query(`select count(*)::int as n from ${def.table} t ${where}`, params)).rows[0].n;
    const { rows } = await db.query(
      `select ${cols} from ${def.table} t ${joins} ${where} ${order} limit ${pageSize} offset ${(page - 1) * pageSize}`,
      params,
    );
    res.json({ rows, total, page, pageSize });
  }));

  router.get(`${base}/:id`, asyncHandler(async (req, res, next) => {
    // Let module routes such as /securities/search or /prices/missing through.
    if (!/^\d+$/.test(req.params.id)) return next();
    const { cols, joins } = selectWithLabels();
    const row = await one(req.db, `select ${cols} from ${def.table} t ${joins} where t.id = $1`, [Number(req.params.id) || 0]);
    if (!row) throw notFound(def.label);
    res.json(row);
  }));

  router.post(base, requireRole(...writeRoles), asyncHandler(async (req, res) => {
    const data = parseBody(def, req.body);
    const row = await withTx(async (tx) => {
      if (def.beforeSave) await def.beforeSave(tx, data, { user: req.user, existing: null });
      data.created_by = req.user.id;
      data.updated_by = req.user.id;
      if (def.approval) data.approval_status = 'pending';
      const created = await insert(tx, def.table, data);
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
      const existing = await one(tx, `select * from ${def.table} where id = $1 for update`, [id]);
      if (!existing) throw notFound(def.label);
      if (def.beforeSave) await def.beforeSave(tx, data, { user: req.user, existing });
      data.updated_by = req.user.id;
      if (def.approval) {
        data.approval_status = 'pending';
        data.approved_by = null;
        data.approved_at = null;
        data.rejection_reason = null;
      }
      const updated = await update(tx, def.table, id, data);
      if (def.afterSave) await def.afterSave(tx, updated, { user: req.user, existing });
      await audit(tx, req.user, def.table, id, 'update', existing, updated);
      return updated;
    });
    res.json(row);
  }));

  router.delete(`${base}/:id`, requireRole(...writeRoles), asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    await withTx(async (tx) => {
      const existing = await one(tx, `select * from ${def.table} where id = $1 for update`, [id]);
      if (!existing) throw notFound(def.label);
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
      if (!hasRole(req.user, ...APPROVER)) throw forbidden('Only a checker can approve or reject');
      const reason = req.body?.reason;
      if (decision === 'rejected' && !reason) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
      const row = await withTx(async (tx) => {
        const existing = await one(tx, `select * from ${def.table} where id = $1 for update`, [id]);
        if (!existing) throw notFound(def.label);
        if (existing.approval_status !== 'pending') throw rule(`This ${def.label.toLowerCase()} is not waiting for approval`);
        if (!(await mayDecideOn(tx, req.user, existing.updated_by))) throw forbidden('You cannot approve or reject your own change');
        const updated = await one(
          tx,
          `update ${def.table} set approval_status = $2, approved_by = $3, approved_at = now(), rejection_reason = $4 where id = $1 returning *`,
          [id, decision, req.user.id, decision === 'rejected' ? reason : null],
        );
        if (decision === 'approved' && def.afterApprove) await def.afterApprove(tx, updated, { user: req.user });
        await audit(tx, req.user, def.table, id, decision === 'approved' ? 'approve' : 'reject', existing, updated);
        return updated;
      });
      res.json(row);
    });
    router.post(`${base}/:id/approve`, decide('approved'));
    router.post(`${base}/:id/reject`, decide('rejected'));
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
    fields: def.fields.map(({ name, label, type, required, options, resource, readOnly, list, help, default: dflt }) => ({
      name, label, type, required: !!required, options, resource, readOnly: !!readOnly, list: list !== false, help, default: dflt,
    })),
  };
}
