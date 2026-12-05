// Account services: lookups other modules build on, and the account lifecycle.
import { insert, many, one } from '../../db.js';
import { notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { revealRow, revealRows } from '../../lib/sensitive.js';

/** The account row, or a 404. */
export async function getAccount(db, id) {
  const account = revealRow('account', await one(db, 'select * from account where id = $1', [Number(id) || 0]));
  if (!account) throw notFound('Account');
  return account;
}

/**
 * Returns the account when it is active and `onDate` is not before its inception date.
 * Throws 404 when it does not exist and 422 business_rule otherwise.
 */
export async function assertAccountActive(db, id, onDate) {
  const account = await getAccount(db, id);
  if (account.status !== 'active') throw rule(`Account ${account.code} is ${account.status}, not active`);
  if (onDate && account.inception_date && onDate < account.inception_date) {
    throw rule(`Account ${account.code} starts on ${account.inception_date}; ${onDate} is before that`);
  }
  return account;
}

async function defaultLink(db, table, sql, accountId) {
  const rows = revealRows(table, await many(db, sql, [accountId]));
  return rows.find((r) => r.is_default) ?? (rows.length === 1 ? rows[0] : null);
}

/**
 * The account's default bank account (account_bank row plus bank_code and bank_name), or null.
 * When nothing is flagged as default but the account has exactly one bank, that one is returned.
 */
export const defaultBank = (db, accountId) => defaultLink(
  db,
  'account_bank',
  `select ab.*, b.code as bank_code, b.name as bank_name from account_bank ab join bank b on b.id = ab.bank_id
   where ab.account_id = $1 order by ab.is_default desc, ab.id limit 2`,
  accountId,
);

/** The account's default custody account (account_custody row plus custodian_code and custodian_name), or null. Same fallback as defaultBank. */
export const defaultCustody = (db, accountId) => defaultLink(
  db,
  'account_custody',
  `select ac.*, c.code as custodian_code, c.name as custodian_name from account_custody ac join custodian c on c.id = ac.custodian_id
   where ac.account_id = $1 order by ac.is_default desc, ac.id limit 2`,
  accountId,
);

/**
 * Checks run before an account is closed. Other modules push async `(db, account) => void`
 * functions that throw (normally a 422 from `rule()`) to block the close.
 */
export const closeChecks = [];

const TRANSITIONS = {
  activate: { from: ['pending', 'suspended'], to: 'active' },
  suspend: { from: ['active'], to: 'suspended' },
  close: { from: ['active', 'suspended'], to: 'closed' },
  reopen: { from: ['closed'], to: 'active' },
};
export const LIFECYCLE_ACTIONS = Object.keys(TRANSITIONS);

async function assertCanActivate(db, account) {
  if (account.holding_mode !== 'joint') return;
  const holders = await one(db, 'select count(*)::int as n from account_holder where account_id = $1', [account.id]);
  if (!holders.n) throw rule('A joint account needs at least one joint holder before it can be activated');
}

/**
 * Move an account through its lifecycle: action is 'activate', 'suspend', 'close' or 'reopen'.
 * Writes account_status_history and the audit log. Call inside a transaction.
 * Returns the updated account row.
 */
export async function changeAccountStatus(db, id, action, { effective_date, reason = null } = {}, user = null) {
  const t = TRANSITIONS[action];
  if (!t) throw new Error(`Unknown account action "${action}"`);
  const account = revealRow('account', await one(db, 'select * from account where id = $1 for update', [Number(id) || 0]));
  if (!account) throw notFound('Account');
  if (!t.from.includes(account.status)) {
    throw rule(`Cannot ${action} an account that is ${account.status} (allowed from: ${t.from.join(', ')})`);
  }
  const changes = { status: t.to };
  if (account.status === 'pending') {
    if (account.approval_status !== 'approved') throw rule('This account must be approved before it can be activated');
    await assertCanActivate(db, account);
    if (!account.inception_date) changes.inception_date = effective_date;
  } else if (account.inception_date && effective_date < account.inception_date) {
    throw rule(`The effective date cannot be before the account's inception date (${account.inception_date})`);
  }
  if (action === 'close') {
    for (const check of closeChecks) await check(db, account);
    changes.closed_date = effective_date;
  }
  if (action === 'reopen') changes.closed_date = null;
  return applyStatus(db, account, changes, effective_date, reason, user, action);
}

async function applyStatus(db, account, changes, effectiveDate, reason, user, action) {
  const keys = Object.keys(changes);
  // updated_by is left alone: it records who made the last change that needs approval.
  const updated = revealRow('account', await one(
    db,
    `update account set ${keys.map((k, i) => `"${k}" = $${i + 2}`).join(', ')}, updated_at = now() where id = $1 returning *`,
    [account.id, ...keys.map((k) => changes[k])],
  ));
  await insert(db, 'account_status_history', {
    account_id: account.id, status: updated.status, effective_date: effectiveDate, reason, created_by: user?.id ?? null, updated_by: user?.id ?? null,
  });
  if (action) await audit(db, user, 'account', account.id, action, account, updated);
  return updated;
}

/**
 * afterApprove hook for accounts: an approved account that is still pending and has an
 * inception date becomes active on that date. The row is updated in place so the approve
 * response (and the audit entry the CRUD engine writes) show the new status.
 */
export async function activateOnApproval(db, row, { user } = {}) {
  if (row.status !== 'pending' || !row.inception_date) return;
  await assertCanActivate(db, row);
  const updated = await applyStatus(db, row, { status: 'active' }, row.inception_date, 'Activated on approval', user, null);
  Object.assign(row, updated);
}

/** Everything the account screen shows: the account, names of what it links to, and its child rows. */
export async function getAccountFull(db, id) {
  const account = revealRow('account', await one(
    db,
    `select a.*, o.code as owner_code, o.name as owner_name,
            g.id as family_group_id, g.code as family_group_code, g.name as family_group_name,
            s.code as strategy_code, s.name as strategy_name, d.code as distributor_code, d.name as distributor_name,
            p.name as pool_name
     from account a
     join owner o on o.id = a.owner_id
     join family_group g on g.id = o.family_group_id
     left join strategy s on s.id = a.strategy_id
     left join distributor d on d.id = a.distributor_id
     left join pool p on p.id = a.pool_id
     where a.id = $1`,
    [Number(id) || 0],
  ));
  if (!account) throw notFound('Account');
  const q = (sql) => many(db, sql, [account.id]);
  const [holders, nominees, banks, custody, brokers, benchmarks, status_history] = [
    await q('select * from account_holder where account_id = $1 order by seq, id'),
    await q('select * from account_nominee where account_id = $1 order by id'),
    await q(`select ab.*, b.code as bank_code, b.name as bank_name from account_bank ab join bank b on b.id = ab.bank_id
             where ab.account_id = $1 order by ab.is_default desc, ab.id`),
    await q(`select ac.*, c.code as custodian_code, c.name as custodian_name from account_custody ac join custodian c on c.id = ac.custodian_id
             where ac.account_id = $1 order by ac.is_default desc, ac.id`),
    await q(`select ab.*, b.code as broker_code, b.name as broker_name from account_broker ab join broker b on b.id = ab.broker_id
             where ab.account_id = $1 order by ab.id`),
    await q(`select ab.*, b.code as benchmark_code, b.name as benchmark_name, ac.name as asset_class_name
             from account_benchmark ab join benchmark b on b.id = ab.benchmark_id left join asset_class ac on ac.id = ab.asset_class_id
             where ab.account_id = $1 order by ab.valid_from, ab.id`),
    await q('select * from account_status_history where account_id = $1 order by effective_date, id'),
  ];
  // Identifiers are stored encrypted; whoever shows this decides who sees them in full (see the /accounts/:id/full route).
  revealRows('account_holder', holders);
  revealRows('account_bank', banks);
  revealRows('account_custody', custody);
  return { ...account, holders, nominees, banks, custody, brokers, benchmarks, status_history };
}
