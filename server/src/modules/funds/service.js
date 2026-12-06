// Fund unit accounting: NAV, unit transactions, register, investor statement, distributions.
// The fund's assets are an ordinary account valued by the valuation module; this file adds the unit layer.
// Cash only ever moves through postTransaction / reverseTransaction.

import { insert, many, one, update, withTx } from '../../db.js';
import { badRequest, conflict, forbidden, notFound, rule } from '../../http.js';
import { accountsVisible, assertAccountVisible, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { addDays, daysBetween, isDate } from '../../lib/dates.js';
import { D, formatInr, ZERO } from '../../lib/money.js';
import { getParam, mayDecideOn } from '../../lib/params.js';
import { postTransaction, reverseTransaction } from '../transactions/service.js';
import { valuationAsOf } from '../valuation/service.js';
import {
  UNITS_IN, allocateClasses, costOfUnits, distributionPayout, holdingValue, investorXirr, navPerUnit, positions, redemptionProceeds,
  unitRollForward, unitsAllotted, unitsForAmount,
} from './calc.js';
import { expensesPayable } from './expenses.js';

const inTx = (db, fn) => (typeof db.release === 'function' ? fn(db) : withTx(fn));
const f2 = (v) => D(v).toFixed(2);
const f4 = (v) => D(v).toFixed(4);
const pct = (part, whole) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(4) : null);
const field = (path, message) => [{ path, message }];
const signedUnits = "case when kind in ('subscription','transfer_in','distribution_reinvest') then units else -units end";
const unitOpts = (fund) => ({ precision: fund.unit_precision, rounding: fund.unit_rounding });
const sourceRef = (unitTxnId) => `fund_unit_txn:${unitTxnId}`;

function needDate(value, name) {
  if (!isDate(value)) throw badRequest(`${name} must be a date (YYYY-MM-DD)`, field(name, 'Not a date'));
  return value;
}
// Up to 14 digits before the point: what the numeric columns hold, so an absurd figure is a 400 and not a database error.
const NUMBER = /^\d{1,14}(\.\d{1,10})?$/;
const isNumber = (value) => (typeof value === 'string' || typeof value === 'number') && NUMBER.test(String(value));
const note = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null);
function needPositive(value, name) {
  if (value === null || value === undefined || value === '' || !isNumber(value) || D(value).lte(0)) {
    throw badRequest(`${name} must be a number greater than zero`, field(name, 'Must be greater than zero'));
  }
  return String(value);
}
function optionalAmount(value, name) {
  if (value === null || value === undefined || value === '') return null;
  if (!isNumber(value)) throw badRequest(`${name} must be a number of zero or more`, field(name, 'Must be zero or more'));
  return String(value);
}
function optionalPct(value, name) {
  const v = optionalAmount(value, name);
  if (v !== null && D(v).gt(100)) throw badRequest(`${name} cannot be more than 100`, field(name, 'More than 100'));
  return v;
}

// A time of day as 'HH:MM' or 'HH:MM:SS' (what a time column gives back).
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const hhmmss = (value) => (String(value).length === 5 ? `${value}:00` : String(value));
function optionalTime(value, name) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !TIME.test(value.trim())) throw badRequest(`${name} must be a time of day, like 14:30`, field(name, 'Use hours and minutes, like 14:30'));
  return hhmmss(value.trim());
}

/**
 * The first date whose NAV may deal an instruction. With a dealing cut-off on the fund, an instruction received
 * after it (later than the cut-off time, on the instruction's own date) waits for the next day's NAV; one received
 * at the cut-off time or before, or with no time recorded, is dealt from its own date.
 * @returns the date, or null when it is the instruction's own date
 */
export function dealingDate(fund, date, receivedTime) {
  if (!fund.dealing_cutoff_time || !receivedTime) return null;
  return hhmmss(receivedTime) > hhmmss(fund.dealing_cutoff_time) ? addDays(date, 1) : null;
}

const positiveOrNull = (value) => (value !== null && value !== undefined && D(value).gt(0) ? D(value) : null);

// ---- funds and classes ----

export async function getFund(db, id) {
  const fund = await one(db, `
    select f.*, s.code as strategy_code, s.name as strategy_name, s.min_investment, s.min_additional, s.min_redemption,
      a.code as fund_account_code, a.name as fund_account_name
    from fund f join strategy s on s.id = f.strategy_id join account a on a.id = f.fund_account_id where f.id = $1`, [Number(id) || 0]);
  if (!fund) throw notFound('Fund');
  return fund;
}

/** Every account a fund is made of: the fund account that holds the assets, and each investor (see fundInvestors). */
export async function fundAccountIds(db, fund) {
  const investors = await many(db, `
    select a.id from account a where (a.service_type = 'fund_investor' and a.strategy_id = $2)
       or a.id in (select investor_account_id from fund_unit_txn where fund_id = $1 and status <> 'cancelled')`, [fund.id, fund.strategy_id]);
  return [fund.fund_account_id, ...investors.map((r) => r.id)];
}

/** True when the user may see the fund as a whole: no access rules, or rules that cover the fund account and every investor. */
export async function fundVisible(db, user, fund) {
  if (!(await visibility(db, user)).restricted) return true;
  return accountsVisible(db, user, await fundAccountIds(db, fund));
}

/**
 * 404 unless the user may see the fund as a whole. NAV, the register, allotment and distributions are about every
 * investor at once, so a user limited to some clients gets them only when all of the fund's accounts are theirs.
 */
export async function assertFundVisible(db, user, fund, what = 'Fund') {
  if (!(await fundVisible(db, user, fund))) throw notFound(what);
}

/** Serialise unit dealing of one fund (transfers, allotment), so two requests cannot both spend the same units. */
const lockFund = (db, fundId) => db.query('select id from fund where id = $1 for update', [fundId]);

export const listClasses = (db, fundId) => many(db, 'select * from fund_class where fund_id = $1 order by code', [fundId]);

/** CRUD hook: the strategy must be unitized (kind aif) or flagged, and the fund account a fund_account. */
export async function checkFund(db, data, { existing }) {
  const row = { ...(existing || {}), ...data };
  if (data.dealing_cutoff_time !== undefined && data.dealing_cutoff_time !== null) data.dealing_cutoff_time = optionalTime(data.dealing_cutoff_time, 'dealing_cutoff_time');
  if (data.min_holding !== undefined && data.min_holding !== null && (!isNumber(data.min_holding) || D(data.min_holding).lt(0))) {
    throw badRequest('The minimum holding must be a number of zero or more', field('min_holding', 'Must be zero or more'));
  }
  const account = await one(db, 'select id, service_type, strategy_id from account where id = $1', [row.fund_account_id]);
  if (!account) throw badRequest('The fund account does not exist', field('fund_account_id', 'Not found'));
  if (account.service_type !== 'fund_account') {
    throw rule('The fund account must be an account with service type "fund account"', field('fund_account_id', 'Not a fund account'));
  }
  const strategy = await one(db, 'select id, kind, ext_refs from strategy where id = $1', [row.strategy_id]);
  if (!strategy) throw badRequest('The strategy does not exist', field('strategy_id', 'Not found'));
  if (strategy.kind !== 'aif' && !strategy.ext_refs?.unitized) {
    throw rule('The strategy must be of kind AIF, or be flagged as unitized', field('strategy_id', 'Not a unitized strategy'));
  }
  if (existing && (data.fund_account_id ?? existing.fund_account_id) !== existing.fund_account_id) {
    const used = await one(db, 'select 1 from fund_unit_txn where fund_id = $1 limit 1', [existing.id]);
    if (used) throw rule('The fund account cannot change once the fund has unit transactions', field('fund_account_id', 'Fund has unit transactions'));
  }
}

async function resolveClass(db, fund, input) {
  if (!fund.classes_enabled) return null;
  if (input === null || input === undefined || input === '') throw badRequest('Choose a unit class', field('class', 'Required for a fund with classes'));
  const row = await one(db, 'select * from fund_class where fund_id = $1 and (id::text = $2 or code = $2)', [fund.id, String(input)]);
  if (!row) throw badRequest('This fund has no such unit class', field('class', 'Unknown class'));
  if (!row.active) throw rule('This unit class is not open', field('class', 'Inactive class'));
  return row.id;
}

/** The investor account, checked. An account outside the user's coverage answers exactly like one that does not exist. */
async function investorAccount(db, id, onDate, user = null) {
  const account = await one(db, 'select id, code, name, service_type, status, inception_date, strategy_id from account where id = $1', [Number(id) || 0]);
  if (!account || !(await accountsVisible(db, user, [account.id]))) throw badRequest('The investor account does not exist', field('investor_account_id', 'Not found'));
  if (account.service_type !== 'fund_investor') throw rule('Units can only be held by an account with service type "fund investor"', field('investor_account_id', 'Not a fund investor account'));
  if (account.status !== 'active') throw rule(`Account ${account.code} is ${account.status}`, field('investor_account_id', 'Not active'));
  if (onDate && account.inception_date && onDate < account.inception_date) throw rule(`Account ${account.code} starts on ${account.inception_date}`, field('date', 'Before the account inception date'));
  return account;
}

