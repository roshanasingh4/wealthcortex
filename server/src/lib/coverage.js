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

/**
 * Resolve a coverage selection to the account ids the user may see.
 * Users with rows in user_scope are limited to those; users without any see everything.
 */
export async function resolveAccounts(db, user, scopeKind = 'firm', scopeId = null) {
  if (!SQL[scopeKind]) throw badRequest(`Unknown coverage type "${scopeKind}"`);
  if (scopeKind !== 'firm' && !scopeId) throw badRequest('Choose what to cover', [{ path: 'scope_id', message: 'Required' }]);
  const { rows } = await db.query(SQL[scopeKind], scopeKind === 'firm' ? [] : [scopeId]);
  let ids = rows.map((r) => r.id);
  if (user?.id) {
    const scopes = (await db.query('select scope_kind, scope_id from user_scope where user_id = $1', [user.id])).rows;
    if (scopes.length) {
      const allowed = new Set();
      for (const s of scopes) {
        const res = await db.query(SQL[s.scope_kind], s.scope_kind === 'firm' ? [] : [s.scope_id]);
        res.rows.forEach((r) => allowed.add(r.id));
      }
      ids = ids.filter((id) => allowed.has(id));
    }
  }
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
