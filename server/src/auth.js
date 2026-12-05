import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { config } from './config.js';
import { one, query } from './db.js';
import { HttpError, asyncHandler, forbidden, notFound, validate } from './http.js';
import { checkSecondFactor, beginSetup, confirmSetup, getMfa, isEnabled, isRequiredFor, mfaStatus, newRecoveryCodes, removeMfa } from './lib/mfa.js';
import { SsoError, finishSso, redeemOneTimeCode, startSso } from './lib/oidc.js';
import { getParam } from './lib/params.js';
import { assertPassword } from './lib/password.js';
import { clientIp, createLimiter, securityEvent, tooMany } from './lib/security.js';
import {
  createSession, listSessions, loadSession, markEnrolled, revokeSession, revokeUserSessions, signChallenge, signSessionToken, touchSession,
  verifyChallenge, verifySessionToken,
} from './lib/sessions.js';

export const ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance', 'viewer'];

const db = { query };

export const hashPassword = (plain) => bcrypt.hash(plain, config.bcryptRounds);

/**
 * The token of a session (see lib/sessions.js). It dies when the session is signed out, expires or sits idle, and
 * when the user's token_version moves on (password change, deactivation, role change, sign-out everywhere).
 */
export const signToken = signSessionToken;

/** The payload of a well-formed session token, or null. Only HS256 is accepted: `none` and every other algorithm are refused. */
export const verifyToken = verifySessionToken;

/** Start a session for a user row and return its token (for the seeder, tests and command-line tools). */
export const startSession = async (user, req = null, options = {}) => (await createSession(db, user, req, options)).token;

export function publicUser(u) {
  return { id: u.id, login: u.login, name: u.name, email: u.email, roles: u.roles, staff_id: u.staff_id };
}

// Compared against when the login does not exist (or is inactive or locked), so that every refusal costs the
// same bcrypt work and response times do not reveal which logins exist.
let dummyHash;
const burnTime = async (password) => {
  dummyHash ??= await bcrypt.hash('not-a-real-password', config.bcryptRounds);
  await bcrypt.compare(String(password), dummyHash);
};

const badLogin = () => new HttpError(401, 'invalid_login',
  `Login or password is incorrect. After ${config.login.maxFailed} failed attempts a user is locked for ${config.login.lockMinutes} minutes`);
const badCode = () => new HttpError(401, 'invalid_code',
  `That code is not right. After ${config.login.maxFailed} failed attempts a user is locked for ${config.login.lockMinutes} minutes`);
const expiredSession = () => new HttpError(401, 'unauthenticated', 'Your session has expired. Sign in again');

/** Logins are compared without regard to case or surrounding spaces, both here and by the rate limiter. */
export const normalizeLogin = (loginName) => String(loginName ?? '').trim().toLowerCase();

/** Adds what the web app needs beyond the user row: `restricted` (limited to some clients) and the two-step state. */
async function describeUser(user, { mfaPending = false } = {}) {
  const row = await one(db, `
    select exists (select 1 from user_scope where user_id = $1) as restricted,
           exists (select 1 from user_mfa where user_id = $1 and enabled_at is not null) as mfa_enabled`, [user.id]);
  return { ...publicUser(user), restricted: !!row?.restricted, mfa_enabled: !!row?.mfa_enabled, mfa_setup_required: !!mfaPending };
}

/**
 * One more failed attempt for this user (a wrong password or a wrong code), counted in the database in one
 * statement so that parallel attempts cannot each read the same old count. Locks the user at the limit.
 */
async function countFailure(user, req, loginName) {
  const after = await one(db, `
    update app_user set failed_logins = failed_logins + 1,
      locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
    where id = $1 returning failed_logins, locked_until`, [user.id, config.login.maxFailed, config.login.lockMinutes]);
  if (after?.locked_until && after.failed_logins === config.login.maxFailed) {
    securityEvent('login_locked', { req, user: { id: user.id }, login: loginName, detail: { failed_logins: after.failed_logins } });
  }
}

/** Clear the failure count and note the sign-in; null when the user was locked or deactivated meanwhile. */
const clearFailures = (userId) => one(db, `
  update app_user set failed_logins = 0, locked_until = null, last_login_at = now()
  where id = $1 and active and (locked_until is null or locked_until <= now()) returning *`, [userId]);

/**
 * What a user gets once the first step (password, or single sign-on) is done:
 *  - two-step sign-in is on: `{ mfa_required: true, challenge }` — no session until the code is given;
 *  - their role requires it and it is not set up: a session that can only reach the set-up screens
 *    (`mfa_setup_required: true`);
 *  - otherwise `{ token, user }`.
 * With OIDC_MFA_AT_PROVIDER=true a single sign-on counts as both steps.
 */
