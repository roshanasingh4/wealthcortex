// Personal and financial identifiers: encrypted in the database, masked wherever the full value is not needed, and
// never written to the audit log in full.
import { blindIndex, blindIndexes, decrypt, encrypt, isEncrypted } from './datakey.js';

export const MASK_CHAR = '•';

/** 'ABCDE1234F' -> '••••••234F'. Short values are fully masked. Null stays null. */
export function mask(value, keep = 4) {
  if (value === null || value === undefined || value === '') return value ?? null;
  const s = String(value);
  if (s.length <= keep) return MASK_CHAR.repeat(Math.max(4, s.length));
  return MASK_CHAR.repeat(Math.min(8, s.length - keep)) + s.slice(-keep);
}

export const isMasked = (value) => typeof value === 'string' && value.includes(MASK_CHAR);

// Column names that hold identifiers or secrets, wherever they appear (audit diffs, logs).
const MASKED_KEYS = new Set(['tax_id', 'account_no', 'bank_account_no', 'kyc_ref', 'client_id', 'pan', 'demat_id', 'iban']);
const HIDDEN_KEYS = new Set(['date_of_birth']);
const DROPPED_KEYS = new Set(['password_hash', 'password', 'new_password', 'current_password', 'token', 'content', 'file_content', 'file_bytes',
  'secret', 'pending_secret', 'code_hash', 'recovery_codes', 'challenge']);
const BIDX_SUFFIX = '_bidx';

/**
 * A copy of a row (or any JSON-like value) that is safe to store in the audit log: password hashes, tokens and
 * file bytes are removed, identifiers are masked to their last four characters, dates of birth are hidden.
 */
export function redact(value, depth = 0) {
  if (value === null || value === undefined || depth > 6) return value ?? null;
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Date || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DROPPED_KEYS.has(k) || k.endsWith(BIDX_SUFFIX)) continue;
    // A value that reaches the audit log still encrypted says only that: its last characters mean nothing.
    if (isEncrypted(v)) out[k] = '[encrypted]';
    else if (MASKED_KEYS.has(k)) out[k] = v === null || v === undefined ? null : mask(v);
    else if (HIDDEN_KEYS.has(k)) out[k] = v === null || v === undefined ? null : '[hidden]';
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

// ---- encryption at rest ----

/**
 * The text columns that are stored encrypted, by table. Each has a `<column>_bidx` column beside it holding the
 * blind index (see lib/datakey.js). To protect another column: add it here, add its `_bidx` column in a migration,
 * mark the field `sensitive: true` in its resource, and run `npm run db:encrypt -w server`.
 * Dates of birth are sensitive but stay `date` columns: they are hidden by the API, not encrypted.
 */
export const ENCRYPTED_COLUMNS = Object.freeze({
  owner: ['tax_id'],
  account: ['kyc_ref'],
  account_holder: ['tax_id'],
  account_bank: ['account_no'],
  account_custody: ['client_id'],
});

export const bidxColumn = (column) => `${column}${BIDX_SUFFIX}`;
const contextOf = (table, column) => `${table}.${column}`;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export const encryptedColumns = (table) => ENCRYPTED_COLUMNS[table] || [];

/**
 * A copy of `data` ready to be written to `table`: every encrypted column it carries is encrypted and its blind
 * index set. Values that are already encrypted are kept (and indexed), so calling this twice does no harm.
 * Tables without encrypted columns get `data` back untouched. Called by insert() and update() in db.js.
 */
export function protectRow(table, data) {
  const columns = ENCRYPTED_COLUMNS[table];
  if (!columns || !data) return data;
  let out = data;
  for (const column of columns) {
    if (!own(data, column) || data[column] === undefined) continue;
    if (out === data) out = { ...data };
    const context = contextOf(table, column);
    const value = data[column];
    if (value === null || value === '') {
      out[column] = value;
      out[bidxColumn(column)] = null;
      continue;
    }
    const plain = isEncrypted(value) ? decrypt(value, context) : String(value);
    out[column] = isEncrypted(value) ? value : encrypt(plain, context);
    out[bidxColumn(column)] = blindIndex(plain, context);
  }
  return out;
}

/**
 * Decrypt the encrypted columns of a row read from `table`, in place, and drop the blind-index columns.
 * Values that were never encrypted (rows from before encryption was switched on) are left as they are.
 */
export function revealRow(table, row) {
  const columns = ENCRYPTED_COLUMNS[table];
  if (!columns || !row) return row;
  for (const column of columns) {
    if (own(row, column)) row[column] = decrypt(row[column], contextOf(table, column));
    delete row[bidxColumn(column)];
  }
  return row;
}

export const revealRows = (table, rows) => {
  for (const row of rows) revealRow(table, row);
  return rows;
};

/** Decrypt one value read from `table.column` (for queries that select the column under another name). */
export const revealValue = (table, column, value) => decrypt(value, contextOf(table, column));

/**
 * What to compare `<column>_bidx` with to find a value: `where t.tax_id_bidx = any($n::text[])`. Several entries
 * only while old keys are configured. Matching is exact, ignoring case and surrounding spaces.
 */
export const searchKeys = (table, column, value) => blindIndexes(value, contextOf(table, column));
