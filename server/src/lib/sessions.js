// Server-side sessions. Every sign-in creates a user_session row; the session token (a JWT) names it in `sid`.
// A token is good only while its row exists, is not revoked, has not expired and has been used recently enough.
// That is what makes sign-out real, lets a user see and end their other sign-ins, and gives an idle timeout.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { many, one } from '../db.js';
import { clientIp } from './security.js';

const JWT_ALGORITHM = 'HS256';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// JWT_TTL is written the way jsonwebtoken reads it ('8h', '30m', 3600). Signing once is the exact way to turn it into seconds.
const lifetimes = new Map();
export function sessionLifetimeSeconds(ttl = config.jwtTtl) {
  if (!lifetimes.has(ttl)) {
    const probe = jwt.decode(jwt.sign({}, 'lifetime-probe', { expiresIn: ttl }));
    lifetimes.set(ttl, Math.max(1, probe.exp - probe.iat));
  }
  return lifetimes.get(ttl);
}

/**
 * The token for a session. It carries the user's token_version (moved on when the password changes, the user is
 * deactivated or their roles change) and ends when the session row does.
 */
export function signSessionToken(user, session) {
  if (!session?.id) throw new Error('A session token needs a session: use createSession()');
  return jwt.sign(
    { sub: user.id, tv: user.token_version ?? 0, sid: session.id, typ: 'session', exp: Math.floor(new Date(session.expires_at).getTime() / 1000) },
    config.jwtSecret, { algorithm: JWT_ALGORITHM },
  );
}

/** The payload of a well-formed session token, or null. Only HS256; other algorithms and other kinds of token are refused. */
export function verifySessionToken(token) {
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: [JWT_ALGORITHM] });
    const ok = p && typeof p === 'object' && p.typ === 'session' && Number.isInteger(p.sub) && Number.isInteger(p.tv) && typeof p.sid === 'string' && UUID.test(p.sid);
    return ok ? p : null;
  } catch {
    return null;
  }
}

/** Start a session for a user who has just proved who they are. Returns { token, session }. */
export async function createSession(db, user, req = null, { method = 'password', mfaPending = false } = {}) {
  const agent = req?.headers?.['user-agent'];
  const session = await one(db, `
    insert into user_session (id, user_id, expires_at, ip, user_agent, method, mfa_pending)
    values ($1, $2, now() + make_interval(secs => $3), $4, $5, $6, $7) returning *`,
  [crypto.randomUUID(), user.id, sessionLifetimeSeconds(), clientIp(req), agent ? String(agent).slice(0, 300) : null, method, mfaPending]);
  // Old rows are only history; keep a month of it.
  db.query("delete from user_session where user_id = $1 and expires_at < now() - interval '30 days'", [user.id]).catch(() => {});
  return { token: signSessionToken(user, session), session };
}

/**
 * The one lookup behind every authenticated request: the session and its user, or null when the session is
 * unknown, revoked, expired or idle for too long, or the user is inactive. Uses the primary keys of both tables.
 */
export function loadSession(db, payload) {
  return one(db, `
    select u.id, u.login, u.name, u.email, u.roles, u.staff_id, u.token_version,
           s.id as sid, s.mfa_pending, s.method, s.last_seen_at
    from user_session s join app_user u on u.id = s.user_id
    where s.id = $1 and s.user_id = $2 and u.active and s.revoked_at is null and s.expires_at > now()
      and ($3::int = 0 or s.last_seen_at > now() - make_interval(mins => $3::int))`,
  [payload.sid, payload.sub, config.session.idleMinutes]);
}

/** Note that a session is in use, at most once a minute per session. Never waits and never fails the request. */
export function touchSession(db, row) {
  if (Date.now() - new Date(row.last_seen_at).getTime() < config.session.touchSeconds * 1000) return;
  db.query('update user_session set last_seen_at = now() where id = $1', [row.sid]).catch(() => {});
}

/** End one session of a user. True when there was such a session and it was still open. */
export async function revokeSession(db, userId, sessionId, reason = 'signed_out') {
  if (!UUID.test(String(sessionId))) return false;
  const { rowCount } = await db.query(
    'update user_session set revoked_at = now(), revoked_reason = $3 where id = $1 and user_id = $2 and revoked_at is null', [sessionId, userId, reason]);
  return rowCount > 0;
}

/** End every open session of a user (optionally keeping one). Returns how many were ended. */
export async function revokeUserSessions(db, userId, { except = null, reason = 'signed_out_everywhere' } = {}) {
  const { rowCount } = await db.query(
    `update user_session set revoked_at = now(), revoked_reason = $3
     where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2::uuid)`, [userId, except, reason]);
  return rowCount;
}

/** The user's sessions that still work, newest activity first. */
export function listSessions(db, userId) {
  return many(db, `
    select id, created_at, last_seen_at, expires_at, ip, user_agent, method
    from user_session
    where user_id = $1 and revoked_at is null and expires_at > now()
      and ($2::int = 0 or last_seen_at > now() - make_interval(mins => $2::int))
    order by last_seen_at desc, created_at desc`, [userId, config.session.idleMinutes]);
}

export const markEnrolled = (db, sessionId) => db.query('update user_session set mfa_pending = false where id = $1', [sessionId]);

// ---- the short-lived token between the password and the code ----

/** Proof that the first step (password or single sign-on) succeeded; good for a few minutes and for nothing else. */
export function signChallenge(user, method = 'password') {
  return jwt.sign({ sub: user.id, tv: user.token_version ?? 0, typ: 'mfa', m: method }, config.jwtSecret, { algorithm: JWT_ALGORITHM, expiresIn: config.mfa.challengeSeconds });
}

export function verifyChallenge(token) {
  try {
    const p = jwt.verify(String(token), config.jwtSecret, { algorithms: [JWT_ALGORITHM] });
    return p && typeof p === 'object' && p.typ === 'mfa' && Number.isInteger(p.sub) && Number.isInteger(p.tv) ? p : null;
  } catch {
    return null;
  }
}
