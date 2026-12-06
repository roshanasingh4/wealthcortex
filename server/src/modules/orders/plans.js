// Systematic plans (SIP, SWP, STP): validation, due dates and order generation.

import { insert, many, one, update } from '../../db.js';
import { badRequest } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { addDays } from '../../lib/dates.js';
import { nextRunDate } from './engine.js';
import { createOrders } from './service.js';

/** Every holiday date (any exchange) as a Set of 'YYYY-MM-DD'. */
export async function loadHolidays(db) {
  return new Set((await many(db, 'select distinct date from holiday')).map((r) => r.date));
}

const SCHEDULE_FIELDS = ['frequency', 'day_of_month', 'start_date', 'end_date'];

/** CRUD beforeSave hook: validates the plan and works out `next_run_date` when the schedule is new or changed. */
export async function planBeforeSave(db, data, { existing }) {
  const p = { frequency: 'monthly', status: 'active', ...(existing ?? {}), ...data };
  const errors = [];
  const fund = async (id) => (await one(db, 'select st.family from security s join security_type st on st.id = s.security_type_id where s.id = $1', [id]))?.family === 'fund';
  if (!(await one(db, 'select id from account where id = $1', [p.account_id]))) errors.push({ path: 'account_id', message: 'Choose an account' });
  if (!(await fund(p.security_id))) errors.push({ path: 'security_id', message: 'Choose a fund' });
  if (p.kind === 'stp') {
    if (!p.target_security_id) errors.push({ path: 'target_security_id', message: 'A transfer plan needs the fund to move into' });
    else if (Number(p.target_security_id) === Number(p.security_id)) errors.push({ path: 'target_security_id', message: 'Must be a different fund' });
    else if (!(await fund(p.target_security_id))) errors.push({ path: 'target_security_id', message: 'Choose a fund' });
  } else data.target_security_id = null;
  if (p.amount !== undefined && p.amount !== null && !(Number(p.amount) > 0)) errors.push({ path: 'amount', message: 'Must be more than zero' });
  if (p.end_date && p.start_date && p.end_date < p.start_date) errors.push({ path: 'end_date', message: 'Cannot be before the start date' });
  const whole = (v) => /^\d{1,6}$/.test(String(v));
  if (p.max_installments !== null && p.max_installments !== undefined && p.max_installments !== '') {
    if (!whole(p.max_installments) || Number(p.max_installments) < 1) errors.push({ path: 'max_installments', message: 'Must be a whole number, 1 or more' });
    else if (existing && Number(p.max_installments) < Number(existing.installments_done ?? 0)) errors.push({ path: 'max_installments', message: `${existing.installments_done} instalments are already done` });
  } else if (Object.prototype.hasOwnProperty.call(data, 'max_installments')) data.max_installments = null;
  if (p.skip_installments !== null && p.skip_installments !== undefined && p.skip_installments !== '') {
    if (!whole(p.skip_installments) || Number(p.skip_installments) > 120) errors.push({ path: 'skip_installments', message: 'Must be a whole number, at most 120' });
  } else if (Object.prototype.hasOwnProperty.call(data, 'skip_installments')) data.skip_installments = 0;
  // Counters are the server's: a caller cannot set what has been done or skipped.
  delete data.installments_done;
  delete data.skipped_count;
  if (p.frequency !== 'weekly' && !p.day_of_month && p.start_date) data.day_of_month = Number(p.start_date.slice(8));
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  const changed = !existing || SCHEDULE_FIELDS.some((k) => data[k] !== undefined && String(data[k]) !== String(existing[k]));
  if (changed && p.start_date) {
    const after = existing?.last_run_date && existing.last_run_date >= p.start_date ? existing.last_run_date : addDays(p.start_date, -1);
    data.next_run_date = nextRunDate({ ...p, ...data }, after, await loadHolidays(db));
    if (data.next_run_date === null && p.status === 'active') data.status = 'completed';
  }
  return data;
}

const PLAN_SQL = `
  select p.*, a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name,
    t.code as target_security_code, t.name as target_security_name
  from systematic_plan p join account a on a.id = p.account_id join security s on s.id = p.security_id
  left join security t on t.id = p.target_security_id`;

