// Model portfolios, their versions and lines, assignments and allocation preferences.

import { insert, many, one, update } from '../../db.js';
import { badRequest, conflict, forbidden, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { visibility } from '../../lib/access.js';
import { makersSinceApproval, mayDecideOn } from '../../lib/params.js';
import { D } from '../../lib/money.js';
import { validateLines } from './engine.js';

const SCOPE_TABLE = { account: 'account', strategy: 'strategy', family_group: 'family_group' };
const SCOPE_LABEL = `case x.scope_kind when 'account' then (select a.code || ' - ' || a.name from account a where a.id = x.scope_id)
  when 'strategy' then (select s.name from strategy s where s.id = x.scope_id)
  when 'family_group' then (select g.name from family_group g where g.id = x.scope_id) end`;

const MODEL_SQL = `
  select m.*, s.name as strategy_name, b.name as benchmark_name, u.name as updated_by_name,
    (select count(*)::int from model_version v where v.model_id = m.id) as version_count,
    (select max(v.effective_date) from model_version v where v.model_id = m.id) as latest_effective_date,
    (select count(*)::int from model_assignment x where x.model_id = m.id) as assignment_count
  from model m left join strategy s on s.id = m.strategy_id left join benchmark b on b.id = m.benchmark_id left join app_user u on u.id = m.updated_by`;

/** Most versions one model, and most lines one version (or one allocation preference), may carry. */
export const MAX_VERSIONS = 200;
export const MAX_LINES = 1000;
const MAX_PREFERENCE_LINES = 200;
const MAX_TEXT = 2000;

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
/** Query filters with repeated parameters cut down to their last value, so every filter is one plain value. */
const flat = (filters) => Object.fromEntries(Object.entries(filters ?? {}).map(([k, v]) => [k, single(v)]));
const escapeLike = (q) => String(q).slice(0, 200).replace(/[\\%_]/g, '\\$&');
/** Optional free text from a request: a string of sensible length, or null. Anything else is refused. */
function text(value, path, errors, max = MAX_TEXT) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > max) { errors.push({ path, message: `Must be text of at most ${max} characters` }); return null; }
  return value;
}

/**
 * Per-client isolation of an assignment (of a model or of an allocation preference). An assignment to an account or
 * a family group belongs to that client; one to a strategy spans clients and is hidden from, and closed to, users
 * limited to some clients. `add(value)` binds a parameter. This is the CRUD `scope.where` of both assignment resources.
 */
export const assignmentScope = (vis, add, alias = 't') => `((${alias}.scope_kind = 'account' and ${alias}.scope_id = any(${add(vis.accountIds)}::bigint[]))
  or (${alias}.scope_kind = 'family_group' and ${alias}.scope_id = any(${add(vis.familyGroupIds)}::bigint[])))`;

/** `and <condition>` limiting assignments `alias` to what a restricted `vis` covers; empty for everyone else. */
function andVisible(vis, params, alias = 'x') {
  if (!vis?.restricted) return '';
  return ` and ${assignmentScope(vis, (v) => { params.push(v); return `$${params.length}`; }, alias)}`;
}

/** For a user limited to some clients, replace `assignment_count` with the number of assignments they may see. */
async function visibleCounts(db, rows, vis, table, column) {
  if (!vis?.restricted || !rows.length) return rows;
  const params = [rows.map((r) => r.id)];
  const counts = new Map((await many(db, `select x.${column} as id, count(*)::int as n from ${table} x where x.${column} = any($1)${andVisible(vis, params)} group by x.${column}`, params)).map((r) => [r.id, r.n]));
  return rows.map((r) => ({ ...r, assignment_count: counts.get(r.id) ?? 0 }));
}

/**
 * Models with strategy and benchmark names and counts. Filters: q, kind, active, approval_status, strategy_id.
 * `vis` (from visibility()) limits `assignment_count` to the assignments the user may see.
 */
export async function listModels(db, rawFilters = {}, vis = null) {
  const filters = flat(rawFilters);
  const where = [];
  const params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  if (filters.q) add('(m.code ilike ? or m.name ilike ?)', `%${escapeLike(filters.q)}%`);
  for (const k of ['kind', 'active', 'approval_status', 'strategy_id']) if (filters[k] !== undefined && filters[k] !== '') add(`m.${k} = ?`, filters[k]);
  const rows = await many(db, `${MODEL_SQL} ${where.length ? `where ${where.join(' and ')}` : ''} order by m.name, m.id`, params);
  return { rows: await visibleCounts(db, rows, vis, 'model_assignment', 'model_id'), total: rows.length, page: 1, pageSize: rows.length };
}

