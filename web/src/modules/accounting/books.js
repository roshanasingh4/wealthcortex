// One entry per book: where it comes from, whether it covers a period or a date,
// and how its { columns, rows, totals, groups } shape is laid out by LedgerTable.
import { createElement } from 'react';
import { formatMoney, humanize } from '../../lib/format.js';
import { toTsv } from '../transactions/lib/csv.js';
import { abs, isZero } from '../transactions/lib/decimal.js';

const TERM = { short: 'Short term', long: 'Long term' };
const SECTIONS = { income: 'Income', expense: 'Expenses', asset: 'Assets', liability: 'Liabilities', capital: 'Capital' };
const sectionLabel = (g) => SECTIONS[g.key] || humanize(g.key);

/**
 * Two facts in one cell: the main one, and a quieter line under it (the security under the
 * type of a cash entry, the bank reference under the narration). One column instead of two
 * keeps the receipt, payment and balance columns on screen at 1440px with the sidebar open.
 * The CSV keeps them as separate columns.
 */
const stacked = (main, sub, { mono = false } = {}) =>
  createElement(
    'span',
    { className: 'accounting-stack', title: [main, sub].filter(Boolean).join(' · ') || undefined },
    createElement('span', { className: 'accounting-stack__main' }, main || '—'),
    sub ? ' ' : null,
    sub ? createElement('span', { className: mono ? 'accounting-stack__sub mono' : 'accounting-stack__sub' }, sub) : null,
  );

/** A cash column with nothing in it for this entry: blank, not 0.00 (a receipt has no payment). */
const blankZero = (v) => (v === null || v === undefined || isZero(v) ? '' : formatMoney(v));

/**
 * Whether the trial balance agrees: debits and credits total the same, or by how much they do not.
 * Returns { ok, title, detail, text } where `text` is the two joined as one sentence.
 */
export function balanceLine(totals) {
  if (!totals) return null;
  const difference = totals.difference ?? '0';
  if (isZero(difference)) {
    const detail = `Debits and credits both total ${formatMoney(totals.debit)}.`;
    return { ok: true, title: 'In balance', detail, text: `In balance: debits and credits both total ${formatMoney(totals.debit)}.` };
  }
  const title = `Out of balance by ${formatMoney(abs(difference))}`;
  const detail = 'Tell an administrator; the ledger should never be out of balance.';
  return { ok: false, title, detail, text: `${title}. ${detail}` };
}

