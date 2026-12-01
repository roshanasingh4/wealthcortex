// Pure helpers for the quick batch grid: reading pasted cells and turning a row
// of typed codes into a request body.
import { mul } from './decimal.js';

export const BATCH_COLUMNS = [
  { key: 'account', label: 'Account code', width: 130 },
  { key: 'type', label: 'Type', width: 150 },
  { key: 'security', label: 'Security code or ISIN', width: 170 },
  { key: 'date', label: 'Trade date', width: 140 },
  { key: 'quantity', label: 'Quantity', numeric: true, width: 110 },
  { key: 'price', label: 'Price', numeric: true, width: 110 },
  { key: 'amount', label: 'Amount', numeric: true, width: 130 },
  { key: 'charges', label: 'Charges', numeric: true, width: 100 },
];

/** Types simple enough for the grid. Anything else belongs on the full entry screen. */
export const BATCH_TYPES = ['BUY', 'SELL', 'DEPOSIT', 'WITHDRAWAL', 'DIVIDEND', 'INTEREST'];

let counter = 0;
export const blankRow = (seed = {}) => ({ key: `r${(counter += 1)}`, account: '', type: '', security: '', date: '', quantity: '', price: '', amount: '', charges: '', ...seed });

export const isBlankRow = (row) => BATCH_COLUMNS.every((c) => !String(row[c.key] ?? '').trim());

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');

/** Accepts 2026-03-12, 12/03/2026, 12-03-2026 and 12-Mar-2026 (day first, as written in India). '' if unreadable. */
export function parseDate(text) {
  const t = String(text ?? '').trim();
  if (!t) return '';
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = /^(\d{1,2})[ /-]([A-Za-z]{3})[A-Za-z]*[ /-](\d{4})$/.exec(t);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(m[1])}`;
  return '';
}

const number = (text) => String(text ?? '').trim().replace(/,/g, '');

/** A pasted type cell may hold the code or the name, in any case. '' if it matches nothing. */
export function matchType(text, types) {
  const t = String(text ?? '').trim().toLowerCase();
  if (!t) return '';
  const hit = (types || []).find((type) => type.code.toLowerCase() === t || type.name.toLowerCase() === t);
  return hit ? hit.code : '';
}

/**
 * Tab-separated clipboard text -> rows. Columns follow BATCH_COLUMNS from
 * `startColumn`. A first line that reads like headings is skipped.
 */
export function parsePaste(text, types, startColumn = 0) {
  const lines = String(text ?? '').replace(/\r/g, '').split('\n').filter((line) => line.trim() !== '');
  const keys = BATCH_COLUMNS.slice(startColumn).map((c) => c.key);
  const out = [];
  lines.forEach((line, index) => {
    const cells = line.split('\t');
    if (index === 0 && startColumn === 0 && /^(account|a\/c)/i.test(cells[0].trim())) return;
    const row = {};
    cells.slice(0, keys.length).forEach((value, i) => {
      const key = keys[i];
      const raw = value.trim();
      if (key === 'type') row.type = matchType(raw, types) || raw.toUpperCase();
      else if (key === 'date') row.date = parseDate(raw) || raw;
      else if (['quantity', 'price', 'amount', 'charges'].includes(key)) row[key] = number(raw);
      else row[key] = raw;
    });
    out.push(row);
  });
  return out;
}

/**
 * Checks one row and builds its request body.
 *   lookups  { accounts: { CODE: { id } | null | undefined }, securities: { CODE: ... } };
 *            undefined means the code is still being looked up
 * Returns { state: 'blank' | 'incomplete' | 'checking' | 'ready', message?, body? }.
 */
export function rowPayload(row, types, lookups) {
  if (isBlankRow(row)) return { state: 'blank' };
  const type = (types || []).find((t) => t.code === row.type);
  if (!row.account.trim()) return { state: 'incomplete', message: 'Give the account code' };
  if (!type) return { state: 'incomplete', message: row.type ? `Type ${row.type} is not offered here` : 'Choose a type' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) return { state: 'incomplete', message: row.date ? 'The date is not readable. Use DD/MM/YYYY' : 'Give the trade date' };
  const needsSecurity = type.needs_security;
  if (needsSecurity && !row.security.trim()) return { state: 'incomplete', message: 'Give the security code' };
  const movesQty = type.qty_effect !== 0;
  if (movesQty && !row.quantity) return { state: 'incomplete', message: 'Give the quantity' };
  if (movesQty && !row.price && !row.amount) return { state: 'incomplete', message: 'Give the price' };
  if (!movesQty && !row.amount) return { state: 'incomplete', message: 'Give the amount' };

  const account = lookups.accounts[row.account.trim().toUpperCase()];
  if (account === undefined) return { state: 'checking' };
  if (account === null) return { state: 'incomplete', message: `No account with code ${row.account.trim()}` };
  let security = null;
  if (row.security.trim() && (needsSecurity || !movesQty)) {
    security = lookups.securities[row.security.trim().toUpperCase()];
    if (security === undefined) return { state: 'checking' };
    if (security === null) return { state: 'incomplete', message: `No security with code ${row.security.trim()}` };
  }

  const body = { account_id: account.id, type: type.code, trade_date: row.date };
  if (security) body.security_id = security.id;
  if (movesQty) {
    body.quantity = row.quantity;
    if (row.price) body.price = row.price;
    if (row.amount) body.gross_amount = row.amount;
  } else {
    body.gross_amount = row.amount;
  }
  if (row.charges) body[movesQty ? 'brokerage' : 'other_charges'] = row.charges;
  return { state: 'ready', body };
}

/** The amount shown for a row: what was typed, else quantity x price. */
export const rowAmount = (row) => row.amount || mul(row.quantity, row.price, 2);
