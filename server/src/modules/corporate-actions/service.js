// Corporate action service: validation, entitlement preview, application per account and reversal.
// Positions and cash change only through postTransaction / reverseTransaction.

import { many, one, withTx } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { settleAccruals } from '../processing/accruals.js';
import { postTransaction, reverseTransaction } from '../transactions/service.js';
import { lotsAsOf, securityInfo } from './lots.js';
import { getParam } from '../../lib/params.js';
import { addDays } from '../../lib/dates.js';
import { recordIdentifierChange } from '../securities/resources.js';
import { holdingDate, KIND_LABELS, planCorporateAction, postingDate } from './plan.js';

const RATIO_KINDS = ['bonus', 'split', 'merger', 'demerger', 'rights'];
const RATE_KINDS = ['dividend', 'fund_dividend', 'capital_reduction', 'cost_reduction'];
const FRACTION_KINDS = ['bonus', 'split', 'merger', 'demerger'];
const DIVIDEND_KINDS = ['dividend', 'fund_dividend'];
const INTEREST_KINDS = ['coupon', 'redemption'];
/** Kinds that pay income from which tax can be deducted. */
const TDS_KINDS = ['dividend', 'fund_dividend', 'coupon'];
const FAMILIES = {
  dividend: ['equity', 'fund', 'other'],
  fund_dividend: ['fund'],
  coupon: ['debt', 'deposit', 'discounted', 'fund', 'other'],
  redemption: ['debt', 'deposit', 'discounted', 'fund', 'other'],
};

const has = (v) => v !== null && v !== undefined && v !== '';
const own = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
const NAME_FIELDS = ['name', 'code', 'isin'];
const MAX_NAME = 200;
const MAX_REASON = 1000;

/**
 * The payload of a name change, cut down to what it may carry: new `name`, `code` and `isin` as trimmed text.
 * Every other key is dropped (the payload is later written onto the security). Returns { payload, errors }.
 */
function cleanPayload(value) {
  let payload = value;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { payload = null; }
  }
  const out = {};
  const errors = [];
  if (payload === null || payload === undefined) return { payload: out, errors };
  if (typeof payload !== 'object' || Array.isArray(payload)) return { payload: out, errors: [{ path: 'payload', message: 'Must be an object with name, code or isin' }] };
  for (const k of NAME_FIELDS) {
    if (!own(payload, k) || payload[k] === null || payload[k] === undefined || payload[k] === '') continue;
    if (typeof payload[k] !== 'string') errors.push({ path: `payload.${k}`, message: 'Must be text' });
    else if (payload[k].trim().length > MAX_NAME) errors.push({ path: `payload.${k}`, message: `At most ${MAX_NAME} characters` });
    else if (payload[k].trim()) out[k] = payload[k].trim();
  }
  return { payload: out, errors };
}
const positive = (v) => has(v) && D(v).gt(0);

/** The corporate action row. Throws 404. */
export async function getCorporateAction(db, id) {
  const row = await one(db, 'select * from corporate_action where id = $1', [Number(id) || 0]);
  if (!row) throw notFound('Corporate action');
  return row;
}

/**
 * Rules for saving a corporate action (the CRUD beforeSave hook; also used by the bulk route).
 * Checks the fields the kind needs, sets status back to draft, and refuses changes once applied.
 */
