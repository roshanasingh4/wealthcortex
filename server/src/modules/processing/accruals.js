// Income accruals: daily interest on debt and deposits, and dividends receivable between ex-date and payment.
// Valuation reads unsettled income_accrual rows as accrued income; nothing here posts transactions.

import { many } from '../../db.js';
import { addDays, addMonths, daysBetween, eachDay, isLeapYear } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { lotsAsOf, securityInfo } from '../corporate-actions/lots.js';
import { holdingDate, planCorporateAction, postingDate } from '../corporate-actions/plan.js';

export const DAY_COUNTS = ['ACT/365', 'ACT/360', '30/360', 'ACT/ACT'];

const ymd = (s) => [Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))];

/**
 * Fraction of a year between two dates under a day-count convention.
 * 30/360 is the US bond basis; ACT/ACT is ISDA (each day over the length of its own year).
 * @returns Decimal
 */
export function yearFraction(dayCount, from, to) {
  if (!(to > from)) return ZERO;
  switch (dayCount) {
    case 'ACT/360':
      return D(daysBetween(from, to)).div(360);
    case '30/360': {
      const [y1, m1, day1] = ymd(from);
      const [y2, m2, day2] = ymd(to);
      const d1 = Math.min(day1, 30);
      const d2 = day2 === 31 && d1 === 30 ? 30 : day2;
      return D(360 * (y2 - y1) + 30 * (m2 - m1) + (d2 - d1)).div(360);
    }
    case 'ACT/ACT': {
      // Each day of the period [from, to) counts over the length of the calendar year it falls in.
      let fraction = ZERO;
      let cursor = from;
      while (cursor < to) {
        const year = Number(cursor.slice(0, 4));
        const yearEnd = `${year + 1}-01-01`;
        const end = yearEnd < to ? yearEnd : to;
        fraction = fraction.plus(D(daysBetween(cursor, end)).div(isLeapYear(year) ? 366 : 365));
        cursor = end;
      }
      return fraction;
    }
    case 'ACT/365':
    default:
      return D(daysBetween(from, to)).div(365);
  }
}

/**
 * Interest earned on a holding from the close of `fromDate` to the close of `toDate`.
 * = quantity x face value x coupon rate x year fraction. Nothing accrues before the issue date or after maturity.
 * A deposit without a face value is taken at 1 per unit (quantity = principal).
 *
 * @param security  { face_value, coupon_rate (percent a year), day_count, issue_date?, maturity_date?, family? }
 * @returns decimal string with 4 places
 */
export function accruedInterest(security, quantity, fromDate, toDate) {
  let from = fromDate;
  let to = toDate;
  if (security.issue_date && from < security.issue_date) from = security.issue_date;
  if (security.maturity_date && to > security.maturity_date) to = security.maturity_date;
  const face = security.face_value !== null && security.face_value !== undefined && security.face_value !== ''
    ? D(security.face_value) : (security.family === 'deposit' ? D(1) : ZERO);
  if (!(to > from) || !D(security.coupon_rate).gt(0) || !D(quantity).gt(0) || !face.gt(0)) return '0.0000';
  // The year fraction is a division carried to 40 digits, so an amount that is exactly half a unit in the fourth
  // place can come out a hair below it (33,764.38835 as 33,764.388349999...). Rounding to 12 places first puts it back.
  return D(quantity).times(face).times(security.coupon_rate).div(100).times(yearFraction(security.day_count || 'ACT/365', from, to)).toDecimalPlaces(12).toFixed(4);
}

/**
 * The latest coupon date on or before `date`, counted back from the maturity date in steps of 12 / coupon_frequency
 * months; the issue date when that is later; null when the security has no maturity date or frequency to count from.
 */
export function lastCouponDate(security, date) {
  const frequency = Number(security.coupon_frequency);
  let anchor = null;
  if (security.maturity_date && frequency > 0 && 12 % frequency === 0) {
    const step = 12 / frequency;
    for (let k = Math.max(0, Math.floor(daysBetween(date, security.maturity_date) / 31 / step) - 1); k < 2400; k += 1) {
      const c = addMonths(security.maturity_date, -k * step);
      if (c <= date) { anchor = c; break; }
    }
  }
  if (security.issue_date && security.issue_date <= date && (!anchor || security.issue_date > anchor)) anchor = security.issue_date;
  return anchor;
}

/**
 * Interest earned on one day (close of `prev` to close of `day`).
 * Actual-day conventions add up day by day, so this is accruedInterest(prev, day). 30/360 does not: counted one day
 * at a time, the 31st of a month earns nothing and the 1st earns a day, whereas the convention, applied from the
 * last coupon date as the market does, gives the 31st a day when the coupon day is before the 30th. So for 30/360
 * the day's interest is the accrued interest from the last coupon date to `day` less that to `prev`; the running
 * total then equals the quoted accrued interest on every date, month-ends included.
 */