// ---- NAV ----

/** The published NAV in force on a date: the latest published row dated on or before it (for the class, if any). */
export function navOn(db, fundId, classId, date) {
  return one(db, `
    select * from fund_nav where fund_id = $1 and coalesce(fund_class_id, 0) = $2 and status = 'published' and date <= $3
    order by date desc limit 1`, [fundId, classId ?? 0, date]);
}

const publishedNavAt = (db, fundId, classId, date) => one(db,
  "select * from fund_nav where fund_id = $1 and coalesce(fund_class_id, 0) = $2 and status = 'published' and date = $3", [fundId, classId ?? 0, date]);

/** Units outstanding per class from allotted transactions. `before`: priced at a NAV date earlier than it. `upTo`: on or before. */
async function unitsByClass(db, fundId, { before = null, upTo = null } = {}) {
  const rows = await many(db, `
    select coalesce(fund_class_id, 0) as class_id, sum(${signedUnits}) as units from fund_unit_txn
    where fund_id = $1 and status = 'allotted' and ($2::date is null or nav_date < $2) and ($3::date is null or nav_date <= $3)
    group by 1`, [fundId, before, upTo]);
  return new Map(rows.map((r) => [r.class_id, D(r.units)]));
}

/**
 * Net assets belonging to the units outstanding before the day's dealing:
 * the fund account's net value, less subscription money received but not yet turned into units,
 * plus redemption money already paid out for units redeemed at this date's NAV.
 * With `afterDealing` it is the position after the day's dealing instead (what the units held at the close own).
 */
export async function fundNetAssets(db, fund, date, { afterDealing = false } = {}) {
  const { accounts, holdings } = await valuationAsOf(db, [fund.fund_account_id], date);
  const value = accounts[0] ?? { market_value: '0', cash: '0', accrued: '0', other_assets: '0', payables: '0', net_value: '0' };
  const pending = await one(db, `
    select coalesce(sum(amount), 0) as amount from fund_unit_txn
    where fund_id = $1 and kind = 'subscription' and status <> 'cancelled' and cash_txn_id is not null and date <= $2
      and not (status = 'allotted' and (nav_date < $2 or ($3 and nav_date = $2)))`, [fund.id, date, afterDealing]);
  const paid = afterDealing ? { amount: 0 } : await one(db, `
    select coalesce(sum(proceeds), 0) as amount from fund_unit_txn
    where fund_id = $1 and kind = 'redemption' and status = 'allotted' and nav_date = $2`, [fund.id, date]);
  // Fund expenses accrued and not yet paid (expenses.js); a fund without expense rows is not affected.
  const expenses = await expensesPayable(db, fund.id, date);
  const net = D(value.net_value).minus(D(pending.amount)).plus(D(paid.amount)).minus(D(expenses.payable));
  return {
    net_assets: f4(net), account_value: f4(value.net_value), market_value: f4(value.market_value), cash: f4(value.cash), accrued: f4(value.accrued),
    other_assets: f4(value.other_assets ?? 0), payables: f4(value.payables), subscriptions_awaiting_units: f4(pending.amount),
    redemptions_paid_today: f4(paid.amount), expenses_accrued: f4(expenses.accrued), expenses_paid: f4(expenses.paid), expenses_payable: f4(expenses.payable),
    ...(expenses.lines.length ? { expense_lines: expenses.lines } : {}), holdings,
  };
}

/** NAV figures for a date from the books as they stand now. Writes nothing. */
async function navFigures(db, fund, date) {
  const assets = await fundNetAssets(db, fund, date);
  const units = await unitsByClass(db, fund.id, { before: date });
  const detail = { ...assets, holdings: undefined };
  const face = fund.unit_face_value;
  if (!fund.classes_enabled) {
    const u = units.get(0) ?? ZERO;
    return [{ fund_class_id: null, net_assets: assets.net_assets, units_outstanding: u.toFixed(6), nav_per_unit: navPerUnit(assets.net_assets, u, { faceValue: face }), detail }];
  }
  const classes = await listClasses(db, fund.id);
  let days = 0;
  const bases = [];
  for (const c of classes) {
    const u = units.get(c.id) ?? ZERO;
    const prev = await one(db, "select date, nav_per_unit from fund_nav where fund_id = $1 and fund_class_id = $2 and status = 'published' and date < $3 order by date desc limit 1", [fund.id, c.id, date]);
    if (prev) days = Math.max(days, daysBetween(prev.date, date));
    bases.push({ id: c.id, base: u.gt(0) ? u.times(D(prev?.nav_per_unit ?? face)) : ZERO, fee_pct: c.management_fee_pct, expense_treatment: c.expense_treatment, units: u, cls: c });
  }
  const split = allocateClasses(assets.net_assets, bases, days);
  return bases.filter((b) => b.cls.active || b.units.gt(0)).map((b) => {
    const net = split.find((s) => s.id === b.id).net_assets;
    return {
      fund_class_id: b.id, net_assets: net, units_outstanding: b.units.toFixed(6), nav_per_unit: navPerUnit(net, b.units, { faceValue: face }),
      detail: { ...detail, fund_net_assets: assets.net_assets, class_code: b.cls.code, class_base: f4(b.base), days_since_last_nav: days },
    };
  });
}

/**
 * Compute the NAV of a date and keep it as a draft (replacing an earlier draft of that date).
 * @returns { fund_id, date, navs: [fund_nav row] } - one row, or one per class
 */
export async function computeNav(db, fundId, date, user = null) {
  needDate(date, 'date');
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, fundId);
    await assertFundVisible(tx, user, fund);
    await lockFund(tx, fund.id);
    if (fund.launch_date && date < fund.launch_date) throw rule(`The fund launches on ${fund.launch_date}`, field('date', 'Before the launch date'));
    const published = await one(tx, "select id from fund_nav where fund_id = $1 and date = $2 and status = 'published' limit 1", [fund.id, date]);
    if (published) throw conflict(`The NAV of ${date} is published and cannot be recomputed. Supersede it, with a reason, to record a corrected NAV.`);
    const navs = [];
    for (const fig of await navFigures(tx, fund, date)) {
      const values = { net_assets: fig.net_assets, units_outstanding: fig.units_outstanding, nav_per_unit: fig.nav_per_unit, detail: JSON.stringify(fig.detail) };
      const draft = await one(tx, "select id from fund_nav where fund_id = $1 and coalesce(fund_class_id, 0) = $2 and date = $3 and status = 'draft'", [fund.id, fig.fund_class_id ?? 0, date]);
      navs.push(draft
        ? await update(tx, 'fund_nav', draft.id, { ...values, created_by: user?.id ?? null, updated_by: user?.id ?? null })
        : await insert(tx, 'fund_nav', { fund_id: fund.id, fund_class_id: fig.fund_class_id, date, ...values, status: 'draft', created_by: user?.id ?? null, updated_by: user?.id ?? null }));
    }
    for (const n of navs) await audit(tx, user, 'fund_nav', n.id, 'compute', null, { fund_id: n.fund_id, fund_class_id: n.fund_class_id, date: n.date, net_assets: n.net_assets, units_outstanding: n.units_outstanding, nav_per_unit: n.nav_per_unit });
    return { fund_id: fund.id, date, navs };
  });
}

const PUBLISH_ROLES = ['checker', 'fund_manager'];
const mayPublish = (user) => !!user?.roles?.some((r) => r === 'admin' || PUBLISH_ROLES.includes(r));

/**
 * Publish a draft NAV. Needs the checker or fund manager role and, while the parameter funds_nav_maker_checker
 * is on, a different user from the one who computed the draft. A published NAV never changes.
 */
export async function publishNav(db, navId, user) {
  return inTx(db, async (tx) => {
    const nav = await one(tx, 'select * from fund_nav where id = $1 for update', [Number(navId) || 0]);
    if (!nav) throw notFound('NAV');
    await assertFundVisible(tx, user, await getFund(tx, nav.fund_id), 'NAV');
    if (nav.status !== 'draft') throw conflict(`This NAV is ${nav.status}. A published NAV cannot be changed; supersede it to record a correction.`);
    if (!mayPublish(user)) throw forbidden('Only a checker or a fund manager can publish a NAV');
    // The maker is whoever computed the draft last (computeNav stamps both columns), whatever roles that user holds.
    if (await getParam(tx, 'funds_nav_maker_checker', true) && !(await mayDecideOn(tx, user, [nav.created_by, nav.updated_by]))) {
      throw forbidden('You computed this NAV, so someone else has to publish it');
    }
    const row = await one(tx, "update fund_nav set status = 'published', published_by = $2, published_at = now(), updated_by = $2, updated_at = now() where id = $1 returning *", [nav.id, user.id]);
    await audit(tx, user, 'fund_nav', nav.id, 'publish', nav, row);
    return row;
  });
}