const LINE_SQL = `
  select l.*, s.code as security_code, s.name as security_name, st.family as security_family, s.lot_size, s.sector as security_sector,
    coalesce(lac.name, sac.name) as asset_class, coalesce(l.asset_class_id, sac.id) as class_id,
    sub.code as substitute_security_code, sub.name as substitute_security_name
  from model_line l left join security s on s.id = l.security_id left join security sub on sub.id = l.substitute_security_id left join security_type st on st.id = s.security_type_id
  left join asset_class sac on sac.id = st.asset_class_id left join asset_class lac on lac.id = l.asset_class_id`;

/** Lines of some versions, each with security and asset class names. Map(version_id -> lines). */
async function linesOf(db, versionIds) {
  const rows = await many(db, `${LINE_SQL} where l.model_version_id = any($1)
    order by l.model_version_id, (l.line_kind = 'cash'), l.weight_pct desc, l.id`, [versionIds]);
  const out = new Map(versionIds.map((id) => [id, []]));
  for (const r of rows) out.get(r.model_version_id).push(r);
  return out;
}

/** One model with `versions` (newest first, each with `lines` and `total_pct`) and `assignments` (those `vis` may see). */
export async function getModel(db, id, vis = null) {
  const [model] = await visibleCounts(db, await many(db, `${MODEL_SQL} where m.id = $1`, [id]), vis, 'model_assignment', 'model_id');
  if (!model) throw notFound('Model');
  const versions = await many(db, 'select * from model_version where model_id = $1 order by effective_date desc, id desc', [id]);
  const lines = await linesOf(db, versions.map((v) => v.id));
  return {
    ...model,
    versions: versions.map((v) => ({ ...v, lines: lines.get(v.id), total_pct: lines.get(v.id).reduce((s, l) => s.plus(D(l.weight_pct)), D(0)).toFixed(6) })),
    assignments: await listAssignments(db, { model_id: id }, vis),
  };
}

function cleanLine(raw) {
  const l = isObject(raw) ? raw : {};
  const kind = l.line_kind || (l.security_id ? 'security' : l.asset_class_id ? 'asset_class' : l.sector ? 'sector' : 'cash');
  const num = (v) => (v === null || v === undefined || v === '' ? null : String(v).trim());
  return {
    line_kind: kind, security_id: kind === 'security' ? Number(l.security_id) || null : null, asset_class_id: kind === 'asset_class' ? Number(l.asset_class_id) || null : null,
    sector: kind === 'sector' ? String(l.sector ?? '').trim() : null, weight_pct: num(l.weight_pct), min_pct: num(l.min_pct), max_pct: num(l.max_pct),
    // The security to buy instead when an account may not buy this one. Only a security line can have one.
    substitute_security_id: kind === 'security' ? Number(l.substitute_security_id) || null : null,
  };
}