export async function validateCorporateAction(db, data, { existing = null } = {}) {
  if (existing && ['applied', 'reversed'].includes(existing.status)) {
    throw rule(`This corporate action has been ${existing.status} and can no longer be changed`);
  }
  if (existing && (await one(db, "select 1 from corporate_action_application where corporate_action_id = $1 and status = 'applied'", [existing.id]))) {
    throw rule('This corporate action is already applied to some accounts. Reverse it before changing it');
  }
  const v = { ...(existing || {}), ...data };
  const errors = [];
  const need = (field, message = 'Required') => { if (!has(v[field])) errors.push({ path: field, message }); };
  const needPositive = (field) => { if (!positive(v[field])) errors.push({ path: field, message: 'Must be greater than zero' }); };

  const security = await securityInfo(db, v.security_id);
  if (!security) errors.push({ path: 'security_id', message: 'Security not found' });
  else if (own(FAMILIES, v.kind) && !FAMILIES[v.kind].includes(security.family)) {
    errors.push({ path: 'security_id', message: `${KIND_LABELS[v.kind]} does not apply to a ${security.family} security` });
  }

  if (v.kind === 'name_change') {
    const cleaned = cleanPayload(v.payload);
    errors.push(...cleaned.errors);
    if (!cleaned.errors.length && !Object.keys(cleaned.payload).length) errors.push({ path: 'payload', message: 'Give the new name, code or ISIN' });
    data.payload = JSON.stringify(cleaned.payload);
    if (!has(v.effective_date) && !has(v.ex_date) && !has(v.record_date)) errors.push({ path: 'effective_date', message: 'Required' });
  } else {
    // Only a name change carries a payload.
    if (data.payload !== undefined || !existing) data.payload = '{}';
    if (!has(v.ex_date) && !has(v.record_date)) errors.push({ path: 'ex_date', message: 'Give the ex-date or the record date' });
    const held = holdingDate(v);
    const posted = postingDate(v);
    if (held && posted && posted < held) errors.push({ path: 'effective_date', message: 'Cannot be before the ex-date or record date' });
  }
  if (RATIO_KINDS.includes(v.kind)) {
    needPositive('ratio_old');
    needPositive('ratio_new');
  }
  if (RATE_KINDS.includes(v.kind)) needPositive('rate');
  if (has(v.rate) && D(v.rate).lt(0)) errors.push({ path: 'rate', message: 'Cannot be negative' });
  if (v.rate_is_percent && has(v.rate) && security && !has(security.face_value)) errors.push({ path: 'rate_is_percent', message: 'The security has no face value' });
  if (['merger', 'demerger'].includes(v.kind)) {
    need('new_security_id');
    if (has(v.new_security_id)) {
      if (Number(v.new_security_id) === Number(v.security_id)) errors.push({ path: 'new_security_id', message: 'Must be a different security' });
      else if (!(await securityInfo(db, v.new_security_id))) errors.push({ path: 'new_security_id', message: 'Security not found' });
    }
  }
  if (v.kind === 'demerger') {
    if (!has(v.cost_split_pct) || D(v.cost_split_pct).lt(0) || D(v.cost_split_pct).gt(100)) errors.push({ path: 'cost_split_pct', message: 'Must be between 0 and 100' });
  }
  if (FRACTION_KINDS.includes(v.kind) && v.fraction_handling === 'cash') needPositive('fraction_rate');
  if (has(v.tds_rate) && (D(v.tds_rate).lt(0) || D(v.tds_rate).gt(100))) errors.push({ path: 'tds_rate', message: 'Must be between 0 and 100' });
  if (has(v.tds_rate_non_resident) && (D(v.tds_rate_non_resident).lt(0) || D(v.tds_rate_non_resident).gt(100))) errors.push({ path: 'tds_rate_non_resident', message: 'Must be between 0 and 100' });
  if (has(v.tds_threshold) && D(v.tds_threshold).lt(0)) errors.push({ path: 'tds_threshold', message: 'Cannot be negative' });
  for (const field of ['tds_rate_non_resident', 'tds_threshold']) {
    if (has(v[field]) && !TDS_KINDS.includes(v.kind)) errors.push({ path: field, message: `Does not apply to a ${String(KIND_LABELS[v.kind] ?? 'corporate action').toLowerCase()}` });
  }
  if (has(v.tds_threshold) && D(v.tds_threshold).gt(0) && !positive(v.tds_rate)) errors.push({ path: 'tds_rate', message: 'Give the rate that applies above the threshold' });
  if (v.kind === 'fund_dividend' && (v.payout_option ?? security?.fund_option) === 'reinvest') needPositive('reinvest_price');
  if (v.kind === 'redemption' && has(v.redemption_pct) && (!D(v.redemption_pct).gt(0) || D(v.redemption_pct).gt(100))) {
    errors.push({ path: 'redemption_pct', message: 'Must be more than 0 and at most 100' });
  }
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  data.status = 'draft';
}

async function context(db, ca) {
  const security = await securityInfo(db, ca.security_id);
  const newSecurity = ca.new_security_id ? await securityInfo(db, ca.new_security_id) : null;
  const bonusInheritsDate = (await getParam(db, 'bonus_units_inherit_acquisition_date', false)) === true;
  return { security, newSecurity, bonusInheritsDate };
}