/** The inputs of a supersede: 400 without a reason or with a corrected NAV that is not a positive number. Returns the corrected NAV or null. */
export function checkSupersede({ reason, nav_per_unit: navOverride = null } = {}) {
  if (!reason || !String(reason).trim()) throw badRequest('Give the reason for superseding this NAV', field('reason', 'Required'));
  return navOverride === null || navOverride === undefined || navOverride === '' ? null : needPositive(navOverride, 'nav_per_unit');
}

export { mayPublish };

/**
 * This function does the correction; it does not ask for a second approver. The route does, through
 * lib/secondApproval.js (kind `nav_supersede`, see actions.js), and reaches this function on approval.
 *
 * Record a corrected NAV for a date that is already published. The old row is kept as 'superseded' and the new one
 * is published in its place with the reason. Nothing is re-priced: unit transactions already allotted keep the NAV
 * they were dealt at. Without `nav_per_unit` the figures are recomputed from the books as they stand now.
 */
export async function supersedeNav(db, navId, { reason, nav_per_unit: navOverride = null } = {}, user) {
  const override = checkSupersede({ reason, nav_per_unit: navOverride });
  return inTx(db, async (tx) => {
    const old = await one(tx, 'select * from fund_nav where id = $1 for update', [Number(navId) || 0]);
    if (!old) throw notFound('NAV');
    const fund = await getFund(tx, old.fund_id);
    await assertFundVisible(tx, user, fund, 'NAV');
    if (old.status !== 'published') throw rule('Only a published NAV can be superseded');
    if (!mayPublish(user)) throw forbidden('Only a checker or a fund manager can supersede a NAV');
    const fig = (await navFigures(tx, fund, old.date)).find((x) => (x.fund_class_id ?? 0) === (old.fund_class_id ?? 0));
    const units = fig?.units_outstanding ?? old.units_outstanding;
    const nav = override ?? fig?.nav_per_unit ?? old.nav_per_unit;
    const net = override ? f4(D(override).times(D(units))) : fig?.net_assets ?? old.net_assets;
    await tx.query("update fund_nav set status = 'superseded', updated_by = $2, updated_at = now() where id = $1", [old.id, user.id]);
    const row = await insert(tx, 'fund_nav', {
      fund_id: old.fund_id, fund_class_id: old.fund_class_id, date: old.date, net_assets: net, units_outstanding: units, nav_per_unit: nav,
      status: 'published', published_by: user.id, published_at: new Date(), supersedes_id: old.id, supersede_reason: String(reason).trim().slice(0, 1000),
      detail: JSON.stringify({ ...(fig?.detail ?? {}), entered_by_hand: !!override }), created_by: user.id, updated_by: user.id,
    });
    await audit(tx, user, 'fund_nav', row.id, 'supersede', old, row);
    return row;
  });
}

export function listNavs(db, fundId, { status = null, from = null, to = null, class_id: classId = null } = {}) {
  return many(db, `
    select n.*, c.code as class_code, c.name as class_name, m.name as created_by_name, p.name as published_by_name
    from fund_nav n left join fund_class c on c.id = n.fund_class_id
      left join app_user m on m.id = n.created_by left join app_user p on p.id = n.published_by
    where n.fund_id = $1 and ($2::text is null or n.status = $2) and ($3::date is null or n.date >= $3) and ($4::date is null or n.date <= $4)
      and ($5::bigint is null or n.fund_class_id = $5)
    order by n.date desc, c.code nulls first, n.id desc`, [fundId, status || null, from || null, to || null, classId || null]);
}

/** Published NAVs in date order, for the chart: [{ date, fund_class_id, class_code, nav_per_unit, net_assets, units_outstanding }]. */
export function navSeries(db, fundId, { from = null, to = null } = {}) {
  return many(db, `
    select n.date, n.fund_class_id, c.code as class_code, n.nav_per_unit, n.net_assets, n.units_outstanding
    from fund_nav n left join fund_class c on c.id = n.fund_class_id
    where n.fund_id = $1 and n.status = 'published' and ($2::date is null or n.date >= $2) and ($3::date is null or n.date <= $3)
    order by n.date, c.code nulls first`, [fundId, from || null, to || null]);
}

// ---- unit transactions ----

const TXN_SELECT = `
  select t.*, a.code as investor_code, a.name as investor_name, c.code as class_code
  from fund_unit_txn t join account a on a.id = t.investor_account_id left join fund_class c on c.id = t.fund_class_id`;

export const getUnitTxn = (db, id) => one(db, `${TXN_SELECT} where t.id = $1`, [Number(id) || 0]);

export function listUnitTxns(db, fundId, { status = null, kind = null, investor_account_id: investor = null, from = null, to = null } = {}) {
  return many(db, `${TXN_SELECT}
    where t.fund_id = $1 and ($2::text is null or t.status = $2) and ($3::text is null or t.kind = $3) and ($4::bigint is null or t.investor_account_id = $4)
      and ($5::date is null or t.date >= $5) and ($6::date is null or t.date <= $6)
    order by t.date desc, t.id desc`, [fundId, status || null, kind || null, investor ? Number(investor) : null, from || null, to || null]);
}

/** Units a holder has: allotted (optionally as of a NAV date) and what pending redemptions would take. */
async function unitsHeld(db, fundId, accountId, classId, upTo = null) {
  const row = await one(db, `
    select coalesce(sum(${signedUnits}), 0) as units from fund_unit_txn
    where fund_id = $1 and investor_account_id = $2 and coalesce(fund_class_id, 0) = $3 and status = 'allotted' and ($4::date is null or nav_date <= $4)`,
  [fundId, accountId, classId ?? 0, upTo]);
  return D(row.units);
}

/** Units and average cost of one holder from their allotted transactions. */
async function holderPosition(db, fundId, accountId, classId) {
  const rows = await many(db, `
    select investor_account_id, fund_class_id, kind, units, amount, cost from fund_unit_txn
    where fund_id = $1 and investor_account_id = $2 and coalesce(fund_class_id, 0) = $3 and status = 'allotted' order by nav_date, id`, [fundId, accountId, classId ?? 0]);
  return positions(rows).get(`${accountId}:${classId ?? 0}`) ?? { units: ZERO, cost: ZERO };
}

/**
 * Record a subscription. The money is posted to the fund account straight away (a capital DEPOSIT dated `date`);
 * the units stay pending until a NAV on or after that date is published and allotPending is run.
 * @param input { fund_id, investor_account_id, date, amount, class?, entry_load?, entry_load_pct?, drawdown_payment_id?, narration? }
 */
export async function subscribe(db, input, user = null) {
  const date = needDate(input.date, 'date');
  const amount = needPositive(input.amount, 'amount');
  const loadGiven = optionalAmount(input.entry_load, 'entry_load');
  const loadPct = optionalPct(input.entry_load_pct, 'entry_load_pct');
  const receivedTime = optionalTime(input.received_time, 'received_time');
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, input.fund_id);
    if (fund.status !== 'active') throw rule('This fund is closed');
    if (fund.launch_date && date < fund.launch_date) throw rule(`The fund launches on ${fund.launch_date}`, field('date', 'Before the launch date'));
    const account = await investorAccount(tx, input.investor_account_id, date, user);
    const classId = await resolveClass(tx, fund, input.class ?? input.fund_class_id);
    // The strategy's minimums. Money called against a commitment is exempt: the commitment was sized when it was made.
    if (!input.drawdown_payment_id) {
      const earlier = await one(tx, "select 1 from fund_unit_txn where fund_id = $1 and investor_account_id = $2 and kind in ('subscription','transfer_in') and status <> 'cancelled' limit 1", [fund.id, account.id]);
      const least = positiveOrNull(earlier ? fund.min_additional : fund.min_investment);
      if (least && D(amount).lt(least)) {
        throw rule(earlier
          ? `A further subscription to ${fund.name} must be at least ${formatInr(least)}. Increase the amount, or change the minimum on the strategy`
          : `A first subscription to ${fund.name} must be at least ${formatInr(least)}. Increase the amount, or change the minimum on the strategy`,
        field('amount', `At least ${formatInr(least)}`));
      }
    }
    const load = loadGiven !== null ? D(loadGiven).toDecimalPlaces(2) : D(amount).times(D(loadPct ?? 0)).div(100).toDecimalPlaces(2);
    if (load.gte(D(amount))) throw badRequest('The entry load must be less than the amount', field('entry_load', 'Too large'));
    const row = await insert(tx, 'fund_unit_txn', {
      fund_id: fund.id, fund_class_id: classId, investor_account_id: account.id, date, kind: 'subscription', amount: f4(amount), entry_load: f4(load),
      drawdown_payment_id: input.drawdown_payment_id ?? null, narration: note(input.narration), status: 'pending', received_time: receivedTime,
      dealing_date: dealingDate(fund, date, receivedTime), created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    const { txn } = await postTransaction(tx, {
      account_id: fund.fund_account_id, type: 'DEPOSIT', trade_date: date, gross_amount: f4(amount), source: 'system', source_ref: sourceRef(row.id),
      narration: `Subscription from ${account.code} ${account.name}`,
    }, user);
    await tx.query('update fund_unit_txn set cash_txn_id = $2 where id = $1', [row.id, txn.id]);
    await audit(tx, user, 'fund_unit_txn', row.id, 'subscribe', null, { ...row, cash_txn_id: txn.id });
    return getUnitTxn(tx, row.id);
  });
}