async function validateModel(db, payload, existing) {
  const errors = [];
  // Only these header fields are read from the request; approval, people and id columns are the server's.
  const given = {};
  for (const k of ['code', 'name', 'strategy_id', 'kind', 'benchmark_id', 'notes', 'active']) if (own(payload, k) && payload[k] !== undefined) given[k] = payload[k];
  const m = { kind: 'static', active: true, ...(existing ?? {}), ...given };
  for (const k of ['code', 'name']) {
    if (typeof m[k] !== 'string' || !m[k].trim()) errors.push({ path: k, message: 'Required' });
    else if (m[k].length > 200) errors.push({ path: k, message: 'At most 200 characters' });
  }
  m.notes = text(m.notes, 'notes', errors);
  for (const k of ['strategy_id', 'benchmark_id']) {
    if (m[k] === null || m[k] === undefined || m[k] === '') m[k] = null;
    else if (!Number.isSafeInteger(Number(m[k])) || Number(m[k]) <= 0) { errors.push({ path: k, message: 'Not found' }); m[k] = null; } else m[k] = Number(m[k]);
  }
  if (own(payload, 'versions') && payload.versions !== undefined && !Array.isArray(payload.versions)) errors.push({ path: 'versions', message: 'Must be a list of versions' });
  else if ((payload.versions?.length ?? 0) > MAX_VERSIONS) errors.push({ path: 'versions', message: `At most ${MAX_VERSIONS} versions` });
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  if (!['static', 'dynamic'].includes(m.kind)) errors.push({ path: 'kind', message: 'Must be static or dynamic' });
  if (m.strategy_id && !(await one(db, 'select id from strategy where id = $1', [m.strategy_id]))) errors.push({ path: 'strategy_id', message: 'Not found' });
  if (m.benchmark_id && !(await one(db, 'select id from benchmark where id = $1', [m.benchmark_id]))) errors.push({ path: 'benchmark_id', message: 'Not found' });
  const versions = Array.isArray(payload.versions) ? payload.versions : undefined;
  if (!existing && !versions?.length) errors.push({ path: 'versions', message: 'A model needs at least one version' });
  const dates = new Set();
  const securityIds = new Set();
  (versions || []).forEach((v, i) => {
    if (!isDate(v?.effective_date)) errors.push({ path: `versions.${i}.effective_date`, message: 'Required date (YYYY-MM-DD)' });
    else if (dates.has(v.effective_date)) errors.push({ path: `versions.${i}.effective_date`, message: 'Another version has this date' });
    dates.add(v?.effective_date);
    text(v?.note, `versions.${i}.note`, errors);
    if (v?.lines !== undefined && v?.lines !== null && !Array.isArray(v.lines)) { errors.push({ path: `versions.${i}.lines`, message: 'Must be a list of lines' }); return; }
    if ((v?.lines?.length ?? 0) > MAX_LINES) { errors.push({ path: `versions.${i}.lines`, message: `At most ${MAX_LINES} lines` }); return; }
    (v?.lines || []).forEach((l, j) => { if (!isObject(l)) errors.push({ path: `versions.${i}.lines.${j}`, message: 'Must be a line' }); });
    const lines = (v?.lines || []).map(cleanLine);
    errors.push(...validateLines(lines, m.kind, `versions.${i}.lines`));
    lines.forEach((l) => l.security_id && securityIds.add(l.security_id));
    const inVersion = new Set(lines.map((l) => l.security_id).filter(Boolean));
    lines.forEach((l, j) => {
      if (!l.substitute_security_id) return;
      securityIds.add(l.substitute_security_id);
      if (l.substitute_security_id === l.security_id) errors.push({ path: `versions.${i}.lines.${j}.substitute_security_id`, message: 'Must be a different security' });
      else if (inVersion.has(l.substitute_security_id)) errors.push({ path: `versions.${i}.lines.${j}.substitute_security_id`, message: 'Already a line of this version; choose a security outside the model' });
    });
  });
  if (securityIds.size) {
    const found = new Set((await many(db, 'select id from security where id = any($1)', [[...securityIds]])).map((r) => r.id));
    (versions || []).forEach((v, i) => (Array.isArray(v?.lines) ? v.lines : []).forEach((l, j) => {
      if (l?.security_id && !found.has(Number(l.security_id))) errors.push({ path: `versions.${i}.lines.${j}.security_id`, message: 'Unknown security' });
      if (l?.substitute_security_id && !found.has(Number(l.substitute_security_id))) errors.push({ path: `versions.${i}.lines.${j}.substitute_security_id`, message: 'Unknown security' });
    }));
  }
  if (errors.length) {
    const total = errors.find((e) => /must total 100/.test(e.message));
    throw badRequest(total ? total.message : 'Some fields are not valid', errors);
  }
  return m;
}