async function accruedByAccount(db, ca, accountIds = null) {
  if (ca.kind !== 'redemption' || !ca.include_accrued) return new Map();
  const rows = await many(db, `
    select account_id, sum(amount)::text as amount from income_accrual
    where security_id = $1 and kind = 'interest' and settled_txn_id is null and date <= $2 and ($3::bigint[] is null or account_id = any($3::bigint[]))
    group by account_id`, [ca.security_id, postingDate(ca), accountIds]);
  return new Map(rows.map((r) => [r.account_id, r.amount]));
}

const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);

/**
 * Preview of what the action gives each account that held the security on the entitlement date. Writes nothing.
 * @returns { corporate_action, holding_date, posting_date, rows: [{ account_id, account_code, account_name, account_status,
 *   holding, entitled_quantity, cash, tds, net_cash, fraction, fraction_cash, transactions, application_status, error }], totals }
 */
export async function entitlements(db, caId, { accountIds = null } = {}) {
  const ca = await getCorporateAction(db, caId);
  const out = { corporate_action: ca, holding_date: holdingDate(ca), posting_date: postingDate(ca), rows: [] };
  if (ca.kind !== 'name_change' && out.holding_date) {
    const ctx = await context(db, ca);
    const lots = await lotsAsOf(db, ca.security_id, out.holding_date, accountIds);
    const ids = [...lots.keys()];
    const accounts = new Map((await many(db, 'select id, code, name, status, residency from account where id = any($1)', [ids])).map((a) => [a.id, a]));
    const applications = new Map((await many(db, 'select * from corporate_action_application where corporate_action_id = $1', [ca.id])).map((a) => [a.account_id, a]));
    const accrued = await accruedByAccount(db, ca, ids);
    for (const [accountId, accountLots] of lots) {
      const account = accounts.get(accountId);
      const app = applications.get(accountId);
      const row = {
        account_id: accountId, account_code: account?.code, account_name: account?.name, account_status: account?.status,
        holding: accountLots.reduce((s, l) => s.plus(D(l.quantity)), ZERO).toFixed(6),
        entitled_quantity: '0.000000', cash: '0.0000', tds: '0.0000', net_cash: '0.0000', fraction: '0.000000', fraction_cash: '0.0000', transactions: 0,
        application_status: app?.status ?? null, error: app?.status === 'failed' ? app.error : null,
      };
      try {
        const plan = planCorporateAction(ca, accountLots, { ...ctx, account, accrued: accrued.get(accountId) ?? '0' });
        Object.assign(row, {
          entitled_quantity: plan.entitled_quantity, cash: plan.cash, tds: plan.tds, net_cash: plan.net_cash, fraction: plan.fraction,
          fraction_cash: plan.fraction_cash, transactions: plan.steps.length,
        });
      } catch (err) {
        row.error = err.message;
      }
      out.rows.push(row);
    }
    out.rows.sort((a, b) => String(a.account_code).localeCompare(String(b.account_code)));
  }
  out.totals = {
    accounts: out.rows.length,
    applied: out.rows.filter((r) => ['applied', 'skipped'].includes(r.application_status)).length,
    to_apply: out.rows.filter((r) => !['applied', 'skipped', 'reversed'].includes(r.application_status)).length,
    holding: sumOf(out.rows, 'holding').toFixed(6),
    entitled_quantity: sumOf(out.rows, 'entitled_quantity').toFixed(6),
    cash: sumOf(out.rows, 'cash').toFixed(4),
    tds: sumOf(out.rows, 'tds').toFixed(4),
    net_cash: sumOf(out.rows, 'net_cash').toFixed(4),
    fraction_cash: sumOf(out.rows, 'fraction_cash').toFixed(4),
  };
  return out;
}

/** An error as one sentence for the application row: the message plus which fields it was about. */
function describeError(err) {
  const message = err.message || 'Could not be applied';
  const fields = (err.details || []).filter((d) => d.path && d.message && !message.includes(d.message)).map((d) => `${d.path}: ${d.message}`);
  return fields.length ? `${message} (${fields.join('; ')})` : message;
}

