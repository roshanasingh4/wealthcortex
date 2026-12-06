// Fund expenses accrued into the NAV (audit, trustee, administration, ...) and the payments made against them.
// The accrual is worked out when a NAV is computed (calc.expenseAccrued); nothing is stored per day. What the fund
// owes on a date is accrued to that date less paid on or before it, and fundNetAssets deducts it.
// A payment is an EXPENSE transaction on the fund account, so the cash and the amount owed fall together and the NAV
// does not move when an expense is paid.

import { insert, many, one, update } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { postTransaction, reverseTransaction } from '../transactions/service.js';
import { EXPENSE_BASES, expenseAccrued } from './calc.js';

const f2 = (v) => D(v).toFixed(2);
const field = (path, message) => [{ path, message }];
const MAX_NAME = 200;
const MAX_TEXT = 1000;

/**
 * The base of a percentage expense for each published NAV date before `before`: what the units held at the close of
 * that date own, i.e. NAV per unit x the units outstanding after that date's dealing, summed over the classes.
 * (fund_nav.net_assets is before the day's dealing, which on the launch day is nothing.)
 * @returns [{ date, net_assets }]
 */
export function publishedBases(db, fundId, before) {
  return many(db, `
    select n.date, sum(n.nav_per_unit * coalesce((
      select sum(case when t.kind in ('subscription','transfer_in','distribution_reinvest') then t.units else -t.units end) from fund_unit_txn t
      where t.fund_id = n.fund_id and coalesce(t.fund_class_id, 0) = coalesce(n.fund_class_id, 0) and t.status = 'allotted' and t.nav_date <= n.date), 0)) as net_assets
    from fund_nav n where n.fund_id = $1 and n.status = 'published' and n.date < $2 group by n.date order by n.date`, [fundId, before]);
}

/** The latest date with a published NAV, or null. */
async function lastPublished(db, fundId) {
  const row = await one(db, "select max(date) as date from fund_nav where fund_id = $1 and status = 'published'", [fundId]);
  return row?.date ?? null;
}

/**
 * What the fund owes for its expenses on a date.
 * @returns { accrued, paid, payable, lines: [{ id, name, basis, accrued, paid, payable, days, days_without_base }] }
 *   payable = accrued - paid; it is negative when an expense was paid ahead of its accrual (a prepayment).
 */
export async function expensesPayable(db, fundId, date) {
  const expenses = await many(db, 'select * from fund_expense where fund_id = $1 and accrue_from <= $2 order by accrue_from, id', [fundId, date]);
  const paidRows = await many(db, `
    select p.fund_expense_id, sum(p.amount) as paid from fund_expense_payment p join fund_expense e on e.id = p.fund_expense_id
    where e.fund_id = $1 and p.status = 'paid' and p.date <= $2 group by p.fund_expense_id`, [fundId, date]);
  const paidBy = new Map(paidRows.map((r) => [r.fund_expense_id, D(r.paid)]));
  // Payments against an expense that starts later still count: they are money the fund has paid ahead.
  const ids = new Set(expenses.map((e) => e.id));
  const early = paidRows.filter((r) => !ids.has(r.fund_expense_id));
  const bases = expenses.some((e) => e.basis === 'pct_net_assets') ? await publishedBases(db, fundId, date) : [];
  const lines = expenses.map((e) => {
    const a = expenseAccrued(e, date, bases);
    const paid = paidBy.get(e.id) ?? ZERO;
    return { id: e.id, name: e.name, basis: e.basis, accrued: a.accrued, paid: f2(paid), payable: f2(D(a.accrued).minus(paid)), days: a.days, days_without_base: a.days_without_base };
  });
  if (early.length) {
    const names = await many(db, 'select id, name, basis from fund_expense where id = any($1)', [early.map((r) => r.fund_expense_id)]);
    for (const r of early) {
      const e = names.find((n) => n.id === r.fund_expense_id);
      lines.push({ id: e.id, name: e.name, basis: e.basis, accrued: '0.00', paid: f2(r.paid), payable: f2(D(r.paid).negated()), days: 0, days_without_base: 0 });
    }
  }
  const total = (k) => f2(lines.reduce((s, l) => s.plus(D(l[k])), ZERO));
  return { accrued: total('accrued'), paid: total('paid'), payable: total('payable'), lines };
}

