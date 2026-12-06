// Posting service: the only code that writes txn, ledger_entry, tax_lot, lot_closure and capital_flow.
// See README.md in this folder for the contract other modules rely on.

import { many, one, pool } from '../../db.js';
import { conflict, fromPgError, HttpError, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { randomUUID } from 'node:crypto';
import { addDays, isDate, isWeekend } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import {
  ACQUIRED_DATE_TYPES, allowedSecurityFamilies, applyTxn, canOverrideTreatment, computeAmounts, holdingRule, invalid, isCashTrade, newState, TAX_PARTS,
} from './engine.js';

const DECIMAL_FIELDS = ['quantity', 'price', 'gross_amount', 'brokerage', 'taxes', ...TAX_PARTS, 'other_charges', 'accrued_interest', 'net_amount', 'cost_override'];
export const STT_TREATMENTS = ['cost', 'expense'];
/** `source_ref` prefix of the two sides of a transfer between accounts. */
export const TRANSFER_PREFIX = 'transfer:';
const ID_FIELDS = ['account_id', 'security_id', 'broker_id', 'account_bank_id', 'account_custody_id', 'exchange_id', 'counterparty_id', 'batch_id'];
const DATE_FIELDS = ['trade_date', 'settle_date', 'acquired_date'];
const TEXT_FIELDS = ['external_ref', 'narration', 'source_ref'];
export const SOURCES = ['manual', 'import', 'corporate_action', 'order', 'fee', 'system'];
export const STATUSES = ['draft', 'posted', 'reversed'];
const DECIMAL_RE = /^-?\d{1,18}(\.\d{1,10})?$/;
/** Longest text accepted per field. */
const TEXT_MAX = { external_ref: 200, narration: 2000, source_ref: 200 };
/** Longest reason accepted for a reversal or an amendment. */
export const REASON_MAX = 500;

/** Fields accepted by postTransaction, for callers that want to pick them out of a larger object. */
export const INPUT_FIELDS = ['type', 'source', 'capital_treatment', 'stt_treatment', 'carry_cost', ...ID_FIELDS, ...DATE_FIELDS, ...DECIMAL_FIELDS, ...TEXT_FIELDS];

const TXN_SELECT = `
  select t.*, tt.code as type_code, tt.name as type_name, tt.family as type_family, tt.qty_effect, tt.cash_effect, tt.lot_action,
         tt.income_kind, tt.expense_kind, tt.capital_treatment as native_treatment,
         a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name
  from txn t
  join txn_type tt on tt.id = t.txn_type_id
  join account a on a.id = t.account_id
  left join security s on s.id = t.security_id`;

/** Types whose result depends on what happened earlier in the same account + security. */
const REPLAYED_SQL = "(tt.lot_action <> 'none' or tt.income_kind = 'interest')";
const isReplayed = (t) => !!t.security_id && (t.lot_action !== 'none' || t.income_kind === 'interest');
const pairKey = (t) => `${t.account_id}:${t.security_id}`;

// ---- small helpers ----

function assertTxClient(db) {
  if (db === pool) throw new Error('Posting needs a transaction client: call it inside withTx(async (tx) => ...) and pass tx');
}

let savepointSeq = 0;
/** Run fn so that it either completes or leaves no trace, without ending the caller's transaction. */
async function atomic(db, fn) {
  assertTxClient(db);
  const name = `wc_post_${++savepointSeq}`;
  try {
    await db.query(`savepoint ${name}`);
  } catch (err) {
    if (err.code === '25P01') throw new Error('Posting needs an open database transaction: call it inside withTx(async (tx) => ...) and pass tx');
    throw err;
  }
  try {
    const result = await fn();
    await db.query(`release savepoint ${name}`);
    return result;
  } catch (err) {
    await db.query(`rollback to savepoint ${name}`).catch(() => {});
    await db.query(`release savepoint ${name}`).catch(() => {});
    throw err;
  }
}

async function insertMany(db, table, cols, rows, returning = null) {
  const out = [];
  const size = Math.max(1, Math.floor(5000 / cols.length));
  for (let i = 0; i < rows.length; i += size) {
    const chunk = rows.slice(i, i + size);
    const params = [];
    const values = chunk.map((r) => `(${cols.map((c) => { params.push(r[c] ?? null); return `$${params.length}`; }).join(', ')})`);
    const res = await db.query(`insert into ${table} (${cols.map((c) => `"${c}"`).join(', ')}) values ${values.join(', ')}${returning ? ` returning ${returning}` : ''}`, params);
    out.push(...res.rows);
  }
  return out;
}

let ledgerAccountIds = null;
async function ledgerAccountId(db, code) {
  if (!ledgerAccountIds || !ledgerAccountIds.has(code)) {
    ledgerAccountIds = new Map((await many(db, 'select id, code from ledger_account')).map((r) => [r.code, r.id]));
  }
  const id = ledgerAccountIds.get(code);
  if (!id) throw new Error(`Ledger account ${code} is missing`);
  return id;
}

const fix = (v, dp) => D(v).toFixed(dp);

// ---- input ----

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid([{ path: '', message: 'Expected a transaction object' }]);
  const out = {};
  const errors = [];
  const blank = (v) => v === undefined || v === null || v === '';
  for (const k of DECIMAL_FIELDS) {
    if (blank(raw[k])) continue;
    const s = typeof raw[k] === 'number' ? String(raw[k]) : raw[k];
    if (typeof s !== 'string' || !DECIMAL_RE.test(s.trim())) errors.push({ path: k, message: 'Must be a decimal number' });
    else out[k] = s.trim();
  }
  for (const k of ID_FIELDS) {
    if (blank(raw[k])) continue;
    const n = Number(raw[k]);
    if (!Number.isInteger(n) || n <= 0) errors.push({ path: k, message: 'Must be a record id' });
    else out[k] = n;
  }
  for (const k of DATE_FIELDS) {
    if (blank(raw[k])) continue;
    if (!isDate(raw[k])) errors.push({ path: k, message: 'Must be a date (YYYY-MM-DD)' });
    else out[k] = raw[k];
  }
  for (const k of TEXT_FIELDS) {
    if (blank(raw[k])) continue;
    if (typeof raw[k] !== 'string') errors.push({ path: k, message: 'Must be text' });
    else if (raw[k].length > TEXT_MAX[k]) errors.push({ path: k, message: `At most ${TEXT_MAX[k]} characters` });
    else out[k] = raw[k].trim() || undefined;
  }
  if (blank(raw.type) || typeof raw.type !== 'string') errors.push({ path: 'type', message: 'Required' });
  else if (raw.type.length > 40) errors.push({ path: 'type', message: 'Unknown transaction type' });
  else out.type = raw.type.trim().toUpperCase();
  if (!out.account_id && !errors.some((e) => e.path === 'account_id')) errors.push({ path: 'account_id', message: 'Required' });
  if (!out.trade_date && !errors.some((e) => e.path === 'trade_date')) errors.push({ path: 'trade_date', message: 'Required' });
  if (!blank(raw.source)) {
    if (!SOURCES.includes(raw.source)) errors.push({ path: 'source', message: `Must be one of ${SOURCES.join(', ')}` });
    else out.source = raw.source;
  }
  if (!blank(raw.capital_treatment)) {
    if (!['cash', 'capital'].includes(raw.capital_treatment)) errors.push({ path: 'capital_treatment', message: 'Must be cash or capital' });
    else out.capital_treatment = raw.capital_treatment;
  }
  if (!blank(raw.stt_treatment)) {
    if (!STT_TREATMENTS.includes(raw.stt_treatment)) errors.push({ path: 'stt_treatment', message: 'Must be cost or expense' });
    else out.stt_treatment = raw.stt_treatment;
  }
  if (!blank(raw.carry_cost)) {
    if (typeof raw.carry_cost !== 'boolean') errors.push({ path: 'carry_cost', message: 'Must be true or false' });
    else out.carry_cost = raw.carry_cost;
  }
  if (errors.length) throw invalid(errors);
  return out;
}