async function applyNameChange(ca, user) {
  return withTx(async (tx) => {
    const locked = await one(tx, 'select * from corporate_action where id = $1 for update', [ca.id]);
    if (locked.status !== 'approved') return locked;
    const security = await one(tx, 'select * from security where id = $1 for update', [ca.security_id]);
    const changes = {};
    for (const k of NAME_FIELDS) {
      const value = typeof locked.payload?.[k] === 'string' ? locked.payload[k].trim() : '';
      if (value) changes[k] = k === 'isin' ? value.toUpperCase() : value;
    }
    const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, security[k]]));
    const keys = Object.keys(changes);
    if (!keys.length) throw rule('This name change has no new name, code or ISIN to apply');
    await tx.query(`update security set ${keys.map((k, i) => `"${k}" = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${keys.length + 2} where id = $1`,
      [security.id, ...keys.map((k) => changes[k]), user?.id ?? null]);
    await audit(tx, user, 'security', security.id, 'corporate_action_name_change', previous, changes);
    // The old code, ISIN and name stay findable; they were last in use the day before the change took effect.
    const effective = postingDate(locked);
    await recordIdentifierChange(tx, security.id, previous, changes, { user, note: `corporate action ${ca.id}`, ...(effective ? { validUntil: addDays(effective, -1) } : {}) });
    await audit(tx, user, 'corporate_action', ca.id, 'apply', { status: 'approved' }, { status: 'applied', changes });
    return one(tx, `update corporate_action set status = 'applied', applied_at = now(), applied_by = $2, result = $3, updated_at = now() where id = $1 returning *`,
      [ca.id, user?.id ?? null, JSON.stringify({ previous, changes })]);
  });
}

/** Apply to one account inside its own transaction. Returns { status, error? }. */
async function applyOne(tx, caId, accountId, user) {
  const ca = await one(tx, 'select * from corporate_action where id = $1 for share', [caId]);
  if (ca.status !== 'approved' || ca.approval_status !== 'approved') throw rule('This corporate action is no longer approved');
  // The placeholder makes a second, concurrent application of the same account wait here and then see the result.
  await tx.query(`
    insert into corporate_action_application (corporate_action_id, account_id, status, error, created_by, updated_by)
    values ($1, $2, 'failed', 'Application did not finish', $3, $3) on conflict (corporate_action_id, account_id) do nothing`, [caId, accountId, user?.id ?? null]);
  const app = await one(tx, 'select * from corporate_action_application where corporate_action_id = $1 and account_id = $2 for update', [caId, accountId]);
  if (app.status !== 'failed') return { status: 'already_applied' };

  const lots = (await lotsAsOf(tx, ca.security_id, holdingDate(ca), [accountId])).get(accountId) ?? [];
  const ctx = await context(tx, ca);
  const accrued = (await accruedByAccount(tx, ca, [accountId])).get(accountId) ?? '0';
  const account = await one(tx, 'select id, residency from account where id = $1', [accountId]);
  const plan = planCorporateAction(ca, lots, { ...ctx, account, accrued });
  const txns = [];
  for (const { role, ...input } of plan.steps) {
    const { txn } = await postTransaction(tx, { ...input, account_id: accountId }, user);
    txns.push({ id: txn.id, role, type: input.type });
  }
  if (DIVIDEND_KINDS.includes(ca.kind) && ca.ex_date) {
    const paid = txns.find((t) => t.role === 'dividend');
    if (paid) {
      await tx.query(`
        update income_accrual set settled_txn_id = $4, updated_at = now()
        where account_id = $1 and security_id = $2 and kind = 'dividend' and date = $3 and settled_txn_id is null`, [accountId, ca.security_id, ca.ex_date, paid.id]);
    }
  }
  if (INTEREST_KINDS.includes(ca.kind) && txns.length) await settleAccruals(tx, [accountId]);

  const done = txns.length > 0 || (ca.kind === 'rights' && D(plan.entitled_quantity).gt(0));
  const status = done ? 'applied' : 'skipped';
  const { steps, ...summary } = plan;
  await tx.query(`
    update corporate_action_application set status = $2, error = null, entitled_quantity = $3, result = $4, txn_ids = $5, updated_at = now(), updated_by = $6
    where id = $1`, [app.id, status, plan.entitled_quantity, JSON.stringify({ ...summary, txns }), txns.map((t) => t.id), user?.id ?? null]);
  // One audit row per account, in the transaction that posted for it.
  await audit(tx, user, 'corporate_action_application', app.id, 'apply', null, { corporate_action_id: caId, account_id: accountId, status, entitled_quantity: plan.entitled_quantity, txn_ids: txns.map((t) => t.id) });
  return { status };
}

/**
 * Apply an approved corporate action to every account that held the security on the entitlement date
 * (or only to `accountIds`). Call it with the pool, not inside a transaction: each account is applied in its own
 * database transaction, so a failure is recorded on that account's application row and the others still go through.
 * Idempotent: accounts already applied are left alone. The action becomes `applied` once no eligible account is left.
 *
 * @returns { corporate_action_id, status, applied, skipped, failed, already_applied, results: [{ account_id, status, error? }] }
 * @throws 404 unknown id; 422 when the action is not approved
 */
export async function applyCorporateAction(db, caId, user, { accountIds = null } = {}) {
  let ca = await getCorporateAction(db, caId);
  const out = { corporate_action_id: ca.id, status: ca.status, applied: 0, skipped: 0, failed: 0, already_applied: 0, results: [] };
  if (ca.status === 'applied') return out;
  if (ca.status !== 'approved' || ca.approval_status !== 'approved') throw rule('Only an approved corporate action can be applied');

  if (ca.kind === 'name_change') {
    ca = await applyNameChange(ca, user);
    return { ...out, status: ca.status, applied: 1 };
  }
  const date = holdingDate(ca);
  if (!date || !postingDate(ca)) throw rule('This corporate action has no dates to work from');
  const eligible = [...(await lotsAsOf(db, ca.security_id, date)).keys()];
  const wanted = accountIds ? new Set(accountIds.map(Number)) : null;
  for (const accountId of eligible.filter((id) => !wanted || wanted.has(id))) {
    let result;
    try {
      result = await withTx((tx) => applyOne(tx, ca.id, accountId, user));
    } catch (err) {
      if (!err.status) console.error(err);
      const message = describeError(err);
      await db.query(`
        insert into corporate_action_application (corporate_action_id, account_id, status, error, created_by, updated_by)
        values ($1, $2, 'failed', $3, $4, $4)
        on conflict (corporate_action_id, account_id) do update set status = 'failed', error = excluded.error, updated_at = now(), updated_by = excluded.updated_by
          where corporate_action_application.status = 'failed'`, [ca.id, accountId, message, user?.id ?? null]);
      result = { status: 'failed', error: message };
    }
    out[result.status] += 1;
    out.results.push({ account_id: accountId, ...result });
  }
  const done = new Set((await many(db, `
    select account_id from corporate_action_application where corporate_action_id = $1 and status in ('applied', 'skipped')`, [ca.id])).map((r) => r.account_id));
  if (eligible.every((id) => done.has(id))) {
    const updated = await one(db, `
      update corporate_action set status = 'applied', applied_at = now(), applied_by = $2, updated_at = now()
      where id = $1 and status = 'approved' returning *`, [ca.id, user?.id ?? null]);
    if (updated) {
      await audit(db, user, 'corporate_action', ca.id, 'apply', { status: 'approved' }, { status: 'applied', accounts: eligible.length });
      out.status = 'applied';
    }
  }
  return out;
}

/**
 * Reverse everything an action posted, account by account (each in its own transaction), newest transaction first.
 * Call it with the pool. An account that cannot be reversed keeps its `applied` row with the error; the action becomes
 * `reversed` when no applied account is left.
 *
 * @returns { corporate_action_id, status, reversed, failed, results: [{ account_id, status, error? }] }
 * @throws 400 empty reason; 404 unknown id; 422 when nothing has been applied
 */
export async function reverseCorporateAction(db, caId, user, reason) {
  if (typeof reason !== 'string' || !reason.trim()) throw badRequest('Give a reason for the reversal', [{ path: 'reason', message: 'Required' }]);
  if (reason.trim().length > MAX_REASON) throw badRequest('The reason is too long', [{ path: 'reason', message: `At most ${MAX_REASON} characters` }]);
  const ca = await getCorporateAction(db, caId);
  const out = { corporate_action_id: ca.id, status: ca.status, reversed: 0, failed: 0, results: [] };
  const apps = await many(db, "select * from corporate_action_application where corporate_action_id = $1 and status = 'applied' order by id", [ca.id]);
  if (ca.status === 'reversed') throw rule('This corporate action has already been reversed');
  if (ca.status !== 'applied' && !apps.length) throw rule('This corporate action has not been applied, so there is nothing to reverse');

  if (ca.kind === 'name_change') {
    // The action row is locked and marked reversed in the same transaction that restores the security, so two
    // requests cannot both reverse it.
    await withTx(async (tx) => {
      const locked = await one(tx, 'select * from corporate_action where id = $1 for update', [ca.id]);
      if (locked.status !== 'applied') throw rule(locked.status === 'reversed' ? 'This corporate action has already been reversed' : 'This corporate action has not been applied, so there is nothing to reverse');
      const previous = locked.result?.previous ?? {};
      const keys = NAME_FIELDS.filter((k) => own(previous, k));
      if (keys.length) {
        await tx.query(`update security set ${keys.map((k, i) => `"${k}" = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${keys.length + 2} where id = $1`,
          [ca.security_id, ...keys.map((k) => previous[k]), user?.id ?? null]);
        await audit(tx, user, 'security', ca.security_id, 'corporate_action_name_change_reversed', locked.result?.changes ?? null, previous);
        await tx.query('delete from security_identifier_history where security_id = $1 and note = $2', [ca.security_id, `corporate action ${ca.id}`]);
      }
      await tx.query("update corporate_action set status = 'reversed', reversed_at = now(), reversed_by = $2, reversal_reason = $3, updated_at = now() where id = $1", [ca.id, user?.id ?? null, reason.trim()]);
      await audit(tx, user, 'corporate_action', ca.id, 'reverse', { status: 'applied' }, { status: 'reversed', reason: reason.trim() });
    });
    return { ...out, status: 'reversed', reversed: 1 };
  }
  for (const app of apps) {
    try {
      await withTx(async (tx) => {
        const locked = await one(tx, 'select * from corporate_action_application where id = $1 for update', [app.id]);
        if (locked.status !== 'applied') return;
        for (const txnId of [...locked.txn_ids].reverse()) await reverseTransaction(tx, txnId, user, `Corporate action ${ca.id} reversed: ${reason.trim()}`);
        if (DIVIDEND_KINDS.includes(ca.kind) && ca.ex_date) {
          await tx.query("delete from income_accrual where account_id = $1 and security_id = $2 and kind = 'dividend' and date = $3", [app.account_id, ca.security_id, ca.ex_date]);
        }
        if (INTEREST_KINDS.includes(ca.kind)) await settleAccruals(tx, [app.account_id]);
        await tx.query("update corporate_action_application set status = 'reversed', error = null, updated_at = now(), updated_by = $2 where id = $1", [app.id, user?.id ?? null]);
        await audit(tx, user, 'corporate_action_application', app.id, 'reverse', { status: 'applied' }, { status: 'reversed', corporate_action_id: ca.id, account_id: app.account_id, reason: reason.trim() });
      });
      out.reversed += 1;
      out.results.push({ account_id: app.account_id, status: 'reversed' });
    } catch (err) {
      if (!err.status) console.error(err);
      await db.query('update corporate_action_application set error = $2, updated_at = now() where id = $1', [app.id, `Reversal failed: ${err.message}`]);
      out.failed += 1;
      out.results.push({ account_id: app.account_id, status: 'failed', error: err.message });
    }
  }
  if (!out.failed) {
    // Marked once: a second request that reaches here finds the action already reversed and writes nothing.
    await withTx(async (tx) => {
      const updated = await one(tx, `
        update corporate_action set status = 'reversed', reversed_at = now(), reversed_by = $2, reversal_reason = $3, updated_at = now()
        where id = $1 and status <> 'reversed' returning id`, [ca.id, user?.id ?? null, reason.trim()]);
      if (updated) await audit(tx, user, 'corporate_action', ca.id, 'reverse', { status: ca.status }, { status: 'reversed', reason: reason.trim() });
    });
    out.status = 'reversed';
  }
  return out;
}