/** The CSV text as tab-separated lines, which is what a spreadsheet takes from the clipboard. */
export function csvToTsv(csv) {
  const lines = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i];
    if (quoted) {
      if (ch === '"' && csv[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n') {
      cells.push(cell);
      lines.push(cells);
      cells = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell || cells.length) lines.push([...cells, cell]);
  // The cells were neutralised when the CSV was built; toTsv checks again (a cell that only
  // became dangerous once unquoted cannot slip through) and never doubles an apostrophe.
  return toTsv(lines);
}

export const BOOKS = [
  {
    id: 'bank-book',
    label: 'Bank book',
    path: '/accounting/bank-book',
    period: 'range',
    description: 'Cash in and out of each account with a running balance.',
    options: {
      // The group heading names the account, so the column would repeat it on every row. The
      // security goes under the type and the reference under the narration (the CSV keeps all four).
      hide: ['account_code', 'security_name', 'external_ref'],
      format: {
        type_name: (v, row) => stacked(v, row.security_name),
        narration: (v, row) => stacked(v, row.external_ref, { mono: true }),
        receipt: blankZero,
        payment: blankZero,
      },
      group: {
        opening: (g) => ({ balance: g.opening }),
        closing: (g) => ({ receipt: g.receipts, payment: g.payments, balance: g.closing }),
      },
      closingLabel: 'Closing balance',
      totals: false,
      lines: ({ totals: t = {} }) => [
        { label: 'All accounts, opening', values: { balance: t.opening } },
        { label: 'All accounts, closing', values: { receipt: t.receipts, payment: t.payments, balance: t.closing }, strong: true },
      ],
    },
  },
  {
    id: 'security-ledger',
    label: 'Security ledger',
    path: '/accounting/security-ledger',
    period: 'range',
    security: true,
    description: 'Quantity and cost movements of each security. Pick one security, or leave it empty for all.',
    options: {
      // The group heading names the account and the security.
      hide: ['account_code', 'security_name'],
      signed: ['realized_gain'],
      group: {
        opening: (g) => ({ quantity_balance: g.opening_quantity, cost_balance: g.opening_cost }),
        closing: (g) => ({ quantity_balance: g.closing_quantity, cost_balance: g.closing_cost }),
      },
      closingLabel: 'Closing balance',
      totals: { label: 'Total movements', values: (t) => ({ quantity_in: t.quantity_in, quantity_out: t.quantity_out, realized_gain: t.realized_gain }) },
    },
  },
  {
    id: 'capital-register',
    label: 'Capital register',
    path: '/accounting/capital-register',
    period: 'range',
    description: 'Capital brought in and taken out by investors, with running contributed capital.',
    options: {
      hide: ['account_code', 'security_name'],
      format: {
        type_name: (v, row) => stacked(v, row.security_name),
        capital_in: blankZero,
        capital_out: blankZero,
      },
      group: {
        opening: (g) => ({ balance: g.opening }),
        closing: (g) => ({ capital_in: g.capital_in, capital_out: g.capital_out, balance: g.closing }),
      },
      closingLabel: 'Closing balance',
      totals: false,
      lines: ({ totals: t = {} }) => [
        { label: 'All accounts, opening', values: { balance: t.opening } },
        { label: 'All accounts, closing', values: { capital_in: t.capital_in, capital_out: t.capital_out, balance: t.closing }, strong: true },
      ],
    },
  },
  {
    id: 'open-lots',
    label: 'Open lots',
    path: '/accounting/open-lots',
    period: 'as_of',
    description: 'Every open tax lot valued at the latest price on or before the date.',
    options: {
      signed: ['unrealized_gain'],
      format: { term: (v) => TERM[v] || v },
      totals: { label: 'Total', values: (t) => ({ cost: t.cost, market_value: t.market_value, unrealized_gain: t.unrealized_gain }) },
      lines: (data) => [
        { label: 'Of which short term', values: { unrealized_gain: data.totals?.short_term_gain } },
        { label: 'Of which long term', values: { unrealized_gain: data.totals?.long_term_gain } },
      ],
    },
  },
  {
    id: 'trial-balance',
    label: 'Trial balance',
    path: '/accounting/trial-balance',
    period: 'as_of',
    description: 'Net debit or credit balance of every ledger account.',
    options: { format: { kind: (v) => humanize(v) }, totals: { label: 'Total', values: (t) => ({ debit: t.debit, credit: t.credit }) } },
    balance: true,
  },
  {
    id: 'trial-balance-movement',
    label: 'Movements',
    path: '/accounting/trial-balance-movement',
    period: 'range',
    description: 'Every ledger account with its opening balance, the debits and credits of the period and its closing balance.',
    options: {
      format: { opening_debit: blankZero, opening_credit: blankZero, debit: blankZero, credit: blankZero, closing_debit: blankZero, closing_credit: blankZero },
      totals: {
        label: 'Total',
        values: (t) => ({ opening_debit: t.opening_debit, opening_credit: t.opening_credit, debit: t.debit, credit: t.credit, closing_debit: t.closing_debit, closing_credit: t.closing_credit }),
      },
    },
  },
  {
    id: 'profit-loss',
    label: 'Profit and loss',
    path: '/accounting/profit-loss',
    period: 'range',
    description: 'Income and expenses recognised in the ledger over the period.',
    options: {
      hide: ['section'],
      group: { by: 'section', label: sectionLabel },
      closingLabel: 'Total',
      totals: false,
      lines: (data) => [{ label: 'Net profit', values: { amount: data.totals?.net_profit }, strong: true }],
      signed: [],
    },
  },
  {
    id: 'balance-sheet',
    label: 'Balance sheet',
    path: '/accounting/balance-sheet',
    period: 'as_of',
    description: 'Assets, liabilities and capital, with investments carried at cost.',
    options: {
      hide: ['section'],
      group: { by: 'section', label: sectionLabel },
      closingLabel: 'Total',
      totals: false,
      lines: (data) => [
        { label: 'Total assets', values: { amount: data.totals?.assets }, strong: true },
        { label: 'Total liabilities and capital', values: { amount: data.totals?.liabilities_and_capital }, strong: true },
        { label: 'Memo: investments at cost', values: { amount: data.memo?.investments_at_cost } },
        { label: 'Memo: investments at market value', values: { amount: data.memo?.investments_market_value } },
        { label: 'Memo: unrealized gain not in the books', values: { amount: data.memo?.unrealized_gain } },
      ],
    },
  },
  {
    id: 'income',
    label: 'Income',
    path: '/accounting/income',
    period: 'range',
    kind: true,
    description: 'Dividends, interest and other income received, gross and net of tax deducted.',
    options: { totals: { label: 'Total', values: (t) => ({ gross: t.gross, tds: t.tds, charges: t.charges, net: t.net }) } },
  },
  {
    id: 'expenses',
    label: 'Expenses',
    path: '/accounting/expenses',
    period: 'range',
    description: 'Fees, expenses and tax paid from the accounts.',
    options: { totals: { label: 'Total', values: (t) => ({ amount: t.amount, taxes: t.taxes, total: t.total }) } },
  },
];