/** The date up to which the books are closed (parameter books_locked_through), or null. */
export async function booksLockedThrough(db) {
  const row = await one(db, "select value from parameter where key = 'books_locked_through'");
  return row && isDate(row.value) ? row.value : null;
}

const lockedError = (date, lockedThrough, what) => rule(
  `The books are closed up to ${lockedThrough}, so ${what} dated ${date} cannot be ${what === 'a transaction' ? 'posted' : 'changed'}. Use a later date, or ask an administrator to move the closing date`,
  [{ path: 'trade_date', message: `Books are closed up to ${lockedThrough}` }],
);

/** Validate an input against the masters and work out the txn row to insert. Locks the account row. */
async function prepare(db, raw, user) {
  const input = normalize(raw);
  const type = await one(db, 'select * from txn_type where code = $1', [input.type]);
  if (!type) throw invalid([{ path: 'type', message: `Unknown transaction type "${input.type}"` }]);

  const account = await one(db, `
    select id, code, status, approval_status, inception_date, default_capital_treatment, stt_treatment,
           (select value from parameter where key = 'books_locked_through') as locked_through
    from account where id = $1 for update`, [input.account_id]);
  if (!account) throw rule('Account not found', [{ path: 'account_id', message: 'Not found' }]);
  if (account.approval_status !== 'approved') throw rule(`Account ${account.code} has not been approved yet`, [{ path: 'account_id', message: 'Not approved' }]);
  if (account.status !== 'active') throw rule(`Account ${account.code} is ${account.status}; only active accounts can transact`, [{ path: 'account_id', message: `Account is ${account.status}` }]);
  if (account.inception_date && input.trade_date < account.inception_date) {
    throw rule(`Trade date ${input.trade_date} is before the account's inception date ${account.inception_date}`, [{ path: 'trade_date', message: 'Before inception date' }]);
  }
  // A closed period stays as it was reported: nothing new may be dated inside it, whoever or whatever posts it.
  if (isDate(account.locked_through) && input.trade_date <= account.locked_through) throw lockedError(input.trade_date, account.locked_through, 'a transaction');

  let security = null;
  if (type.needs_security && !input.security_id) throw rule(`${type.name} needs a security`, [{ path: 'security_id', message: 'Required' }]);
  if (input.security_id) {
    security = await one(db, `
      select s.id, s.code, s.name, s.active, s.approval_status, s.multiplier, s.maturity_date, s.expiry_date, s.listing_status, st.family
      from security s join security_type st on st.id = s.security_type_id where s.id = $1`, [input.security_id]);
    if (!security) throw rule('Security not found', [{ path: 'security_id', message: 'Not found' }]);
    if (security.approval_status !== 'approved') throw rule(`Security ${security.code} has not been approved yet`, [{ path: 'security_id', message: 'Not approved' }]);
    if (!security.active) throw rule(`Security ${security.code} is inactive`, [{ path: 'security_id', message: 'Inactive' }]);
    const families = allowedSecurityFamilies(type);
    if (families && !families.includes(security.family)) {
      throw rule(`${type.name} cannot be used with ${security.code} (a ${security.family} security)`, [{ path: 'security_id', message: `Not valid for ${type.name}` }]);
    }
    // A position cannot be opened in an instrument that has already matured or expired, nor bought in the market
    // once it is suspended or delisted. Corporate actions and transfers in are not market purchases.
    if (['open', 'open_short'].includes(type.lot_action) && type.family !== 'corporate_action') {
      const ends = security.expiry_date ?? security.maturity_date;
      if (ends && input.trade_date > ends) {
        throw rule(`${security.code} ${security.expiry_date ? 'expired' : 'matured'} on ${ends}; a position cannot be opened on ${input.trade_date}`, [{ path: 'trade_date', message: `After ${security.expiry_date ? 'expiry' : 'maturity'} on ${ends}` }]);
      }
      if (isCashTrade(type) && ['suspended', 'delisted'].includes(security.listing_status)) {
        throw rule(`${security.code} is ${security.listing_status} and cannot be bought. Use a transfer in for an off-market receipt`, [{ path: 'security_id', message: `Security is ${security.listing_status}` }]);
      }
    }
  }
  if (input.carry_cost && type.code !== 'SEC_OUT') throw rule(`Carrying cost over applies only to a transfer out, not to ${type.name}`, [{ path: 'carry_cost', message: 'Not allowed for this type' }]);

  // A bank or custody record belongs to one account: a transaction can only name its own account's.
  for (const [field, table, what] of [['account_bank_id', 'account_bank', 'bank account'], ['account_custody_id', 'account_custody', 'custody account']]) {
    if (!input[field]) continue;
    const owned = await one(db, `select 1 as ok from ${table} where id = $1 and account_id = $2`, [input[field], account.id]);
    if (!owned) throw rule(`That ${what} does not belong to account ${account.code}`, [{ path: field, message: 'Not found for this account' }]);
  }

  if (input.settle_date && input.settle_date < input.trade_date) throw rule('Settlement date cannot be before the trade date', [{ path: 'settle_date', message: 'Before trade date' }]);
  if (input.acquired_date) {
    if (!ACQUIRED_DATE_TYPES.includes(type.code)) throw rule(`An acquisition date is not allowed for ${type.name}`, [{ path: 'acquired_date', message: 'Not allowed for this type' }]);
    if (input.acquired_date > input.trade_date) throw rule('Acquisition date cannot be after the trade date', [{ path: 'acquired_date', message: 'After trade date' }]);
  }

  const native = type.capital_treatment;
  let treatment = native;
  if (input.capital_treatment && input.capital_treatment !== native) {
    if (native === 'capital') throw rule(`${type.name} always affects capital`, [{ path: 'capital_treatment', message: 'Cannot be cash for this type' }]);
    if (!canOverrideTreatment(type)) throw rule(`${type.name} cannot be treated as a capital movement`, [{ path: 'capital_treatment', message: 'Not allowed for this type' }]);
    treatment = 'capital';
  } else if (!input.capital_treatment && canOverrideTreatment(type) && account.default_capital_treatment === 'capital') {
    treatment = 'capital';
  }

  const amounts = computeAmounts(type, input, security);

  if (input.external_ref) {
    const dup = await one(db, "select id from txn where account_id = $1 and external_ref = $2 and status = 'posted'", [account.id, input.external_ref]);
    if (dup) throw conflict(`A transaction with reference "${input.external_ref}" already exists in account ${account.code}`);
  }

  const overridden = treatment === 'capital' && native !== 'capital';
  return {
    account_id: account.id,
    txn_type_id: type.id,
    security_id: security?.id ?? null,
    trade_date: input.trade_date,
    settle_date: input.settle_date ?? null,
    quantity: fix(amounts.quantity, 6),
    price: fix(amounts.price, 6),
    gross_amount: fix(amounts.gross, 4),
    brokerage: fix(amounts.brokerage, 4),
    taxes: fix(amounts.taxes, 4),
    stt: fix(amounts.stt, 4),
    stamp_duty: fix(amounts.stamp_duty, 4),
    gst: fix(amounts.gst, 4),
    // The account's own setting unless the entry says otherwise; it only matters when there is transaction tax.
    stt_treatment: input.stt_treatment ?? (STT_TREATMENTS.includes(account.stt_treatment) ? account.stt_treatment : 'cost'),
    carry_cost: input.carry_cost === true,
    other_charges: fix(amounts.other_charges, 4),
    accrued_interest: fix(amounts.accrued_interest, 4),
    // What actually moved through the account's bank: nothing when the investor funded or received it directly.
    net_amount: fix(overridden ? ZERO : amounts.consideration, 4),
    broker_id: input.broker_id ?? null,
    account_bank_id: input.account_bank_id ?? null,
    account_custody_id: input.account_custody_id ?? null,
    exchange_id: input.exchange_id ?? null,
    counterparty_id: input.counterparty_id ?? null,
    external_ref: input.external_ref ?? null,
    narration: input.narration ?? null,
    source: input.source ?? 'manual',
    source_ref: input.source_ref ?? null,
    batch_id: input.batch_id ?? null,
    capital_treatment: treatment,
    cost_override: input.cost_override !== undefined ? fix(input.cost_override, 4) : null,
    acquired_date: input.acquired_date ?? null,
    status: 'posted',
    created_by: user?.id ?? null,
    updated_by: user?.id ?? null,
  };
}

