// Templates that post transactions: trades, opening balances, income and capital flows.
// All of them go through postTransaction; nothing here writes txn, lots or ledger rows itself.
import { many } from '../../../db.js';
import { D } from '../../../lib/money.js';
import { postTransaction, reverseTransactions } from '../../transactions/service.js';
import { describeError } from '../service.js';
import { col, registerTemplate, req } from './registry.js';

const has = (v) => v !== null && v !== undefined && v !== '';
const abs = (v) => (has(v) ? D(v).abs().toFixed() : undefined);
const val = (v) => (has(v) ? v : undefined);

/** Account must be approved and active, and the date not before its inception. */
function accountErrors(ctx, row, dateKey) {
  const account = ctx.record('account', row.parsed.account);
  if (!account) return [];
  const out = [];
  if (account.approval_status !== 'approved') out.push({ path: 'account', message: `Account ${account.code} is not approved yet` });
  else if (account.status !== 'active') out.push({ path: 'account', message: `Account ${account.code} is ${account.status}, not active` });
  const date = row.parsed[dateKey];
  if (date && account.inception_date && date < account.inception_date) {
    out.push({ path: dateKey, message: `Account ${account.code} starts on ${account.inception_date}; ${date} is before that` });
  }
  return out;
}

function securityErrors(ctx, row, key = 'security') {
  const security = ctx.record('security', row.parsed[key]);
  if (!security) return [];
  if (security.approval_status !== 'approved') return [{ path: key, message: `Security ${security.code} is not approved yet` }];
  if (!security.active) return [{ path: key, message: `Security ${security.code} is not active` }];
  return [];
}

const byDate = (dateKey) => (rows) => rows.sort((a, b) => (a.parsed[dateKey] < b.parsed[dateKey] ? -1 : a.parsed[dateKey] > b.parsed[dateKey] ? 1 : a.row_no - b.row_no));

/**
 * Build a transaction template.
 *   dateKey          the column holding the trade date
 *   toInput(parsed, ctx)  -> the postTransaction input for a row (without source and batch_id)
 *   validateRow(ctx, row) -> extra errors
 */
export function transactionTemplate({ code, name, description, columns, dateKey, toInput, validateRow }) {
  const input = (ctx, row) => ({ ...toInput(row.parsed, ctx), source: 'import', batch_id: ctx.batch.id });
  const sortRows = byDate(dateKey);
  return registerTemplate({
    code, name, description, target: 'transaction', columns, requiresApproval: true,

    // What the row would post, for finding the same row in another batch (the framework's flagDuplicates). One key
    // space for every transaction template, so a deposit in a capital-flows file meets the same deposit in a
    // transactions file. A row with an external reference is identified by that instead: the same reference again
    // is skipped when posting.
    keySpace: 'transaction',
    businessKey(parsed) {
      if (has(parsed.external_ref)) return null;
      const t = toInput(parsed, null) || {};
      return [t.account_id, t.type, t.security_id, t.trade_date, t.quantity, t.price, t.gross_amount, t.net_amount];
    },

    validateRow(ctx, row) {
      return [...accountErrors(ctx, row, dateKey), ...securityErrors(ctx, row), ...(validateRow ? validateRow(ctx, row) || [] : [])];
    },

    // Dry run: post every row in date order inside a savepoint and roll it back, so problems that
    // only show against the books (selling more than is held, a charge on a type that cannot carry
    // one) are reported before anybody approves the batch. Turn off with options.dry_run = false.
    async validateBatch(ctx, rows) {
      if (ctx.options.dry_run === false || !rows.length) return;
      const { db } = ctx;
      await db.query('savepoint imp_dry');
      try {
        for (const row of sortRows([...rows])) {
          try {
            await postTransaction(db, input(ctx, row), ctx.user);
          } catch (err) {
            if (err?.status === 409) row.errors.push({ path: 'external_ref', message: `${err.message}. This row will be skipped.`, warning: true });
            else row.errors.push(...describeError(err));
          }
        }
      } finally {
        await db.query('rollback to savepoint imp_dry');
      }
    },

    sortRows,

    async postRow(ctx, row) {
      try {
        const { txn } = await postTransaction(ctx.db, input(ctx, row), ctx.user);
        return { status: 'posted', created_ref: { entity: 'txn', id: txn.id } };
      } catch (err) {
        // The same external reference again is a file that overlaps an earlier one, not a mistake.
        if (err?.status === 409) return { status: 'skipped', path: 'external_ref', message: err.message };
        throw err;
      }
    },

    undoOrder: (rows) => sortRows(rows).reverse(),

    // Every row of the batch is reversed in one call: the lots of an account and security are rebuilt once, not once
    // per row (5,000 rows took over a minute row by row). Rows already reversed by hand are left as they are.
    // Returns the rows that could not be undone: [{ row_no, message }].
    async undoBatch(ctx, rows) {
      const refs = rows.filter((r) => r.created_ref?.id).map((r) => ({ row_no: r.row_no, id: Number(r.created_ref.id) }));
      if (!refs.length) return [];
      const posted = new Set((await many(ctx.db, "select id from txn where id = any($1) and status = 'posted' and reverses_txn_id is null", [refs.map((r) => r.id)])).map((t) => t.id));
      const open = refs.filter((r) => posted.has(r.id));
      if (!open.length) return [];
      try {
        await reverseTransactions(ctx.db, open.map((r) => r.id), ctx.user, `Import batch ${ctx.batch.id} deleted`);
        return [];
      } catch (err) {
        if (!err?.status) throw err;
        // A later transaction depends on some of them: the error lists the transactions per account and security.
        const rowOf = new Map(open.map((r) => [r.id, r.row_no]));
        const failed = [];
        for (const d of err.details || []) {
          for (const id of d.txn_ids || []) if (rowOf.has(id)) failed.push({ row_no: rowOf.get(id), message: d.message });
        }
        return failed.length ? failed : open.map((r) => ({ row_no: r.row_no, message: err.message }));
      }
    },
  });
}

