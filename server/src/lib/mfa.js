// Two-step sign-in: a time-based code from an authenticator app (lib/totp.js), with single-use recovery codes.
// Secrets are encrypted with the data key (lib/datakey.js); recovery codes are stored as hashes.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { one } from '../db.js';
import { badRequest, conflict } from '../http.js';
import { decrypt, encrypt } from './datakey.js';
import { getParam } from './params.js';
import { base32Encode, cleanCode, newSecret, otpauthUri, verifyCode } from './totp.js';

const SECRET = 'user_mfa.secret';
const PENDING = 'user_mfa.pending_secret';
// A setup that was started but never confirmed is forgotten after this long.
const PENDING_MINUTES = 30;

export const getMfa = (db, userId) => one(db, 'select * from user_mfa where user_id = $1', [userId]);
export const isEnabled = (row) => !!row?.enabled_at;

/** Roles the firm requires two-step sign-in for (parameter `mfa_required_roles`; empty by default). */
export async function requiredRoles(db) {
  const value = await getParam(db, 'mfa_required_roles', '');
  return String(value || '').split(/[,\s]+/).map((r) => r.trim().toLowerCase()).filter(Boolean);
}

export async function isRequiredFor(db, user) {
  const roles = await requiredRoles(db);
  return roles.includes('*') || roles.includes('all') || (user.roles || []).some((r) => roles.includes(r));
}

export async function mfaStatus(db, user) {
  const row = await getMfa(db, user.id);
  const left = isEnabled(row)
    ? (await one(db, 'select count(*)::int as n from user_recovery_code where user_id = $1 and used_at is null', [user.id])).n
    : 0;
  return { enabled: isEnabled(row), enabled_at: row?.enabled_at ?? null, recovery_codes_left: left, required: await isRequiredFor(db, user) };
}

/** Start (or restart) a setup: a new secret that only takes effect once a code from it has been confirmed. */
export async function beginSetup(db, user) {
  const existing = await getMfa(db, user.id);
  if (isEnabled(existing)) throw conflict('Two-step sign-in is already on. Turn it off first to set it up again');
  const secret = newSecret();
  await db.query(`
    insert into user_mfa (user_id, pending_secret, pending_at) values ($1, $2, now())
    on conflict (user_id) do update set pending_secret = excluded.pending_secret, pending_at = now(), updated_at = now()`,
  [user.id, encrypt(secret, PENDING)]);
  return { secret, uri: otpauthUri({ secret, account: user.login, issuer: config.mfa.issuer }), issuer: config.mfa.issuer, account: user.login };
}

const invalidCode = () => badRequest('That code is not right. Check the time on your phone and enter the newest code', [{ path: 'code', message: 'Not the current code' }]);

/** Finish a setup with a code from the new secret. Returns the recovery codes, which are shown once. */
export async function confirmSetup(db, user, code) {
  const row = await getMfa(db, user.id);
  if (isEnabled(row)) throw conflict('Two-step sign-in is already on');
  const fresh = row?.pending_secret && row.pending_at && Date.now() - new Date(row.pending_at).getTime() < PENDING_MINUTES * 60000;
  if (!fresh) throw badRequest('This setup has expired. Start again', [{ path: 'code', message: 'Setup expired' }]);
  const secret = decrypt(row.pending_secret, PENDING);
  const step = verifyCode(secret, code);
  if (step === null) throw invalidCode();
  const { rowCount } = await db.query(`
    update user_mfa set secret = $2, enabled_at = now(), last_step = $3, pending_secret = null, pending_at = null, updated_at = now()
    where user_id = $1 and enabled_at is null and pending_secret = $4`, [user.id, encrypt(secret, SECRET), step, row.pending_secret]);
  if (!rowCount) throw conflict('Two-step sign-in was set up from somewhere else. Reload and check');
  return newRecoveryCodes(db, user.id);
}

// ---- recovery codes ----

const hashCode = (code) => crypto.createHash('sha256').update(`wc-recovery:${code}`).digest('hex');
/** What a typed recovery code is compared by: letters and digits only, upper case. */
export const cleanRecoveryCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const pretty = (code) => code.match(/.{4}/g).join('-');

/** Replace the user's recovery codes. Returns the new ones (16 characters each, 80 random bits), shown once. */
export async function newRecoveryCodes(db, userId) {
  const codes = Array.from({ length: config.mfa.recoveryCodes }, () => base32Encode(crypto.randomBytes(10)));
  await db.query('delete from user_recovery_code where user_id = $1', [userId]);
  await db.query('insert into user_recovery_code (user_id, code_hash) select $1, unnest($2::text[])', [userId, codes.map(hashCode)]);
  return codes.map(pretty);
}

/**
 * Check the second step: a 6-digit code from the app, or a recovery code. Returns 'totp', 'recovery' or null.
 * A code from the app is accepted once: the step it belongs to is remembered and nothing at or before it is taken
 * again. A recovery code is marked used in the same statement that finds it.
 */
export async function checkSecondFactor(db, userId, code) {
  const row = await getMfa(db, userId);
  if (!isEnabled(row)) return null;
  const digits = cleanCode(code);
  if (/^\d{6}$/.test(digits)) {
    const step = verifyCode(decrypt(row.secret, SECRET), digits, { afterStep: row.last_step });
    if (step === null) return null;
    const { rowCount } = await db.query('update user_mfa set last_step = $2 where user_id = $1 and (last_step is null or last_step < $2)', [userId, step]);
    return rowCount ? 'totp' : null;
  }
  const recovery = cleanRecoveryCode(code);
  if (recovery.length !== 16) return null;
  const { rowCount } = await db.query(
    'update user_recovery_code set used_at = now() where user_id = $1 and code_hash = $2 and used_at is null', [userId, hashCode(recovery)]);
  return rowCount ? 'recovery' : null;
}

/** Remove two-step sign-in from a user: secret, pending setup and recovery codes. True when it was on. */
export async function removeMfa(db, userId) {
  const row = await getMfa(db, userId);
  await db.query('delete from user_recovery_code where user_id = $1', [userId]);
  await db.query('delete from user_mfa where user_id = $1', [userId]);
  return isEnabled(row);
}