/**
 * One audit row per posted transaction, naming who posted it, written in the same database transaction as the
 * posting itself (so a posting that is rolled back, or only previewed, leaves none).
 */
async function auditPosted(db, txns, user) {
  if (!txns.length) return;
  const after = txns.map((t) => JSON.stringify({
    account_id: t.account_id, type: t.type_code, security_id: t.security_id, trade_date: t.trade_date, quantity: t.quantity, price: t.price,
    net_amount: t.net_amount, source: t.source, source_ref: t.source_ref, batch_id: t.batch_id,
  }));
  await db.query(`
    insert into audit_log (entity, entity_id, action, after, user_id)
    select 'txn', m.id, 'post', m.after::jsonb, $3 from unnest($1::bigint[], $2::text[]) as m(id, after)`,
  [txns.map((t) => t.id), after, user?.id ?? null]);
}

async function insertTxn(db, row) {
  const cols = Object.keys(row);
  const [{ id }] = await insertMany(db, 'txn', cols, [row], 'id');
  return one(db, `${TXN_SELECT} where t.id = $1`, [id]);
}

// ---- lots, ledger and capital flows ----

/**
 * Holding-period settings from the parameter table (category Accounting).
 * @returns { equity, listed, other } long-term thresholds in days (defaults 365, 365, 730),
 *   specifiedFundFrom (date or null: debt-oriented fund units acquired from this date are always short term),
 *   unlistedDebtAlwaysShort (boolean). Turn a security into its rule with holdingRule(row, thresholds).
 */