/** Expenses of a fund with what each has accrued, been paid and is owed on `asOf`, and its payments. */
export async function listExpenses(db, fundId, asOf) {
  const rows = await many(db, 'select * from fund_expense where fund_id = $1 order by accrue_from, id', [fundId]);
  const owed = await expensesPayable(db, fundId, asOf);
  const payments = await many(db, `
    select p.id, p.fund_expense_id, p.date, p.amount, p.status, p.txn_id, p.narration, p.cancel_reason from fund_expense_payment p
    join fund_expense e on e.id = p.fund_expense_id where e.fund_id = $1 order by p.date desc, p.id desc`, [fundId]);
  return {
    as_of: asOf, accrued: owed.accrued, paid: owed.paid, payable: owed.payable,
    rows: rows.map((e) => {
      const line = owed.lines.find((l) => l.id === e.id);
      return { ...e, accrued: line?.accrued ?? '0.00', paid: line?.paid ?? '0.00', payable: line?.payable ?? '0.00', days_without_base: line?.days_without_base ?? 0, payments: payments.filter((p) => p.fund_expense_id === e.id) };
    }),
  };
}

/** Check an expense from a request body: the fields that may be set, in their stored form. */
export function checkExpense(input = {}) {
  const errors = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) errors.push({ path: 'name', message: 'Required' });
  else if (name.length > MAX_NAME) errors.push({ path: 'name', message: `At most ${MAX_NAME} characters` });
  if (!EXPENSE_BASES.includes(input.basis)) errors.push({ path: 'basis', message: 'Choose a fixed amount a year or a percentage of net assets' });
  const amount = (v) => v !== undefined && v !== null && v !== '' && /^\d+(\.\d+)?$/.test(String(v));
  if (input.basis === 'fixed' && !amount(input.annual_amount)) errors.push({ path: 'annual_amount', message: 'Give the amount a year, zero or more' });
  if (input.basis === 'pct_net_assets' && (!amount(input.rate_pct) || D(input.rate_pct).gt(100))) errors.push({ path: 'rate_pct', message: 'Give a percentage a year between 0 and 100' });
  if (!isDate(input.accrue_from)) errors.push({ path: 'accrue_from', message: 'Required date' });
  const to = input.accrue_to === '' || input.accrue_to === undefined ? null : input.accrue_to;
  if (to !== null && !isDate(to)) errors.push({ path: 'accrue_to', message: 'Not a date' });
  else if (to && isDate(input.accrue_from) && to < input.accrue_from) errors.push({ path: 'accrue_to', message: 'On or after the first day' });
  const notes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, MAX_TEXT) : null;
  if (errors.length) throw badRequest('Check the expense', errors);
  return {
    name, basis: input.basis, annual_amount: input.basis === 'fixed' ? D(input.annual_amount).toFixed(4) : null,
    rate_pct: input.basis === 'pct_net_assets' ? D(input.rate_pct).toFixed(6) : null, accrue_from: input.accrue_from, accrue_to: to, notes,
  };
}

const sameAccrual = (a, b) => a.basis === b.basis && a.accrue_from === b.accrue_from
  && (a.annual_amount === null ? b.annual_amount === null : b.annual_amount !== null && D(a.annual_amount).eq(D(b.annual_amount)))
  && (a.rate_pct === null ? b.rate_pct === null : b.rate_pct !== null && D(a.rate_pct).eq(D(b.rate_pct)));

/**
 * Add an expense to a fund, or change one. A published NAV already carries what an expense accrued up to its date, so
 * a change may not alter that: once a NAV is published on or after its first day, only the name, the notes and an end
 * date on or after that NAV may change. To change the amount or rate from a date, end the expense and add a new one.
 */
