// Server-side sessions (real sign-out, signed-in devices, idle timeout) and two-step sign-in (TOTP).
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startSession } from '../src/auth.js';
import { config } from '../src/config.js';
import { query } from '../src/db.js';
import { isEncrypted } from '../src/lib/datakey.js';
import { sessionLifetimeSeconds } from '../src/lib/sessions.js';
import { base32Decode, base32Encode, codeAt, otpauthUri, stepAt, verifyCode } from '../src/lib/totp.js';
import { closeDb, createUser, getApp, loginAs, resetDb } from './helpers.js';

const rows = async (sql, params) => (await query(sql, params)).rows;
const PASSWORD = 'Quiet-Harbour-Lantern-71';
/** Security events are written without waiting; give them a moment. */
const events = async (kind, wanted = () => true, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    const found = await rows('select * from security_event where kind = $1 order by id', [kind]);
    if (found.some(wanted)) return found.filter(wanted);
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
};

let app;
const as = (token) => {
  const call = (method) => (url, body) => {
    let r = request(app)[method](url).set('Authorization', `Bearer ${token}`).set('User-Agent', 'vitest-browser/1.0');
    if (body !== undefined) r = method === 'get' ? r.query(body) : r.send(body);
    return r;
  };
  return { get: call('get'), post: call('post'), put: call('put'), delete: call('delete') };
};
const signIn = (login, password = PASSWORD) => request(app).post('/api/auth/login').set('User-Agent', 'vitest-browser/1.0').send({ login, password });
const me = (token) => as(token).get('/api/auth/me');

beforeAll(async () => {
  await resetDb();
  app = await getApp();
});
afterAll(closeDb);