export async function completeSignIn(user, req = null, { method = 'password' } = {}) {
  const atProvider = method === 'sso' && config.oidc.mfaAtProvider;
  const enrolled = isEnabled(await getMfa(db, user.id));
  if (enrolled && !atProvider) return { mfa_required: true, challenge: signChallenge(user, method) };
  const mfaPending = !enrolled && !atProvider && (await isRequiredFor(db, user));
  const { token } = await createSession(db, user, req, { method, mfaPending });
  return { token, user: await describeUser(user, { mfaPending }), ...(mfaPending ? { mfa_setup_required: true } : {}) };
}

/**
 * Check a login and password. Every refusal (unknown login, inactive user, locked user, wrong password) throws the
 * same 401, after the same amount of work. `req` is only used to record the attempt.
 */
export async function login(loginName, password, req = null) {
  const name = normalizeLogin(loginName);
  const user = await one(db, 'select * from app_user where lower(login) = $1', [name]);
  const refuse = async (reason, burn = true) => {
    if (burn) await burnTime(password);
    securityEvent('login_failed', { req, user: user ? { id: user.id } : null, login: name, detail: { reason } });
    return badLogin();
  };
  if (!user) throw await refuse('unknown_login');
  if (!user.active) throw await refuse('inactive');
  if (user.locked_until && new Date(user.locked_until) > new Date()) throw await refuse('locked');
  const ok = await bcrypt.compare(String(password), user.password_hash);
  if (!ok) {
    await countFailure(user, req, name);
    throw await refuse('wrong_password', false);
  }
  // A firm that signs in through its identity provider can switch passwords off for everyone but administrators
  // (who keep a way in if the provider is down). Only someone who knows the password learns this.
  if (config.oidc.enabled && !user.roles.includes('admin') && (await getParam(db, 'sso_password_sign_in', true)) === false) {
    securityEvent('login_failed', { req, user: { id: user.id }, login: name, detail: { reason: 'password_sign_in_off' } });
    throw new HttpError(403, 'password_sign_in_off', 'Password sign-in is switched off for your account. Use single sign-on');
  }
  const enrolled = isEnabled(await getMfa(db, user.id));
  // With a second step still to come the failure count is left alone: wrong codes add to it, the right code clears it.
  if (enrolled) return completeSignIn(user, req);
  // A lock set by a parallel wrong attempt while this one was being checked still holds.
  const fresh = await clearFailures(user.id);
  if (!fresh) throw await refuse('locked', false);
  return completeSignIn(fresh, req);
}

const bearer = (req) => {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
};

/**
 * Who is calling: checks the token, then the session row behind it (one lookup by primary key).
 * The token is read from the Authorization header only: tokens in URLs end up in logs, browser history and Referer headers.
 */
async function authenticate(req) {
  const token = bearer(req);
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in to continue');
  const payload = verifyToken(token);
  if (!payload) throw expiredSession();
  const row = await loadSession(db, payload);
  if (!row || row.token_version !== payload.tv) throw expiredSession();
  touchSession(db, row);
  req.user = publicUser(row);
  req.session = { id: row.sid, method: row.method, mfaPending: row.mfa_pending };
}

/** A valid session, including one that may only set up two-step sign-in. Used by the /auth routes. */
export const requireSession = asyncHandler(async (req, res, next) => {
  await authenticate(req);
  next();
});

/**
 * Every API route except /health and the sign-in routes passes through here. A user whose role requires two-step
 * sign-in and who has not set it up yet reaches nothing until they have.
 */
export const requireAuth = asyncHandler(async (req, res, next) => {
  await authenticate(req);
  if (req.session.mfaPending) throw new HttpError(403, 'mfa_setup_required', 'Set up two-step sign-in to continue');
  next();
});

export const hasRole = (user, ...roles) => user.roles.includes('admin') || roles.some((r) => user.roles.includes(r));

/** Route guard: the user must hold one of the roles (admin always passes). */
export const requireRole = (...roles) => Object.assign((req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Sign in to continue'));
  if (!hasRole(req.user, ...roles)) return next(forbidden());
  next();
}, { roles: ['admin', ...roles.filter((r) => r !== 'admin')] }); // `roles` lets tooling list who may call a route

/**
 * End every session of a user: all tokens issued so far stop working. Used when a password changes,
 * a user is deactivated, their roles change, or the user signs out everywhere. Returns the user row.
 */