export function dailyInterest(security, quantity, prev, day) {
  if ((security.day_count || 'ACT/365') !== '30/360') return accruedInterest(security, quantity, prev, day);
  const anchor = lastCouponDate(security, prev);
  if (!anchor || anchor >= prev) return accruedInterest(security, quantity, prev, day);
  return D(accruedInterest(security, quantity, anchor, day)).minus(D(accruedInterest(security, quantity, anchor, prev))).toFixed(4);
}

/** Quantity movements of long lots per account + security, for interest-bearing securities. */
async function lotEvents(db, accountIds, to, pairs = null) {
  const rows = await many(db, `
    select l.account_id, l.security_id, l.open_date as date, l.quantity_open as quantity, l.open_txn_id as txn_id, false as closing
    from tax_lot l join security s on s.id = l.security_id join security_type st on st.id = s.security_type_id
    where l.account_id = any($1) and l.side = 'long' and l.open_date <= $2 and st.family in ('debt', 'deposit')
    union all
    select c.account_id, c.security_id, c.close_date, -c.quantity, c.close_txn_id, true
    from lot_closure c join tax_lot l on l.id = c.tax_lot_id join security s on s.id = c.security_id join security_type st on st.id = s.security_type_id
    where c.account_id = any($1) and l.side = 'long' and c.close_date <= $2 and st.family in ('debt', 'deposit')
    order by 1, 2, 3, 5`, [accountIds, to]);
  const byPair = new Map();
  for (const r of rows) {
    const key = `${r.account_id}:${r.security_id}`;
    if (pairs && !pairs.has(key)) continue;
    if (!byPair.has(key)) byPair.set(key, []);
    byPair.get(key).push(r);
  }
  return byPair;
}

/**
 * Mark interest accruals as settled by the transaction that paid them: the first posted INTEREST transaction of the
 * account + security dated on or after the accrual, or the sale / redemption that took the holding to zero.
 * Accruals settled by a transaction that has since been reversed are opened again first. Idempotent.
 * @returns number of accrual rows newly settled
 */
export async function settleAccruals(db, accountIds) {
  if (!accountIds.length) return 0;
  await db.query(`
    update income_accrual ia set settled_txn_id = null, updated_at = now()
    where ia.account_id = any($1) and ia.kind = 'interest' and ia.settled_txn_id is not null
      and exists (select 1 from txn t where t.id = ia.settled_txn_id and t.status <> 'posted')`, [accountIds]);
  const open = await many(db, `
    select distinct account_id, security_id from income_accrual
    where account_id = any($1) and kind = 'interest' and settled_txn_id is null and security_id is not null`, [accountIds]);
  if (!open.length) return 0;
  const pairs = new Set(open.map((r) => `${r.account_id}:${r.security_id}`));
  const events = await lotEvents(db, [...new Set(open.map((r) => r.account_id))], '9999-12-31', pairs);
  const interest = await many(db, `
    select t.account_id, t.security_id, t.trade_date as date, t.id
    from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = any($1) and t.status = 'posted' and tt.code = 'INTEREST' and t.security_id = any($2)
    order by t.trade_date, t.id`, [accountIds, [...new Set(open.map((r) => r.security_id))]]);
  const interestOf = new Map(); // 'account:security' -> its interest transactions in date order, in one pass
  for (const t of interest) {
    const k = `${t.account_id}:${t.security_id}`;
    (interestOf.get(k) ?? interestOf.set(k, []).get(k)).push(t);
  }
  let settled = 0;
  for (const { account_id: accountId, security_id: securityId } of open) {
    const key = `${accountId}:${securityId}`;
    const candidates = (interestOf.get(key) ?? []).map((t) => ({ date: t.date, id: t.id }));
    // A day that ends with nothing held, having closed something, settles whatever had accrued.
    let quantity = ZERO;
    const list = events.get(key) ?? [];
    for (let i = 0; i < list.length; i += 1) {
      quantity = quantity.plus(D(list[i].quantity));
      const endOfDay = i === list.length - 1 || list[i + 1].date !== list[i].date;
      if (!endOfDay || !quantity.isZero()) continue;
      const closes = list.filter((e) => e.date === list[i].date && e.closing);
      if (closes.length) candidates.push({ date: list[i].date, id: Math.max(...closes.map((e) => e.txn_id)) });
    }
    candidates.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    for (const c of candidates) {
      const res = await db.query(`
        update income_accrual set settled_txn_id = $4, updated_at = now()
        where account_id = $1 and security_id = $2 and kind = 'interest' and settled_txn_id is null and date <= $3`, [accountId, securityId, c.date, c.id]);
      settled += res.rowCount;
    }
  }
  return settled;
}

/**
 * Accrue interest day by day on debt and deposit holdings. The row dated D holds the interest earned from the close
 * of D-1 to the close of D on the quantity held at the close of D-1, by the security's day-count convention.
 * Idempotent: unsettled rows in the range are replaced, settled rows are left alone. Run inside withTx.
 * Finishes by settling accruals against interest received (see settleAccruals).
 *
 * @returns { rows, amount, settled }
 */