async function writeVersion(db, modelId, v, user) {
  const version = await insert(db, 'model_version', { model_id: modelId, effective_date: v.effective_date, note: v.note ?? null, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  for (const l of (v.lines || []).map(cleanLine)) await insert(db, 'model_line', { model_version_id: version.id, ...l, created_by: user?.id ?? null });
  return version;
}

/**
 * Create (id = null) or update a model with its versions and lines in one payload:
 * { code, name, strategy_id?, kind: 'static' | 'dynamic', benchmark_id?, notes?, active?,
 *   versions: [{ effective_date, note?, lines: [{ security_id | asset_class_id | sector | line_kind: 'cash', weight_pct, min_pct?, max_pct? }] }] }
 * Every version's weights must total exactly 100 including its cash line. On update, `versions` (when given)
 * replaces all versions of the model. The model goes back to `pending` approval. Returns getModel().
 */
export async function saveModel(db, id, payload, user) {
  const existing = id ? await one(db, 'select * from model where id = $1 for update', [id]) : null;
  if (id && !existing) throw notFound('Model');
  payload = isObject(payload) ? payload : {};
  const m = await validateModel(db, payload, existing);
  const dup = await one(db, 'select id from model where lower(code) = lower($1) and id <> $2', [String(m.code).trim(), id ?? 0]);
  if (dup) throw conflict(`Another model already uses the code ${String(m.code).trim()}`);
  const fields = {
    code: String(m.code).trim(), name: String(m.name).trim(), strategy_id: m.strategy_id || null, kind: m.kind, benchmark_id: m.benchmark_id || null, notes: m.notes ?? null,
    active: m.active !== false && m.active !== 'false', approval_status: 'pending', approved_by: null, approved_at: null, rejection_reason: null, updated_by: user?.id ?? null,
  };
  let row;
  if (existing) {
    row = await update(db, 'model', id, fields);
    if (Array.isArray(payload.versions)) {
      await db.query('delete from model_version where model_id = $1', [id]);
      for (const v of payload.versions) await writeVersion(db, id, v, user);
    }
  } else {
    row = await insert(db, 'model', { ...fields, created_by: user?.id ?? null });
    for (const v of payload.versions) await writeVersion(db, row.id, v, user);
  }
  await audit(db, user, 'model', row.id, existing ? 'update' : 'create', existing, row);
  return getModel(db, row.id);
}

/** Copy a version's lines into a new version dated `effective_date` ("New version from this one"). Returns getModel(). */
export async function cloneVersion(db, modelId, versionId, { effective_date, note = null } = {}, user) {
  if (!isDate(effective_date)) throw badRequest('Give the date the new version takes effect', [{ path: 'effective_date', message: 'Required date (YYYY-MM-DD)' }]);
  if (note !== null && note !== undefined && (typeof note !== 'string' || note.length > MAX_TEXT)) throw badRequest('Some fields are not valid', [{ path: 'note', message: `Must be text of at most ${MAX_TEXT} characters` }]);
  // Locked like every other change to the model, so a clone and an approval cannot interleave.
  const before = await one(db, 'select * from model where id = $1 for update', [modelId]);
  if (!before) throw notFound('Model');
  const source = await one(db, 'select * from model_version where id = $1 and model_id = $2', [versionId, modelId]);
  if (!source) throw notFound('Model version');
  if (await one(db, 'select id from model_version where model_id = $1 and effective_date = $2', [modelId, effective_date])) {
    throw badRequest('This model already has a version on that date', [{ path: 'effective_date', message: 'Another version has this date' }]);
  }
  const lines = await many(db, 'select line_kind, security_id, asset_class_id, sector, weight_pct, min_pct, max_pct, substitute_security_id from model_line where model_version_id = $1 order by id', [versionId]);
  await writeVersion(db, modelId, { effective_date, note: note ?? `Copied from the version of ${source.effective_date}`, lines }, user);
  await db.query("update model set approval_status = 'pending', approved_by = null, approved_at = null, rejection_reason = null, updated_by = $2, updated_at = now() where id = $1", [modelId, user?.id ?? null]);
  // Recorded as an update: a new version changes what is being approved, and its maker may not approve it.
  await audit(db, user, 'model', modelId, 'update', { approval_status: before.approval_status }, { approval_status: 'pending', cloned_version: { from: versionId, effective_date } });
  return getModel(db, modelId);
}

/**
 * Everyone whose work is part of what is waiting for approval: the last editor, the creator while the model has not
 * been approved since, and every user who created, changed or cloned a version of it since the last approval.
 */
async function modelMakers(db, model) {
  const cloned = await many(db, `
    select distinct user_id from audit_log where entity = 'model' and entity_id = $1 and action = 'clone_version' and user_id is not null
      and id > coalesce((select max(id) from audit_log where entity = 'model' and entity_id = $1 and action = 'approve'), 0)`, [model.id]);
  return [model.updated_by, ...(model.approved_at ? [] : [model.created_by]), ...(await makersSinceApproval(db, 'model', model.id)), ...cloned.map((r) => r.user_id)];
}

/** Approve or reject a pending model (never by a user whose change is part of what is being decided). */
export async function decideModel(db, id, decision, reason, user) {
  if (!['approved', 'rejected'].includes(decision)) throw badRequest('Unknown decision');
  const why = typeof reason === 'string' ? reason.trim().slice(0, 1000) : '';
  if (reason !== undefined && reason !== null && typeof reason !== 'string') throw badRequest('Some fields are not valid', [{ path: 'reason', message: 'Must be text' }]);
  if (decision === 'rejected' && !why) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
  const existing = await one(db, 'select * from model where id = $1 for update', [id]);
  if (!existing) throw notFound('Model');
  if (existing.approval_status !== 'pending') throw rule('This model is not waiting for approval');
  if (!(await mayDecideOn(db, user, await modelMakers(db, existing)))) throw forbidden('You cannot approve or reject your own change');
  const row = await one(db, 'update model set approval_status = $2, approved_by = $3, approved_at = now(), rejection_reason = $4 where id = $1 returning *',
    [id, decision, user.id, decision === 'rejected' ? why : null]);
  await audit(db, user, 'model', id, decision === 'approved' ? 'approve' : 'reject', existing, row);
  return getModel(db, id);
}

export async function deleteModel(db, id, user) {
  const existing = await one(db, 'select * from model where id = $1 for update', [id]);
  if (!existing) throw notFound('Model');
  if (await one(db, 'select id from model_assignment where model_id = $1 limit 1', [id])) throw rule('This model is assigned to accounts. Remove the assignments first, or mark the model inactive');
  await db.query('delete from model where id = $1', [id]);
  await audit(db, user, 'model', id, 'delete', existing, null);
}

// ---- assignments ----

/**
 * Model assignments with `model_name`, `model_code` and `scope_label`. Filters: model_id, scope_kind, scope_id.
 * `vis` (from visibility()) leaves out the assignments a user limited to some clients may not see.
 */
export async function listAssignments(db, rawFilters = {}, vis = null) {
  const filters = flat(rawFilters);
  const where = ['true'];
  const params = [];
  for (const k of ['model_id', 'scope_kind', 'scope_id']) {
    if (!filters[k]) continue;
    params.push(filters[k]);
    where.push(`x.${k} = $${params.length}`);
  }
  return many(db, `select x.*, m.code as model_code, m.name as model_name, ${SCOPE_LABEL} as scope_label
    from model_assignment x join model m on m.id = x.model_id where ${where.join(' and ')}${andVisible(vis, params)} order by x.valid_from desc, x.id desc`, params);
}

/** CRUD beforeSave hook for assignments of a model or an allocation preference. */
export async function assignmentBeforeSave(db, data, { existing }) {
  const a = { ...(existing ?? {}), ...data };
  if (typeof a.scope_kind !== 'string' || !own(SCOPE_TABLE, a.scope_kind)) throw badRequest('Choose what to assign to', [{ path: 'scope_kind', message: 'Must be account, strategy or family_group' }]);
  if (!(await one(db, `select id from ${SCOPE_TABLE[a.scope_kind]} where id = $1`, [a.scope_id]))) throw badRequest('Choose which one to assign to', [{ path: 'scope_id', message: 'Not found' }]);
  return data;
}

const LEVEL = { account: 3, family_group: 2, strategy: 1 };

/** Pick, per account, the assignment in force: the most specific level, then the latest valid_from on or before asOf. */
function pickAssignments(assignments, accounts, asOf) {
  const out = new Map();
  for (const a of accounts) {
    const mine = assignments.filter((x) => x.valid_from <= asOf && (
      (x.scope_kind === 'account' && x.scope_id === a.id) || (x.scope_kind === 'family_group' && x.scope_id === a.family_group_id) || (x.scope_kind === 'strategy' && x.scope_id === a.strategy_id)))
      .sort((p, q) => LEVEL[q.scope_kind] - LEVEL[p.scope_kind] || (q.valid_from < p.valid_from ? -1 : q.valid_from > p.valid_from ? 1 : q.id - p.id));
    if (mine[0]) out.set(a.id, mine[0]);
  }
  return out;
}

const accountScopes = (db, accountIds) => many(db, 'select a.id, a.strategy_id, o.family_group_id from account a join owner o on o.id = a.owner_id where a.id = any($1)', [accountIds]);

/**
 * The model each account follows on a date.
 * An account takes the model assigned to it directly, else to its family group, else to its strategy (the latest
 * assignment on or before the date). Only approved, active models count; the version is the latest effective on or
 * before the date. `forceModelId` uses that model for every account instead.
 * @returns Map(account_id -> { model_id, model_code, model_name, kind, version_id, effective_date, assigned_via, lines })
 *          Accounts with no usable model are absent. `lines` are model_line rows with security names and families.
 */
export async function modelsForAccounts(db, accountIds, asOf, forceModelId = null) {
  const out = new Map();
  if (!accountIds.length) return out;
  const accounts = await accountScopes(db, accountIds);
  let chosen;
  if (forceModelId) chosen = new Map(accounts.map((a) => [a.id, { model_id: Number(forceModelId), scope_kind: 'forced' }]));
  else chosen = pickAssignments(await many(db, 'select * from model_assignment'), accounts, asOf);
  const modelIds = [...new Set([...chosen.values()].map((c) => c.model_id))];
  if (!modelIds.length) return out;
  const models = await many(db, "select * from model where id = any($1) and active and approval_status = 'approved'", [modelIds]);
  const versions = await many(db, `select distinct on (model_id) * from model_version where model_id = any($1) and effective_date <= $2
    order by model_id, effective_date desc, id desc`, [models.map((m) => m.id), asOf]);
  const lines = await linesOf(db, versions.map((v) => v.id));
  for (const [accountId, c] of chosen) {
    const m = models.find((x) => x.id === c.model_id);
    const v = m && versions.find((x) => x.model_id === m.id);
    if (!v) continue;
    out.set(accountId, {
      model_id: m.id, model_code: m.code, model_name: m.name, kind: m.kind, version_id: v.id, effective_date: v.effective_date, assigned_via: c.scope_kind,
      lines: lines.get(v.id).map((l) => ({ ...l, asset_class_id: l.class_id, sector: l.line_kind === 'sector' ? l.sector : l.security_sector, label: l.line_kind === 'asset_class' ? l.asset_class : l.line_kind === 'sector' ? `${l.sector} sector` : null })),
    });
  }
  return out;
}

// ---- allocation preferences ----

const PREF_LINES = `select l.*, c.name as asset_class, c.code as asset_class_code from allocation_preference_line l
  join asset_class c on c.id = l.asset_class_id`;

/** Every allocation preference with its lines. `vis` limits `assignment_count` to the assignments the user may see. */
export async function listPreferences(db, vis = null) {
  const rows = await visibleCounts(db, await many(db, `select p.*, (select count(*)::int from allocation_preference_assignment x where x.allocation_preference_id = p.id) as assignment_count
    from allocation_preference p order by p.name, p.id`), vis, 'allocation_preference_assignment', 'allocation_preference_id');
  const lines = await many(db, `${PREF_LINES} order by c.sort_order, l.id`);
  return { rows: rows.map((p) => ({ ...p, lines: lines.filter((l) => l.allocation_preference_id === p.id) })), total: rows.length, page: 1, pageSize: rows.length };
}

/** One allocation preference with its `lines` and `assignments` (those `vis` may see). */
export async function getPreference(db, id, vis = null) {
  const p = await one(db, 'select * from allocation_preference where id = $1', [id]);
  if (!p) throw notFound('Allocation preference');
  const params = [id];
  const visible = andVisible(vis, params);
  return {
    ...p,
    lines: await many(db, `${PREF_LINES} where l.allocation_preference_id = $1 order by c.sort_order, l.id`, [id]),
    assignments: await many(db, `select x.*, ${SCOPE_LABEL} as scope_label from allocation_preference_assignment x where x.allocation_preference_id = $1${visible} order by x.valid_from desc, x.id desc`, params),
  };
}

/**
 * A preference steers every account it is assigned to. A user limited to some clients may change or delete one only
 * when every assignment of it is inside their coverage, and an unassigned one only when they created it. 403 otherwise.
 */
export async function assertPreferenceWritable(db, user, preference) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const all = await one(db, 'select count(*)::int as n from allocation_preference_assignment x where x.allocation_preference_id = $1', [preference.id]);
  const params = [preference.id];
  const mine = await one(db, `select count(*)::int as n from allocation_preference_assignment x where x.allocation_preference_id = $1${andVisible(vis, params)}`, params);
  const allowed = all.n ? mine.n === all.n : Number(preference.created_by) === Number(user.id);
  if (!allowed) throw forbidden('This allocation preference is used by clients outside your coverage');
}

/**
 * Create or update an allocation preference: { name, notes?, active?, lines: [{ asset_class_id, target_pct, min_pct?, max_pct? }] }.
 * Targets must total 100 and each min <= target <= max. Lines given on update replace the old ones.
 */
export async function savePreference(db, id, payload, user) {
  const existing = id ? await one(db, 'select * from allocation_preference where id = $1 for update', [id]) : null;
  if (id && !existing) throw notFound('Allocation preference');
  if (existing) await assertPreferenceWritable(db, user, existing);
  payload = isObject(payload) ? payload : {};
  const p = { ...(existing ?? {}) };
  for (const k of ['name', 'notes', 'active']) if (own(payload, k) && payload[k] !== undefined) p[k] = payload[k];
  const errors = [];
  if (typeof p.name !== 'string' || !p.name.trim()) errors.push({ path: 'name', message: 'Required' });
  else if (p.name.length > 200) errors.push({ path: 'name', message: 'At most 200 characters' });
  p.notes = text(p.notes, 'notes', errors);
  const lines = payload.lines;
  if (lines !== undefined && lines !== null && !Array.isArray(lines)) errors.push({ path: 'lines', message: 'Must be a list of lines' });
  else if ((lines?.length ?? 0) > MAX_PREFERENCE_LINES) errors.push({ path: 'lines', message: `At most ${MAX_PREFERENCE_LINES} lines` });
  else if (Array.isArray(lines) && lines.some((l) => !isObject(l))) errors.push({ path: 'lines', message: 'Each line must be an object' });
  else if (!existing || Array.isArray(lines)) {
    errors.push(...validateLines((lines || []).map((l) => ({ line_kind: 'asset_class', asset_class_id: l.asset_class_id, weight_pct: l.target_pct, min_pct: l.min_pct, max_pct: l.max_pct })), 'dynamic')
      .map((e) => ({ path: e.path.replace('weight_pct', 'target_pct'), message: e.message.replace('Weights total', 'Targets total') })));
  }
  if (errors.length) throw badRequest(errors.find((e) => /must total 100/.test(e.message))?.message ?? 'Some fields are not valid', errors);
  const fields = { name: String(p.name).trim(), notes: p.notes ?? null, active: p.active !== false && p.active !== 'false', updated_by: user?.id ?? null };
  const row = existing ? await update(db, 'allocation_preference', id, fields) : await insert(db, 'allocation_preference', { ...fields, created_by: user?.id ?? null });
  if (Array.isArray(lines)) {
    await db.query('delete from allocation_preference_line where allocation_preference_id = $1', [row.id]);
    const blank = (v) => (v === null || v === undefined || v === '' ? null : v);
    for (const l of lines) await insert(db, 'allocation_preference_line', { allocation_preference_id: row.id, asset_class_id: l.asset_class_id, target_pct: l.target_pct, min_pct: blank(l.min_pct), max_pct: blank(l.max_pct), created_by: user?.id ?? null });
  }
  await audit(db, user, 'allocation_preference', row.id, existing ? 'update' : 'create', existing, row);
  return getPreference(db, row.id);
}

export async function deletePreference(db, id, user) {
  const existing = await one(db, 'select * from allocation_preference where id = $1 for update', [id]);
  if (!existing) throw notFound('Allocation preference');
  await assertPreferenceWritable(db, user, existing);
  await db.query('delete from allocation_preference where id = $1', [id]);
  await audit(db, user, 'allocation_preference', id, 'delete', existing, null);
}

/** The allocation preference each account follows on a date (same precedence as models). Map(account_id -> { id, name, lines }). */
export async function preferencesForAccounts(db, accountIds, asOf) {
  const out = new Map();
  if (!accountIds.length) return out;
  const accounts = await accountScopes(db, accountIds);
  const assignments = await many(db, `select x.*, x.allocation_preference_id as model_id from allocation_preference_assignment x
    join allocation_preference p on p.id = x.allocation_preference_id where p.active`);
  const chosen = pickAssignments(assignments, accounts, asOf);
  const prefs = (await listPreferences(db)).rows;
  for (const [accountId, c] of chosen) {
    const p = prefs.find((x) => x.id === c.model_id);
    if (p) out.set(accountId, p);
  }
  return out;
}