export async function revokeTokens(conn, userId, reason = 'signed_out_everywhere') {
  await revokeUserSessions(conn, userId, { reason });
  return one(conn, 'update app_user set token_version = token_version + 1 where id = $1 returning *', [userId]);
}

/** End the sessions of a user without touching token_version (the rows are what is checked). Returns how many. */
export const revokeSessions = (conn, userId, reason) => revokeUserSessions(conn, userId, { reason });

const ssoReasons = new Set(['off', 'expired', 'provider', 'token', 'not_verified', 'domain', 'no_account', 'cancelled']);

export function registerAuthRoutes(router) {
  const limiter = () => createLimiter({ windowMs: () => config.login.windowMs, max: () => config.login.perLoginMax });
  const perIp = createLimiter({ windowMs: () => config.login.windowMs, max: () => config.login.perIpMax });
  const perLogin = limiter();
  const perUserPassword = limiter();
  const perUserCode = limiter(); // second-step codes, at sign-in and in the settings
  const limited = (req, kind, result, loginName = null) => {
    securityEvent('rate_limited', { req, login: loginName, detail: { kind } });
    return tooMany(result.retryAfter);
  };
  const ipGate = (req, kind) => {
    const hit = perIp.hit(`ip:${clientIp(req)}`);
    if (!hit.allowed) throw limited(req, kind, hit);
  };
  const codeGate = (req, userId) => {
    const hit = perUserCode.hit(`user:${userId}`);
    if (!hit.allowed) throw limited(req, 'mfa_code', hit);
  };
  const password = z.string().min(1, 'Required').max(1000);
  const code = z.string().min(1, 'Required').max(64);

  /** What the sign-in page needs before anyone has signed in. Says nothing about users. */
  router.get('/auth/config', (req, res) => {
    res.json({ sso: { enabled: config.oidc.enabled, label: config.oidc.enabled ? config.oidc.label : null } });
  });

  router.post('/auth/login', asyncHandler(async (req, res) => {
    ipGate(req, 'login_ip');
    const body = validate(z.object({ login: z.string().min(1).max(200), password: z.string().min(1).max(1000) }), req.body);
    const name = normalizeLogin(body.login);
    const loginHit = perLogin.hit(`login:${name}`);
    if (!loginHit.allowed) throw limited(req, 'login_name', loginHit, name);
    const result = await login(name, body.password, req);
    perLogin.clear(`login:${name}`);
    res.json(result);
  }));

  // Second step of signing in: the challenge from the first step plus a code from the app (or a recovery code).
  // Wrong codes are rate limited per address and per user, and count towards the same lockout as wrong passwords.
  router.post('/auth/mfa/verify', asyncHandler(async (req, res) => {
    ipGate(req, 'mfa_ip');
    const body = validate(z.object({ challenge: z.string().min(1).max(2000), code }), req.body);
    const challenge = verifyChallenge(body.challenge);
    if (!challenge) throw new HttpError(401, 'challenge_expired', 'That took too long. Sign in again');
    codeGate(req, challenge.sub);
    const user = await one(db, 'select * from app_user where id = $1', [challenge.sub]);
    const refuse = (reason) => {
      securityEvent('mfa_failed', { req, user: user ? { id: user.id } : null, login: user?.login ?? null, detail: { reason } });
      return badCode();
    };
    if (!user || !user.active || user.token_version !== challenge.tv) throw refuse('stale_challenge');
    if (user.locked_until && new Date(user.locked_until) > new Date()) throw refuse('locked');
    const kind = await checkSecondFactor(db, user.id, body.code);
    if (!kind) {
      await countFailure(user, req, user.login);
      throw refuse('wrong_code');
    }
    const fresh = await clearFailures(user.id);
    if (!fresh) throw refuse('locked');
    perUserCode.clear(`user:${user.id}`);
    if (kind === 'recovery') securityEvent('mfa_recovery_used', { req, user: { id: user.id }, login: user.login });
    const method = challenge.m === 'sso' ? 'sso' : 'password';
    const { token } = await createSession(db, fresh, req, { method });
    res.json({ token, user: await describeUser(fresh) });
  }));

  // ---- single sign-on (off unless configured; see lib/oidc.js) ----

  router.post('/auth/sso/start', asyncHandler(async (req, res) => {
    ipGate(req, 'sso_ip');
    if (!config.oidc.enabled) throw notFound('Single sign-on');
    try {
      res.json(await startSso(db));
    } catch (err) {
      if (!(err instanceof SsoError)) throw err;
      securityEvent('sso_failed', { req, detail: { reason: err.reason, message: err.message, ...(err.detail || {}) } });
      throw new HttpError(502, 'sso_unavailable', 'Single sign-on is not available right now. Try again, or sign in with your password');
    }
  }));

  // The provider sends the browser back here. Whatever happens, the browser goes on to the sign-in page with a
  // one-time code or a reason in the URL fragment (never sent to a server, never a token).
  router.get('/auth/sso/callback', asyncHandler(async (req, res) => {
    const back = (fragment) => res.redirect(302, `${config.oidc.loginUrl}#${fragment}`);
    const q = (key) => (typeof req.query[key] === 'string' ? req.query[key] : '');
    try {
      ipGate(req, 'sso_ip');
      if (q('error')) throw new SsoError('cancelled', 'The provider did not sign the user in', { error: q('error').slice(0, 100) });
      const { code: oneTime } = await finishSso(db, { state: q('state'), code: q('code') });
      back(`sso_code=${encodeURIComponent(oneTime)}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) return back('sso_error=busy');
      if (!(err instanceof SsoError)) {
        // A fault of this server (database, key): the person is in a browser tab, so they still get the sign-in
        // page and not a JSON error; the cause goes to the server log, never into the address.
        console.error(err?.stack || err);
        securityEvent('sso_failed', { req, detail: { reason: 'server_error' } });
        return back('sso_error=provider');
      }
      securityEvent('sso_failed', { req, login: err.detail?.email ?? null, detail: { reason: err.reason, message: err.message, ...(err.detail || {}), email: undefined } });
      back(`sso_error=${ssoReasons.has(err.reason) ? err.reason : 'provider'}`);
    }
  }));

  router.post('/auth/sso/exchange', asyncHandler(async (req, res) => {
    ipGate(req, 'sso_ip');
    const body = validate(z.object({ code: z.string().min(1).max(200), browser_key: z.string().min(1).max(200) }), req.body);
    const user = await redeemOneTimeCode(db, { code: body.code, browserKey: body.browser_key });
    if (!user) {
      securityEvent('sso_failed', { req, detail: { reason: 'bad_one_time_code' } });
      throw new HttpError(401, 'sso_expired', 'This sign-in has expired. Start again');
    }
    await db.query('update app_user set last_login_at = now() where id = $1', [user.id]);
    res.json(await completeSignIn(user, req, { method: 'sso' }));
  }));

  // ---- the signed-in user ----

  router.get('/auth/me', requireSession, asyncHandler(async (req, res) => {
    res.json({ ...(await describeUser(req.user, { mfaPending: req.session.mfaPending })), session: { id: req.session.id, method: req.session.method } });
  }));

  // Sign out: this session ends on the server, now. Other sessions of the user carry on.
  router.post('/auth/logout', requireSession, asyncHandler(async (req, res) => {
    await revokeSession(db, req.user.id, req.session.id, 'signed_out');
    res.status(204).end();
  }));

  // Sign out everywhere: every session and every token of this user stops working.
  router.post('/auth/logout-all', requireSession, asyncHandler(async (req, res) => {
    await revokeTokens(db, req.user.id, 'signed_out_everywhere');
    res.status(204).end();
  }));

  router.get('/auth/sessions', requireAuth, asyncHandler(async (req, res) => {
    const rows = await listSessions(db, req.user.id);
    res.json({ rows: rows.map((s) => ({ ...s, current: s.id === req.session.id })) });
  }));

  router.delete('/auth/sessions/:id', requireAuth, asyncHandler(async (req, res) => {
    // Somebody else's session answers exactly like one that does not exist.
    if (!(await revokeSession(db, req.user.id, req.params.id, 'signed_out_by_user'))) throw notFound('Session');
    res.status(204).end();
  }));

  router.post('/auth/change-password', requireSession, asyncHandler(async (req, res) => {
    const hit = perUserPassword.hit(`user:${req.user.id}`);
    if (!hit.allowed) throw limited(req, 'change_password', hit);
    const body = validate(z.object({ current_password: z.string().min(1).max(1000), new_password: z.string().min(1).max(1000) }), req.body);
    const user = await one(db, 'select * from app_user where id = $1', [req.user.id]);
    if (!(await bcrypt.compare(body.current_password, user.password_hash))) {
      securityEvent('password_change_failed', { req, detail: { reason: 'wrong_current_password' } });
      throw new HttpError(400, 'validation', 'Current password is incorrect', [{ path: 'current_password', message: 'Incorrect' }]);
    }
    assertPassword(body.new_password, user, 'new_password');
    if (body.new_password === body.current_password) {
      throw new HttpError(400, 'validation', 'Choose a password you have not just used', [{ path: 'new_password', message: 'Same as the current password' }]);
    }
    // Every other session ends, and every token issued so far stops working; the caller gets a fresh token for
    // this session so that it carries on.
    const updated = await one(db, `
      update app_user set password_hash = $2, password_changed_at = now(), token_version = token_version + 1, updated_at = now(), updated_by = $1
      where id = $1 returning *`, [user.id, await hashPassword(body.new_password)]);
    await revokeUserSessions(db, user.id, { except: req.session.id, reason: 'password_changed' });
    await query('insert into audit_log (entity, entity_id, action, user_id) values ($1, $2, $3, $4)', ['app_user', user.id, 'change_password', user.id]);
    perUserPassword.clear(`user:${req.user.id}`);
    const session = await one(db, 'select id, expires_at from user_session where id = $1', [req.session.id]);
    res.json({ token: signToken(updated, session) });
  }));

  // ---- two-step sign-in (lib/mfa.js) ----

  const auditMfa = (userId, action) => query('insert into audit_log (entity, entity_id, action, user_id) values ($1, $2, $3, $4)', ['app_user', userId, action, userId]);
  /** The caller's own password, for changes to how they sign in. Single sign-on users have none to give. */
  const confirmPassword = async (req, given) => {
    if (req.session.method === 'sso' && !given) return;
    const hit = perUserPassword.hit(`user:${req.user.id}`);
    if (!hit.allowed) throw limited(req, 'confirm_password', hit);
    const user = await one(db, 'select password_hash from app_user where id = $1', [req.user.id]);
    if (!given || !(await bcrypt.compare(String(given), user.password_hash))) {
      securityEvent('password_change_failed', { req, detail: { reason: 'wrong_password_for_mfa' } });
      throw new HttpError(400, 'validation', 'Password is incorrect', [{ path: 'password', message: 'Incorrect' }]);
    }
    perUserPassword.clear(`user:${req.user.id}`);
  };

  router.get('/auth/mfa', requireSession, asyncHandler(async (req, res) => res.json(await mfaStatus(db, req.user))));

  // Step 1 of setting up: a new secret, shown as text and as an otpauth:// address for the QR code. Nothing
  // changes for sign-in until step 2 confirms a code from it.
  router.post('/auth/mfa/setup', requireSession, asyncHandler(async (req, res) => {
    const body = validate(z.object({ password: password.optional() }), req.body ?? {});
    // Someone made to set it up has typed their password a moment ago.
    if (!req.session.mfaPending) await confirmPassword(req, body.password);
    res.json(await beginSetup(db, req.user));
  }));

  router.post('/auth/mfa/enable', requireSession, asyncHandler(async (req, res) => {
    const body = validate(z.object({ code }), req.body);
    codeGate(req, req.user.id);
    const recovery_codes = await confirmSetup(db, req.user, body.code);
    perUserCode.clear(`user:${req.user.id}`);
    await markEnrolled(db, req.session.id);
    // Sessions opened before the second step existed end now; this one carries on.
    await revokeUserSessions(db, req.user.id, { except: req.session.id, reason: 'mfa_enabled' });
    await auditMfa(req.user.id, 'mfa_enable');
    securityEvent('mfa_enabled', { req });
    res.json({ recovery_codes });
  }));

  /** Password and a current code (or a recovery code): what it takes to change or remove the second step. */
  const confirmBoth = async (req) => {
    const body = validate(z.object({ password: password.optional(), code }), req.body);
    await confirmPassword(req, body.password);
    codeGate(req, req.user.id);
    if (!(await checkSecondFactor(db, req.user.id, body.code))) {
      securityEvent('mfa_failed', { req, detail: { reason: 'wrong_code_in_settings' } });
      throw new HttpError(400, 'validation', 'That code is not right', [{ path: 'code', message: 'Not the current code' }]);
    }
    perUserCode.clear(`user:${req.user.id}`);
  };

  router.post('/auth/mfa/recovery-codes', requireAuth, asyncHandler(async (req, res) => {
    await confirmBoth(req);
    const recovery_codes = await newRecoveryCodes(db, req.user.id);
    await auditMfa(req.user.id, 'mfa_recovery_codes');
    res.json({ recovery_codes });
  }));

  router.post('/auth/mfa/disable', requireAuth, asyncHandler(async (req, res) => {
    if (await isRequiredFor(db, req.user)) throw new HttpError(422, 'business_rule', 'Your role requires two-step sign-in, so it cannot be turned off. An administrator can reset it if you have a new phone');
    await confirmBoth(req);
    await removeMfa(db, req.user.id);
    await auditMfa(req.user.id, 'mfa_disable');
    securityEvent('mfa_disabled', { req });
    res.status(204).end();
  }));
}