export async function saveExpense(db, fund, input, user, existingId = null) {
  const row = checkExpense(input);
  const published = await lastPublished(db, fund.id);
  if (existingId) {
    const before = await one(db, 'select * from fund_expense where id = $1 and fund_id = $2 for update', [Number(existingId) || 0, fund.id]);
    if (!before) throw notFound('Expense');
    if (published && before.accrue_from <= published) {
      if (!sameAccrual(before, row)) throw rule(`The NAV of ${published} already includes this expense. End it (with an end date on or after ${published}) and add a new one to change the amount, the rate or the first day`, field('accrue_from', 'Already in a published NAV'));
      if (row.accrue_to && row.accrue_to < published) throw rule(`The NAV of ${published} already includes this expense up to that date, so it cannot end earlier`, field('accrue_to', `On or after ${published}`));
    }
    const saved = await update(db, 'fund_expense', before.id, { ...row, updated_by: user?.id ?? null });
    await audit(db, user, 'fund_expense', before.id, 'update', before, saved);
    return saved;
  }
  if (published && row.accrue_from <= published) {
    throw rule(`The NAV of ${published} is published. An expense added now accrues from the day after it at the earliest`, field('accrue_from', 'After the latest published NAV'));
  }
  const saved = await insert(db, 'fund_expense', { fund_id: fund.id, ...row, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  await audit(db, user, 'fund_expense', saved.id, 'create', null, saved);
  return saved;
}

/** Load an expense with its fund id, or 404. */
export async function getExpense(db, id, lock = false) {
  const row = await one(db, `select * from fund_expense where id = $1${lock ? ' for update' : ''}`, [Number(id) || 0]);
  if (!row) throw notFound('Expense');
  return row;
}

/**
 * Pay an expense out of the fund account: one EXPENSE transaction dated `date` and a payment row linked to it.
 * Run inside a transaction. @returns the payment row
 */
export async function payExpense(db, fund, expense, input = {}, user = null) {
  const errors = [];
  if (!isDate(input.date)) errors.push({ path: 'date', message: 'Required date' });
  if (!/^\d+(\.\d+)?$/.test(String(input.amount ?? '')) || D(input.amount).lte(0)) errors.push({ path: 'amount', message: 'Give an amount above zero' });
  if (errors.length) throw badRequest('Check the payment', errors);
  const narration = typeof input.narration === 'string' && input.narration.trim() ? input.narration.trim().slice(0, MAX_TEXT) : null;
  const amount = D(input.amount).toFixed(4);
  const row = await insert(db, 'fund_expense_payment', {
    fund_expense_id: expense.id, date: input.date, amount, narration, status: 'paid', created_by: user?.id ?? null, updated_by: user?.id ?? null,
  });
  const { txn } = await postTransaction(db, {
    account_id: fund.fund_account_id, type: 'EXPENSE', trade_date: input.date, gross_amount: amount, source: 'system',
    source_ref: `fund_expense_payment:${row.id}`, narration: narration ?? `Fund expense paid: ${expense.name}`,
  }, user);
  const saved = await update(db, 'fund_expense_payment', row.id, { txn_id: txn.id });
  await audit(db, user, 'fund_expense_payment', row.id, 'pay', null, saved);
  return saved;
}

/** Cancel a payment: its transaction is reversed and the row kept as cancelled. Run inside a transaction. */
export async function cancelExpensePayment(db, paymentId, reason, user = null) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) throw badRequest('Give the reason for cancelling the payment', field('reason', 'Required'));
  const p = await one(db, 'select * from fund_expense_payment where id = $1 for update', [Number(paymentId) || 0]);
  if (!p) throw notFound('Payment');
  if (p.status !== 'paid') throw rule('This payment is already cancelled');
  if (p.txn_id) await reverseTransaction(db, p.txn_id, user, `Fund expense payment cancelled: ${why.slice(0, 200)}`);
  const saved = await update(db, 'fund_expense_payment', p.id, { status: 'cancelled', cancel_reason: why.slice(0, MAX_TEXT), updated_by: user?.id ?? null });
  await audit(db, user, 'fund_expense_payment', p.id, 'cancel', { status: 'paid' }, { status: 'cancelled', reason: why });
  return saved;
}