/**
 * Record a redemption request, by units or by amount (the gross value to redeem). It stays pending until
 * allotPending prices it; the money leaves the fund account then.
 * @param input { fund_id, investor_account_id, date, units? | amount?, class?, exit_load?, exit_load_pct?, narration? }
 */
export async function redeem(db, input, user = null) {
  const date = needDate(input.date, 'date');
  const hasUnits = input.units !== undefined && input.units !== null && input.units !== '';
  const hasAmount = input.amount !== undefined && input.amount !== null && input.amount !== '';
  if (hasUnits === hasAmount) throw badRequest('Give either the units or the amount to redeem', field(hasUnits ? 'amount' : 'units', 'Give units or an amount, not both'));
  const units = hasUnits ? needPositive(input.units, 'units') : null;
  const amount = hasAmount ? needPositive(input.amount, 'amount') : null;
  const exitLoad = optionalAmount(input.exit_load, 'exit_load');
  const exitLoadPct = optionalPct(input.exit_load_pct, 'exit_load_pct');
  const receivedTime = optionalTime(input.received_time, 'received_time');
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, input.fund_id);
    const account = await investorAccount(tx, input.investor_account_id, date, user);
    await lockFund(tx, fund.id);
    const classId = await resolveClass(tx, fund, input.class ?? input.fund_class_id);
    const held = await unitsHeld(tx, fund.id, account.id, classId);
    const queued = await one(tx, `
      select coalesce(sum(requested_units), 0) as units from fund_unit_txn
      where fund_id = $1 and investor_account_id = $2 and coalesce(fund_class_id, 0) = $3 and kind = 'redemption' and status = 'pending'`, [fund.id, account.id, classId ?? 0]);
    const free = held.minus(D(queued.units));
    let wanted = units ? D(units) : null;
    const nav = await navOn(tx, fund.id, classId, date);
    // An amount is checked against the latest published NAV; the exact units are worked out at allotment.
    if (!wanted) wanted = nav ? D(unitsForAmount(amount, nav.nav_per_unit, unitOpts(fund))) : null;
    if (free.lte(0) || (wanted && wanted.gt(free))) {
      throw rule(`${account.code} holds ${free.toFixed(fund.unit_precision)} units free to redeem, fewer than this redemption needs`, field(units ? 'units' : 'amount', 'More than the units held'));
    }
    // Minimum redemption and minimum holding, at the latest published NAV. Taking everything out is always allowed.
    if (nav && wanted && wanted.lt(free)) {
      const path = units ? 'units' : 'amount';
      const all = `redeem all ${free.toFixed(fund.unit_precision)} units`;
      const value = amount ? D(amount) : D(holdingValue(wanted, nav.nav_per_unit));
      const least = positiveOrNull(fund.min_redemption);
      if (least && value.lt(least)) {
        throw rule(`A redemption from ${fund.name} must be at least ${formatInr(least)}; this one is about ${formatInr(value)} at the NAV of ${nav.date}. Redeem more, or ${all} to take everything out`,
          field(path, `At least ${formatInr(least)}`));
      }
      const keep = positiveOrNull(fund.min_holding);
      const left = D(holdingValue(free.minus(wanted), nav.nav_per_unit));
      if (keep && left.lt(keep)) {
        throw rule(`This would leave ${account.code} holding about ${formatInr(left)}, less than the minimum holding of ${formatInr(keep)}. Redeem less, or ${all} instead`,
          field(path, `Would leave less than ${formatInr(keep)}`));
      }
    }
    const row = await insert(tx, 'fund_unit_txn', {
      fund_id: fund.id, fund_class_id: classId, investor_account_id: account.id, date, kind: 'redemption', amount: amount ? f4(amount) : null,
      requested_units: units ? D(units).toFixed(6) : null, exit_load: exitLoad ? f4(exitLoad) : '0', exit_load_pct: exitLoadPct ?? '0',
      narration: note(input.narration), status: 'pending', received_time: receivedTime, dealing_date: dealingDate(fund, date, receivedTime),
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'fund_unit_txn', row.id, 'redeem', null, row);
    return getUnitTxn(tx, row.id);
  });
}

/**
 * Allot everything pending that is dated on or before `date`, at the NAV published for `date`. An instruction
 * received after the fund's dealing cut-off counts from the day after its date (fund_unit_txn.dealing_date).
 * Subscriptions first (so the units exist), then redemptions, each in entry order.
 * @returns { date, allotted: [unit txn], skipped: [{ id, reason }] }
 */
export async function allotPending(db, fundId, date, user = null) {
  needDate(date, 'date');
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, fundId);
    await assertFundVisible(tx, user, fund);
    await lockFund(tx, fund.id);
    const pending = await many(tx, `
      select * from fund_unit_txn where fund_id = $1 and status = 'pending' and coalesce(dealing_date, date) <= $2
      order by case kind when 'subscription' then 0 else 1 end, date, id for update`, [fund.id, date]);
    const anyNav = await one(tx, "select 1 from fund_nav where fund_id = $1 and date = $2 and status = 'published' limit 1", [fund.id, date]);
    if (!anyNav) throw rule(`No NAV is published for ${date}. Compute and publish it first.`, field('date', 'No published NAV'));
    const allotted = [];
    const skipped = [];
    for (const t of pending) {
      const nav = await publishedNavAt(tx, fund.id, t.fund_class_id, date);
      if (!nav) { skipped.push({ id: t.id, reason: 'No NAV is published for this unit class on the date' }); continue; }
      const base = { nav_date: date, nav_per_unit: nav.nav_per_unit, status: 'allotted', updated_by: user?.id ?? null };
      if (t.kind === 'subscription') {
        const units = unitsAllotted(t.amount, t.entry_load, nav.nav_per_unit, unitOpts(fund));
        await update(tx, 'fund_unit_txn', t.id, { ...base, units });
      } else if (t.kind === 'redemption') {
        const held = await unitsHeld(tx, fund.id, t.investor_account_id, t.fund_class_id);
        let units = t.requested_units ? D(t.requested_units) : D(unitsForAmount(t.amount, nav.nav_per_unit, unitOpts(fund)));
        // Redeeming by amount for (within a rounding unit of) the whole holding takes the whole holding.
        if (!t.requested_units && units.gt(held) && units.minus(held).lte(D(1).div(D(10).pow(fund.unit_precision)))) units = held;
        if (units.gt(held)) { skipped.push({ id: t.id, reason: `Only ${held.toFixed(fund.unit_precision)} units are held` }); continue; }
        const pos = await holderPosition(tx, fund.id, t.investor_account_id, t.fund_class_id);
        const loadOf = D(t.exit_load).gt(0) ? D(t.exit_load) : units.times(D(nav.nav_per_unit)).times(D(t.exit_load_pct)).div(100);
        if (loadOf.gt(units.times(D(nav.nav_per_unit)).toDecimalPlaces(2))) { skipped.push({ id: t.id, reason: 'The exit load is more than the value redeemed' }); continue; }
        const money = redemptionProceeds(units, nav.nav_per_unit, D(t.exit_load).gt(0) ? { exitLoad: t.exit_load } : { exitLoadPct: t.exit_load_pct });
        const account = await one(tx, 'select code, name from account where id = $1', [t.investor_account_id]);
        let cashId = null;
        if (D(money.proceeds).gt(0)) {
          const { txn } = await postTransaction(tx, {
            account_id: fund.fund_account_id, type: 'WITHDRAWAL', trade_date: date, gross_amount: money.proceeds, source: 'system', source_ref: sourceRef(t.id),
            narration: `Redemption paid to ${account.code} ${account.name}`,
          }, user);
          cashId = txn.id;
        }
        await update(tx, 'fund_unit_txn', t.id, {
          ...base, units: units.toFixed(6), amount: money.gross, exit_load: money.exit_load, proceeds: money.proceeds,
          cost: f4(costOfUnits(pos.units, pos.cost, units)), cash_txn_id: cashId,
        });
      } else continue;
      const done = await getUnitTxn(tx, t.id);
      await audit(tx, user, 'fund_unit_txn', t.id, 'allot', t, done);
      allotted.push(done);
    }
    return { date, allotted, skipped };
  });
}

