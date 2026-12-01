import { z } from 'zod';
import { badRequest } from '../http.js';

export const SCOPE_KINDS = ['account', 'owner', 'family_group', 'list', 'advisor', 'relationship_manager', 'strategy', 'fund_manager', 'pool', 'firm'];

export const coverageSchema = z.object({
  scope_kind: z.enum(SCOPE_KINDS).default('firm'),
  scope_id: z.coerce.number().int().positive().optional(),
});

const SQL = {
  account: 'select a.id from account a where a.id = $1',
  owner: 'select a.id from account a where a.owner_id = $1',
  family_group: 'select a.id from account a join owner o on o.id = a.owner_id where o.family_group_id = $1',
  list: 'select m.account_id as id from client_list_member m where m.client_list_id = $1',
  advisor: 'select a.id from account a join owner o on o.id = a.owner_id join family_group g on g.id = o.family_group_id where g.advisor_id = $1',
  relationship_manager:
    'select a.id from account a join owner o on o.id = a.owner_id join family_group g on g.id = o.family_group_id where g.relationship_manager_id = $1',
  strategy: 'select a.id from account a where a.strategy_id = $1',
  fund_manager: 'select a.id from account a join strategy s on s.id = a.strategy_id where s.fund_manager_id = $1',
  pool: 'select a.id from account a where a.pool_id = $1',
  firm: 'select a.id from account a',
};

const OWNER_SQL = {
  owner: 'select o.id from owner o where o.id = $1',
  family_group: 'select o.id from owner o where o.family_group_id = $1',
  advisor: 'select o.id from owner o join family_group g on g.id = o.family_group_id where g.advisor_id = $1',
  relationship_manager: 'select o.id from owner o join family_group g on g.id = o.family_group_id where g.relationship_manager_id = $1',
};
const GROUP_SQL = {
  family_group: 'select g.id from family_group g where g.id = $1',
  advisor: 'select g.id from family_group g where g.advisor_id = $1',
  relationship_manager: 'select g.id from family_group g where g.relationship_manager_id = $1',
};

const UNRESTRICTED = Object.freeze({ restricted: false, accountIds: null, ownerIds: null, familyGroupIds: null });
const VISIBILITY = Symbol('visibility');

async function loadVisibility(db, userId) {
  const scopes = (await db.query('select scope_kind, scope_id from user_scope where user_id = $1', [userId])).rows;
  if (!scopes.length || scopes.some((s) => s.scope_kind === 'firm')) return UNRESTRICTED;
  const accounts = new Set();
  const owners = new Set();
  const groups = new Set();
  const collect = async (sql, id, into) => {
    if (!sql || !id) return; // an unknown kind or a rule without a target grants nothing
    (await db.query(sql, [id])).rows.forEach((r) => into.add(r.id));
  };
  for (const s of scopes) {
    await collect(SQL[s.scope_kind], s.scope_id, accounts);
    await collect(OWNER_SQL[s.scope_kind], s.scope_id, owners);
    await collect(GROUP_SQL[s.scope_kind], s.scope_id, groups);
  }
  const accountIds = [...accounts].sort((a, b) => a - b);
  // Owners and family groups are visible when the user's rules name them, or when they hold a visible account.
  if (accountIds.length) {
    const { rows } = await db.query(
      'select distinct a.owner_id, o.family_group_id from account a join owner o on o.id = a.owner_id where a.id = any($1::bigint[])', [accountIds]);
    rows.forEach((r) => { owners.add(r.owner_id); groups.add(r.family_group_id); });
  }
  if (owners.size) {
    const { rows } = await db.query('select distinct family_group_id from owner where id = any($1::bigint[])', [[...owners]]);
    rows.forEach((r) => groups.add(r.family_group_id));
  }
  return {
    restricted: true,
    userId,
    accountIds,
    ownerIds: [...owners].sort((a, b) => a - b),
    familyGroupIds: [...groups].sort((a, b) => a - b),
    accountSet: accounts,
  };
}