const account = req('account', 'Account code', 'code', { lookup: 'account', aliases: ['account', 'client code', 'portfolio code', 'portfolio'], example: 'AC0001' });
const security = (required) => col('security', 'Security code or ISIN', 'code', {
  lookup: 'security', required, aliases: ['security', 'security code', 'isin', 'scrip', 'scrip code', 'symbol', 'scheme code'], example: 'ALPHAIND',
});
const amount = (key, label, extra = {}) => col(key, label, 'number', extra);

function nonNegative(row, keys) {
  return keys.filter((k) => has(row.parsed[k]) && D(row.parsed[k]).lt(0)).map((k) => ({ path: k, message: 'Cannot be negative' }));
}

transactionTemplate({
  code: 'transactions',
  name: 'Transactions',
  description: 'Trades and other transactions, one per row, posted in trade-date order.',
  dateKey: 'trade_date',
  columns: [
    account,
    req('type', 'Transaction type', 'code', { lookup: 'txn_type', aliases: ['type', 'type code', 'txn type', 'transaction code', 'buy/sell'], example: 'BUY' }),
    security(false),
    req('trade_date', 'Trade date', 'date', { aliases: ['date', 'transaction date', 'txn date'], example: '2025-04-15' }),
    col('settle_date', 'Settlement date', 'date', { aliases: ['settle date', 'value date'], example: '2025-04-16' }),
    amount('quantity', 'Quantity', { aliases: ['qty', 'units'], example: '100' }),
    amount('price', 'Price', { aliases: ['rate', 'nav'], example: '251.40' }),
    amount('gross_amount', 'Gross amount', { aliases: ['gross', 'amount', 'trade value'], example: '25140.00' }),
    amount('brokerage', 'Brokerage', { example: '25.14' }),
    amount('taxes', 'Taxes (total)', { aliases: ['tax', 'taxes', 'total taxes', 'total tax'], example: '30.20' }),
    // Parts of the taxes. With no total given the total is their sum; with one, it must cover them.
    amount('stt', 'Securities transaction tax', { aliases: ['stt', 'ctt', 'transaction tax', 'securities transaction tax'], example: '25.14' }),
    amount('stamp_duty', 'Stamp duty', { aliases: ['stamp duty', 'stamp', 'stamp charges'], example: '0.54' }),
    amount('gst', 'GST', { aliases: ['gst', 'gst on brokerage', 'service tax', 'igst', 'cgst sgst'], example: '4.52' }),
    // How the transaction tax is booked: into the cost of the lot, or as an expense. Empty = the account's own setting.
    col('stt_treatment', 'Transaction tax treatment', 'select', {
      options: [{ value: 'cost', label: 'Cost' }, { value: 'expense', label: 'Expense' }], aliases: ['stt treatment', 'tax treatment', 'stt as'], example: 'cost',
    }),
    amount('other_charges', 'Other charges', { aliases: ['charges', 'other charge'], example: '0' }),
    amount('accrued_interest', 'Accrued interest', { example: '' }),
    amount('net_amount', 'Net amount', { aliases: ['net', 'settlement amount'], example: '25195.34' }),
    col('broker', 'Broker code', 'code', { lookup: 'broker', aliases: ['broker'], example: '' }),
    col('external_ref', 'External reference', 'text', { aliases: ['reference', 'ref', 'contract note', 'contract note no', 'trade id', 'external ref'], example: 'CN-000123' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'description', 'notes'], example: '' }),
  ],
  validateRow(ctx, row) {
    const p = row.parsed;
    const out = nonNegative(row, ['price', 'brokerage', 'taxes', 'stt', 'stamp_duty', 'gst', 'other_charges']);
    const parts = ['stt', 'stamp_duty', 'gst'].filter((k) => has(p[k]));
    if (has(p.taxes) && parts.length && out.length === 0) {
      const sum = parts.reduce((s, k) => s.plus(D(p[k])), D(0));
      if (sum.gt(D(p.taxes))) out.push({ path: 'taxes', message: `Less than the transaction tax, stamp duty and GST on this row (${sum.toFixed(2)}). Leave it empty to use their sum` });
    }
    if (p.settle_date && p.settle_date < p.trade_date) out.push({ path: 'settle_date', message: 'Cannot be before the trade date' });
    if (has(p.stt_treatment) && !has(p.stt) && !has(p.taxes)) out.push({ path: 'stt_treatment', message: 'Give the transaction tax on this row, or leave the treatment empty' });
    const type = ctx.record('txn_type', p.type);
    if (type && type.qty_effect !== 0) {
      if (!has(p.security)) out.push({ path: 'security', message: `Required for ${type.code}` });
      if (!has(p.quantity) || D(p.quantity).isZero()) out.push({ path: 'quantity', message: `Required for ${type.code}` });
    }
    return out;
  },
  toInput: (p) => ({
    account_id: p.account_id, type: String(p.type).toUpperCase(), security_id: p.security_id ?? undefined,
    trade_date: p.trade_date, settle_date: val(p.settle_date),
    // Files often show sells and outflows as negative figures; the type already says the direction.
    quantity: abs(p.quantity), price: val(p.price), gross_amount: abs(p.gross_amount),
    brokerage: val(p.brokerage), taxes: val(p.taxes), stt: val(p.stt), stamp_duty: val(p.stamp_duty), gst: val(p.gst), stt_treatment: val(p.stt_treatment),
    other_charges: val(p.other_charges), accrued_interest: abs(p.accrued_interest),
    net_amount: val(p.net_amount), broker_id: p.broker_id ?? undefined, external_ref: val(p.external_ref), narration: val(p.narration),
  }),
});