/** Plans of a set of accounts with names. Filters: status, kind, account_id. */
export async function listPlans(db, accountIds, filters = {}) {
  const where = ['p.account_id = any($1)'];
  const params = [accountIds];
  for (const k of ['status', 'kind', 'account_id']) {
    if (!filters[k]) continue;
    params.push(filters[k]);
    where.push(`p.${k} = $${params.length}`);
  }
  const rows = await many(db, `${PLAN_SQL} where ${where.join(' and ')} order by (p.status = 'active') desc, p.next_run_date nulls last, p.id`, params);
  return { rows, total: rows.length, page: 1, pageSize: rows.length };
}

const LABEL = { sip: 'SIP', swp: 'SWP', stp: 'STP' };

/**
 * Create the orders of every active plan whose `next_run_date` is on or before `date`.
 * SIP: a buy for the amount. SWP: a sell for the amount. STP: a sell of the source fund and a buy of the target,
 * both for the amount. Orders are amount-based drafts with source 'plan' and source_ref = the plan id, checked like
 * any other order. A plan that missed several dates gets one set of orders, then moves to its next date after
 * `date`; a plan past its end date becomes `completed`. Records a `job_run` named `plan_orders`.
 * Call it inside a transaction.
 * @returns { job_run_id, date, plans, orders, completed, failed: [{ plan_id, message }], order_ids }
 */
export async function generatePlanOrders(db, date, user = null) {
  const job = await insert(db, 'job_run', { job: 'plan_orders', business_date: date, params: JSON.stringify({ date }), created_by: user?.id ?? null });
  const summary = { date, plans: 0, orders: 0, completed: 0, skipped: 0, failed: [], order_ids: [] };
  const holidays = await loadHolidays(db);
  const due = await many(db, "select * from systematic_plan where status = 'active' and next_run_date is not null and next_run_date <= $1 order by id for update", [date]);
  for (const plan of due) {
    const common = { account_id: plan.account_id, amount: plan.amount, source: 'plan', source_ref: String(plan.id), note: `${LABEL[plan.kind]} plan ${plan.id}, due ${plan.next_run_date}` };
    const orders = {
      sip: [{ ...common, security_id: plan.security_id, side: 'buy', reason: 'DEPLOY' }],
      swp: [{ ...common, security_id: plan.security_id, side: 'sell', reason: 'REDEEM' }],
      stp: [{ ...common, security_id: plan.security_id, side: 'sell', reason: 'OTHER' }, { ...common, security_id: plan.target_security_id, side: 'buy', reason: 'OTHER' }],
    }[plan.kind];
    // An instalment the client asked to skip: no orders, the plan moves on and the skip is used up.
    if (Number(plan.skip_installments) > 0) {
      const next = nextRunDate(plan, date, holidays);
      await update(db, 'systematic_plan', plan.id, {
        skip_installments: Number(plan.skip_installments) - 1, skipped_count: Number(plan.skipped_count) + 1, next_run_date: next, status: next ? 'active' : 'completed', updated_by: user?.id ?? null,
      });
      await audit(db, user, 'systematic_plan', plan.id, 'skip_installment', { next_run_date: plan.next_run_date }, { next_run_date: next, date });
      summary.skipped += 1;
      if (!next) summary.completed += 1;
      continue;
    }
    await db.query('savepoint plan_orders');
    try {
      const created = await createOrders(db, orders, user, { asOf: date });
      const done = Number(plan.installments_done) + 1;
      // The plan ends at its end date or after the agreed number of instalments, whichever comes first.
      const next = plan.max_installments && done >= Number(plan.max_installments) ? null : nextRunDate(plan, date, holidays);
      await update(db, 'systematic_plan', plan.id, { last_run_date: date, next_run_date: next, installments_done: done, status: next ? 'active' : 'completed', updated_by: user?.id ?? null });
      await db.query('release savepoint plan_orders');
      summary.plans += 1;
      summary.orders += created.length;
      summary.order_ids.push(...created.map((o) => o.id));
      if (!next) summary.completed += 1;
    } catch (err) {
      await db.query('rollback to savepoint plan_orders');
      if (!err.status) throw err;
      summary.failed.push({ plan_id: plan.id, message: err.message });
    }
  }
  await db.query("update job_run set status = 'done', finished_at = now(), summary = $2 where id = $1", [job.id, JSON.stringify(summary)]);
  await audit(db, user, 'job_run', job.id, 'plan_orders', null, { date, plans: summary.plans, orders: summary.orders, completed: summary.completed, skipped: summary.skipped, failed: summary.failed.length });
  return { job_run_id: job.id, ...summary };
}