/** Approved actions whose posting date (payment or effective date) is on or before `date` and that are not applied yet, oldest first. */
export async function dueCorporateActions(db, date) {
  if (!isDate(date)) throw badRequest('date must be a date (YYYY-MM-DD)');
  const rows = await many(db, "select * from corporate_action where status = 'approved' and approval_status = 'approved' order by id");
  return rows
    .map((ca) => ({ ...ca, posting_date: postingDate(ca) }))
    .filter((ca) => ca.posting_date && ca.posting_date <= date)
    .sort((a, b) => (a.posting_date < b.posting_date ? -1 : a.posting_date > b.posting_date ? 1 : a.id - b.id));
}

/**
 * Per-account results of an action: application rows with the account's code and name.
 * `accountIds` (the accounts a user limited to some clients may see, or null for no limit) cuts the rows down.
 */
export function listApplications(db, caId, accountIds = null) {
  return many(db, `
    select p.*, a.code as account_code, a.name as account_name
    from corporate_action_application p join account a on a.id = p.account_id
    where p.corporate_action_id = $1 and ($2::bigint[] is null or p.account_id = any($2::bigint[])) order by a.code, p.id`, [Number(caId) || 0, accountIds]);
}

// `limit` is the placeholder of a bigint[] parameter: null for no limit, else the accounts the counts may include.
const listSelect = (limit) => `
  select ca.*, s.code as security_code, s.name as security_name, ns.code as new_security_code, ns.name as new_security_name,
         coalesce(ap.applied, 0)::int as accounts_applied, coalesce(ap.failed, 0)::int as accounts_failed
  from corporate_action ca
  join security s on s.id = ca.security_id
  left join security ns on ns.id = ca.new_security_id
  left join lateral (
    select count(*) filter (where p.status = 'applied') as applied, count(*) filter (where p.status = 'failed') as failed
    from corporate_action_application p where p.corporate_action_id = ca.id and (${limit}::bigint[] is null or p.account_id = any(${limit}::bigint[]))) ap on true`;