/** Cancel a pending unit transaction. A subscription's deposit in the fund account is reversed. */
export async function cancelUnitTxn(db, id, { reason } = {}, user = null) {
  if (!reason || !String(reason).trim()) throw badRequest('Give the reason for cancelling', field('reason', 'Required'));
  return inTx(db, async (tx) => {
    const t = await one(tx, 'select * from fund_unit_txn where id = $1 for update', [Number(id) || 0]);
    if (!t) throw notFound('Unit transaction');
    await assertAccountVisible(tx, user, t.investor_account_id, 'Unit transaction');
    if (t.status !== 'pending') throw rule(`This unit transaction is ${t.status}; only a pending one can be cancelled`);
    if (t.cash_txn_id) await reverseTransaction(tx, t.cash_txn_id, user, `Unit transaction cancelled: ${String(reason).trim()}`);
    await update(tx, 'fund_unit_txn', t.id, { status: 'cancelled', cancel_reason: String(reason).trim().slice(0, 1000), updated_by: user?.id ?? null });
    await audit(tx, user, 'fund_unit_txn', t.id, 'cancel', t, { status: 'cancelled', reason: String(reason).trim().slice(0, 1000) });
    return getUnitTxn(tx, t.id);
  });
}

/**
 * Move units from one investor to another. No cash moves and the fund's units do not change. The units carry
 * their average cost with them and are valued at the latest published NAV on or before the date.
 * @param input { fund_id, from_account_id, to_account_id, date, units, class?, narration? }
 * @returns { out, in } the two unit transactions
 */
export async function transferUnits(db, input, user = null) {
  const date = needDate(input.date, 'date');
  const units = needPositive(input.units, 'units');
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, input.fund_id);
    if (Number(input.from_account_id) === Number(input.to_account_id)) throw badRequest('Choose two different investors', field('to_account_id', 'Same as the transferor'));
    const from = await investorAccount(tx, input.from_account_id, null, user);
    const to = await investorAccount(tx, input.to_account_id, date, user);
    await lockFund(tx, fund.id);
    const classId = await resolveClass(tx, fund, input.class ?? input.fund_class_id);
    const held = await unitsHeld(tx, fund.id, from.id, classId, date);
    const now = await unitsHeld(tx, fund.id, from.id, classId);
    if (D(units).gt(held) || D(units).gt(now)) {
      throw rule(`${from.code} holds ${(held.lt(now) ? held : now).toFixed(fund.unit_precision)} units, fewer than the ${units} to transfer`, field('units', 'More than the units held'));
    }
    const nav = await navOn(tx, fund.id, classId, date);
    const pos = await holderPosition(tx, fund.id, from.id, classId);
    const cost = f4(costOfUnits(pos.units, pos.cost, units));
    const common = {
      fund_id: fund.id, fund_class_id: classId, date, nav_date: date, nav_per_unit: nav?.nav_per_unit ?? null, units: D(units).toFixed(6),
      amount: nav ? holdingValue(units, nav.nav_per_unit) : null, cost, status: 'allotted', narration: note(input.narration),
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    };
    const out = await insert(tx, 'fund_unit_txn', { ...common, investor_account_id: from.id, kind: 'transfer_out' });
    const into = await insert(tx, 'fund_unit_txn', { ...common, investor_account_id: to.id, kind: 'transfer_in', pair_id: out.id });
    await tx.query('update fund_unit_txn set pair_id = $2 where id = $1', [out.id, into.id]);
    await audit(tx, user, 'fund_unit_txn', out.id, 'transfer', null, { ...out, pair_id: into.id, to_account_id: to.id });
    await audit(tx, user, 'fund_unit_txn', into.id, 'transfer', null, { ...into, from_account_id: from.id });
    return { out: await getUnitTxn(tx, out.id), in: await getUnitTxn(tx, into.id) };
  });
}

/** The fund an investor account belongs to: the fund of its strategy. */
export const fundOfInvestor = (db, accountId) => one(db, `
  select f.* from fund f join account a on a.strategy_id = f.strategy_id where a.id = $1 and a.service_type = 'fund_investor'`, [accountId]);

/**
 * Turn money received against a drawdown notice into a subscription. The amount is what has been received on the
 * payment and not yet subscribed, so calling it again after a further receipt subscribes only the new money.
 */
export async function subscribeFromDrawdownPayment(db, paymentId, user = null, { class: cls = null } = {}) {
  return inTx(db, async (tx) => {
    const p = await one(tx, `
      select p.*, d.purpose, d.date as drawdown_date from drawdown_payment p join drawdown d on d.id = p.drawdown_id where p.id = $1 for update of p`, [Number(paymentId) || 0]);
    if (!p) throw notFound('Drawdown payment');
    await assertAccountVisible(tx, user, p.account_id, 'Drawdown payment');
    if (p.purpose !== 'investment') throw rule(`This drawdown is for ${p.purpose}, not for investment, so it buys no units`);
    const fund = await fundOfInvestor(tx, p.account_id);
    if (!fund) throw rule('This account is not a fund investor in a strategy that has a fund');
    const done = await one(tx, "select coalesce(sum(amount), 0) as amount from fund_unit_txn where drawdown_payment_id = $1 and kind = 'subscription' and status <> 'cancelled'", [p.id]);
    const fresh = D(p.amount_paid).minus(D(done.amount));
    if (fresh.lte(0)) throw rule(D(p.amount_paid).gt(0) ? 'Everything received on this drawdown payment is already subscribed' : 'No money has been received on this drawdown payment yet');
    return subscribe(tx, {
      fund_id: fund.id, investor_account_id: p.account_id, date: p.paid_date ?? p.drawdown_date, amount: f4(fresh), class: cls,
      drawdown_payment_id: p.id, narration: `Drawdown of ${p.drawdown_date}`,
    }, user);
  });
}

// ---- register, summary, statement ----

/** Investors of a fund: fund-investor accounts of the fund's strategy, plus anyone holding or awaiting units. */
export function fundInvestors(db, fund) {
  return many(db, `
    select a.id, a.code, a.name, a.residency, o.kind as owner_kind, o.name as owner_name from account a join owner o on o.id = a.owner_id
    where (a.service_type = 'fund_investor' and a.strategy_id = $2)
       or a.id in (select investor_account_id from fund_unit_txn where fund_id = $1 and status <> 'cancelled')
    order by a.code`, [fund.id, fund.strategy_id]);
}

/**
 * Unit holder register as of a date: units dealt at NAV dates up to it, valued at the NAV in force on it.
 * @returns { as_of, nav_date, rows: [{ investor_account_id, investor_code, investor_name, fund_class_id, class_code, units, cost, nav_per_unit, value, gain, pct_of_fund }], totals }
 */
export async function unitRegister(db, fundId, asOf) {
  needDate(asOf, 'as_of');
  const fund = await getFund(db, fundId);
  const txns = await many(db, `
    select investor_account_id, fund_class_id, kind, units, amount, cost from fund_unit_txn
    where fund_id = $1 and status = 'allotted' and nav_date <= $2 order by nav_date, id`, [fund.id, asOf]);
  const held = [...positions(txns).values()].filter((p) => p.units.gt(0));
  const accounts = new Map((await many(db, 'select id, code, name from account where id = any($1)', [held.map((p) => p.investor_account_id)])).map((a) => [a.id, a]));
  const classes = new Map((await listClasses(db, fund.id)).map((c) => [c.id, c]));
  const navs = new Map();
  let navDate = null;
  const rows = [];
  for (const p of held) {
    const key = p.fund_class_id ?? 0;
    if (!navs.has(key)) navs.set(key, await navOn(db, fund.id, p.fund_class_id, asOf));
    const nav = navs.get(key);
    if (nav && (!navDate || nav.date > navDate)) navDate = nav.date;
    const value = nav ? holdingValue(p.units, nav.nav_per_unit) : null;
    const a = accounts.get(p.investor_account_id);
    rows.push({
      investor_account_id: p.investor_account_id, investor_code: a?.code, investor_name: a?.name, fund_class_id: p.fund_class_id, class_code: classes.get(p.fund_class_id)?.code ?? null,
      units: p.units.toFixed(fund.unit_precision), cost: f2(p.cost), nav_per_unit: nav ? D(nav.nav_per_unit).toFixed(4) : null, value,
      gain: value === null ? null : f2(D(value).minus(p.cost)),
    });
  }
  rows.sort((x, y) => String(x.investor_code).localeCompare(String(y.investor_code)) || String(x.class_code ?? '').localeCompare(String(y.class_code ?? '')));
  const total = rows.reduce((s, r) => s.plus(D(r.value ?? 0)), ZERO);
  for (const r of rows) r.pct_of_fund = r.value === null ? null : pct(r.value, total);
  // Commitments as of the same date, on the investor's first line (a holder of two classes has one commitment).
  const commitments = await commitmentStatus(db, fund.id, asOf);
  const byAccount = new Map(commitments.rows.map((c) => [c.account_id, c]));
  const seen = new Set();
  for (const r of rows) {
    const c = seen.has(r.investor_account_id) ? null : byAccount.get(r.investor_account_id);
    seen.add(r.investor_account_id);
    Object.assign(r, { committed: c?.committed ?? null, called: c?.called ?? null, received: c?.received ?? null, undrawn: c?.undrawn ?? null });
  }
  const held_ = (k) => f2(rows.reduce((s, r) => s.plus(D(r[k] ?? 0)), ZERO));
  return {
    fund_id: fund.id, as_of: asOf, nav_date: navDate, rows, unit_precision: fund.unit_precision, has_commitments: commitments.rows.length > 0,
    commitment_totals: commitments.rows.length ? { committed: held_('committed'), called: held_('called'), received: held_('received'), undrawn: held_('undrawn') } : null,
    totals: {
      units: rows.reduce((s, r) => s.plus(D(r.units)), ZERO).toFixed(fund.unit_precision), cost: f2(rows.reduce((s, r) => s.plus(D(r.cost)), ZERO)),
      value: f2(total), gain: f2(rows.reduce((s, r) => s.plus(D(r.gain ?? 0)), ZERO)), pct_of_fund: rows.length && total.gt(0) ? '100.0000' : null, investors: new Set(rows.map((r) => r.investor_account_id)).size,
    },
  };
}

