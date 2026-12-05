// Application-level encryption for single values (tax ids, bank account numbers, two-step sign-in secrets).
//
//   encrypt('ABCDE1234F', 'owner.tax_id')  ->  'enc:v1:<key id>:<nonce>:<ciphertext + tag>'
//   decrypt(stored, 'owner.tax_id')        ->  'ABCDE1234F'   (a value that was never encrypted comes back as it is)
//   blindIndex('abcde1234f ', 'owner.tax_id') -> 64 hex characters, the same for every spelling of the same value
//
// AES-256-GCM with a fresh 96-bit nonce per value. The `context` (table.column) is authenticated with the value, so
// a ciphertext copied into another column does not decrypt. Keys come from WC_DATA_KEY (config.dataKeys); the key id
// in each value picks the key, which is what lets old keys (WC_DATA_KEYS_OLD) keep reading while data is re-encrypted.
// The blind index is HMAC-SHA-256 under a second key derived from the data key: it allows exact-match search and
// unique indexes without storing the value, and reveals only which rows of one column hold the same value.
import crypto from 'node:crypto';
import { config } from '../config.js';

const PREFIX = 'enc:v1:';
const FORMAT = /^enc:v1:([0-9a-f]{8}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;

export const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

/** Key id a stored value was encrypted with, or null for a value that is not encrypted. */
export function keyIdOf(value) {
  const m = isEncrypted(value) ? FORMAT.exec(value) : null;
  return m ? m[1] : null;
}

export const currentKeyId = (cfg = config) => cfg.dataKeys.current.id;

/** Encrypt one value. Null, undefined and '' are returned unchanged (there is nothing to protect). */
export function encrypt(plain, context, cfg = config) {
  if (plain === null || plain === undefined || plain === '') return plain ?? null;
  const { current } = cfg.dataKeys;
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', current.encryption, nonce);
  cipher.setAAD(Buffer.from(String(context), 'utf8'));
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${PREFIX}${current.id}:${nonce.toString('base64url')}:${body.toString('base64url')}`;
}

/**
 * Decrypt one stored value. A value without the `enc:v1:` prefix is a legacy plain value and is returned as it is.
 * Throws when the key it names is not configured, or when the value was altered or belongs to another column.
 */
export function decrypt(stored, context, cfg = config) {
  if (!isEncrypted(stored)) return stored ?? null;
  const m = FORMAT.exec(stored);
  if (!m) throw new Error(`Encrypted value for ${context} is malformed`);
  const entry = cfg.dataKeys.ring.get(m[1]);
  if (!entry) throw new Error(`A value in ${context} was encrypted with key ${m[1]}, which is not configured. Add that key to WC_DATA_KEYS_OLD`);
  const body = Buffer.from(m[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', entry.encryption, Buffer.from(m[2], 'base64url'));
  decipher.setAAD(Buffer.from(String(context), 'utf8'));
  decipher.setAuthTag(body.subarray(body.length - 16));
  try {
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`A value in ${context} could not be decrypted: it was changed, or it belongs to another column`);
  }
}

/** How values are compared by the blind index: Unicode-normalised, trimmed, upper case. */
export const normalise = (value) => String(value).normalize('NFKC').trim().toUpperCase();

const hmac = (key, context, value) => crypto.createHmac('sha256', key).update(`${context}\u0000${normalise(value)}`, 'utf8').digest('hex');

/** Blind index of a value under the current key, or null for an empty value. */
export function blindIndex(value, context, cfg = config) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  return hmac(cfg.dataKeys.current.index, context, value);
}

/** Blind indexes under every configured key (current first): what to search for while a key rotation is under way. */
export function blindIndexes(value, context, cfg = config) {
  if (value === null || value === undefined || String(value).trim() === '') return [];
  return [...cfg.dataKeys.ring.values()].map((entry) => hmac(entry.index, context, value));
}
