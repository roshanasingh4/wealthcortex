import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import { one, query } from './db.js';
import { HttpError, asyncHandler, forbidden, validate } from './http.js';

export const ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance', 'viewer'];

export const hashPassword = (plain) => bcrypt.hash(plain, config.bcryptRounds);

export function signToken(user) {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: config.jwtTtl });
}

export function publicUser(u) {
  return { id: u.id, login: u.login, name: u.name, email: u.email, roles: u.roles, staff_id: u.staff_id };
}

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export async function login(loginName, password) {
  const user = await one({ query }, 'select * from app_user where lower(login) = lower($1)', [loginName]);
  const bad = new HttpError(401, 'invalid_login', 'Login or password is incorrect');
  if (!user || !user.active) throw bad;
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    throw new HttpError(401, 'locked', 'This user is locked after too many failed attempts. Try again later or ask an administrator to unlock it');
  }
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    const failed = user.failed_logins + 1;
    const lockedUntil = failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60000) : null;
    await query('update app_user set failed_logins = $2, locked_until = $3 where id = $1', [user.id, failed, lockedUntil]);
    throw bad;
  }
  await query('update app_user set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1', [user.id]);
  return { token: signToken(user), user: publicUser(user) };
}

export const requireAuth = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in to continue');
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    throw new HttpError(401, 'unauthenticated', 'Your session has expired. Sign in again');
  }
  const user = await one({ query }, 'select * from app_user where id = $1 and active', [payload.sub]);
  if (!user) throw new HttpError(401, 'unauthenticated', 'Sign in to continue');
  req.user = publicUser(user);
  next();
});

export const hasRole = (user, ...roles) => user.roles.includes('admin') || roles.some((r) => user.roles.includes(r));

/** Route guard: the user must hold one of the roles (admin always passes). */
export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Sign in to continue'));
  if (!hasRole(req.user, ...roles)) return next(forbidden());
  next();
};

export function registerAuthRoutes(router) {
  router.post('/auth/login', asyncHandler(async (req, res) => {
    const body = validate(z.object({ login: z.string().min(1), password: z.string().min(1) }), req.body);
    res.json(await login(body.login, body.password));
  }));
  router.get('/auth/me', requireAuth, (req, res) => res.json(req.user));
  router.post('/auth/change-password', requireAuth, asyncHandler(async (req, res) => {
    const body = validate(z.object({ current_password: z.string().min(1), new_password: z.string().min(8, 'Use at least 8 characters') }), req.body);
    const user = await one({ query }, 'select * from app_user where id = $1', [req.user.id]);
    if (!(await bcrypt.compare(body.current_password, user.password_hash))) {
      throw new HttpError(400, 'validation', 'Current password is incorrect', [{ path: 'current_password', message: 'Incorrect' }]);
    }
    await query('update app_user set password_hash = $2, updated_at = now() where id = $1', [user.id, await hashPassword(body.new_password)]);
    res.status(204).end();
  }));
}