/**
 * Commitments of the fund's investors: committed, called (drawdown amounts due), received, undrawn and overdue.
 * @returns { rows: [{ account_id, account_code, account_name, committed, called, received, undrawn, pct_drawn, outstanding, overdue }], totals }
 */
export async function commitmentStatus(db, fundId, asOf = null) {
  const fund = await getFund(db, fundId);
  const investors = await fundInvestors(db, fund);
  const ids = investors.map((i) => i.id);
  const committed = new Map((await many(db, 'select account_id, sum(amount) as amount from commitment where account_id = any($1) and ($2::date is null or date <= $2) group by 1', [ids, asOf])).map((r) => [r.account_id, r.amount]));
  const drawn = new Map((await many(db, `
    select p.account_id, sum(p.amount_due) as called, sum(p.amount_paid) as received,
      sum(case when $2::date is not null and d.date < $2 then p.amount_due - p.amount_paid else 0 end) as overdue
    from drawdown_payment p join drawdown d on d.id = p.drawdown_id
    where p.account_id = any($1) and ($2::date is null or d.date <= $2) group by 1`, [ids, asOf])).map((r) => [r.account_id, r]));
  const rows = investors.map((i) => {
    const c = D(committed.get(i.id) ?? 0);
    const d = drawn.get(i.id) ?? { called: 0, received: 0, overdue: 0 };
    return {
      account_id: i.id, account_code: i.code, account_name: i.name, committed: f2(c), called: f2(d.called), received: f2(d.received), undrawn: f2(c.minus(D(d.called))),
      pct_drawn: pct(d.called, c), outstanding: f2(D(d.called).minus(D(d.received))), overdue: f2(d.overdue),
    };
  }).filter((r) => !D(r.committed).isZero() || !D(r.called).isZero());
  const sum = (k) => f2(rows.reduce((s, r) => s.plus(D(r[k])), ZERO));
  const totals = { committed: sum('committed'), called: sum('called'), received: sum('received'), undrawn: sum('undrawn'), outstanding: sum('outstanding'), overdue: sum('overdue') };
  totals.pct_drawn = pct(totals.called, totals.committed);
  return { fund_id: fund.id, as_of: asOf, rows, totals };
}

/** Headline figures of a fund: latest published NAV, units now, assets, investors, commitments. */
export async function fundSummary(db, fundId) {
  const fund = await getFund(db, fundId);
  const classes = await listClasses(db, fund.id);
  const latest = await one(db, "select max(date) as date from fund_nav where fund_id = $1 and status = 'published'", [fund.id]);
  const navs = latest?.date ? await many(db, `
    select n.*, c.code as class_code from fund_nav n left join fund_class c on c.id = n.fund_class_id
    where n.fund_id = $1 and n.status = 'published' and n.date = $2 order by c.code nulls first`, [fund.id, latest.date]) : [];
  const units = await unitsByClass(db, fund.id);
  const navOf = new Map();
  for (const key of units.keys()) navOf.set(key, await navOn(db, fund.id, key || null, '9999-12-31'));
  let aum = ZERO;
  let totalUnits = ZERO;
  for (const [key, u] of units) {
    totalUnits = totalUnits.plus(u);
    const nav = navOf.get(key);
    if (nav) aum = aum.plus(D(holdingValue(u, nav.nav_per_unit)));
  }
  const counts = await one(db, `
    select count(*) filter (where status = 'pending')::int as pending,
      (select count(*)::int from (select investor_account_id from fund_unit_txn where fund_id = $1 and status = 'allotted'
         group by investor_account_id, coalesce(fund_class_id, 0) having sum(${signedUnits}) > 0) h) as holdings,
      (select count(distinct investor_account_id)::int from (select investor_account_id from fund_unit_txn where fund_id = $1 and status = 'allotted'
         group by investor_account_id, coalesce(fund_class_id, 0) having sum(${signedUnits}) > 0) h) as investors
    from fund_unit_txn where fund_id = $1`, [fund.id]);
  const drafts = await one(db, "select count(*)::int as n from fund_nav where fund_id = $1 and status = 'draft'", [fund.id]);
  // As of the firm's processing date, so drawdowns not yet due are not counted and overdue amounts show.
  const firmRow = await one(db, 'select processing_date from firm order by id limit 1');
  const commitments = await commitmentStatus(db, fund.id, firmRow?.processing_date ?? null);
  return {
    fund, classes, nav_date: latest?.date ?? null,
    nav_per_unit: navs.length === 1 ? D(navs[0].nav_per_unit).toFixed(4) : null,
    navs: navs.map((n) => ({ fund_class_id: n.fund_class_id, class_code: n.class_code, date: n.date, nav_per_unit: D(n.nav_per_unit).toFixed(4), net_assets: n.net_assets, units_outstanding: n.units_outstanding })),
    net_assets: f2(aum), units_outstanding: totalUnits.toFixed(fund.unit_precision), investor_count: counts.investors, pending_transactions: counts.pending, draft_navs: drafts.n,
    commitments: commitments.totals,
  };
}

/** One line per fund for the list screen. */
export async function listFunds(db, user = null) {
  const funds = await many(db, 'select id, strategy_id, fund_account_id from fund order by name');
  const out = [];
  for (const f of funds) {
    if (!(await fundVisible(db, user, f))) continue;
    const s = await fundSummary(db, f.id);
    out.push({
      ...s.fund, nav_date: s.nav_date, nav_per_unit: s.nav_per_unit, net_assets: s.net_assets, units_outstanding: s.units_outstanding,
      investor_count: s.investor_count, pending_transactions: s.pending_transactions, draft_navs: s.draft_navs,
    });
  }
  return out;
}

/**
 * An investor's capital account for a period: opening units and value, every unit transaction with its NAV and
 * units, distributions, fees charged to the investor's account, closing units and value, and the money-weighted
 * return since the investor's first transaction.
 */
