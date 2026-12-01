// Personal and financial identifiers: masked wherever the full value is not needed, and never written to the audit log in full.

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
const DROPPED_KEYS = new Set(['password_hash', 'password', 'new_password', 'current_password', 'token', 'content', 'file_content', 'file_bytes']);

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
    if (DROPPED_KEYS.has(k)) continue;
    if (MASKED_KEYS.has(k)) out[k] = v === null || v === undefined ? null : mask(v);
    else if (HIDDEN_KEYS.has(k)) out[k] = v === null || v === undefined ? null : '[hidden]';
    else out[k] = redact(v, depth + 1);
  }
  return out;
}
