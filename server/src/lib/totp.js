// Time-based one-time passwords (RFC 6238 over RFC 4226), as authenticator apps implement them:
// HMAC-SHA-1, 6 digits, 30-second steps, a base32 secret. No dependency: Node's crypto does the work.
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_SECONDS = 30;
export const DIGITS = 6;

/** Bytes -> base32 (RFC 4648, no padding). */
export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Base32 -> bytes. Spaces, dashes, padding and lower case are accepted; anything else throws. */
export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not a base32 secret');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret: 20 random bytes (160 bits, the size RFC 4226 recommends), as base32. */
export const newSecret = () => base32Encode(crypto.randomBytes(20));

/** The step (counter) a moment in time falls in. */
export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

/** The code for one step: HOTP(secret, step). */
export function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  const number = ((mac[offset] & 127) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(number % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** Digits only: "123 456" and "123-456" are what people type. */
export const cleanCode = (code) => String(code ?? '').replace(/[\s-]/g, '');

/**
 * The step a code is valid for, or null. Accepts the current step and `window` steps either side (clock drift),
 * and never a step at or before `afterStep` (the last one already used), so a code works once.
 * Every candidate is compared in constant time.
 */
export function verifyCode(secret, code, { now = Date.now(), window = 1, afterStep = null } = {}) {
  const given = cleanCode(code);
  if (!/^\d{6}$/.test(given)) return null;
  const current = stepAt(now);
  let found = null;
  for (let step = current - window; step <= current + window; step += 1) {
    const ok = crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(given));
    if (ok && (afterStep === null || step > afterStep) && found === null) found = step;
  }
  return found;
}

/** The otpauth:// address an authenticator app reads from a QR code. */
export function otpauthUri({ secret, account, issuer }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}
