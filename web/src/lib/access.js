// Whether the signed-in user is limited to some clients ("restricted": they have access
// rules under Administration > Users). The server refuses firm-wide work to such users with
// 403 (day-end processing, imports, reconciliation runs, regulatory filings, the audit log,
// jobs, security events).
//
// The API does not say whether a user is restricted (neither GET /auth/me nor
// /meta/context carries a flag), so until it does this is learnt from the first refusal:
// the server's firm-wide 403 has one fixed message, and api.js reports it here. After that
// the buttons for firm-wide work explain themselves instead of failing on click. When the
// API starts sending `restricted: true` (or a non-empty `scopes` list) with the user,
// `isRestricted` reads it and nothing has to be learnt.
//
// No imports from api.js: api.js imports this file.

/** The message of the 403 the server sends for firm-wide work (server/src/lib/access.js, FIRM_WIDE). */
export const FIRM_WIDE_MESSAGE = 'This covers every client, and your access is limited to some of them';

/** The sentence shown wherever that refusal is explained. */
export const FIRM_WIDE_REASON = 'This covers every client, and your access is limited to some of them.';

// Remembered for the life of this tab's session (beside the token, in sessionStorage), so that
// a reload does not have to be refused again to find out: every refusal is also written to the
// server's security events. It is forgotten on sign-out, on expiry and at the next sign-in, which
// is also when a change an administrator made to the user's access rules is picked up.
const LEARNT_KEY = 'wc_restricted';

function stored() {
  try {
    return window.sessionStorage.getItem(LEARNT_KEY) === '1';
  } catch {
    return false;
  }
}

let learnt = stored();
const listeners = new Set();

function set(next) {
  try {
    if (next) window.sessionStorage.setItem(LEARNT_KEY, '1');
    else window.sessionStorage.removeItem(LEARNT_KEY);
  } catch {
    // Storage is unavailable: it is learnt again after a reload.
  }
  if (learnt === next) return;
  learnt = next;
  for (const listener of listeners) listener();
}

/** api.js calls this for every 403. */
export function noteForbidden(message) {
  if (typeof message === 'string' && message.replace(/\.$/, '') === FIRM_WIDE_MESSAGE) set(true);
}

/** A new session (sign-in, sign-out, expiry) starts with nothing learnt. */
export function resetAccess() {
  set(false);
}

export function subscribeAccess(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const learntRestricted = () => learnt;

/** True when the user is known to be limited to some clients: told by the API, or learnt from a refusal. */
export function isRestricted(user, wasRefused = learnt) {
  if (user && user.restricted === true) return true;
  if (user && Array.isArray(user.scopes) && user.scopes.length > 0 && !user.scopes.some((scope) => scope && scope.scope_kind === 'firm')) return true;
  if (user && user.restricted === false) return false;
  return Boolean(wasRefused);
}

/** True for a 403 from the server (role or coverage). */
export const isForbidden = (error) => Boolean(error && error.status === 403);

/** True for the firm-wide refusal specifically. */
export const isFirmWideRefusal = (error) => isForbidden(error) && String(error.message || '').replace(/\.$/, '') === FIRM_WIDE_MESSAGE;