transactionTemplate({
  code: 'opening_holdings',
  name: 'Opening holdings',
  description: 'Holdings brought in at their original cost and acquisition date.',
  dateKey: 'as_of',
  columns: [
    account,
    security(true),
    req('quantity', 'Quantity', 'number', { aliases: ['qty', 'units', 'holding'], example: '250' }),
    req('total_cost', 'Total cost', 'number', { aliases: ['cost', 'book value', 'book cost', 'cost value'], example: '61250.00' }),
    col('acquisition_date', 'Acquisition date', 'date', { aliases: ['acquired date', 'purchase date', 'date of acquisition'], example: '2023-11-06' }),
    req('as_of', 'As-of date', 'date', { aliases: ['as of', 'date', 'transfer date', 'opening date'], example: '2025-04-01' }),
    col('external_ref', 'External reference', 'text', { aliases: ['reference', 'ref'], example: '' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'notes'], example: 'Opening balance' }),
  ],
  validateRow(ctx, row) {
    const p = row.parsed;
    const out = [];
    if (!D(p.quantity).gt(0)) out.push({ path: 'quantity', message: 'Must be greater than zero' });
    if (D(p.total_cost).lt(0)) out.push({ path: 'total_cost', message: 'Cannot be negative' });
    if (p.acquisition_date && p.acquisition_date > p.as_of) out.push({ path: 'acquisition_date', message: 'Cannot be after the as-of date' });
    return out;
  },
  toInput: (p) => ({
    account_id: p.account_id, type: 'SEC_IN', security_id: p.security_id, trade_date: p.as_of, quantity: p.quantity,
    cost_override: p.total_cost, acquired_date: val(p.acquisition_date), external_ref: val(p.external_ref), narration: p.narration || 'Opening holding',
  }),
});