export async function investorStatement(db, fundId, accountId, from, to) {
  needDate(from, 'from');
  needDate(to, 'to');
  if (from > to) throw badRequest('from must not be after to', field('from', 'After to'));
  const fund = await getFund(db, fundId);
  const account = await one(db, `
    select a.id, a.code, a.name, a.inception_date, a.residency, o.name as owner_name, o.kind as owner_kind
    from account a join owner o on o.id = a.owner_id where a.id = $1`, [Number(accountId) || 0]);
  if (!account) throw notFound('Account');
  const all = await many(db, `${TXN_SELECT} where t.fund_id = $1 and t.investor_account_id = $2 and t.status = 'allotted' and t.nav_date <= $3 order by t.nav_date, t.id`, [fund.id, account.id, to]);
  const classIds = [...new Set(all.map((t) => t.fund_class_id ?? 0))];
  const valueAt = async (txns, date) => {
    let units = ZERO;
    let value = ZERO;
    let priced = true;
    for (const p of positions(txns).values()) {
      units = units.plus(p.units);
      if (p.units.lte(0)) continue;
      const nav = await navOn(db, fund.id, p.fund_class_id, date);
      if (nav) value = value.plus(D(holdingValue(p.units, nav.nav_per_unit)));
      else priced = false;
    }
    return { units, value: priced ? value : null };
  };
  const openDate = addDays(from, -1);
  const before = all.filter((t) => t.nav_date < from);
  const during = all.filter((t) => t.nav_date >= from);
  const opening = await valueAt(before, openDate);
  const closing = await valueAt(all, to);
  const sign = (t) => (UNITS_IN.includes(t.kind) ? 1 : -1);
  const costOf = (txns) => [...positions(txns).values()].reduce((sum, p) => sum.plus(p.cost), ZERO);
  // Realised gain of a redemption: what was paid out (after the exit load) less the average cost of the units.
  const gainOf = (t) => (t.kind === 'redemption' && t.proceeds !== null && t.cost !== null ? D(t.proceeds).minus(D(t.cost)) : null);
  let running = opening.units;
  const rows = during.map((t) => {
    running = running.plus(D(t.units).times(sign(t)));
    const gain = gainOf(t);
    return {
      cost: UNITS_IN.includes(t.kind) || t.cost === null ? null : f2(t.cost), gain: gain === null ? null : f2(gain),
      id: t.id, date: t.nav_date, request_date: t.date, kind: t.kind, class_code: t.class_code, amount: t.amount === null ? null : f2(t.amount),
      load: f2(t.kind === 'redemption' ? t.exit_load : t.entry_load), nav_per_unit: t.nav_per_unit === null ? null : D(t.nav_per_unit).toFixed(4),
      units: D(t.units).times(sign(t)).toFixed(fund.unit_precision), proceeds: t.proceeds === null ? null : f2(t.proceeds), balance_units: running.toFixed(fund.unit_precision),
      narration: t.narration,
    };
  });
  const distributions = await many(db, `
    select d.id, d.record_date, d.payment_date, d.kind, d.amount_per_unit, d.tds_rate, p.units, p.gross, p.tds, p.net
    from fund_distribution_payout p join fund_distribution d on d.id = p.fund_distribution_id
    where d.fund_id = $1 and p.investor_account_id = $2 and d.status = 'paid' and d.payment_date <= $3 order by d.payment_date, d.id`, [fund.id, account.id, to]);
  const fees = await many(db, `
    select t.id, t.trade_date as date, tt.name as type_name, t.narration, -t.net_amount as amount
    from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = $1 and t.status = 'posted' and tt.expense_kind is not null and t.trade_date between $2 and $3 order by t.trade_date, t.id`, [account.id, from, to]);
  // Money-weighted return from the investor's side: paid in is negative, received is positive.
  const flows = [];
  for (const t of all) {
    if (t.kind === 'subscription') flows.push({ date: t.date, amount: D(t.amount).neg() });
    else if (t.kind === 'redemption') flows.push({ date: t.nav_date, amount: D(t.proceeds ?? 0) });
    else if (t.kind === 'transfer_in' && t.amount !== null) flows.push({ date: t.nav_date, amount: D(t.amount).neg() });
    else if (t.kind === 'transfer_out' && t.amount !== null) flows.push({ date: t.nav_date, amount: D(t.amount) });
  }
  for (const d of distributions) flows.push({ date: d.payment_date, amount: D(d.gross) });
  const ret = closing.value === null ? { rate: null, rate_pct: null } : investorXirr(flows, to, closing.value);
  const inPeriod = distributions.filter((d) => d.payment_date >= from);
  const sumBy = (list, k) => f2(list.reduce((s, r) => s.plus(D(r[k] ?? 0)), ZERO));
  const paidIn = during.filter((t) => t.kind === 'subscription');
  const paidOut = during.filter((t) => t.kind === 'redemption');
  const closingCost = costOf(all);
  const commitment = (await commitmentStatus(db, fund.id, to)).rows.find((c) => c.account_id === account.id) ?? null;
  return {
    fund: { id: fund.id, name: fund.name, unit_precision: fund.unit_precision }, account, from, to, classes: classIds.length,
    opening: { date: openDate, units: opening.units.toFixed(fund.unit_precision), value: opening.value === null ? null : f2(opening.value) },
    closing: { date: to, units: closing.units.toFixed(fund.unit_precision), value: closing.value === null ? null : f2(closing.value) },
    // Average cost of the units held at each end, and the gain not yet realised on those held at the close.
    costs: { opening: f2(costOf(before)), closing: f2(closingCost), unrealised_gain: closing.value === null ? null : f2(closing.value.minus(closingCost)) },
    // Committed, called, received and undrawn as of the statement's last day; null for an investor without a commitment.
    commitment: commitment && { committed: commitment.committed, called: commitment.called, received: commitment.received, undrawn: commitment.undrawn, outstanding: commitment.outstanding, overdue: commitment.overdue, pct_drawn: commitment.pct_drawn },
    units: unitRollForward(opening.units, during, { precision: fund.unit_precision }),
    transactions: rows,
    distributions: inPeriod.map((d) => ({ ...d, amount_per_unit: D(d.amount_per_unit).toFixed(4), units: D(d.units).toFixed(fund.unit_precision), gross: f2(d.gross), tds: f2(d.tds), net: f2(d.net) })),
    fees: fees.map((x) => ({ ...x, amount: f2(x.amount) })),
    totals: {
      subscribed: sumBy(paidIn, 'amount'), redeemed: sumBy(paidOut, 'proceeds'), distributions_gross: sumBy(inPeriod, 'gross'), distributions_tds: sumBy(inPeriod, 'tds'),
      distributions_net: sumBy(inPeriod, 'net'), fees: sumBy(fees, 'amount'),
      realised_gain: f2(paidOut.reduce((sum, t) => sum.plus(gainOf(t) ?? ZERO), ZERO)),
    },
    xirr: ret.rate, xirr_pct: ret.rate_pct,
  };
}

/** What one investor account holds across funds (for the account page). */
export async function investorHoldings(db, accountId) {
  const funds = await many(db, `
    select distinct f.id from fund f where f.id in (select fund_id from fund_unit_txn where investor_account_id = $1 and status <> 'cancelled')
      or f.strategy_id = (select strategy_id from account where id = $1 and service_type = 'fund_investor') order by f.id`, [Number(accountId) || 0]);
  const out = [];
  for (const f of funds) {
    const fund = await getFund(db, f.id);
    const reg = await unitRegister(db, f.id, '9999-12-31');
    const mine = reg.rows.filter((r) => r.investor_account_id === Number(accountId));
    const pending = await one(db, "select count(*)::int as n from fund_unit_txn where fund_id = $1 and investor_account_id = $2 and status = 'pending'", [f.id, accountId]);
    out.push({
      fund_id: fund.id, fund_name: fund.name, launch_date: fund.launch_date, nav_date: reg.nav_date, holdings: mine,
      units: mine.reduce((s, r) => s.plus(D(r.units)), ZERO).toFixed(fund.unit_precision), value: f2(mine.reduce((s, r) => s.plus(D(r.value ?? 0)), ZERO)),
      cost: f2(mine.reduce((s, r) => s.plus(D(r.cost)), ZERO)), pending_transactions: pending.n,
    });
  }
  return out;
}

// ---- distributions ----

/** Payouts of a distribution from the units held on its record date. */
async function payoutsFor(db, fund, dist) {
  const reg = await unitRegister(db, fund.id, dist.record_date);
  return reg.rows.filter((r) => !dist.fund_class_id || r.fund_class_id === dist.fund_class_id).map((r) => ({
    investor_account_id: r.investor_account_id, investor_code: r.investor_code, investor_name: r.investor_name, fund_class_id: r.fund_class_id, class_code: r.class_code,
    units: r.units, ...distributionPayout(r.units, dist.amount_per_unit, dist.tds_rate),
  }));
}

/**
 * Declare a distribution of an amount per unit to the holders on the record date. Nothing is paid yet.
 * @param input { fund_id, record_date, payment_date, kind: 'income' | 'capital', amount_per_unit, tds_rate?, class?, notes? }
 */
export async function declareDistribution(db, input, user = null) {
  const record = needDate(input.record_date, 'record_date');
  const payment = needDate(input.payment_date, 'payment_date');
  if (payment < record) throw badRequest('The payment date must not be before the record date', field('payment_date', 'Before the record date'));
  const perUnit = needPositive(input.amount_per_unit, 'amount_per_unit');
  const tds = optionalAmount(input.tds_rate, 'tds_rate') ?? '0';
  if (D(tds).gt(100)) throw badRequest('The tax rate cannot be more than 100', field('tds_rate', 'More than 100'));
  const kind = input.kind ?? 'income';
  if (!['income', 'capital'].includes(kind)) throw badRequest('kind must be income or capital', field('kind', 'Unknown kind'));
  return inTx(db, async (tx) => {
    const fund = await getFund(tx, input.fund_id);
    await assertFundVisible(tx, user, fund);
    const classId = input.class || input.fund_class_id ? await resolveClass(tx, fund, input.class ?? input.fund_class_id) : null;
    const row = await insert(tx, 'fund_distribution', {
      fund_id: fund.id, fund_class_id: classId, record_date: record, payment_date: payment, kind, amount_per_unit: perUnit, tds_rate: tds,
      notes: typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, 2000) : null, status: 'declared', created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'fund_distribution', row.id, 'declare', null, row);
    return getDistribution(tx, row.id);
  });
}

