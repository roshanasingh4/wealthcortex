import { z } from 'zod';
import { ROLES, hashPassword, requireRole, revokeSessions, revokeTokens } from '../../auth.js';
import { insert, many, one, update, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound, rule, validate } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { requireUnrestricted, visibility } from '../../lib/access.js';
import { allResources, labelExpr, paging, scopeCondition } from '../../lib/crud.js';
import { assertPassword, passwordProblem } from '../../lib/password.js';
import { SCOPE_KINDS } from '../../lib/coverage.js';
import { isDate } from '../../lib/dates.js';
import { getParam } from '../../lib/params.js';
import { pendingRequestCount, registerActionRequestRoutes } from '../../lib/secondApproval.js';
import { registerPostureRoutes } from './posture.js';
import { registerUserSecurityRoutes } from './userSecurity.js';
import { registerReviewRoutes } from './reviews.js';
import { assertDirectChangeAllowed, registerParameterChange, registerParameterChangeRoutes } from './parameterChanges.js';

const adminOnly = requireRole('admin');
const USER_COLS = 'id, login, name, email, roles, staff_id, active, failed_logins, locked_until, last_login_at, created_at';

const rolesSchema = z.array(z.enum(ROLES)).min(1, 'Choose at least one role');
const createSchema = z.object({
  login: z.string().trim().min(3, 'Use at least 3 characters').max(60, 'Use at most 60 characters').regex(/^[a-z0-9._-]+$/i, 'Use letters, digits, dot, dash or underscore'),
  name: z.string().trim().min(1, 'Required').max(200),
  email: z.string().email('Not a valid email').nullish().or(z.literal('')),
  roles: rolesSchema,
  staff_id: z.number().int().positive().nullish(),
  // Length and content are checked by the shared policy (lib/password.js), which depends on the roles.
  password: z.string().min(1, 'Required').max(1000),
});
const updateSchema = createSchema.omit({ password: true, login: true }).partial().extend({ active: z.boolean().optional() });

/**
 * Check a parameter value against the parameter's data_type and return it in its stored form (always text).
 * integer: whole number; decimal: plain number; boolean: 'true' | 'false'; date: YYYY-MM-DD; select: one of the
 * parameter's options. An empty value is allowed (getParam then returns the caller's fallback).
 * @throws 400 with a field error on `value`
 */
export function checkParameterValue(parameter, value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const text = String(value).trim();
  const fail = (message) => { throw badRequest(`${parameter.key}: ${message}`, [{ path: 'value', message }]); };
  switch (parameter.data_type) {
    case 'integer':
      if (!/^-?\d+$/.test(text)) fail('Must be a whole number');
      return text;
    case 'decimal':
      if (!/^-?\d+(\.\d+)?$/.test(text)) fail('Must be a number');
      return text;
    case 'boolean':
      if (!['true', 'false'].includes(text.toLowerCase())) fail('Must be true or false');
      return text.toLowerCase();
    case 'date':
      if (!isDate(text)) fail('Must be a date (YYYY-MM-DD)');
      return text;
    case 'select': {
      const options = (Array.isArray(parameter.options) ? parameter.options : []).map((o) => String(o?.value ?? o));
      if (options.length && !options.includes(text)) fail(`Must be one of: ${options.join(', ')}`);
      return text;
    }
    default:
      return text;
  }
}

const resources = [
  {
    name: 'parameters', table: 'parameter', label: 'Parameter', group: 'Administration', labelField: 'key', searchFields: ['key', 'category', 'description'],
    defaultSort: 'category', noDelete: true, hidden: true, writeRoles: ['admin'],
    fields: [
      { name: 'category', label: 'Area', type: 'text', readOnly: true },
      { name: 'key', label: 'Parameter', type: 'text', readOnly: true },
      { name: 'value', label: 'Value', type: 'text' },
      { name: 'description', label: 'What it controls', type: 'text', readOnly: true },
      { name: 'data_type', label: 'Type', type: 'text', readOnly: true, list: false },
      { name: 'options', label: 'Choices', type: 'json', readOnly: true, list: false },
    ],
    // Only `value` can be written; it must suit the parameter's type.
    async beforeSave(db, data, { existing }) {
      if (!existing) throw rule('Parameters are created by the system and cannot be added here');
      if (Object.prototype.hasOwnProperty.call(data, 'value')) {
        data.value = checkParameterValue(existing, data.value);
        // While parameter changes need a second approver, a direct save is refused (parameterChanges.js).
        await assertDirectChangeAllowed(db, existing, data.value);
      }
    },
  },
  {
    name: 'user-scopes', table: 'user_scope', label: 'User access rule', group: 'Administration', labelField: 'scope_kind', hidden: true, writeRoles: ['admin'],
    readRoles: ['admin'], scope: false,
    async beforeSave(db, data, { existing }) {
      const row = { ...(existing || {}), ...data };
      if (row.scope_kind !== 'firm' && !row.scope_id) throw badRequest('Choose which one this access rule covers', [{ path: 'scope_id', message: 'Required' }]);
      if (!(await one(db, 'select id from app_user where id = $1', [row.user_id]))) throw badRequest('Unknown user', [{ path: 'user_id', message: 'Unknown user' }]);
    },
    fields: [
      { name: 'user_id', label: 'User', type: 'integer', required: true },
      { name: 'scope_kind', label: 'Covers', type: 'select', required: true, options: SCOPE_KINDS.map((k) => ({ value: k, label: k.replaceAll('_', ' ') })) },
      { name: 'scope_id', label: 'Which one', type: 'integer' },
    ],
  },
];

