import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import { one, query } from './db.js';
import { HttpError, asyncHandler, forbidden, validate } from './http.js';
import { assertPassword } from './lib/password.js';
import { clientIp, createLimiter, securityEvent, tooMany } from './lib/security.js';

export const ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance', 'viewer'];

const JWT_ALGORITHM = 'HS256';

export const hashPassword = (plain) => bcrypt.hash(plain, config.bcryptRounds);

/** A session token. It dies when it expires or when the user's token_version moves on (password change, deactivation, sign-out everywhere). */
export function signToken(user) {
  return jwt.sign({ sub: user.id, tv: user.token_version ?? 0 }, config.jwtSecret, { algorithm: JWT_ALGORITHM, expiresIn: config.jwtTtl });
}

/** The payload of a valid session token, or null. Only HS256 is accepted: `none` and every other algorithm are refused. */
export function verifyToken(token) {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: [JWT_ALGORITHM] });
    return payload && typeof payload === 'object' && Number.isInteger(payload.sub) && Number.isInteger(payload.tv) ? payload : null;
  } catch {
    return null;
  }
}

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

/** Logins are compared without regard to case or surrounding spaces, both here and by the rate limiter. */
export const normalizeLogin = (loginName) => String(loginName ?? '').trim().toLowerCase();

/**
 * Check a login and password. Every refusal (unknown login, inactive user, locked user, wrong password) throws the
 * same 401, after the same amount of work. `req` is only used to record the attempt.
 */
/** Adds `restricted`: true when the user is limited to some clients (has access rules). */
async function withRestricted(user) {
  const row = await one({ query }, 'select exists (select 1 from user_scope where user_id = $1) as restricted', [user.id]);
  return { ...user, restricted: !!row?.restricted };
}

export async function login(loginName, password, req = null) {
  const name = normalizeLogin(loginName);
  const user = await one({ query }, 'select * from app_user where lower(login) = $1', [name]);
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
    // Counted in the database in one statement, so that parallel attempts cannot each read the same old count.
    const after = await one({ query }, `
      update app_user set failed_logins = failed_logins + 1,
        locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
      where id = $1 returning failed_logins, locked_until`, [user.id, config.login.maxFailed, config.login.lockMinutes]);
    if (after?.locked_until && after.failed_logins === config.login.maxFailed) {
      securityEvent('login_locked', { req, user: { id: user.id }, login: name, detail: { failed_logins: after.failed_logins } });
    }
    throw await refuse('wrong_password', false);
  }
  // A lock set by a parallel wrong attempt while this one was being checked still holds.
  const fresh = await one({ query }, `
    update app_user set failed_logins = 0, locked_until = null, last_login_at = now()
    where id = $1 and active and (locked_until is null or locked_until <= now()) returning *`, [user.id]);
  if (!fresh) throw await refuse('locked', false);
  return { token: signToken(fresh), user: await withRestricted(publicUser(fresh)) };
}

/**
 * Every API route except /health and /auth/login passes through here. The token is read from the
 * Authorization header only: tokens in URLs end up in logs, browser history and Referer headers.
 */
export const requireAuth = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in to continue');
  const payload = verifyToken(token);
  if (!payload) throw new HttpError(401, 'unauthenticated', 'Your session has expired. Sign in again');
  const user = await one({ query }, 'select id, login, name, email, roles, staff_id, token_version from app_user where id = $1 and active', [payload.sub]);
  if (!user || user.token_version !== payload.tv) throw new HttpError(401, 'unauthenticated', 'Your session has expired. Sign in again');
  req.user = publicUser(user);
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
 * a user is deactivated, or the user signs out everywhere. Returns the user row.
 */
export const revokeTokens = (db, userId) => one(db, 'update app_user set token_version = token_version + 1 where id = $1 returning *', [userId]);

export function registerAuthRoutes(router) {
  const perIp = createLimiter({ windowMs: () => config.login.windowMs, max: () => config.login.perIpMax });
  const perLogin = createLimiter({ windowMs: () => config.login.windowMs, max: () => config.login.perLoginMax });
  const perUserPassword = createLimiter({ windowMs: () => config.login.windowMs, max: () => config.login.perLoginMax });
  const limited = (req, kind, result, loginName = null) => {
    securityEvent('rate_limited', { req, login: loginName, detail: { kind } });
    return tooMany(result.retryAfter);
  };

  router.post('/auth/login', asyncHandler(async (req, res) => {
    const ipHit = perIp.hit(`ip:${clientIp(req)}`);
    if (!ipHit.allowed) throw limited(req, 'login_ip', ipHit);
    const body = validate(z.object({ login: z.string().min(1).max(200), password: z.string().min(1).max(1000) }), req.body);
    const name = normalizeLogin(body.login);
    const loginHit = perLogin.hit(`login:${name}`);
    if (!loginHit.allowed) throw limited(req, 'login_name', loginHit, name);
    const result = await login(name, body.password, req);
    perLogin.clear(`login:${name}`);
    res.json(result);
  }));

  router.get('/auth/me', requireAuth, asyncHandler(async (req, res) => res.json(await withRestricted(req.user))));

  // Sign out everywhere: every token of this user stops working.
  router.post('/auth/logout', requireAuth, asyncHandler(async (req, res) => {
    await revokeTokens({ query }, req.user.id);
    res.status(204).end();
  }));

  router.post('/auth/change-password', requireAuth, asyncHandler(async (req, res) => {
    const hit = perUserPassword.hit(`user:${req.user.id}`);
    if (!hit.allowed) throw limited(req, 'change_password', hit);
    const body = validate(z.object({ current_password: z.string().min(1).max(1000), new_password: z.string().min(1).max(1000) }), req.body);
    const user = await one({ query }, 'select * from app_user where id = $1', [req.user.id]);
    if (!(await bcrypt.compare(body.current_password, user.password_hash))) {
      securityEvent('password_change_failed', { req, detail: { reason: 'wrong_current_password' } });
      throw new HttpError(400, 'validation', 'Current password is incorrect', [{ path: 'current_password', message: 'Incorrect' }]);
    }
    assertPassword(body.new_password, user, 'new_password');
    if (body.new_password === body.current_password) {
      throw new HttpError(400, 'validation', 'Choose a password you have not just used', [{ path: 'new_password', message: 'Same as the current password' }]);
    }
    // Every existing session ends; the caller gets a fresh token so that this one carries on.
    const updated = await one({ query }, `
      update app_user set password_hash = $2, password_changed_at = now(), token_version = token_version + 1, updated_at = now(), updated_by = $1
      where id = $1 returning *`, [user.id, await hashPassword(body.new_password)]);
    await query('insert into audit_log (entity, entity_id, action, user_id) values ($1, $2, $3, $4)', ['app_user', user.id, 'change_password', user.id]);
    perUserPassword.clear(`user:${req.user.id}`);
    res.json({ token: signToken(updated) });
  }));
}