/** A distribution with its payouts: the stored ones once paid, a preview from the record-date register before. */
export async function getDistribution(db, id) {
  const dist = await one(db, 'select d.*, c.code as class_code from fund_distribution d left join fund_class c on c.id = d.fund_class_id where d.id = $1', [Number(id) || 0]);
  if (!dist) throw notFound('Distribution');
  const fund = await getFund(db, dist.fund_id);
  const payouts = dist.status === 'paid'
    ? await many(db, `
        select p.investor_account_id, a.code as investor_code, a.name as investor_name, p.fund_class_id, c.code as class_code, p.units, p.gross, p.tds, p.net
        from fund_distribution_payout p join account a on a.id = p.investor_account_id left join fund_class c on c.id = p.fund_class_id
        where p.fund_distribution_id = $1 order by a.code`, [dist.id])
    : dist.status === 'declared' ? await payoutsFor(db, fund, dist) : [];
  const sum = (k) => f2(payouts.reduce((s, p) => s.plus(D(p[k])), ZERO));
  return {
    ...dist, amount_per_unit: D(dist.amount_per_unit).toFixed(4), preview: dist.status === 'declared',
    payouts: payouts.map((p) => ({ ...p, units: D(p.units).toFixed(fund.unit_precision), gross: f2(p.gross), tds: f2(p.tds), net: f2(p.net) })),
    totals: { units: payouts.reduce((s, p) => s.plus(D(p.units)), ZERO).toFixed(fund.unit_precision), gross: sum('gross'), tds: sum('tds'), net: sum('net') },
  };
}

export const listDistributions = (db, fundId) => many(db, `
  select d.*, c.code as class_code from fund_distribution d left join fund_class c on c.id = d.fund_class_id where d.fund_id = $1 order by d.record_date desc, d.id desc`, [fundId]);

/**
 * The payouts a declared distribution would make now. 422 when it is not declared, nobody held units on the record
 * date, or a NAV is already published on or after the payment date.
 */
export async function payablePayouts(db, fund, dist) {
  if (dist.status !== 'declared') throw rule(`This distribution is ${dist.status}`);
  const payouts = await payoutsFor(db, fund, dist);
  if (!payouts.length) throw rule(`Nobody held units on the record date ${dist.record_date}`);
  const published = await one(db, "select 1 from fund_nav where fund_id = $1 and date >= $2 and status = 'published' limit 1", [fund.id, dist.payment_date]);
  if (published) throw rule(`A NAV is already published on or after the payment date ${dist.payment_date}; it would not show this distribution`);
  return payouts;
}

/**
 * This function pays; it does not ask for a second approver. The route does, through lib/secondApproval.js
 * (kind `distribution_pay`, see actions.js), and reaches this function on approval.
 *
 * Pay a declared distribution: store the payouts and take the cash out of the fund account on the payment date
 * (one withdrawal for the net paid to investors, one for the tax deducted). The NAV falls by the amount per unit
 * from the payment date because the cash is gone.
 */
export async function payDistribution(db, id, user = null) {
  return inTx(db, async (tx) => {
    const locked = await one(tx, 'select * from fund_distribution where id = $1 for update', [Number(id) || 0]);
    if (!locked) throw notFound('Distribution');
    const fund = await getFund(tx, locked.fund_id);
    await assertFundVisible(tx, user, fund, 'Distribution');
    await lockFund(tx, fund.id);
    const payouts = await payablePayouts(tx, fund, locked);
    for (const p of payouts) {
      await insert(tx, 'fund_distribution_payout', {
        fund_distribution_id: locked.id, investor_account_id: p.investor_account_id, fund_class_id: p.fund_class_id, units: p.units, gross: p.gross, tds: p.tds, net: p.net,
        created_by: user?.id ?? null, updated_by: user?.id ?? null,
      });
    }
    const total = (k) => payouts.reduce((s, p) => s.plus(D(p[k])), ZERO);
    const post = (amount, narration) => postTransaction(tx, {
      account_id: fund.fund_account_id, type: 'WITHDRAWAL', trade_date: locked.payment_date, gross_amount: f4(amount), source: 'system',
      source_ref: `fund_distribution:${locked.id}`, narration,
    }, user);
    if (total('net').gt(0)) await post(total('net'), `Distribution of ${D(locked.amount_per_unit).toFixed(4)} a unit paid to investors`);
    if (total('tds').gt(0)) await post(total('tds'), 'Tax deducted on the distribution');
    await update(tx, 'fund_distribution', locked.id, {
      status: 'paid', total_units: total('units').toFixed(6), total_gross: f4(total('gross')), total_tds: f4(total('tds')), total_net: f4(total('net')),
      paid_by: user?.id ?? null, paid_at: new Date(), updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'fund_distribution', locked.id, 'pay', { status: locked.status }, {
      status: 'paid', payouts: payouts.length, total_units: total('units').toFixed(6), total_gross: f4(total('gross')), total_tds: f4(total('tds')), total_net: f4(total('net')),
    });
    return getDistribution(tx, locked.id);
  });
}

/** Cancel a distribution that has not been paid. */
export async function cancelDistribution(db, id, user = null) {
  return inTx(db, async (tx) => {
    const d = await one(tx, 'select * from fund_distribution where id = $1 for update', [Number(id) || 0]);
    if (!d) throw notFound('Distribution');
    await assertFundVisible(tx, user, await getFund(tx, d.fund_id), 'Distribution');
    if (d.status !== 'declared') throw rule(`This distribution is ${d.status}; only a declared one can be cancelled`);
    await update(tx, 'fund_distribution', d.id, { status: 'cancelled', updated_by: user?.id ?? null });
    await audit(tx, user, 'fund_distribution', d.id, 'cancel', { status: d.status }, { status: 'cancelled' });
    return getDistribution(tx, d.id);
  });
}

/**
 * Net asset statement of a fund on a date: assets by asset class and security type, liabilities, net assets,
 * and the units and NAV in force.
 */
export async function netAssetStatement(db, fundId, asOf) {
  needDate(asOf, 'as_of');
  const fund = await getFund(db, fundId);
  const assets = await fundNetAssets(db, fund, asOf, { afterDealing: true });
  const groups = new Map();
  for (const h of assets.holdings) {
    const key = `${h.asset_class_order ?? 99}|${h.asset_class ?? 'Other'}|${h.security_type ?? ''}`;
    const g = groups.get(key) ?? { asset_class: h.asset_class ?? 'Other', security_type: h.security_type ?? '', value: ZERO, cost: ZERO, positions: 0 };
    g.value = g.value.plus(D(h.market_value));
    g.cost = g.cost.plus(D(h.cost));
    g.positions += 1;
    groups.set(key, g);
  }
  const lines = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([, g]) => ({ ...g, value: f2(g.value), cost: f2(g.cost) }));
  const units = await unitsByClass(db, fund.id, { upTo: asOf });
  const classes = new Map((await listClasses(db, fund.id)).map((c) => [c.id, c]));
  const unitRows = [];
  for (const [key, u] of units) {
    const nav = await navOn(db, fund.id, key || null, asOf);
    unitRows.push({ class_code: classes.get(key)?.code ?? null, units: u.toFixed(fund.unit_precision), nav_date: nav?.date ?? null, nav_per_unit: nav ? D(nav.nav_per_unit).toFixed(4) : null, value: nav ? holdingValue(u, nav.nav_per_unit) : null });
  }
  const totalAssets = D(assets.market_value).plus(D(assets.cash)).plus(D(assets.accrued)).plus(D(assets.other_assets));
  return {
    fund: { id: fund.id, name: fund.name, unit_precision: fund.unit_precision }, as_of: asOf, investments: lines, market_value: f2(assets.market_value), cash: f2(assets.cash), accrued: f2(assets.accrued),
    other_assets: f2(assets.other_assets), total_assets: f2(totalAssets), payables: f2(assets.payables), subscriptions_awaiting_units: f2(assets.subscriptions_awaiting_units),
    expenses_payable: f2(assets.expenses_payable),
    total_liabilities: f2(D(assets.payables).plus(D(assets.subscriptions_awaiting_units)).plus(D(assets.expenses_payable))),
    net_assets: f2(totalAssets.minus(D(assets.payables)).minus(D(assets.subscriptions_awaiting_units)).minus(D(assets.expenses_payable))), units: unitRows,
  };
}