export async function termThresholds(db) {
  const keys = ['equity_long_term_days', 'listed_long_term_days', 'debt_long_term_days', 'specified_fund_short_term_from', 'unlisted_debt_always_short_term'];
  const params = Object.fromEntries((await many(db, 'select key, value from parameter where key = any($1)', [keys])).map((p) => [p.key, p.value]));
  const days = (key, fallback) => (/^\d+$/.test(params[key] ?? '') ? Number(params[key]) : fallback);
  const equity = days('equity_long_term_days', 365);
  const from = params.specified_fund_short_term_from;
  return {
    equity,
    listed: days('listed_long_term_days', equity),
    other: days('debt_long_term_days', 730),
    // Not set at all (a database without the parameter) means the default date; set to empty switches the rule off.
    specifiedFundFrom: from === undefined ? '2023-04-01' : (/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') ? from : null),
    unlistedDebtAlwaysShort: (params.unlisted_debt_always_short_term ?? 'true') !== 'false',
  };
}

/** Columns holdingRule needs, for a query that has security `s` and its subtype left-joined as `ss`. */
export const HOLDING_COLS = 'ss.holding_period_class, coalesce(ss.equity_oriented, false) as equity_oriented, (s.exchange_id is not null) as listed';

async function pairContext(db, accountId, securityId) {
  const row = await one(db, `
    select a.lot_method, ${HOLDING_COLS}
    from account a cross join security s left join security_subtype ss on ss.id = s.security_subtype_id
    where a.id = $1 and s.id = $2`, [accountId, securityId]);
  if (!row) throw notFound('Account or security');
  const thresholds = await termThresholds(db);
  return { lotMethod: row.lot_method || 'fifo', holdingRule: holdingRule(row, thresholds) };
}

const lotRow = (lot, accountId, securityId, user) => ({
  account_id: accountId,
  security_id: securityId,
  open_txn_id: lot.open_txn_id,
  open_date: lot.open_date,
  acquired_date: lot.acquired_date,
  side: lot.side,
  quantity_open: fix(lot.quantity_open, 6),
  quantity_remaining: fix(lot.quantity_remaining, 6),
  cost_per_unit: lot.quantity_open.isZero() ? '0' : lot.cost_total.div(lot.quantity_open).toFixed(10),
  cost_total: fix(lot.cost_total, 4),
  cost_remaining: fix(lot.cost_remaining, 4),
  created_by: user?.id ?? null,
  updated_by: user?.id ?? null,
});
const LOT_COLS = ['account_id', 'security_id', 'open_txn_id', 'open_date', 'acquired_date', 'side', 'quantity_open', 'quantity_remaining', 'cost_per_unit', 'cost_total', 'cost_remaining', 'created_by', 'updated_by'];

async function updateLots(db, lots, accountId, securityId, user) {
  if (!lots.length) return;
  const rows = lots.map((l) => ({ id: l.id, ...lotRow(l, accountId, securityId, user) }));
  const col = (k) => rows.map((r) => (r[k] === null ? null : String(r[k])));
  await db.query(`
    update tax_lot l set open_date = v.open_date::date, acquired_date = v.acquired_date::date, side = v.side,
      quantity_open = v.quantity_open::numeric, quantity_remaining = v.quantity_remaining::numeric,
      cost_per_unit = v.cost_per_unit::numeric, cost_total = v.cost_total::numeric, cost_remaining = v.cost_remaining::numeric,
      updated_at = now(), updated_by = $10
    from unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])
      as v(id, open_date, acquired_date, side, quantity_open, quantity_remaining, cost_per_unit, cost_total, cost_remaining)
    where l.id = v.id`,
  [rows.map((r) => r.id), col('open_date'), col('acquired_date'), col('side'), col('quantity_open'), col('quantity_remaining'), col('cost_per_unit'), col('cost_total'), col('cost_remaining'), user?.id ?? null]);
}

async function insertLots(db, lots, accountId, securityId, user) {
  if (!lots.length) return;
  const rows = await insertMany(db, 'tax_lot', LOT_COLS, lots.map((l) => lotRow(l, accountId, securityId, user)), 'id, open_txn_id');
  const ids = new Map(rows.map((r) => [r.open_txn_id, r.id]));
  for (const l of lots) l.id = ids.get(l.open_txn_id);
}

async function insertClosures(db, closures, accountId, securityId, user) {
  if (!closures.length) return;
  await insertMany(db, 'lot_closure',
    ['tax_lot_id', 'close_txn_id', 'account_id', 'security_id', 'close_date', 'quantity', 'proceeds', 'cost', 'gain', 'holding_days', 'term', 'created_by', 'updated_by'],
    closures.map((c) => ({
      tax_lot_id: c.lot.id, close_txn_id: c.close_txn_id, account_id: accountId, security_id: securityId, close_date: c.close_date,
      quantity: fix(c.quantity, 6), proceeds: fix(c.proceeds, 4), cost: fix(c.cost, 4), gain: fix(c.gain, 4), holding_days: c.holding_days, term: c.term,
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    })));
}

/** Write the ledger entries and capital flow of each step ({ txn, entries, flow }). */
async function writeEffects(db, steps, user) {
  const entries = [];
  const flows = [];
  for (const { txn, entries: lines, flow } of steps) {
    for (const l of lines) {
      entries.push({
        txn_id: txn.id, account_id: txn.account_id, ledger_account_id: await ledgerAccountId(db, l.code), date: txn.trade_date,
        debit: fix(l.debit, 4), credit: fix(l.credit, 4), security_id: txn.security_id, narration: txn.narration,
        created_by: user?.id ?? null, updated_by: user?.id ?? null,
      });
    }
    if (flow) flows.push({ account_id: txn.account_id, date: txn.trade_date, amount: fix(flow, 4), txn_id: txn.id, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  }
  if (entries.length) await insertMany(db, 'ledger_entry', ['txn_id', 'account_id', 'ledger_account_id', 'date', 'debit', 'credit', 'security_id', 'narration', 'created_by', 'updated_by'], entries);
  if (flows.length) await insertMany(db, 'capital_flow', ['account_id', 'date', 'amount', 'txn_id', 'created_by', 'updated_by'], flows);
}

/**
 * Rebuild the tax lots, closures, ledger entries and capital flows of one account + security by replaying
 * every posted transaction in (trade_date, id) order. The outcome is identical to having posted them in that order.
 * Lot ids are kept (a lot belongs to its opening txn); closure and ledger entry ids are not.
 *
 * @returns { txns, lots, closures } counts
 * @throws 422 if, in chronological order, a close exceeds the quantity open at that point
 */
export async function rebuildLots(db, accountId, securityId, user = null) {
  assertTxClient(db);
  await db.query('select id from account where id = $1 for update', [accountId]);
  const ctx = await pairContext(db, accountId, securityId);
  const txns = await many(db, `${TXN_SELECT}
    where t.account_id = $1 and t.security_id = $2 and t.status = 'posted' and ${REPLAYED_SQL}
    order by t.trade_date, t.id`, [accountId, securityId]);
  const state = newState();
  const steps = [];
  for (const txn of txns) {
    try {
      steps.push({ txn, ...applyTxn(state, txn, ctx) });
    } catch (err) {
      // Say which transaction the replay stopped at, so that batch callers can name the row or the pair.
      if (err instanceof HttpError) Object.assign(err, { txn_id: txn.id, account_id: accountId, security_id: securityId });
      throw err;
    }
  }

  await db.query('delete from lot_closure where account_id = $1 and security_id = $2', [accountId, securityId]);
  const existing = new Map((await many(db, 'select id, open_txn_id from tax_lot where account_id = $1 and security_id = $2', [accountId, securityId])).map((r) => [r.open_txn_id, r.id]));
  const keep = [];
  const fresh = [];
  for (const lot of state.lots) {
    lot.id = existing.get(lot.open_txn_id);
    (lot.id ? keep : fresh).push(lot);
  }
  const keepIds = new Set(keep.map((l) => l.id));
  const stale = [...existing.values()].filter((id) => !keepIds.has(id));
  if (stale.length) await db.query('delete from tax_lot where id = any($1)', [stale]);
  await updateLots(db, keep, accountId, securityId, user);
  await insertLots(db, fresh, accountId, securityId, user);
  const closures = steps.flatMap((s) => s.closures);
  await insertClosures(db, closures, accountId, securityId, user);

  const ids = txns.map((t) => t.id);
  if (ids.length) {
    await db.query('delete from ledger_entry where txn_id = any($1)', [ids]);
    await db.query('delete from capital_flow where txn_id = any($1)', [ids]);
  }
  await writeEffects(db, steps, user);
  return { txns: txns.length, lots: state.lots.length, closures: closures.length };
}

/** Apply a txn known to be the latest of its pair to the lots as they stand (no replay). */
async function applyLatest(db, txn, user) {
  const ctx = await pairContext(db, txn.account_id, txn.security_id);
  const lots = await many(db, `
    select id, open_txn_id, open_date, acquired_date, side, quantity_open, quantity_remaining, cost_total, cost_remaining
    from tax_lot where account_id = $1 and security_id = $2 and quantity_remaining > 0`, [txn.account_id, txn.security_id]);
  const receivable = await one(db, `
    select coalesce(sum(le.debit - le.credit), 0) as balance
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id join txn t on t.id = le.txn_id
    where la.code = 'RECEIVABLE' and le.account_id = $1 and le.security_id = $2 and t.status = 'posted'`, [txn.account_id, txn.security_id]);
  const state = {
    receivable: D(receivable.balance),
    lots: lots.map((l) => ({
      ...l, quantity_open: D(l.quantity_open), quantity_remaining: D(l.quantity_remaining), cost_total: D(l.cost_total), cost_remaining: D(l.cost_remaining),
    })),
  };
  const step = { txn, ...applyTxn(state, txn, ctx) };
  await updateLots(db, state.lots.filter((l) => l.touched), txn.account_id, txn.security_id, user);
  if (step.opened) await insertLots(db, [step.opened], txn.account_id, txn.security_id, user);
  await insertClosures(db, step.closures, txn.account_id, txn.security_id, user);
  await writeEffects(db, [step], user);
}

async function hasLaterActivity(db, txn) {
  return !!(await one(db, `
    select 1 from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = $1 and t.security_id = $2 and t.status = 'posted' and t.trade_date > $3 and ${REPLAYED_SQL} limit 1`,
  [txn.account_id, txn.security_id, txn.trade_date]));
}

/** What a posting produced, read back from the database. */
async function postingResults(db, txnIds) {
  const txns = await many(db, `${TXN_SELECT} where t.id = any($1)`, [txnIds]);
  const lots = await many(db, 'select * from tax_lot where open_txn_id = any($1) order by id', [txnIds]);
  const closures = await many(db, `
    select c.*, l.open_date, l.acquired_date, l.open_txn_id, l.side
    from lot_closure c join tax_lot l on l.id = c.tax_lot_id
    where c.close_txn_id = any($1) order by l.acquired_date, l.open_date, c.id`, [txnIds]);
  const ledger = await many(db, `
    select le.id, le.txn_id, le.date, la.code as ledger_account, la.name as ledger_account_name, le.debit, le.credit, le.security_id
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
    where le.txn_id = any($1) order by le.id`, [txnIds]);
  const byId = new Map(txns.map((t) => [t.id, t]));
  return txnIds.map((id) => ({
    txn: byId.get(id),
    lots: lots.filter((l) => l.open_txn_id === id),
    closures: closures.filter((c) => c.close_txn_id === id),
    ledger: ledger.filter((l) => l.txn_id === id),
  }));
}

// ---- public API ----

/**
 * Post one transaction: validate, compute amounts, insert the txn, write balanced ledger entries,
 * open or close tax lots and record the capital flow. All or nothing, inside the caller's transaction.
 *
 * @param db    a transaction client (from withTx)
 * @param input see README.md
 * @param user  { id } or null
 * @returns { txn, lots, closures, ledger }
 */
export async function postTransaction(db, input, user = null) {
  return atomic(db, async () => {
    const txn = await insertTxn(db, await prepare(db, input, user));
    if (!isReplayed(txn)) await writeEffects(db, [{ txn, ...applyTxn(newState(), txn) }], user);
    else if (await hasLaterActivity(db, txn)) await rebuildLots(db, txn.account_id, txn.security_id, user);
    else await applyLatest(db, txn, user);
    await auditPosted(db, [txn], user);
    return (await postingResults(db, [txn.id]))[0];
  });
}

/**
 * Post several transactions as one unit (all or nothing). Lots are worked out once per account + security
 * after every row is in, so the inputs may arrive in any date order.
 * A failing row is reported as "Row N: ..." with the same status code as postTransaction.
 *
 * @returns [{ txn, lots, closures, ledger }] in input order
 */
export async function postTransactions(db, inputs, user = null) {
  if (!Array.isArray(inputs)) throw invalid([{ path: '', message: 'Expected a list of transactions' }]);
  // Every failure names its row: validation and business rules, database constraint errors (an unknown broker id,
  // a number out of range) and problems that only show when the lots are worked out.
  const rowError = (err, row) => {
    const known = err instanceof HttpError ? err : fromPgError(err);
    if (!known) return err;
    const details = known.details?.length ? known.details : [{ path: '', message: known.message }];
    return new HttpError(known.status, known.code, `Row ${row}: ${known.message}`, details.map((d) => ({ ...d, row })));
  };
  return atomic(db, async () => {
    const txns = [];
    const pairs = new Map();
    const rowOf = new Map();
    for (let i = 0; i < inputs.length; i++) {
      const name = `wc_row_${++savepointSeq}`;
      await db.query(`savepoint ${name}`);
      try {
        const txn = await insertTxn(db, await prepare(db, inputs[i], user));
        txns.push(txn);
        rowOf.set(txn.id, i + 1);
        if (isReplayed(txn)) pairs.set(pairKey(txn), txn);
        else await writeEffects(db, [{ txn, ...applyTxn(newState(), txn) }], user);
        await db.query(`release savepoint ${name}`);
      } catch (err) {
        // A database error aborts the transaction until the savepoint is rolled back; do that before reporting.
        await db.query(`rollback to savepoint ${name}`).catch(() => {});
        throw rowError(err, i + 1);
      }
    }
    for (const t of pairs.values()) {
      try {
        await rebuildLots(db, t.account_id, t.security_id, user);
      } catch (err) {
        // The row the replay stopped at when it is one of this batch. When it stopped at a transaction that was
        // already there (a back-dated row left a later sale short), the batch's row that reduces the holding in
        // that account and security, else its first row there.
        const mine = txns.filter((x) => isReplayed(x) && pairKey(x) === pairKey(t));
        const row = rowOf.get(err.txn_id) ?? rowOf.get((mine.find((x) => ['close', 'close_short'].includes(x.lot_action)) ?? mine[0]).id);
        throw rowError(err, row);
      }
    }
    await auditPosted(db, txns, user);
    return postingResults(db, txns.map((t) => t.id));
  });
}

/**
 * Work out what postTransaction would do (amounts, lots that would close, ledger entries) without keeping anything.
 * With `amends_txn_id` the preview is of an amendment: the result is computed as if that transaction had been
 * reversed first, exactly as amendTransaction would (so editing a sale is not refused for selling what the
 * original sale already sold). The result then also carries `replaced` and `reversal`.
 * @returns { txn, lots, closures, ledger, preview: true }; ids in it are not real
 */
export async function previewTransaction(db, input, user = null, { amends_txn_id: amendsTxnId = null } = {}) {
  assertTxClient(db);
  const name = `wc_preview_${++savepointSeq}`;
  await db.query(`savepoint ${name}`);
  try {
    const result = amendsTxnId ? await amendTransaction(db, amendsTxnId, input, user, 'Preview') : await postTransaction(db, input, user);
    return { ...result, preview: true, ...(amendsTxnId ? { amends_txn_id: Number(amendsTxnId) } : {}) };
  } finally {
    await db.query(`rollback to savepoint ${name}`).catch(() => {});
    await db.query(`release savepoint ${name}`).catch(() => {});
  }
}

const COPY_COLS = ['account_id', 'txn_type_id', 'security_id', 'trade_date', 'settle_date', 'quantity', 'price', 'gross_amount', 'brokerage', 'taxes',
  'stt', 'stamp_duty', 'gst', 'stt_treatment', 'carry_cost', 'other_charges', 'accrued_interest', 'fx_rate', 'broker_id', 'account_bank_id', 'account_custody_id', 'exchange_id', 'counterparty_id', 'external_ref',
  'source', 'source_ref', 'batch_id', 'capital_treatment', 'cost_override', 'acquired_date'];

/** Refuse to undo something dated inside a closed period, or one side of a transfer on its own. */
function assertReversible(original, lockedThrough, { transfer = false } = {}) {
  if (lockedThrough && original.trade_date <= lockedThrough) throw lockedError(original.trade_date, lockedThrough, `transaction ${original.id}`);
  if (!transfer && typeof original.source_ref === 'string' && original.source_ref.startsWith(TRANSFER_PREFIX)) {
    throw rule(`Transaction ${original.id} is one side of a transfer between accounts. Reverse the whole transfer instead, so that both accounts stay in step`);
  }
}

/** Mark a txn reversed and write its mirror, without touching lots. */
async function reverseCore(db, txnId, user, reason) {
  if (typeof reason !== 'string' || !reason.trim()) throw invalid([{ path: 'reason', message: 'Give a reason for the reversal' }]);
  if (reason.length > REASON_MAX) throw invalid([{ path: 'reason', message: `At most ${REASON_MAX} characters` }]);
  const found = await one(db, 'select id, account_id from txn where id = $1', [txnId]);
  if (!found) throw notFound('Transaction');
  await db.query('select id from account where id = $1 for update', [found.account_id]);
  const original = await one(db, `${TXN_SELECT} where t.id = $1`, [txnId]);
  if (original.reverses_txn_id) throw rule('This is a reversal entry and cannot itself be reversed');
  if (original.status !== 'posted') throw rule(`Transaction ${txnId} is ${original.status === 'reversed' ? 'already reversed' : original.status}`);
  assertReversible(original, await booksLockedThrough(db));

  const mirrorRow = Object.fromEntries(COPY_COLS.map((c) => [c, original[c]]));
  Object.assign(mirrorRow, {
    net_amount: fix(D(original.net_amount).neg(), 4),
    narration: `Reversal of transaction ${txnId}: ${reason.trim()}`,
    reverses_txn_id: txnId,
    status: 'reversed',
    created_by: user?.id ?? null,
    updated_by: user?.id ?? null,
  });
  const [{ id: mirrorId }] = await insertMany(db, 'txn', Object.keys(mirrorRow), [mirrorRow], 'id');
  await db.query(`
    insert into ledger_entry (txn_id, account_id, ledger_account_id, date, debit, credit, security_id, narration, created_by, updated_by)
    select $2, account_id, ledger_account_id, date, credit, debit, security_id, $3, $4, $4 from ledger_entry where txn_id = $1 order by id`,
  [txnId, mirrorId, mirrorRow.narration, user?.id ?? null]);
  await db.query(`
    insert into capital_flow (account_id, date, amount, txn_id, created_by, updated_by)
    select account_id, date, -amount, $2, $3, $3 from capital_flow where txn_id = $1`, [txnId, mirrorId, user?.id ?? null]);
  await db.query("update txn set status = 'reversed', reversed_by_txn_id = $2, updated_at = now(), updated_by = $3 where id = $1", [txnId, mirrorId, user?.id ?? null]);
  return { original, mirrorId };
}

/**
 * Reverse a posted transaction. A mirror txn is written on the same trade date (linked through reverses_txn_id /
 * reversed_by_txn_id), both rows end with status 'reversed', the ledger entries are reversed and the lots of the
 * account + security are rebuilt as if the transaction had never been posted.
 *
 * @returns { txn, reversal } (the original after the change, and the mirror)
 * @throws 404 unknown id; 422 already reversed, or a later sale would exceed the holding without this transaction
 */
export async function reverseTransaction(db, txnId, user = null, reason = '') {
  return atomic(db, async () => {
    const { original, mirrorId } = await reverseCore(db, txnId, user, reason);
    if (isReplayed(original)) await rebuildLots(db, original.account_id, original.security_id, user);
    await audit(db, user, 'txn', txnId, 'reverse', { status: 'posted' }, { status: 'reversed', reversed_by_txn_id: mirrorId, reason: reason.trim() });
    const rows = await many(db, `${TXN_SELECT} where t.id = any($1)`, [[txnId, mirrorId]]);
    return { txn: rows.find((r) => r.id === txnId), reversal: rows.find((r) => r.id === mirrorId) };
  });
}

/**
 * Reverse many posted transactions as one unit (all or nothing). The mirrors, ledger entries and capital flows are
 * written set-wise, and the lots of each affected account + security are rebuilt once, however many of its
 * transactions are reversed; reverseTransaction rebuilds once per transaction. Use this to undo an import batch.
 * Each transaction ends up exactly as reverseTransaction would leave it, with its own audit_log row.
 *
 * @param txnIds ids of posted transactions (duplicates are ignored)
 * @returns { reversed: [{ txn_id, reversal_id }], pairs } - pairs = how many account + security lot sets were rebuilt
 * @throws 400 empty reason or a bad id; 404 an unknown id; 422 naming the transaction when one is already reversed or
 *   is itself a reversal entry; 422 when a later transaction depends on one of them, with one detail per account +
 *   security that could not be rebuilt: { path: 'txn_ids', message, account_id, security_id, txn_ids }
 */
export async function reverseTransactions(db, txnIds, user = null, reason = '', { transfer = false } = {}) {
  if (!Array.isArray(txnIds)) throw invalid([{ path: 'txn_ids', message: 'Expected a list of transaction ids' }]);
  if (typeof reason !== 'string' || !reason.trim()) throw invalid([{ path: 'reason', message: 'Give a reason for the reversal' }]);
  if (reason.length > REASON_MAX) throw invalid([{ path: 'reason', message: `At most ${REASON_MAX} characters` }]);
  const ids = [...new Set(txnIds.map(Number))];
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) throw invalid([{ path: 'txn_ids', message: 'Must be transaction ids' }]);
  if (!ids.length) return { reversed: [], pairs: 0 };
  const why = reason.trim();
  const userId = user?.id ?? null;
  return atomic(db, async () => {
    const accountIds = (await many(db, 'select distinct account_id from txn where id = any($1)', [ids])).map((r) => r.account_id);
    await db.query('select id from account where id = any($1) order by id for update', [accountIds]);
    const originals = await many(db, `${TXN_SELECT} where t.id = any($1) order by t.id`, [ids]);
    const found = new Set(originals.map((o) => o.id));
    const missing = ids.find((id) => !found.has(id));
    if (missing) throw notFound(`Transaction ${missing}`);
    for (const o of originals) {
      if (o.reverses_txn_id) throw rule(`Transaction ${o.id} is a reversal entry and cannot itself be reversed`, [{ path: 'txn_ids', message: 'A reversal entry', txn_ids: [o.id] }]);
      if (o.status !== 'posted') throw rule(`Transaction ${o.id} is ${o.status === 'reversed' ? 'already reversed' : o.status}`, [{ path: 'txn_ids', message: 'Not posted', txn_ids: [o.id] }]);
    }
    const lockedThrough = await booksLockedThrough(db);
    for (const o of originals) assertReversible(o, lockedThrough, { transfer });

    const narration = (id) => `Reversal of transaction ${id}: ${why}`;
    const mirrorRows = originals.map((o) => ({
      ...Object.fromEntries(COPY_COLS.map((c) => [c, o[c]])),
      net_amount: fix(D(o.net_amount).neg(), 4), narration: narration(o.id), reverses_txn_id: o.id, status: 'reversed', created_by: userId, updated_by: userId,
    }));
    const inserted = await insertMany(db, 'txn', Object.keys(mirrorRows[0]), mirrorRows, 'id, reverses_txn_id');
    const mirrorOf = new Map(inserted.map((r) => [r.reverses_txn_id, r.id]));
    const origIds = originals.map((o) => o.id);
    const mirrorIds = origIds.map((id) => mirrorOf.get(id));
    await db.query(`
      insert into ledger_entry (txn_id, account_id, ledger_account_id, date, debit, credit, security_id, narration, created_by, updated_by)
      select m.mirror, le.account_id, le.ledger_account_id, le.date, le.credit, le.debit, le.security_id, m.narration, $4, $4
      from ledger_entry le join unnest($1::bigint[], $2::bigint[], $3::text[]) as m(orig, mirror, narration) on m.orig = le.txn_id
      order by le.id`, [origIds, mirrorIds, origIds.map(narration), userId]);
    await db.query(`
      insert into capital_flow (account_id, date, amount, txn_id, created_by, updated_by)
      select cf.account_id, cf.date, -cf.amount, m.mirror, $3, $3
      from capital_flow cf join unnest($1::bigint[], $2::bigint[]) as m(orig, mirror) on m.orig = cf.txn_id`, [origIds, mirrorIds, userId]);
    await db.query(`
      update txn t set status = 'reversed', reversed_by_txn_id = m.mirror, updated_at = now(), updated_by = $3
      from unnest($1::bigint[], $2::bigint[]) as m(orig, mirror) where t.id = m.orig`, [origIds, mirrorIds, userId]);

    // One rebuild per account + security, whatever the number of its transactions reversed.
    const pairs = new Map();
    for (const o of originals) {
      if (!isReplayed(o)) continue;
      if (!pairs.has(pairKey(o))) pairs.set(pairKey(o), { account_id: o.account_id, security_id: o.security_id, txn_ids: [] });
      pairs.get(pairKey(o)).txn_ids.push(o.id);
    }
    const failures = [];
    for (const pair of pairs.values()) {
      const name = `wc_rebuild_${++savepointSeq}`;
      await db.query(`savepoint ${name}`);
      try {
        await rebuildLots(db, pair.account_id, pair.security_id, user);
        await db.query(`release savepoint ${name}`);
      } catch (err) {
        await db.query(`rollback to savepoint ${name}`).catch(() => {});
        if (!(err instanceof HttpError)) throw err;
        failures.push({ path: 'txn_ids', message: err.message, ...pair });
      }
    }
    if (failures.length) {
      const n = failures.reduce((sum, f) => sum + f.txn_ids.length, 0);
      throw rule(`${n === 1 ? `Transaction ${failures[0].txn_ids[0]} cannot be reversed` : `${n} transactions cannot be reversed`}: a later transaction depends on ${n === 1 ? 'it' : 'them'}. ${failures[0].message}`, failures);
    }

    await db.query(`
      insert into audit_log (entity, entity_id, action, before, after, user_id)
      select 'txn', m.orig, 'reverse', '{"status":"posted"}'::jsonb,
             jsonb_build_object('status', 'reversed', 'reversed_by_txn_id', m.mirror, 'reason', $3::text), $4
      from unnest($1::bigint[], $2::bigint[]) as m(orig, mirror)`, [origIds, mirrorIds, why, userId]);
    return { reversed: origIds.map((id) => ({ txn_id: id, reversal_id: mirrorOf.get(id) })), pairs: pairs.size };
  });
}

/**
 * Amend a transaction: reverse it and post a replacement in one step. `input` is a complete postTransaction input;
 * account_id, type, source, source_ref and batch_id default to the original's. Holdings are checked only on the
 * final state, so an amendment that keeps later sales covered is accepted.
 *
 * @returns { txn, lots, closures, ledger, replaced, reversal }
 */
export async function amendTransaction(db, txnId, input, user = null, reason = 'Amended') {
  return atomic(db, async () => {
    const { original, mirrorId } = await reverseCore(db, txnId, user, reason);
    const merged = {
      account_id: original.account_id, type: original.type_code, source: original.source, source_ref: original.source_ref, batch_id: original.batch_id,
      ...(input || {}),
    };
    const txn = await insertTxn(db, await prepare(db, merged, user));
    const pairs = new Map();
    if (isReplayed(original)) pairs.set(pairKey(original), original);
    if (isReplayed(txn)) pairs.set(pairKey(txn), txn);
    else await writeEffects(db, [{ txn, ...applyTxn(newState(), txn) }], user);
    for (const t of pairs.values()) await rebuildLots(db, t.account_id, t.security_id, user);
    await auditPosted(db, [txn], user);
    await audit(db, user, 'txn', txnId, 'amend', { status: 'posted' }, { status: 'reversed', reversed_by_txn_id: mirrorId, replaced_by_txn_id: txn.id, reason });
    const rows = await many(db, `${TXN_SELECT} where t.id = any($1)`, [[txnId, mirrorId]]);
    return { ...(await postingResults(db, [txn.id]))[0], replaced: rows.find((r) => r.id === txnId), reversal: rows.find((r) => r.id === mirrorId) };
  });
}

/**
 * One transaction with its ledger entries, the lots it opened and the closures it made. Null when not found.
 * Also who entered and last changed it (`created_by_name`, `updated_by_name`) and, for a reversed transaction or
 * its mirror, `reversal_reason`, `reversed_at` and `reversed_by_name`, so that nobody needs the audit log for them.
 */
export async function getTransaction(db, id) {
  const [result] = await postingResults(db, [Number(id)]);
  if (!result?.txn) return null;
  const txn = result.txn;
  const names = await one(db, `
    select (select name from app_user where id = $1) as created_by_name, (select name from app_user where id = $2) as updated_by_name`,
  [txn.created_by, txn.updated_by]);
  // The reversal (or amendment) is recorded against the original transaction.
  const originalId = txn.reverses_txn_id ?? (txn.status === 'reversed' ? txn.id : null);
  const reversal = originalId ? await one(db, `
    select l.after ->> 'reason' as reason, l.at, u.name as user_name from audit_log l left join app_user u on u.id = l.user_id
    where l.entity = 'txn' and l.entity_id = $1 and l.action in ('reverse', 'amend') order by l.id desc limit 1`, [originalId]) : null;
  return {
    ...txn, ...names,
    reversal_reason: reversal?.reason ?? null, reversed_at: reversal?.at ?? null, reversed_by_name: reversal?.user_name ?? null,
    ledger_entries: result.ledger, lots: result.lots, closures: result.closures,
  };
}

const SORTS = { trade_date: 't.trade_date', id: 't.id', net_amount: 't.net_amount', quantity: 't.quantity', created_at: 't.created_at', settle_date: 't.settle_date' };

/**
 * Search transactions within a set of accounts.
 * @param filters { account_id, security_id, type, family, from, to, status, source, batch_id, q, page, pageSize, sort, dir }
 * @param opts { all = false }: every matching row in one statement instead of a page (for reports and exports; the
 *   same rows in the same order as reading every page in turn, without a count and an ever larger offset per page)
 * @returns { rows, total, page, pageSize, totals: { cash_in, cash_out, net } } - totals are over every row the filters
 *   match (not only the page) that still stands: reversed transactions and their mirrors cancel and are left out
 */
export async function listTransactions(db, accountIds, filters = {}, { all = false } = {}) {
  // `accountIds` is the coverage the caller resolved; every filter below is an extra AND, so none can widen it.
  // Values only ever travel as bound parameters. The two pieces of SQL text a request can pick (sort column and
  // direction) come from the fixed lists here, looked up as own properties.
  const where = ['t.account_id = any($1)'];
  const params = [accountIds];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  const bad = (path, message) => invalid([{ path, message }]);
  const given = (v) => v !== undefined && v !== null && v !== '';
  const idOf = (k) => {
    if (typeof filters[k] === 'number' && Number.isSafeInteger(filters[k]) && filters[k] > 0) return filters[k];
    if (typeof filters[k] !== 'string' || !/^\d{1,15}$/.test(filters[k])) throw bad(k, 'Must be a record id');
    return Number(filters[k]);
  };
  const textOf = (k, max = 40) => {
    if (typeof filters[k] !== 'string' || filters[k].length > max) throw bad(k, 'Not valid');
    return filters[k];
  };
  if (given(filters.account_id)) add('t.account_id = ?', idOf('account_id'));
  if (given(filters.security_id)) add('t.security_id = ?', idOf('security_id'));
  if (given(filters.type)) add('tt.code = ?', textOf('type').toUpperCase());
  if (given(filters.family)) add('tt.family = ?', textOf('family'));
  if (given(filters.from)) { if (!isDate(filters.from)) throw bad('from', 'Not a date'); add('t.trade_date >= ?', filters.from); }
  if (given(filters.to)) { if (!isDate(filters.to)) throw bad('to', 'Not a date'); add('t.trade_date <= ?', filters.to); }
  if (given(filters.status)) { if (!STATUSES.includes(filters.status)) throw bad('status', `Must be one of ${STATUSES.join(', ')}`); add('t.status = ?', filters.status); }
  if (given(filters.source)) { if (!SOURCES.includes(filters.source)) throw bad('source', `Must be one of ${SOURCES.join(', ')}`); add('t.source = ?', filters.source); }
  if (given(filters.batch_id)) add('t.batch_id = ?', idOf('batch_id'));
  if (given(filters.q)) {
    // Matched literally: % and _ in the search text are not wildcards.
    params.push(`%${textOf('q', 200).toLowerCase().replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(lower(t.external_ref) like $${params.length} or lower(t.narration) like $${params.length})`);
  }
  const whole = (v, fallback, min, max) => {
    const n = typeof v === 'number' ? v : Number.parseInt(typeof v === 'string' ? v : '', 10);
    return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const page = whole(filters.page, 1, 1, 100000);
  const pageSize = whole(filters.pageSize, 50, 1, 500);
  const dir = filters.dir === 'asc' || filters.dir === 'ASC' ? 'asc' : 'desc';
  const sort = typeof filters.sort === 'string' && Object.prototype.hasOwnProperty.call(SORTS, filters.sort) ? SORTS[filters.sort] : SORTS.trade_date;
  const from = `from txn t join txn_type tt on tt.id = t.txn_type_id where ${where.join(' and ')}`;
  if (all) {
    const rows = await many(db, `${TXN_SELECT} where ${where.join(' and ')} order by ${sort} ${dir}, t.id ${dir}`, params);
    let cashIn = ZERO;
    let cashOut = ZERO;
    for (const t of rows) {
      if (t.status !== 'posted') continue;
      const n = D(t.net_amount);
      if (n.gt(0)) cashIn = cashIn.plus(n); else if (n.lt(0)) cashOut = cashOut.plus(n);
    }
    return { rows, total: rows.length, page: 1, pageSize: rows.length, totals: { cash_in: fix(cashIn, 4), cash_out: fix(cashOut, 4), net: fix(cashIn.plus(cashOut), 4) } };
  }
  const { total, cash_in: cashIn, cash_out: cashOut } = await one(db, `
    select count(*)::int as total,
      coalesce(sum(t.net_amount) filter (where t.status = 'posted' and t.net_amount > 0), 0) as cash_in,
      coalesce(sum(t.net_amount) filter (where t.status = 'posted' and t.net_amount < 0), 0) as cash_out ${from}`, params);
  const rows = await many(db, `${TXN_SELECT} where ${where.join(' and ')} order by ${sort} ${dir}, t.id ${dir} limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize, totals: { cash_in: fix(cashIn, 4), cash_out: fix(cashOut, 4), net: fix(D(cashIn).plus(D(cashOut)), 4) } };
}

/** Every transaction type with its flags, in entry-screen order. */
export function listTxnTypes(db) {
  return many(db, `
    select id, code, name, family, qty_effect, cash_effect, capital_treatment, lot_action, income_kind, expense_kind, needs_security, manual_entry, sort_order
    from txn_type order by sort_order, code`);
}

// ---- transfers between accounts ----

const TRANSFER_REASON_MAX = 500;

/**
 * Move a quantity of one security from one account to another, carrying each lot's cost and acquisition date over.
 * The quantity leaves the source account by its tax-lot method (a `SEC_OUT` with `carry_cost`: no gain is booked)
 * and arrives as one `SEC_IN` per lot it came from, with that lot's cost and acquired date. Both accounts record the
 * capital flow at transfer value (quantity x price), so performance sees the value that moved, not the cost.
 * All or nothing. The legs share `source_ref` = 'transfer:<ref>' and can only be reversed together (reverseTransfer).
 *
 * @param input { from_account_id, to_account_id, security_id, trade_date, quantity, price, narration? }
 *              `price` is the value per unit on the day (the closing price is the usual choice)
 * @returns { transfer_ref, out: { txn, closures }, in: [{ txn, lots }], quantity, cost, value }
 * @throws 400 malformed input; 422 the same account twice, more than is held, or anything postTransaction refuses
 */
export async function transferSecurities(db, input, user = null) {
  const errors = [];
  const id = (k) => {
    const n = Number(input?.[k]);
    if (!Number.isInteger(n) || n <= 0) errors.push({ path: k, message: 'Required' });
    return n;
  };
  const fromId = id('from_account_id');
  const toId = id('to_account_id');
  const securityId = id('security_id');
  if (!isDate(input?.trade_date)) errors.push({ path: 'trade_date', message: 'Must be a date (YYYY-MM-DD)' });
  for (const k of ['quantity', 'price']) {
    const v = typeof input?.[k] === 'number' ? String(input[k]) : input?.[k];
    if (typeof v !== 'string' || !DECIMAL_RE.test(v.trim()) || !D(v).gt(0)) errors.push({ path: k, message: 'Must be a number greater than zero' });
  }
  if (input?.narration !== undefined && input.narration !== null && (typeof input.narration !== 'string' || input.narration.length > TRANSFER_REASON_MAX)) {
    errors.push({ path: 'narration', message: `Text of at most ${TRANSFER_REASON_MAX} characters` });
  }
  if (errors.length) throw invalid(errors);
  if (fromId === toId) throw rule('Choose two different accounts for a transfer', [{ path: 'to_account_id', message: 'Same as the account transferred from' }]);

  return atomic(db, async () => {
    // Lock both accounts in id order so that two opposite transfers cannot wait on each other.
    await db.query('select id from account where id = any($1) order by id for update', [[fromId, toId]]);
    const ref = `${TRANSFER_PREFIX}${randomUUID()}`;
    const note = typeof input.narration === 'string' && input.narration.trim() ? `: ${input.narration.trim()}` : '';
    const codes = new Map((await many(db, 'select id, code from account where id = any($1)', [[fromId, toId]])).map((a) => [a.id, a.code]));
    const common = { type: 'SEC_OUT', security_id: securityId, trade_date: input.trade_date, price: String(input.price), source: 'manual', source_ref: ref };
    const out = await postTransaction(db, {
      ...common, account_id: fromId, quantity: String(input.quantity), carry_cost: true, narration: `Transfer to account ${codes.get(toId) ?? toId}${note}`,
    }, user);
    const ins = [];
    for (const c of out.closures) {
      try {
        ins.push(await postTransaction(db, {
          ...common, type: 'SEC_IN', account_id: toId, quantity: c.quantity, cost_override: c.cost, acquired_date: c.acquired_date,
          narration: `Transfer from account ${codes.get(fromId) ?? fromId}${note}`,
        }, user));
      } catch (err) {
        // Say which side refused it: the fields of a transfer are not those of a transaction.
        if (err instanceof HttpError) throw new HttpError(err.status, err.code, `The receiving account could not take the transfer. ${err.message}`, [{ path: 'to_account_id', message: err.message }]);
        throw err;
      }
    }
    const cost = out.closures.reduce((s, c) => s.plus(D(c.cost)), ZERO);
    await audit(db, user, 'txn', out.txn.id, 'transfer', null, {
      transfer_ref: ref, from_account_id: fromId, to_account_id: toId, security_id: securityId, quantity: out.txn.quantity, cost: fix(cost, 4), txn_ids: [out.txn.id, ...ins.map((r) => r.txn.id)],
    });
    return { transfer_ref: ref, out: { txn: out.txn, closures: out.closures }, in: ins.map((r) => ({ txn: r.txn, lots: r.lots })), quantity: out.txn.quantity, cost: fix(cost, 4), value: out.txn.gross_amount };
  });
}

/** The posted transactions of a transfer (both sides), oldest first. `ref` is the whole `source_ref`. */
export function transferLegs(db, ref) {
  if (typeof ref !== 'string' || !ref.startsWith(TRANSFER_PREFIX) || ref.length > 200) return [];
  return many(db, `${TXN_SELECT} where t.source_ref = $1 and t.reverses_txn_id is null order by t.id`, [ref]);
}

/**
 * Reverse both sides of a transfer between accounts as one unit.
 * @returns { transfer_ref, reversed: [{ txn_id, reversal_id }] }
 * @throws 404 unknown transfer; 422 already reversed, or a later sale in the receiving account depends on it
 */
export async function reverseTransfer(db, ref, user = null, reason = '') {
  const legs = await transferLegs(db, ref);
  if (!legs.length) throw notFound('Transfer');
  if (legs.every((l) => l.status === 'reversed')) throw rule('This transfer has already been reversed');
  const { reversed } = await reverseTransactions(db, legs.filter((l) => l.status === 'posted').map((l) => l.id), user, reason, { transfer: true });
  return { transfer_ref: ref, reversed };
}

// ---- settlement ----

/**
 * The settlement date of a trade done on `trade_date`.
 * 1. A settlement calendar entry for the exchange and trade date wins.
 * 2. Otherwise count business days: the security's own `settlement_days`, else its type's, else the parameter
 *    `default_settlement_days` (1). Saturdays, Sundays and holidays (those of the exchange and those for every
 *    exchange) are not business days.
 * @returns { settle_date, days, basis: 'calendar' | 'cycle' }
 */
export async function settlementDate(db, { trade_date: tradeDate, security_id: securityId = null, exchange_id: exchangeId = null }) {
  if (!isDate(tradeDate)) throw invalid([{ path: 'trade_date', message: 'Must be a date (YYYY-MM-DD)' }]);
  if (exchangeId) {
    const fixed = await one(db, 'select settlement_date from settlement_calendar where exchange_id = $1 and trade_date = $2', [exchangeId, tradeDate]);
    if (fixed) return { settle_date: fixed.settlement_date, days: null, basis: 'calendar' };
  }
  const cycle = await one(db, `
    select coalesce(
      (select coalesce(s.settlement_days, st.settlement_days) from security s join security_type st on st.id = s.security_type_id where s.id = $1),
      (select value::int from parameter where key = 'default_settlement_days' and value ~ '^[0-9]{1,2}$'), 1) as days`, [securityId]);
  const days = Math.min(30, Math.max(0, Number(cycle.days)));
  // Far enough ahead to cover the cycle through long weekends and a run of holidays.
  const holidays = new Set((await many(db, `
    select date from holiday where date > $1 and date <= $2 and (exchange_id is null or exchange_id = $3)`, [tradeDate, addDays(tradeDate, days * 3 + 30), exchangeId])).map((h) => h.date));
  let date = tradeDate;
  for (let left = days; left > 0;) {
    date = addDays(date, 1);
    if (!isWeekend(date) && !holidays.has(date)) left -= 1;
  }
  return { settle_date: date, days, basis: 'cycle' };
}

/**
 * Trades done on or before `asOf` that settle after it: what is still to be delivered and paid.
 * @returns { as_of, rows: [txn + type and names], totals: { cash_to_receive, cash_to_pay, net, trades } }
 */
export async function unsettledTrades(db, accountIds, asOf) {
  if (!isDate(asOf)) throw invalid([{ path: 'as_of', message: 'Must be a date (YYYY-MM-DD)' }]);
  const rows = await many(db, `${TXN_SELECT}
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date <= $2 and t.settle_date > $2
    order by t.settle_date, t.account_id, t.id limit 2000`, [accountIds, asOf]);
  const receive = rows.reduce((s, r) => (D(r.net_amount).gt(0) ? s.plus(D(r.net_amount)) : s), ZERO);
  const pay = rows.reduce((s, r) => (D(r.net_amount).lt(0) ? s.plus(D(r.net_amount)) : s), ZERO);
  return { as_of: asOf, rows, totals: { cash_to_receive: fix(receive, 4), cash_to_pay: fix(pay, 4), net: fix(receive.plus(pay), 4), trades: rows.length } };
}