describe('sessions', () => {
  it('signing in creates a session row, and the token names it', async () => {
    const user = await createUser({ roles: ['viewer'], password: PASSWORD });
    const res = await signIn(user.login);
    expect(res.status).toBe(200);
    const payload = jwt.decode(res.body.token);
    expect(payload).toMatchObject({ sub: user.id, typ: 'session' });
    const [session] = await rows('select * from user_session where id = $1', [payload.sid]);
    expect(session).toMatchObject({ user_id: user.id, method: 'password', revoked_at: null, user_agent: 'vitest-browser/1.0', mfa_pending: false });
    expect(session.ip).toBeTruthy();
    // the token and the row end together, JWT_TTL after sign-in
    expect(Math.abs(new Date(session.expires_at).getTime() / 1000 - payload.exp)).toBeLessThan(2);
    expect(Math.round((new Date(session.expires_at) - new Date(session.created_at)) / 1000)).toBe(sessionLifetimeSeconds());
    expect(sessionLifetimeSeconds('8h')).toBe(8 * 3600);
    expect(sessionLifetimeSeconds('30m')).toBe(1800);
    expect((await me(res.body.token)).body).toMatchObject({ id: user.id, mfa_enabled: false, mfa_setup_required: false, session: { id: payload.sid, method: 'password' } });
  });

  it('a well-signed token without a session, or for a session that does not exist, is refused', async () => {
    const user = await createUser({ roles: ['admin'] });
    const sign = (claims) => jwt.sign(claims, config.jwtSecret, { algorithm: 'HS256', expiresIn: '10m' });
    const sid = jwt.decode(user.token).sid;
    const tokens = {
      'no session id': sign({ sub: user.id, tv: 0, typ: 'session' }),
      'old format': sign({ sub: user.id, tv: 0 }),
      'unknown session': sign({ sub: user.id, tv: 0, typ: 'session', sid: '00000000-0000-4000-8000-000000000000' }),
      'not a uuid': sign({ sub: user.id, tv: 0, typ: 'session', sid: "x' or '1'='1" }),
      'someone else\'s session': sign({ sub: (await createUser()).id, tv: 0, typ: 'session', sid }),
      'a sign-in challenge': sign({ sub: user.id, tv: 0, typ: 'mfa', sid }),
    };
    for (const [what, token] of Object.entries(tokens)) expect((await me(token)).status, what).toBe(401);
    expect((await me(user.token)).status).toBe(200);
  });

  it('sign-out ends that session on the server at once, and only that one', async () => {
    const user = await createUser({ roles: ['viewer'], password: PASSWORD });
    const laptop = (await signIn(user.login)).body.token;
    const phone = (await signIn(user.login)).body.token;
    expect((await as(laptop).post('/api/auth/logout')).status).toBe(204);
    expect((await me(laptop)).status).toBe(401);
    expect((await as(laptop).get('/api/brokers')).status).toBe(401);
    expect((await me(phone)).status).toBe(200);
    const [row] = await rows('select revoked_at, revoked_reason from user_session where id = $1', [jwt.decode(laptop).sid]);
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoked_reason).toBe('signed_out');
    // signing out twice is a 401, not an error
    expect((await as(laptop).post('/api/auth/logout')).status).toBe(401);
  });

  it('sign out everywhere ends every session of the user, and nobody else\'s', async () => {
    const user = await createUser({ roles: ['viewer'], password: PASSWORD });
    const other = await createUser({ roles: ['viewer'] });
    const a = (await signIn(user.login)).body.token;
    const b = (await signIn(user.login)).body.token;
    expect((await as(a).post('/api/auth/logout-all')).status).toBe(204);
    for (const token of [a, b, user.token]) expect((await me(token)).status).toBe(401);
    expect((await me(other.token)).status).toBe(200);
    expect((await signIn(user.login)).status, 'the user can sign in again').toBe(200);
  });

  it('lists the user\'s own open sessions and lets them end one', async () => {
    const user = await createUser({ roles: ['viewer'], password: PASSWORD });
    const here = (await signIn(user.login)).body.token;
    const there = (await signIn(user.login)).body.token;
    const stranger = await createUser({ roles: ['admin'] });
    const list = (await as(here).get('/api/auth/sessions')).body.rows;
    // createUser opened one as well
    expect(list).toHaveLength(3);
    expect(list.filter((s) => s.current).map((s) => s.id)).toEqual([jwt.decode(here).sid]);
    expect(Object.keys(list[0]).sort()).toEqual(['created_at', 'current', 'expires_at', 'id', 'ip', 'last_seen_at', 'method', 'user_agent']);
    expect(list.find((s) => s.current).user_agent).toBe('vitest-browser/1.0');

    const thereId = jwt.decode(there).sid;
    // somebody else's session, an unknown one and nonsense all answer 404 and change nothing
    expect((await as(stranger.token).delete(`/api/auth/sessions/${thereId}`)).status).toBe(404);
    expect((await as(here).delete('/api/auth/sessions/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await as(here).delete('/api/auth/sessions/987654')).status).toBe(404);
    expect((await me(there)).status).toBe(200);

    expect((await as(here).delete(`/api/auth/sessions/${thereId}`)).status).toBe(204);
    expect((await me(there)).status).toBe(401);
    expect((await as(here).get('/api/auth/sessions')).body.rows.map((s) => s.id)).not.toContain(thereId);
    expect((await as(here).delete(`/api/auth/sessions/${thereId}`)).status, 'already ended').toBe(404);
  });

  it('ends a session that sat idle for too long, or outlived its absolute lifetime', async () => {
    const user = await createUser({ roles: ['viewer'] });
    const idle = await startSession(user);
    const old = await startSession(user);
    const fresh = await startSession(user);
    await query("update user_session set last_seen_at = now() - make_interval(mins => $2) where id = $1", [jwt.decode(idle).sid, config.session.idleMinutes + 1]);
    await query("update user_session set expires_at = now() - interval '1 second' where id = $1", [jwt.decode(old).sid]);
    expect((await me(idle)).status).toBe(401);
    expect((await me(old)).status).toBe(401);
    expect((await me(fresh)).status).toBe(200);
    expect((await as(fresh).get('/api/auth/sessions')).body.rows.map((s) => s.id)).not.toContain(jwt.decode(idle).sid);

    // with the idle limit switched off only the absolute lifetime counts
    const before = config.session.idleMinutes;
    config.session.idleMinutes = 0;
    try {
      expect((await me(idle)).status).toBe(200);
      expect((await me(old)).status).toBe(401);
    } finally {
      config.session.idleMinutes = before;
    }
  });

  it('notes that a session is in use, at most once a minute', async () => {
    const user = await createUser({ roles: ['viewer'] });
    const sid = jwt.decode(user.token).sid;
    const seen = async () => (await rows('select last_seen_at from user_session where id = $1', [sid]))[0].last_seen_at.getTime();
    const first = await seen();
    await me(user.token);
    expect(await seen(), 'used again within the minute: not written').toBe(first);
    await query("update user_session set last_seen_at = now() - interval '5 minutes' where id = $1", [sid]);
    const stale = await seen();
    await me(user.token);
    let now = stale;
    for (let i = 0; i < 40 && now === stale; i++) { await new Promise((r) => setTimeout(r, 25)); now = await seen(); }
    expect(now).toBeGreaterThan(stale);
  });

  it('a password change keeps this session and ends the others', async () => {
    const user = await createUser({ roles: ['viewer'], password: PASSWORD });
    const here = (await signIn(user.login)).body.token;
    const there = (await signIn(user.login)).body.token;
    const changed = await as(here).post('/api/auth/change-password', { current_password: PASSWORD, new_password: 'Another-Quiet-Lantern-72' });
    expect(changed.status).toBe(200);
    expect((await me(here)).status, 'the old token of this session is dead too').toBe(401);
    expect((await me(there)).status).toBe(401);
    expect((await me(changed.body.token)).status).toBe(200);
    expect(jwt.decode(changed.body.token).sid).toBe(jwt.decode(here).sid);
    const open = await rows('select id from user_session where user_id = $1 and revoked_at is null', [user.id]);
    expect(open.map((s) => s.id)).toEqual([jwt.decode(here).sid]);
  });

  it('an administrator sees a user\'s sessions and can sign them out everywhere; reset and deactivation do the same', async () => {
    const admin = await loginAs('admin');
    const user = await createUser({ roles: ['operations'], password: PASSWORD });
    const token = (await signIn(user.login)).body.token;
    const seen = (await admin.get(`/api/admin/users/${user.id}/security`)).body;
    expect(seen.sessions).toHaveLength(2);
    expect(seen.mfa).toMatchObject({ enabled: false, required: false });
    expect(JSON.stringify(seen)).not.toMatch(/secret|code_hash/);

    const revoked = await admin.post(`/api/admin/users/${user.id}/revoke-sessions`);
    expect(revoked.body).toEqual({ revoked: 2 });
    expect((await me(token)).status).toBe(401);
    expect((await admin.get(`/api/admin/users/${user.id}/security`)).body.sessions).toEqual([]);
    expect((await rows("select action, user_id from audit_log where entity = 'app_user' and entity_id = $1 and action = 'revoke_sessions'", [user.id]))).toEqual([{ action: 'revoke_sessions', user_id: admin.user.id }]);
    expect((await events('sessions_revoked', (e) => e.detail?.target_user_id === user.id)).length).toBe(1);

    const again = (await signIn(user.login)).body.token;
    expect((await admin.post(`/api/admin/users/${user.id}/reset-password`, { password: 'Reset-By-Admin-Lantern-9' })).status).toBe(204);
    expect((await me(again)).status).toBe(401);
    expect(await rows('select 1 from user_session where user_id = $1 and revoked_at is null', [user.id])).toEqual([]);

    const third = (await signIn(user.login, 'Reset-By-Admin-Lantern-9')).body.token;
    expect((await admin.put(`/api/admin/users/${user.id}`, { active: false })).status).toBe(200);
    expect((await me(third)).status).toBe(401);
    expect(await rows('select 1 from user_session where user_id = $1 and revoked_at is null', [user.id])).toEqual([]);

    // only administrators
    const ops = await loginAs('operations');
    expect((await ops.get(`/api/admin/users/${user.id}/security`)).status).toBe(403);
    expect((await ops.post(`/api/admin/users/${user.id}/revoke-sessions`)).status).toBe(403);
    expect((await admin.post('/api/admin/users/987654/revoke-sessions')).status).toBe(404);
  });
});

describe('time-based codes (RFC 6238)', () => {
  // The SHA-1 test vectors of RFC 6238, appendix B (8 digits there; the last 6 are what a 6-digit code shows).
  const SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  it('matches the published test vectors', () => {
    expect(SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const vectors = { 59: '94287082', 1111111109: '07081804', 1111111111: '14050471', 1234567890: '89005924', 2000000000: '69279037', 20000000000: '65353130' };
    for (const [seconds, code] of Object.entries(vectors)) expect(codeAt(SECRET, stepAt(Number(seconds) * 1000)), seconds).toBe(code.slice(2));
  });

  it('base32 round-trips and tolerates how people type a secret', () => {
    const bytes = Buffer.from([0, 255, 16, 32, 1, 2, 3, 4, 5, 250, 251]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI'); // RFC 4648 vector, unpadded
    expect(base32Decode('mzxw 6ytb-oi==').toString()).toBe('foobar');
    expect(() => base32Decode('not!base32')).toThrow();
  });

  it('accepts the current code and one step either side, and nothing else', () => {
    const now = 1700000000000;
    const step = stepAt(now);
    for (const offset of [-1, 0, 1]) expect(verifyCode(SECRET, codeAt(SECRET, step + offset), { now })).toBe(step + offset);
    for (const offset of [-3, -2, 2, 3]) expect(verifyCode(SECRET, codeAt(SECRET, step + offset), { now }), String(offset)).toBeNull();
    expect(verifyCode(SECRET, ` ${codeAt(SECRET, step).slice(0, 3)} ${codeAt(SECRET, step).slice(3)} `, { now })).toBe(step);
    for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined]) expect(verifyCode(SECRET, bad, { now })).toBeNull();
  });

  it('never accepts a step at or before the last one used', () => {
    const now = 1700000000000;
    const step = stepAt(now);
    expect(verifyCode(SECRET, codeAt(SECRET, step), { now, afterStep: step })).toBeNull();
    expect(verifyCode(SECRET, codeAt(SECRET, step - 1), { now, afterStep: step })).toBeNull();
    expect(verifyCode(SECRET, codeAt(SECRET, step + 1), { now, afterStep: step })).toBe(step + 1);
    expect(verifyCode(SECRET, codeAt(SECRET, step), { now, afterStep: step - 1 })).toBe(step);
  });

  it('builds the address an authenticator app reads', () => {
    expect(otpauthUri({ secret: SECRET, account: 'asha.rao', issuer: 'Sample Capital' }))
      .toBe(`otpauth://totp/Sample%20Capital:asha.rao?secret=${SECRET}&issuer=Sample%20Capital&algorithm=SHA1&digits=6&period=30`);
  });
});

describe('two-step sign-in', () => {
  /** A code the server will take next: one step ahead of the clock is inside the window and after anything used so far. */
  const nextCode = async (userId, secret) => {
    await query('update user_mfa set last_step = null where user_id = $1', [userId]);
    return codeAt(secret, stepAt());
  };
  /** A user with two-step sign-in on. Returns { user, token, secret, codes }. */
  async function enrolled(roles = ['operations']) {
    const user = await createUser({ roles, password: PASSWORD });
    const token = (await signIn(user.login)).body.token;
    const setup = await as(token).post('/api/auth/mfa/setup', { password: PASSWORD });
    expect(setup.status).toBe(200);
    const enabled = await as(token).post('/api/auth/mfa/enable', { code: codeAt(setup.body.secret, stepAt()) });
    expect(enabled.status).toBe(200);
    return { user, token, secret: setup.body.secret, codes: enabled.body.recovery_codes };
  }
  const verify = (challenge, code) => request(app).post('/api/auth/mfa/verify').send({ challenge, code });

  beforeEach(() => query("update parameter set value = '' where key = 'mfa_required_roles'"));

  it('is set up with the password, an address for the app, and a code that proves the app has it', async () => {
    const user = await createUser({ roles: ['operations'], password: PASSWORD });
    const token = (await signIn(user.login)).body.token;
    const other = (await signIn(user.login)).body.token;
    expect((await as(token).get('/api/auth/mfa')).body).toEqual({ enabled: false, enabled_at: null, recovery_codes_left: 0, required: false });

    expect((await as(token).post('/api/auth/mfa/setup', {})).status, 'needs the password').toBe(400);
    expect((await as(token).post('/api/auth/mfa/setup', { password: 'wrong-password-here' })).status).toBe(400);
    const setup = await as(token).post('/api/auth/mfa/setup', { password: PASSWORD });
    expect(setup.status).toBe(200);
    expect(setup.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.body.uri).toBe(`otpauth://totp/WealthCortex:${user.login}?secret=${setup.body.secret}&issuer=WealthCortex&algorithm=SHA1&digits=6&period=30`);

    // nothing changes until a code is confirmed: signing in is still one step
    expect((await signIn(user.login)).body.mfa_required).toBeUndefined();
    const [pending] = await rows('select * from user_mfa where user_id = $1', [user.id]);
    expect(pending.enabled_at).toBeNull();
    expect(isEncrypted(pending.pending_secret)).toBe(true);
    expect(pending.pending_secret).not.toContain(setup.body.secret);

    const wrong = await as(token).post('/api/auth/mfa/enable', { code: '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details[0].path).toBe('code');
    const enabled = await as(token).post('/api/auth/mfa/enable', { code: codeAt(setup.body.secret, stepAt()) });
    expect(enabled.status).toBe(200);
    expect(enabled.body.recovery_codes).toHaveLength(10);
    expect(new Set(enabled.body.recovery_codes).size).toBe(10);
    for (const c of enabled.body.recovery_codes) expect(c).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);

    const [stored] = await rows('select * from user_mfa where user_id = $1', [user.id]);
    expect(isEncrypted(stored.secret)).toBe(true);
    expect(stored.pending_secret).toBeNull();
    const hashes = (await rows('select code_hash from user_recovery_code where user_id = $1', [user.id])).map((r) => r.code_hash);
    expect(hashes).toHaveLength(10);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(hashes)).not.toContain(enabled.body.recovery_codes[0].replaceAll('-', ''));

    expect((await as(token).get('/api/auth/mfa')).body).toMatchObject({ enabled: true, recovery_codes_left: 10 });
    expect((await me(token)).body.mfa_enabled).toBe(true);
    expect((await me(other)).status, 'sessions from before the second step existed are ended').toBe(401);
    expect((await as(token).post('/api/auth/mfa/setup', { password: PASSWORD })).status, 'already on').toBe(409);
    expect((await rows("select action from audit_log where entity = 'app_user' and entity_id = $1", [user.id])).map((r) => r.action)).toContain('mfa_enable');
    expect((await events('mfa_enabled', (e) => e.user_id === user.id)).length).toBe(1);
  });

  it('makes sign-in two steps: password, then a code, then a session', async () => {
    const { user, secret } = await enrolled();
    const first = await signIn(user.login);
    expect(first.status).toBe(200);
    expect(first.body.mfa_required).toBe(true);
    expect(first.body.token).toBeUndefined();
    expect(first.body.user).toBeUndefined();
    // the challenge is not a session
    expect((await me(first.body.challenge)).status).toBe(401);
    expect((await as(first.body.challenge).get('/api/brokers')).status).toBe(401);
    expect(jwt.decode(first.body.challenge).exp - jwt.decode(first.body.challenge).iat).toBe(300);

    const done = await verify(first.body.challenge, await nextCode(user.id, secret));
    expect(done.status).toBe(200);
    expect(done.body.user).toMatchObject({ id: user.id, mfa_enabled: true, mfa_setup_required: false });
    expect((await me(done.body.token)).status).toBe(200);
    expect((await as(done.body.token).get('/api/brokers')).status).toBe(200);
    // a wrong password never gets as far as the second step
    expect((await signIn(user.login, 'not-the-password')).status).toBe(401);
  });

  it('takes each code once, refuses wrong and stale challenges, and never a session token as a challenge', async () => {
    const { user, token, secret } = await enrolled();
    const { challenge } = (await signIn(user.login)).body;
    const code = await nextCode(user.id, secret);
    expect((await verify(challenge, code)).status).toBe(200);
    const replay = await verify((await signIn(user.login)).body.challenge, code);
    expect(replay.status, 'the same code again').toBe(401);
    expect(replay.body.error.code).toBe('invalid_code');

    await query('update app_user set failed_logins = 0, locked_until = null where id = $1', [user.id]);
    expect((await verify(token, await nextCode(user.id, secret))).status, 'a session token is not a challenge').toBe(401);
    expect((await verify('garbage', '123456')).body.error.code).toBe('challenge_expired');
    const expired = jwt.sign({ sub: user.id, tv: 0, typ: 'mfa' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: -5 });
    expect((await verify(expired, await nextCode(user.id, secret))).body.error.code).toBe('challenge_expired');
    const forged = jwt.sign({ sub: user.id, tv: 0, typ: 'mfa' }, 'another-secret', { algorithm: 'HS256', expiresIn: 300 });
    expect((await verify(forged, await nextCode(user.id, secret))).status).toBe(401);
    // a challenge from before a password change is no good afterwards
    const stale = (await signIn(user.login)).body.challenge;
    await query('update app_user set token_version = token_version + 1 where id = $1', [user.id]);
    expect((await verify(stale, await nextCode(user.id, secret))).status).toBe(401);
  });

  it('locks the user after too many wrong codes, like wrong passwords, and records it', async () => {
    const { user, secret } = await enrolled();
    const { challenge } = (await signIn(user.login)).body;
    for (let i = 0; i < config.login.maxFailed; i++) expect((await verify(challenge, '000000')).status).toBe(401);
    const [row] = await rows('select failed_logins, locked_until from app_user where id = $1', [user.id]);
    expect(row.failed_logins).toBe(config.login.maxFailed);
    expect(new Date(row.locked_until).getTime()).toBeGreaterThan(Date.now());
    // locked: the right code and the right password are both refused, with the same answers as before
    expect((await verify(challenge, await nextCode(user.id, secret))).status).toBe(401);
    expect((await signIn(user.login)).status).toBe(401);
    expect((await events('mfa_failed', (e) => e.user_id === user.id && e.detail?.reason === 'wrong_code')).length).toBeGreaterThanOrEqual(1);
    expect((await events('login_locked', (e) => e.user_id === user.id)).length).toBe(1);
    // an administrator unlocks; the right code then signs in and clears the count
    const admin = await loginAs('admin');
    expect((await admin.post(`/api/admin/users/${user.id}/unlock`)).status).toBe(204);
    const again = (await signIn(user.login)).body.challenge;
    expect((await verify(again, '111111')).status).toBe(401);
    expect((await verify(again, await nextCode(user.id, secret))).status).toBe(200);
    expect((await rows('select failed_logins from app_user where id = $1', [user.id]))[0].failed_logins).toBe(0);
  });

  it('rate limits the second step per user', async () => {
    const express = (await import('express')).default;
    const { registerAuthRoutes } = await import('../src/auth.js');
    const { errorMiddleware } = await import('../src/http.js');
    const small = express();
    small.use(express.json());
    const router = express.Router();
    registerAuthRoutes(router); // fresh counters
    small.use('/api', router);
    small.use(errorMiddleware);

    const { user } = await enrolled();
    const before = { ...config.login };
    Object.assign(config.login, { perLoginMax: 3, maxFailed: 1000 });
    try {
      const { challenge } = (await request(small).post('/api/auth/login').send({ login: user.login, password: PASSWORD })).body;
      const statuses = [];
      for (let i = 0; i < 5; i++) statuses.push((await request(small).post('/api/auth/mfa/verify').send({ challenge, code: '000000' })).status);
      expect(statuses).toEqual([401, 401, 401, 429, 429]);
      const limited = await request(small).post('/api/auth/mfa/verify').send({ challenge, code: '000000' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await events('rate_limited', (e) => e.detail?.kind === 'mfa_code')).length).toBeGreaterThan(0);
    } finally {
      Object.assign(config.login, before);
    }
  });

  it('a recovery code signs in once, in any spelling, and is noted', async () => {
    const { user, codes } = await enrolled();
    const typed = ` ${codes[0].toLowerCase().replaceAll('-', ' ')} `;
    const ok = await verify((await signIn(user.login)).body.challenge, typed);
    expect(ok.status).toBe(200);
    expect((await as(ok.body.token).get('/api/auth/mfa')).body.recovery_codes_left).toBe(9);
    expect((await verify((await signIn(user.login)).body.challenge, codes[0])).status, 'used').toBe(401);
    expect((await verify((await signIn(user.login)).body.challenge, 'AAAA-BBBB-CCCC-DDDD')).status).toBe(401);
    expect((await events('mfa_recovery_used', (e) => e.user_id === user.id)).length).toBe(1);
  });

  it('new recovery codes and turning it off both need the password and a code', async () => {
    const { user, token, secret, codes } = await enrolled();
    const session = as(token);
    expect((await session.post('/api/auth/mfa/recovery-codes', { password: PASSWORD, code: '000000' })).status).toBe(400);
    expect((await session.post('/api/auth/mfa/recovery-codes', { password: 'wrong', code: await nextCode(user.id, secret) })).status).toBe(400);
    expect((await session.post('/api/auth/mfa/recovery-codes', { code: await nextCode(user.id, secret) })).status).toBe(400);
    const fresh = await session.post('/api/auth/mfa/recovery-codes', { password: PASSWORD, code: await nextCode(user.id, secret) });
    expect(fresh.status).toBe(200);
    expect(fresh.body.recovery_codes).toHaveLength(10);
    expect(fresh.body.recovery_codes).not.toContain(codes[0]);
    // the old ones are gone
    expect((await verify((await signIn(user.login)).body.challenge, codes[1])).status).toBe(401);
    await query('update app_user set failed_logins = 0 where id = $1', [user.id]);

    expect((await session.post('/api/auth/mfa/disable', { password: PASSWORD, code: '000000' })).status).toBe(400);
    expect((await session.post('/api/auth/mfa/disable', { password: 'wrong', code: await nextCode(user.id, secret) })).status).toBe(400);
    expect((await session.get('/api/auth/mfa')).body.enabled).toBe(true);
    expect((await session.post('/api/auth/mfa/disable', { password: PASSWORD, code: await nextCode(user.id, secret) })).status).toBe(204);
    expect((await session.get('/api/auth/mfa')).body).toMatchObject({ enabled: false, recovery_codes_left: 0 });
    expect(await rows('select 1 from user_mfa where user_id = $1', [user.id])).toEqual([]);
    expect(await rows('select 1 from user_recovery_code where user_id = $1', [user.id])).toEqual([]);
    expect((await signIn(user.login)).body.token, 'back to one step').toBeTruthy();
    expect((await rows("select action from audit_log where entity = 'app_user' and entity_id = $1 order by id", [user.id])).map((r) => r.action))
      .toEqual(['mfa_enable', 'mfa_recovery_codes', 'mfa_disable']);
    // turning it off with a recovery code works as well
    const second = await enrolled();
    expect((await as(second.token).post('/api/auth/mfa/disable', { password: PASSWORD, code: second.codes[3] })).status).toBe(204);
  });

  it('an administrator can reset a user\'s two-step sign-in, but not their own; it is audited and recorded', async () => {
    const admin = await loginAs('admin');
    const { user, token } = await enrolled();
    expect((await admin.get(`/api/admin/users/${user.id}/security`)).body.mfa).toMatchObject({ enabled: true, recovery_codes_left: 10 });
    const ops = await loginAs('operations');
    expect((await ops.post(`/api/admin/users/${user.id}/mfa/reset`)).status).toBe(403);
    expect((await admin.post(`/api/admin/users/${admin.user.id}/mfa/reset`)).status).toBe(422);
    expect((await admin.post('/api/admin/users/987654/mfa/reset')).status).toBe(404);

    expect((await admin.post(`/api/admin/users/${user.id}/mfa/reset`)).status).toBe(204);
    expect((await me(token)).status, 'their sessions end').toBe(401);
    expect((await admin.get(`/api/admin/users/${user.id}/security`)).body.mfa.enabled).toBe(false);
    expect(await rows('select 1 from user_recovery_code where user_id = $1', [user.id])).toEqual([]);
    expect((await signIn(user.login)).body.token, 'the password alone signs in again').toBeTruthy();
    const [entry] = await rows("select * from audit_log where entity = 'app_user' and entity_id = $1 and action = 'reset_mfa'", [user.id]);
    expect(entry).toMatchObject({ user_id: admin.user.id, before: { mfa_enabled: true }, after: { mfa_enabled: false } });
    expect((await events('mfa_reset', (e) => e.user_id === admin.user.id && e.detail?.target_user_id === user.id)).length).toBe(1);
  });

  describe('when the firm requires it for a role', () => {
    const require = (roles) => query("update parameter set value = $1 where key = 'mfa_required_roles'", [roles]);

    it('is off by default, so seeded and new users sign in with a password alone', async () => {
      expect((await rows("select value, data_type, category from parameter where key = 'mfa_required_roles'"))[0]).toEqual({ value: '', data_type: 'text', category: 'Security' });
      const user = await createUser({ roles: ['admin'], password: PASSWORD });
      const res = await signIn(user.login);
      expect(res.body.mfa_setup_required).toBeUndefined();
      expect((await as(res.body.token).get('/api/brokers')).status).toBe(200);
    });

    it('a user in that role is held at the set-up step until they have enrolled', async () => {
      await require('admin, checker');
      const user = await createUser({ roles: ['checker'], password: PASSWORD });
      const bystander = await createUser({ roles: ['viewer'], password: PASSWORD });
      expect((await signIn(bystander.login)).body.mfa_setup_required, 'other roles are not affected').toBeUndefined();

      const res = await signIn(user.login);
      expect(res.status).toBe(200);
      expect(res.body.mfa_setup_required).toBe(true);
      expect(res.body.user.mfa_setup_required).toBe(true);
      const session = as(res.body.token);
      // nothing but their own sign-in settings
      for (const path of ['/api/brokers', '/api/meta/resources', '/api/meta/context', '/api/accounts', '/api/admin/users', '/api/auth/sessions']) {
        const refused = await session.get(path);
        expect(refused.status, path).toBe(403);
        expect(refused.body.error.code).toBe('mfa_setup_required');
      }
      expect((await session.post('/api/brokers', { code: 'X1', name: 'x' })).status).toBe(403);
      expect((await session.get('/api/auth/me')).body).toMatchObject({ id: user.id, mfa_setup_required: true });
      expect((await session.get('/api/auth/mfa')).body).toMatchObject({ enabled: false, required: true });

      // they typed their password a moment ago, so set-up does not ask again
      const setup = await session.post('/api/auth/mfa/setup', {});
      expect(setup.status).toBe(200);
      expect((await session.post('/api/auth/mfa/enable', { code: '000000' })).status).toBe(400);
      expect((await session.get('/api/brokers')).status).toBe(403);
      expect((await session.post('/api/auth/mfa/enable', { code: codeAt(setup.body.secret, stepAt()) })).status).toBe(200);
      // the same session now reaches everything its role allows
      expect((await session.get('/api/brokers')).status).toBe(200);
      expect((await session.get('/api/auth/me')).body).toMatchObject({ mfa_enabled: true, mfa_setup_required: false });
      // and it cannot be turned off while the role requires it
      const off = await session.post('/api/auth/mfa/disable', { password: PASSWORD, code: await nextCode(user.id, setup.body.secret) });
      expect(off.status).toBe(422);
      expect((await session.get('/api/auth/mfa')).body.enabled).toBe(true);
      // next time: password, then code
      expect((await signIn(user.login)).body.mfa_required).toBe(true);
    });

    it('after an administrator resets it, the user must enrol again', async () => {
      await require('operations');
      const admin = await loginAs('admin');
      const { user } = await enrolled(['operations']);
      expect((await admin.post(`/api/admin/users/${user.id}/mfa/reset`)).status).toBe(204);
      const res = await signIn(user.login);
      expect(res.body.mfa_setup_required).toBe(true);
      expect((await as(res.body.token).get('/api/brokers')).status).toBe(403);
    });

    it('only an administrator can change the requirement, and the change is audited', async () => {
      const admin = await loginAs('admin');
      const ops = await loginAs('operations');
      const [param] = await rows("select id from parameter where key = 'mfa_required_roles'");
      expect((await ops.put(`/api/parameters/${param.id}`, { value: '' })).status).toBe(403);
      expect((await admin.put(`/api/parameters/${param.id}`, { value: 'admin' })).status).toBe(200);
      expect((await rows("select action from audit_log where entity = 'parameter' and entity_id = $1", [param.id])).map((r) => r.action)).toContain('update');
    });
  });
});
