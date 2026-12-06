// What an account is not charged a management fee on: fee holidays (days) and excluded holdings (securities).
// Both are read by the fee calculation and the daily accrual in service.js.

import { insert, many, one } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { assertAccountVisible } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';

const reasonOf = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null);

async function accountOf(db, id, user) {
  const account = await one(db, 'select id, code from account where id = $1', [Number(id) || 0]);
  if (!account) throw badRequest('Choose an account', [{ path: 'account_id', message: 'Not found' }]);
  await assertAccountVisible(db, user, account.id, 'Account');
  return account;
}

// ---- fee holidays ----

/** Fee holidays of the given accounts, newest first. */
export function listHolidays(db, accountIds, { account_id: accountId = null } = {}) {
  return many(db, `
    select h.*, a.code as account_code, a.name as account_name from fee_holiday h join account a on a.id = h.account_id
    where h.account_id = any($1) and ($2::bigint is null or h.account_id = $2) order by h.date_from desc, h.id desc`, [accountIds, accountId]);
}

/**
 * Add a fee holiday: no management fee is charged (or accrued) for the account from date_from to date_to, both
 * included. 422 when it overlaps another holiday of the account. Invoices already made are not changed.
 */
export async function addHoliday(db, { account_id: accountId, date_from: from, date_to: to, reason } = {}, user = null) {
  const details = [['date_from', from], ['date_to', to]].filter(([, v]) => !isDate(v)).map(([path]) => ({ path, message: 'Must be a date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give the first and the last day of the fee holiday', details);
  if (from > to) throw badRequest('The fee holiday must start on or before its last day', [{ path: 'date_to', message: 'Before the first day' }]);
  const account = await accountOf(db, accountId, user);
  const clash = await one(db, 'select date_from, date_to from fee_holiday where account_id = $1 and date_from <= $3 and date_to >= $2 limit 1', [account.id, from, to]);
  if (clash) throw rule(`${account.code} already has a fee holiday from ${clash.date_from} to ${clash.date_to}. Remove it or choose other dates`, [{ path: 'date_from', message: 'Overlaps another fee holiday' }]);
  const row = await insert(db, 'fee_holiday', { account_id: account.id, date_from: from, date_to: to, reason: reasonOf(reason), created_by: user?.id ?? null, updated_by: user?.id ?? null });
  await audit(db, user, 'fee_holiday', row.id, 'create', null, row);
  return row;
}

export async function removeHoliday(db, id, user = null) {
  const row = await one(db, 'select * from fee_holiday where id = $1 for update', [Number(id) || 0]);
  if (!row) throw notFound('Fee holiday');
  await assertAccountVisible(db, user, row.account_id, 'Fee holiday');
  await db.query('delete from fee_holiday where id = $1', [row.id]);
  await audit(db, user, 'fee_holiday', row.id, 'delete', row, null);
}

/** Holidays that touch from..to, per account: Map(account_id -> [{ from, to }]). */
export async function holidaysBetween(db, accountIds, from, to) {
  const out = new Map();
  if (!accountIds.length) return out;
  const rows = await many(db, 'select account_id, date_from, date_to from fee_holiday where account_id = any($1) and date_from <= $3 and date_to >= $2 order by date_from', [accountIds, from, to]);
  for (const r of rows) {
    if (!out.has(r.account_id)) out.set(r.account_id, []);
    out.get(r.account_id).push({ from: r.date_from, to: r.date_to });
  }
  return out;
}

// ---- holdings left out of the fee basis ----

/** Excluded holdings of the given accounts. */
export function listExclusions(db, accountIds, { account_id: accountId = null } = {}) {
  return many(db, `
    select x.*, a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name
    from fee_basis_exclusion x join account a on a.id = x.account_id join security s on s.id = x.security_id
    where x.account_id = any($1) and ($2::bigint is null or x.account_id = $2) order by a.code, s.name, x.id`, [accountIds, accountId]);
}

/**
 * Leave a security out of an account's management-fee basis, optionally only between two dates.
 * 422 when the security is already excluded for the account over overlapping dates.
 */
export async function addExclusion(db, { account_id: accountId, security_id: securityId, valid_from: from = null, valid_to: to = null, reason } = {}, user = null) {
  const start = from || null;
  const end = to || null;
  const details = [['valid_from', start], ['valid_to', end]].filter(([, v]) => v !== null && !isDate(v)).map(([path]) => ({ path, message: 'Must be a date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Some fields are not valid', details);
  if (start && end && start > end) throw badRequest('The first day must be on or before the last day', [{ path: 'valid_to', message: 'Before the first day' }]);
  const account = await accountOf(db, accountId, user);
  const security = await one(db, 'select id, name from security where id = $1', [Number(securityId) || 0]);
  if (!security) throw badRequest('Choose the security to leave out', [{ path: 'security_id', message: 'Not found' }]);
  const clash = await one(db, `
    select 1 from fee_basis_exclusion where account_id = $1 and security_id = $2
      and coalesce(valid_from, '0001-01-01') <= coalesce($4::date, '9999-12-31') and coalesce(valid_to, '9999-12-31') >= coalesce($3::date, '0001-01-01') limit 1`,
  [account.id, security.id, start, end]);
  if (clash) throw rule(`${security.name} is already left out of the fee basis of ${account.code} for these dates`, [{ path: 'security_id', message: 'Already excluded' }]);
  const row = await insert(db, 'fee_basis_exclusion', {
    account_id: account.id, security_id: security.id, valid_from: start, valid_to: end, reason: reasonOf(reason), created_by: user?.id ?? null, updated_by: user?.id ?? null,
  });
  await audit(db, user, 'fee_basis_exclusion', row.id, 'create', null, row);
  return row;
}

export async function removeExclusion(db, id, user = null) {
  const row = await one(db, 'select * from fee_basis_exclusion where id = $1 for update', [Number(id) || 0]);
  if (!row) throw notFound('Excluded holding');
  await assertAccountVisible(db, user, row.account_id, 'Excluded holding');
  await db.query('delete from fee_basis_exclusion where id = $1', [row.id]);
  await audit(db, user, 'fee_basis_exclusion', row.id, 'delete', row, null);
}

/**
 * The value of excluded holdings per account and day (market value plus accrued income, from the valuation cache):
 * Map(account_id -> Map(date -> [{ asset_class_id, value }])).
 */
export async function excludedValues(db, accountIds, from, to) {
  const out = new Map();
  if (!accountIds.length) return out;
  const rows = await many(db, `
    select p.account_id, p.date, st.asset_class_id, sum(p.market_value + p.accrued_income) as value
    from fee_basis_exclusion x join position_daily p on p.account_id = x.account_id and p.security_id = x.security_id
      join security s on s.id = p.security_id join security_type st on st.id = s.security_type_id
    where x.account_id = any($1) and p.date between $2 and $3
      and (x.valid_from is null or p.date >= x.valid_from) and (x.valid_to is null or p.date <= x.valid_to)
    group by 1, 2, 3`, [accountIds, from, to]);
  for (const r of rows) {
    if (!out.has(r.account_id)) out.set(r.account_id, new Map());
    const days = out.get(r.account_id);
    if (!days.has(r.date)) days.set(r.date, []);
    days.get(r.date).push({ asset_class_id: r.asset_class_id, value: r.value });
  }
  return out;
}