function register(router) {
  router.get('/admin/roles', (req, res) => res.json(ROLES));

  router.get('/admin/users', adminOnly, asyncHandler(async (req, res) => {
    const q = req.query.q ? `%${req.query.q}%` : null;
    const rows = await many(req.db, `select ${USER_COLS} from app_user where ($1::text is null or login ilike $1 or name ilike $1) order by login`, [q]);
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));

  // Names for pickers and filters (the audit log's "who"). Compliance can read it; it carries no access details.
  router.get('/admin/users/lookup', requireRole('admin', 'compliance'), asyncHandler(async (req, res) => {
    const q = req.query.q ? `%${req.query.q}%` : null;
    const id = req.query.id ? Number(req.query.id) || 0 : null;
    const rows = await many(req.db, `
      select id, name || ' (' || login || ')' as label, login, name, active from app_user
      where ($1::text is null or login ilike $1 or name ilike $1) and ($2::bigint is null or id = $2) order by name, login limit 50`, [q, id]);
    res.json(rows);
  }));

  router.get('/admin/users/:id', adminOnly, asyncHandler(async (req, res) => {
    const user = await one(req.db, `select ${USER_COLS} from app_user where id = $1`, [Number(req.params.id) || 0]);
    if (!user) throw notFound('User');
    user.scopes = await many(req.db, 'select id, scope_kind, scope_id from user_scope where user_id = $1 order by id', [user.id]);
    res.json(user);
  }));

  router.post('/admin/users', adminOnly, asyncHandler(async (req, res) => {
    // The password policy is reported together with the other field errors.
    const parsed = createSchema.safeParse(req.body);
    const raw = req.body && typeof req.body === 'object' ? req.body : {};
    const problem = passwordProblem(raw.password, { login: raw.login, email: raw.email, roles: Array.isArray(raw.roles) ? raw.roles : [] });
    if (!parsed.success || problem) {
      const details = parsed.success ? [] : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })).filter((d) => d.path !== 'password');
      if (problem) details.push({ path: 'password', message: problem });
      throw badRequest('Some fields are not valid', details);
    }
    const body = parsed.data;
    const user = await withTx(async (tx) => {
      const created = await insert(tx, 'app_user', {
        login: body.login, name: body.name, email: body.email || null, roles: body.roles, staff_id: body.staff_id ?? null,
        password_hash: await hashPassword(body.password), password_changed_at: new Date(), created_by: req.user.id, updated_by: req.user.id,
      });
      await audit(tx, req.user, 'app_user', created.id, 'create', null, { login: created.login, roles: created.roles });
      return created;
    });
    res.status(201).json(await one(req.db, `select ${USER_COLS} from app_user where id = $1`, [user.id]));
  }));

  router.put('/admin/users/:id', adminOnly, asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const body = validate(updateSchema, req.body);
    await withTx(async (tx) => {
      const existing = await one(tx, 'select * from app_user where id = $1 for update', [id]);
      if (!existing) throw notFound('User');
      if (id === req.user.id && (body.active === false || (body.roles && !body.roles.includes('admin')))) {
        throw rule('You cannot deactivate yourself or remove your own administrator role');
      }
      if (body.email === '') body.email = null;
      // The firm must always keep one administrator who can sign in.
      const losesAdmin = existing.active && existing.roles.includes('admin') && (body.active === false || (body.roles && !body.roles.includes('admin')));
      if (losesAdmin) {
        const others = await one(tx, "select count(*)::int as n from app_user where active and 'admin' = any(roles) and id <> $1", [id]);
        if (!others.n) throw rule('This is the last active administrator');
      }
      let updated = await update(tx, 'app_user', id, { ...body, updated_by: req.user.id });
      // Deactivating a user, or changing what they may do, ends their sessions at once.
      const rolesChanged = body.roles && [...body.roles].sort().join() !== [...existing.roles].sort().join();
      if ((existing.active && updated.active === false) || rolesChanged) updated = await revokeTokens(tx, id);
      // Before and after carry the same fields, so the audit log can show what changed.
      const shown = ({ login, name, email, roles, staff_id, active }) => ({ login, name, email, roles, staff_id, active });
      await audit(tx, req.user, 'app_user', id, 'update', shown(existing), shown(updated));
    });
    res.json(await one(req.db, `select ${USER_COLS} from app_user where id = $1`, [id]));
  }));

  router.post('/admin/users/:id/reset-password', adminOnly, asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const body = validate(z.object({ password: z.string().min(1, 'Required').max(1000) }), req.body);
    // Your own password is changed with the current one (POST /auth/change-password), so a borrowed session cannot take the account over.
    if (id === req.user.id) throw rule('Change your own password from your profile, with your current password');
    const target = await one(req.db, 'select login, email, roles from app_user where id = $1', [id]);
    if (!target) throw notFound('User');
    assertPassword(body.password, target);
    // Every session of that user ends: token_version moves on.
    const { rowCount } = await req.db.query(
      `update app_user set password_hash = $2, password_changed_at = now(), token_version = token_version + 1,
         failed_logins = 0, locked_until = null, updated_at = now(), updated_by = $3 where id = $1`,
      [id, await hashPassword(body.password), req.user.id],
    );
    if (!rowCount) throw notFound('User');
    await revokeSessions(req.db, id, 'password_reset');
    await audit(req.db, req.user, 'app_user', id, 'reset_password');
    res.status(204).end();
  }));

  router.post('/admin/users/:id/unlock', adminOnly, asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const { rowCount } = await req.db.query('update app_user set failed_logins = 0, locked_until = null where id = $1', [id]);
    if (!rowCount) throw notFound('User');
    await audit(req.db, req.user, 'app_user', id, 'unlock');
    res.status(204).end();
  }));

  router.put('/admin/users/:id/scopes', adminOnly, asyncHandler(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const body = validate(z.object({
      scopes: z.array(z.object({ scope_kind: z.enum(SCOPE_KINDS), scope_id: z.number().int().positive().nullish() })).max(500),
    }), req.body);
    for (const s of body.scopes) if (s.scope_kind !== 'firm' && !s.scope_id) throw badRequest('Choose which one for every access rule');
    await withTx(async (tx) => {
      if (!(await one(tx, 'select id from app_user where id = $1 for update', [id]))) throw notFound('User');
      const before = await many(tx, 'select scope_kind, scope_id from user_scope where user_id = $1 order by id', [id]);
      await tx.query('delete from user_scope where user_id = $1', [id]);
      for (const s of body.scopes) await insert(tx, 'user_scope', { user_id: id, scope_kind: s.scope_kind, scope_id: s.scope_kind === 'firm' ? null : s.scope_id, created_by: req.user.id, updated_by: req.user.id });
      const after = body.scopes.map((s) => ({ scope_kind: s.scope_kind, scope_id: s.scope_id ?? null }));
      await audit(tx, req.user, 'app_user', id, 'set_scopes', { scopes: before }, { scopes: after });
    });
    res.json(await many(req.db, 'select id, scope_kind, scope_id from user_scope where user_id = $1 order by id', [id]));
  }));

  // The audit trail is read-only: there is no route that changes or removes it, and the database refuses updates and
  // deletes (migration 085). It spans every client, so users limited to some clients cannot read it.
  router.get('/admin/security-events', requireRole('admin', 'compliance'), requireUnrestricted, asyncHandler(async (req, res) => {
    const { page, pageSize } = paging(req.query, { maxPageSize: 200 });
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    const text = (v) => String(Array.isArray(v) ? v[v.length - 1] : v).slice(0, 200);
    if (req.query.kind) add('e.kind = ?', text(req.query.kind));
    if (req.query.user_id) add('e.user_id = ?', Number(req.query.user_id) || 0);
    if (req.query.login) add('e.login = ?', text(req.query.login).toLowerCase());
    if (req.query.from) { if (!isDate(req.query.from)) throw badRequest('Dates must be YYYY-MM-DD'); add('e.at >= ?::date', req.query.from); }
    if (req.query.to) { if (!isDate(req.query.to)) throw badRequest('Dates must be YYYY-MM-DD'); add("e.at < (?::date + interval '1 day')", req.query.to); }
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const total = (await one(req.db, `select count(*)::int as n from security_event e ${w}`, params)).n;
    const rows = await many(req.db,
      `select e.*, u.name as user_name from security_event e left join app_user u on u.id = e.user_id ${w}
       order by e.at desc, e.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
    res.json({ rows, total, page, pageSize });
  }));

  router.get('/admin/audit-log', requireRole('admin', 'compliance'), requireUnrestricted, asyncHandler(async (req, res) => {
    const { page, pageSize } = paging(req.query, { maxPageSize: 200 });
    const where = [];
    const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    const text = (v) => String(Array.isArray(v) ? v[v.length - 1] : v).slice(0, 200);
    if (req.query.entity) add('l.entity = ?', text(req.query.entity));
    if (req.query.entity_id) add('l.entity_id = ?', Number(req.query.entity_id) || 0);
    if (req.query.user_id) add('l.user_id = ?', Number(req.query.user_id) || 0);
    if (req.query.action) add('l.action = ?', text(req.query.action));
    if (req.query.from) { if (!isDate(req.query.from)) throw badRequest('Dates must be YYYY-MM-DD'); add('l.at >= ?::date', req.query.from); }
    if (req.query.to) { if (!isDate(req.query.to)) throw badRequest('Dates must be YYYY-MM-DD'); add("l.at < (?::date + interval '1 day')", req.query.to); }
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const total = (await one(req.db, `select count(*)::int as n from audit_log l ${w}`, params)).n;
    const rows = await many(req.db,
      `select l.*, u.name as user_name, u.login as user_login from audit_log l left join app_user u on u.id = l.user_id ${w}
       order by l.at desc, l.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
    res.json({ rows, total, page, pageSize });
  }));

  router.get('/admin/audit-log/entities', requireRole('admin', 'compliance'), requireUnrestricted, asyncHandler(async (req, res) => {
    res.json((await many(req.db, 'select distinct entity from audit_log order by 1')).map((r) => r.entity));
  }));

  router.get('/admin/audit-log/actions', requireRole('admin', 'compliance'), requireUnrestricted, asyncHandler(async (req, res) => {
    const entity = req.query.entity || null;
    res.json((await many(req.db, 'select distinct action from audit_log where ($1::text is null or entity = $1) order by 1', [entity])).map((r) => r.action));
  }));

  // Job parameters, summaries and errors name accounts across the firm.
  router.get('/admin/jobs', requireUnrestricted, asyncHandler(async (req, res) => {
    const rows = await many(req.db,
      `select j.*, u.name as started_by from job_run j left join app_user u on u.id = j.created_by
       where ($1::text is null or j.job = $1) order by j.started_at desc limit 200`, [req.query.job || null]);
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));

  // Everything waiting for a checker, across all maker-checker resources.
  router.get('/approvals/pending', asyncHandler(async (req, res) => {
    const out = [];
    const selfApproval = (await getParam(req.db, 'allow_self_approval', false)) === true;
    const vis = await visibility(req.db, req.user);
    for (const def of allResources().filter((d) => d.approval)) {
      const params = [];
      const scoped = scopeCondition(def, vis, (v) => { params.push(v); return `$${params.length}`; });
      const rows = await many(req.db,
        `select t.id, ${labelExpr(def)} as label, t.updated_at, t.updated_by, u.name as changed_by
         from ${def.table} t left join app_user u on u.id = t.updated_by
         where t.approval_status = 'pending' ${scoped ? `and ${scoped}` : ''} order by t.updated_at limit 200`, params);
      for (const r of rows) out.push({ resource: def.name, resource_label: def.label, resource_label_plural: def.labelPlural || `${def.label}s`, ...r, can_decide: selfApproval || r.updated_by !== req.user.id });
    }
    out.sort((a, b) => new Date(a.updated_at) - new Date(b.updated_at));
    res.json({ rows: out, total: out.length });
  }));

  router.get('/approvals/summary', asyncHandler(async (req, res) => {
    const out = [];
    const vis = await visibility(req.db, req.user);
    for (const def of allResources().filter((d) => d.approval)) {
      const params = [];
      const scoped = scopeCondition(def, vis, (v) => { params.push(v); return `$${params.length}`; });
      const { n } = await one(req.db, `select count(*)::int as n from ${def.table} t where t.approval_status = 'pending' ${scoped ? `and ${scoped}` : ''}`, params);
      if (n) out.push({ resource: def.name, label: def.labelPlural || `${def.label}s`, pending: n });
    }
    // Actions waiting for a second approver (lib/secondApproval.js) count as well.
    const requests = await pendingRequestCount(req.db, req.user);
    if (requests) out.push({ resource: 'action-requests', label: 'Actions waiting for a second approver', pending: requests });
    res.json(out);
  }));

  // Requests for a second approver: list, read, approve, reject, withdraw (shown in the same inbox).
  registerActionRequestRoutes(router);

  // A user's open sessions and two-step sign-in, for administrators (userSecurity.js).
  registerUserSecurityRoutes(router);

  // Access review, dormant users, access rules in bulk, parameter changes, the audit log as a file, retention (reviews.js).
  registerReviewRoutes(router);

  // What the firm's security settings come to, for the administrator (posture.js).
  registerPostureRoutes(router);

  // Asking for a parameter change that a second person approves (parameterChanges.js).
  registerParameterChangeRoutes(router);
}

registerParameterChange(checkParameterValue);

export default { name: 'admin', resources, register };
