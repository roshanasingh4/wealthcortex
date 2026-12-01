// Per-client data isolation. One place decides what a user with access rules (user_scope) may see.
//
// A user without rules, or with a `firm` rule, is unrestricted. Everyone else is "restricted" and may only
// read or change records that belong to the accounts, owners and family groups their rules cover.
//
// How to use it in a route that takes an id:
//
//   const run = await one(db, 'select * from fee_run where id = $1', [id]);
//   if (!run) throw notFound('Fee run');
//   await assertAccountsVisible(db, req.user, accountIdsOf(run), 'Fee run');   // 404 when any is outside coverage
//
// - A record tied to one account: `assertAccountVisible(db, user, row.account_id, 'Invoice')`.
// - A record tied to several accounts (a block, a batch, a run): every account must be visible, or it is a 404.
// - Lists: filter with `accountFilter(vis)` → `($n::bigint[] is null or t.account_id = any($n::bigint[]))`.
// - Firm-wide work that cannot be cut down to a client (jobs, regulatory filings, NAV): `requireUnrestricted`
//   middleware or `assertUnrestricted(db, user)` → 403 for restricted users.
//
// Records outside a user's coverage answer 404, exactly like records that do not exist, so ids cannot be probed.
// CRUD resources (lib/crud.js) apply the same rules by themselves; see `scope` there.
import { forbidden, notFound } from '../http.js';
import { visibility } from './coverage.js';

export { visibility, forgetVisibility } from './coverage.js';

const ids = (values) => [...new Set((Array.isArray(values) ? values : [values]).filter((v) => v !== null && v !== undefined).map(Number))];

/** Account ids a restricted user may see, or null when the user is not restricted. */
export async function visibleAccountIds(db, user) {
  return (await visibility(db, user)).accountIds;
}

/** True when the user has access rules that limit them to some clients. */
export async function isRestricted(db, user) {
  return (await visibility(db, user)).restricted;
}

/** Value for a `($n::bigint[] is null or x = any($n::bigint[]))` parameter: null (no limit) or the visible ids. */
export const accountFilter = (vis) => (vis.restricted ? vis.accountIds : null);

async function assertVisible(db, user, key, values, what) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const allowed = new Set(vis[key]);
  if (!ids(values).every((id) => allowed.has(id))) throw notFound(what);
}

/** 404 unless every one of these accounts is inside the user's coverage. Null ids are ignored. */
export const assertAccountsVisible = (db, user, accountIds, what = 'Record') => assertVisible(db, user, 'accountIds', accountIds, what);
export const assertAccountVisible = (db, user, accountId, what = 'Account') => assertVisible(db, user, 'accountIds', accountId, what);
export const assertOwnerVisible = (db, user, ownerId, what = 'Owner') => assertVisible(db, user, 'ownerIds', ownerId, what);
export const assertFamilyGroupVisible = (db, user, groupId, what = 'Family group') => assertVisible(db, user, 'familyGroupIds', groupId, what);

/** True when every account is inside the user's coverage. */
export async function accountsVisible(db, user, accountIds) {
  const vis = await visibility(db, user);
  return !vis.restricted || ids(accountIds).every((id) => vis.accountSet.has(id));
}

/** Keep the rows whose account (read with `accountOf(row)`, one id or several) is inside the user's coverage. */
export async function filterVisible(db, user, rows, accountOf = (r) => r.account_id) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return rows;
  return rows.filter((r) => ids(accountOf(r)).every((id) => vis.accountSet.has(id)));
}

/**
 * 404 unless the record a polymorphic reference points at is visible. `kind` is one of account, owner,
 * family_group; any other kind (strategy, pool, firm, a staff member...) spans clients and is refused
 * for restricted users.
 */
export async function assertScopeVisible(db, user, kind, id, what = 'Record') {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const key = { account: 'accountIds', owner: 'ownerIds', family_group: 'familyGroupIds' }[kind];
  if (!key || !new Set(vis[key]).has(Number(id))) throw notFound(what);
}

const FIRM_WIDE = 'This covers every client, and your access is limited to some of them';

/** 403 for users whose access is limited to some clients. For firm-wide work that cannot be cut down. */
export async function assertUnrestricted(db, user, message = FIRM_WIDE) {
  if ((await visibility(db, user)).restricted) throw forbidden(message);
}

/** Route guard form of assertUnrestricted. */
export const requireUnrestricted = Object.assign(
  (req, res, next) => assertUnrestricted(req.db, req.user).then(() => next(), next),
  { unrestrictedOnly: true },
);