/** One action with security names and application counts (the detail page; counts over `accountIds` when given). Throws 404. */
export async function getCorporateActionFull(db, id, accountIds = null) {
  const row = await one(db, `${listSelect('$2')} where ca.id = $1`, [Number(id) || 0, accountIds]);
  if (!row) throw notFound('Corporate action');
  return { ...row, holding_date: holdingDate(row), posting_date: postingDate(row), kind_label: own(KIND_LABELS, row.kind) ? KIND_LABELS[row.kind] : row.kind };
}

/**
 * List with the filters the screen needs: kind, status, security_id, from / to (on the ex-date, else the record,
 * effective or payment date), q (security code or name), page, pageSize.
 */
export async function searchCorporateActions(db, raw = {}, accountIds = null) {
  const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
  const f = Object.fromEntries(Object.entries(raw ?? {}).map(([k, v]) => [k, single(v)]));
  const where = [];
  const params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const on = 'coalesce(ca.ex_date, ca.record_date, ca.effective_date, ca.payment_date)';
  if (f.kind) where.push(`ca.kind = ${add(f.kind)}`);
  if (f.status) where.push(`ca.status = ${add(f.status)}`);
  if (f.security_id) where.push(`(ca.security_id = ${add(Number(f.security_id))} or ca.new_security_id = $${params.length})`);
  if (f.from) where.push(`${on} >= ${add(f.from)}`);
  if (f.to) where.push(`${on} <= ${add(f.to)}`);
  if (f.q) where.push(`(s.code ilike ${add(`%${String(f.q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`)} or s.name ilike $${params.length})`);
  const clause = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(f.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(f.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from corporate_action ca join security s on s.id = ca.security_id ${clause}`, params)).n;
  // The application counts are limited to `accountIds`, bound after the filters.
  const rows = await many(db, `${listSelect(`$${params.length + 1}`)} ${clause} order by ${on} desc nulls last, ca.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, [...params, accountIds]);
  return { rows: rows.map((r) => ({ ...r, posting_date: postingDate(r), kind_label: KIND_LABELS[r.kind] })), total, page, pageSize };
}