/**
 * What a user may see. Users without rows in user_scope (and users with a `firm` rule) are unrestricted:
 * `{ restricted: false, accountIds: null, ownerIds: null, familyGroupIds: null }`. Everyone else gets the ids
 * their rules cover: `{ restricted: true, accountIds: [...], ownerIds: [...], familyGroupIds: [...] }`.
 * The answer is remembered on the user object, which lives for one request.
 */
/** How often visibility() was asked (tooling: which routes consult a user's coverage). */
export const visibilityStats = { calls: 0 };

export function visibility(db, user) {
  visibilityStats.calls += 1;
  if (!user?.id) return Promise.resolve(UNRESTRICTED); // system work (jobs without a user)
  if (!user[VISIBILITY]) {
    Object.defineProperty(user, VISIBILITY, { value: loadVisibility(db, user.id), enumerable: false, configurable: true, writable: true });
    user[VISIBILITY].catch(() => { user[VISIBILITY] = null; });
  }
  return user[VISIBILITY];
}

/** Forget what was remembered for this user (after their access rules changed inside the same request). */
export function forgetVisibility(user) {
  if (user && user[VISIBILITY]) user[VISIBILITY] = null;
}

/**
 * Resolve a coverage selection to the account ids the user may see.
 * Users with rows in user_scope are limited to those; users without any see everything.
 */
export async function resolveAccounts(db, user, scopeKind = 'firm', scopeId = null) {
  if (!Object.prototype.hasOwnProperty.call(SQL, scopeKind)) throw badRequest(`Unknown coverage type "${String(scopeKind).slice(0, 40)}"`);
  if (scopeKind !== 'firm' && !scopeId) throw badRequest('Choose what to cover', [{ path: 'scope_id', message: 'Required' }]);
  const { rows } = await db.query(SQL[scopeKind], scopeKind === 'firm' ? [] : [scopeId]);
  let ids = rows.map((r) => r.id);
  const vis = await visibility(db, user);
  if (vis.restricted) ids = ids.filter((id) => vis.accountSet.has(id));
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** Read coverage from a request query/body and resolve it. */
export async function accountsFromRequest(db, req, source = req.query) {
  const parsed = coverageSchema.safeParse(source);
  if (!parsed.success) throw badRequest('Coverage is not valid', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return resolveAccounts(db, req.user, parsed.data.scope_kind, parsed.data.scope_id ?? null);
}

const LABEL_SQL = {
  account: "select code || ' - ' || name as label from account where id = $1",
  owner: 'select name as label from owner where id = $1',
  family_group: 'select name as label from family_group where id = $1',
  list: 'select name as label from client_list where id = $1',
  advisor: 'select name as label from staff where id = $1',
  relationship_manager: 'select name as label from staff where id = $1',
  strategy: 'select name as label from strategy where id = $1',
  fund_manager: 'select name as label from staff where id = $1',
  pool: 'select name as label from pool where id = $1',
};

export async function scopeLabel(db, scopeKind, scopeId) {
  if (scopeKind === 'firm' || !scopeKind) return 'All clients';
  if (!Object.prototype.hasOwnProperty.call(LABEL_SQL, scopeKind)) return 'Unknown';
  const { rows } = await db.query(LABEL_SQL[scopeKind], [scopeId]);
  return rows[0]?.label ?? 'Unknown';
}

/**
 * SQL fragment and label expression for grouping accounts by a consolidation level.
 * Returns { join, key, label } to splice into a query that has `account a` in scope.
 */
export function consolidation(by = 'account') {
  switch (by) {
    case 'owner':
      return { join: 'join owner co on co.id = a.owner_id', key: 'co.id', label: 'co.name' };
    case 'family_group':
      return { join: 'join owner co on co.id = a.owner_id join family_group cg on cg.id = co.family_group_id', key: 'cg.id', label: 'cg.name' };
    case 'strategy':
      return { join: 'left join strategy cs on cs.id = a.strategy_id', key: 'cs.id', label: "coalesce(cs.name, 'No strategy')" };
    case 'firm':
      return { join: '', key: '0', label: "'All clients'" };
    case 'account':
    default:
      return { join: '', key: 'a.id', label: "a.code || ' - ' || a.name" };
  }
}