export async function accrueInterest(db, accountIds, from, to) {
  if (!accountIds.length || from > to) return { rows: 0, amount: '0.0000', settled: 0 };
  const events = await lotEvents(db, accountIds, to);
  const securityIds = [...new Set([...events.keys()].map((k) => Number(k.split(':')[1])))];
  const securities = new Map((await many(db, `
    select s.id, s.face_value, s.coupon_rate, s.coupon_frequency, s.day_count, s.issue_date, s.maturity_date, st.family
    from security s join security_type st on st.id = s.security_type_id where s.id = any($1)`, [securityIds])).map((s) => [s.id, s]));
  const rows = [];
  let amount = ZERO;
  for (const [key, list] of events) {
    const [accountId, securityId] = key.split(':').map(Number);
    const security = securities.get(securityId);
    if (!security || !D(security.coupon_rate).gt(0)) continue;
    let i = 0;
    let quantity = ZERO;
    for (const day of eachDay(from, to)) {
      const prev = addDays(day, -1);
      while (i < list.length && list[i].date <= prev) {
        quantity = quantity.plus(D(list[i].quantity));
        i += 1;
      }
      if (!quantity.gt(0)) continue;
      const value = dailyInterest(security, quantity, prev, day);
      if (!D(value).gt(0)) continue;
      rows.push([accountId, securityId, day, value]);
      amount = amount.plus(D(value));
    }
  }
  await db.query(`
    delete from income_accrual where account_id = any($1) and kind = 'interest' and settled_txn_id is null and date between $2 and $3`, [accountIds, from, to]);
  for (let at = 0; at < rows.length; at += 1000) {
    const chunk = rows.slice(at, at + 1000);
    const params = [];
    const values = chunk.map((r) => {
      params.push(...r);
      const n = params.length;
      return `($${n - 3}, $${n - 2}, $${n - 1}, 'interest', $${n})`;
    });
    await db.query(`insert into income_accrual (account_id, security_id, date, kind, amount) values ${values.join(', ')} on conflict do nothing`, params);
  }
  const settled = await settleAccruals(db, accountIds);
  return { rows: rows.length, amount: amount.toFixed(4), settled };
}

/**
 * Dividends receivable: for every approved (or applied) cash dividend with an ex-date up to `to`, one accrual row per
 * entitled account dated the ex-date for the gross dividend. It is settled by the DIVIDEND transaction once the action
 * is applied. Applied actions are only revisited when their ex-date is in the range. Idempotent. Run inside withTx.
 *
 * @returns { rows, amount }
 */
export async function accrueDividends(db, accountIds, from, to) {
  if (!accountIds.length || from > to) return { rows: 0, amount: '0.0000' };
  await db.query(`
    delete from income_accrual ia
    where ia.account_id = any($1) and ia.kind = 'dividend' and ia.settled_txn_id is null and ia.date between $2 and $3
      and not exists (
        select 1 from corporate_action ca
        where ca.security_id = ia.security_id and ca.ex_date = ia.date and ca.kind in ('dividend', 'fund_dividend')
          and ca.status in ('approved', 'applied') and ca.approval_status = 'approved')`, [accountIds, from, to]);
  const actions = await many(db, `
    select * from corporate_action
    where kind in ('dividend', 'fund_dividend') and approval_status = 'approved' and ex_date is not null and ex_date <= $2
      and (status = 'approved' or (status = 'applied' and ex_date >= $1))
    order by ex_date, id`, [from, to]);
  let count = 0;
  let amount = ZERO;
  for (const ca of actions) {
    if (!(postingDate(ca) > ca.ex_date)) continue;
    const security = await securityInfo(db, ca.security_id);
    const reinvest = ca.kind === 'fund_dividend' && (ca.payout_option ?? security?.fund_option) === 'reinvest';
    if (reinvest) continue;
    const lots = await lotsAsOf(db, ca.security_id, holdingDate(ca), accountIds);
    const paid = new Map((await many(db, `
      select account_id, txn_ids, result from corporate_action_application where corporate_action_id = $1 and status = 'applied'`, [ca.id]))
      .map((a) => [a.account_id, a.result?.txns?.find((t) => t.role === 'dividend')?.id ?? a.txn_ids?.[0] ?? null]));
    for (const [accountId, accountLots] of lots) {
      let plan;
      try {
        plan = planCorporateAction(ca, accountLots, { security });
      } catch {
        continue;
      }
      if (!D(plan.cash).gt(0)) continue;
      await db.query(`
        insert into income_accrual (account_id, security_id, date, kind, amount, settled_txn_id) values ($1, $2, $3, 'dividend', $4, $5)
        on conflict (account_id, coalesce(security_id, 0), date, kind) do update
          set amount = excluded.amount, settled_txn_id = excluded.settled_txn_id, updated_at = now()`,
      [accountId, ca.security_id, ca.ex_date, plan.cash, paid.get(accountId) ?? null]);
      count += 1;
      amount = amount.plus(D(plan.cash));
    }
  }
  return { rows: count, amount: amount.toFixed(4) };
}