transactionTemplate({
  code: 'opening_cash',
  name: 'Opening cash',
  description: 'Opening bank balance of each account, posted as a capital deposit.',
  dateKey: 'date',
  columns: [
    account,
    req('date', 'Date', 'date', { aliases: ['as of', 'as-of date', 'opening date'], example: '2025-04-01' }),
    req('amount', 'Amount', 'number', { aliases: ['balance', 'cash', 'opening balance', 'cash balance'], example: '150000.00' }),
    col('external_ref', 'External reference', 'text', { aliases: ['reference', 'ref'], example: '' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'notes'], example: 'Opening cash' }),
  ],
  validateRow(ctx, row) {
    return D(row.parsed.amount).isZero() ? [{ path: 'amount', message: 'Cannot be zero. Leave accounts without cash out of the file.' }] : [];
  },
  // An overdrawn opening balance comes in as a withdrawal.
  toInput: (p) => ({
    account_id: p.account_id, type: D(p.amount).lt(0) ? 'WITHDRAWAL' : 'DEPOSIT', trade_date: p.date, gross_amount: abs(p.amount),
    external_ref: val(p.external_ref), narration: p.narration || 'Opening cash',
  }),
});

transactionTemplate({
  code: 'dividends_interest',
  name: 'Dividends and interest',
  description: 'Dividend and interest receipts with tax deducted at source.',
  dateKey: 'date',
  columns: [
    account,
    security(true),
    req('type', 'Type', 'select', { options: ['DIVIDEND', 'INTEREST'], aliases: ['income type', 'kind'], example: 'DIVIDEND' }),
    req('date', 'Date', 'date', { aliases: ['payment date', 'pay date', 'credit date', 'received on'], example: '2025-06-20' }),
    req('amount', 'Gross amount', 'number', { aliases: ['amount', 'gross', 'dividend', 'interest'], example: '1250.00', help: 'Before tax deducted at source' }),
    amount('tds', 'Tax deducted', { aliases: ['tds', 'tax', 'tax deducted at source'], example: '125.00' }),
    col('external_ref', 'External reference', 'text', { aliases: ['reference', 'ref'], example: '' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'notes'], example: '' }),
  ],
  validateRow(ctx, row) {
    const p = row.parsed;
    const out = [];
    if (!D(p.amount).gt(0)) out.push({ path: 'amount', message: 'Must be greater than zero' });
    if (has(p.tds) && D(p.tds).lt(0)) out.push({ path: 'tds', message: 'Cannot be negative' });
    if (has(p.tds) && D(p.tds).gt(D(p.amount))) out.push({ path: 'tds', message: 'Cannot be more than the gross amount' });
    return out;
  },
  toInput: (p) => ({
    account_id: p.account_id, type: p.type, security_id: p.security_id, trade_date: p.date, gross_amount: p.amount, taxes: val(p.tds),
    external_ref: val(p.external_ref), narration: val(p.narration),
  }),
});

transactionTemplate({
  code: 'capital_flows',
  name: 'Capital flows',
  description: 'Money paid in or withdrawn by clients.',
  dateKey: 'date',
  columns: [
    account,
    req('date', 'Date', 'date', { aliases: ['value date', 'transaction date'], example: '2025-05-02' }),
    amount('amount_in', 'Amount in', { aliases: ['in', 'inflow', 'deposit', 'credit', 'contribution'], example: '500000.00' }),
    amount('amount_out', 'Amount out', { aliases: ['out', 'outflow', 'withdrawal', 'debit', 'redemption'], example: '' }),
    col('external_ref', 'External reference', 'text', { aliases: ['reference', 'ref', 'utr'], example: 'UTR0001' }),
    col('narration', 'Narration', 'text', { aliases: ['remarks', 'notes'], example: '' }),
  ],
  validateRow(ctx, row) {
    const p = row.parsed;
    const inn = has(p.amount_in) && !D(p.amount_in).isZero();
    const out = has(p.amount_out) && !D(p.amount_out).isZero();
    if (inn && out) return [{ path: 'amount_out', message: 'Give an amount in or an amount out, not both' }];
    if (!inn && !out) return [{ path: 'amount_in', message: 'Give an amount in or an amount out' }];
    return [];
  },
  toInput: (p) => {
    const inn = has(p.amount_in) && !D(p.amount_in).isZero();
    return {
      account_id: p.account_id, type: inn ? 'DEPOSIT' : 'WITHDRAWAL', trade_date: p.date, gross_amount: abs(inn ? p.amount_in : p.amount_out),
      external_ref: val(p.external_ref), narration: val(p.narration),
    };
  },
});
