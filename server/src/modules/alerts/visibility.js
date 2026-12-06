// Per-client isolation of alert rules and events. One place, used by the routes and by e-mail delivery.
import { many } from '../../db.js';
import { visibility } from '../../lib/access.js';
import { resolveAccounts } from '../../lib/coverage.js';

// A user limited to some clients (lib/access.js) works with a rule only when the rule's whole coverage is theirs:
// it names one of their accounts, owners or family groups and every account it resolves to is visible to them.
// Firm-level market rules (kind `market` over the firm: prices, not client data) can be read by everyone but are
// changed only by users who are not limited. Every other rule answers 404 to a limited user, like a missing one.

export const CLIENT_KEYS = { account: 'accountIds', owner: 'ownerIds', family_group: 'familyGroupIds' };

/** 'write', 'read' or null: what this user may do with a rule ({ kind, scope_kind, scope_id }). */
export async function ruleAccess(db, user, rule, cache = new Map()) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return 'write';
  const key = Object.prototype.hasOwnProperty.call(CLIENT_KEYS, rule.scope_kind) ? CLIENT_KEYS[rule.scope_kind] : null;
  if (!key) return rule.kind === 'market' && rule.scope_kind === 'firm' ? 'read' : null;
  if (!rule.scope_id || !vis[key].includes(Number(rule.scope_id))) return null;
  const cacheKey = `${rule.scope_kind}:${rule.scope_id}`;
  if (!cache.has(cacheKey)) {
    const all = await resolveAccounts(db, null, rule.scope_kind, rule.scope_id);
    cache.set(cacheKey, all.every((id) => vis.accountSet.has(id)));
  }
  return cache.get(cacheKey) ? 'write' : null;
}

/** Ids of the rules a limited user may at least read, or null for a user without limits. */
export async function visibleRuleIds(db, user) {
  if (!(await visibility(db, user)).restricted) return null;
  const cache = new Map();
  const ids = [];
  for (const r of await many(db, 'select id, kind, scope_kind, scope_id from alert_rule order by id')) {
    if (await ruleAccess(db, user, r, cache)) ids.push(r.id);
  }
  return ids;
}

/**
 * SQL condition limiting alert events (alias e, rule alias r) to what the user may see, or null for everyone.
 * A user limited to some clients sees events on their accounts, and events without an account (a coverage as a
 * whole, a market price) only when the rule itself is visible to them.
 */
export async function eventVisibility(db, user, params) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return null;
  params.push(vis.accountIds);
  const accounts = `$${params.length}`;
  params.push(await visibleRuleIds(db, user));
  return `(e.account_id = any(${accounts}::bigint[]) or (e.account_id is null and e.alert_rule_id = any($${params.length}::bigint[])))`;
}


/** May this user see an alert event ({ account_id }) of this rule? The same answer as eventVisibility gives in SQL. */
export async function canSeeEvent(db, user, event, rule, cache = new Map()) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return true;
  if (event.account_id !== null && event.account_id !== undefined) return vis.accountSet.has(Number(event.account_id));
  return Boolean(await ruleAccess(db, user, rule, cache));
}
