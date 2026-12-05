// Security behaviour of the foundation: configuration, sessions, sign-in, HTTP hardening, error mapping,
// per-client isolation and masking in the CRUD engine, maker-checker, audit trail.
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSession } from '../src/auth.js';
import { DEV_JWT_SECRET, checkConfig, config, jwtSecretProblem, loadConfig } from '../src/config.js';
import { insert, query } from '../src/db.js';
import { fromPgError } from '../src/http.js';
import { audit } from '../src/lib/audit.js';
import { passwordProblem } from '../src/lib/password.js';
import { safeCell, safeFileName, safeRows, sniffType } from '../src/lib/safeCell.js';
import { createLimiter } from '../src/lib/security.js';
import { mask, redact, revealRow } from '../src/lib/sensitive.js';
import { closeDb, createUser, getApp, loginAs, makeAccount, makeBank, makeFamilyGroup, makeOwner, resetDb } from './helpers.js';

const db = { query };
const STRONG = 'Quiet-Harbour-Lantern-71';
const rows = async (sql, params) => (await query(sql, params)).rows;
/** Security events are written without waiting; give them a moment. */
const events = async (kind, wanted = () => true, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    const found = await rows('select * from security_event where kind = $1 order by id', [kind]);
    if (found.some(wanted)) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
};
const scopeTo = (user, scope_kind, scope_id) => insert(db, 'user_scope', { user_id: user.id, scope_kind, scope_id });

/** The sign-in routes on their own, with fresh rate-limit counters. */
async function authOnlyApp() {
  const express = (await import('express')).default;
  const { registerAuthRoutes } = await import('../src/auth.js');
  const { errorMiddleware } = await import('../src/http.js');
  const small = express();
  small.use(express.json());
  const router = express.Router();
  registerAuthRoutes(router);
  small.use('/api', router);
  small.use(errorMiddleware);
  return small;
}

let app;
beforeAll(async () => {
  await resetDb();
  app = await getApp();
});
afterAll(closeDb);

describe('configuration', () => {
  it('refuses to run in production without a strong JWT secret, and never with the development default', () => {
    const prod = (JWT_SECRET) => loadConfig({ NODE_ENV: 'production', JWT_SECRET }, { test: false, production: true });
    for (const bad of [undefined, '', DEV_JWT_SECRET, 'change-me', 'short-secret', 'a'.repeat(64)]) {
      expect(() => prod(bad).jwtSecret, String(bad)).toThrow(/Refusing to run in production/);
      expect(() => checkConfig(prod(bad))).toThrow(/Refusing to run in production/);
    }
    const good = 'k9Jd82hQpXz7LmN4vBt6YwRc3FgHs5Ae1UoIiP0qZx';
    expect(prod(good).jwtSecret).toBe(good);
    expect(jwtSecretProblem(good)).toBeNull();
    expect(jwtSecretProblem(DEV_JWT_SECRET)).toMatch(/development default/);
  });

  it('keeps the secret out of a serialised config and uses a real bcrypt cost outside tests', () => {
    const cfg = loadConfig({ JWT_SECRET: 'k9Jd82hQpXz7LmN4vBt6YwRc3FgHs5Ae1UoIiP0qZx' }, { test: false, production: false });
    expect(JSON.stringify(cfg)).not.toContain('k9Jd82hQ');
    expect(cfg.bcryptRounds).toBeGreaterThanOrEqual(10);
    expect(loadConfig({ BCRYPT_ROUNDS: '4' }, { test: false, production: false }).bcryptRounds).toBe(12);
    expect(loadConfig({}, { test: false, production: false }).usingDevSecret).toBe(true);
    expect(checkConfig(loadConfig({}, { test: false, production: false }))[0]).toMatch(/development secret/);
  });

  it('is closed by default: no CORS origins, no trusted proxy, small bodies', () => {
    const cfg = loadConfig({}, { test: false, production: false });
    expect(cfg.corsOrigins).toEqual([]);
    expect(cfg.trustProxy).toBe(false);
    expect(cfg.jsonLimit).toBe('256kb');
    expect(loadConfig({ TRUST_PROXY: 'true' }, { test: false, production: false }).trustProxy).toBe(1);
    expect(loadConfig({ CORS_ORIGINS: 'https://a.example, https://b.example' }, { test: false, production: false }).corsOrigins).toEqual(['https://a.example', 'https://b.example']);
  });
});

describe('sessions', () => {
  it('accepts the token from the Authorization header only, never from the URL', async () => {
    const user = await createUser({ roles: ['viewer'] });
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${user.token}`)).status).toBe(200);
    expect((await request(app).get(`/api/auth/me?token=${user.token}`)).status).toBe(401);
    expect((await request(app).get(`/api/brokers?token=${user.token}`)).status).toBe(401);
  });

  it('accepts HS256 only: unsigned tokens and other algorithms are refused', async () => {
    const user = await createUser({ roles: ['admin'] });
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: user.id, tv: 0, exp: Math.floor(Date.now() / 1000) + 600 })}.`;
    const hs512 = jwt.sign({ sub: user.id, tv: 0 }, config.jwtSecret, { algorithm: 'HS512', expiresIn: '10m' });
    const wrongKey = jwt.sign({ sub: user.id, tv: 0 }, 'some-other-secret', { algorithm: 'HS256', expiresIn: '10m' });
    const expired = jwt.sign({ sub: user.id, tv: 0 }, config.jwtSecret, { algorithm: 'HS256', expiresIn: -10 });
    const noVersion = jwt.sign({ sub: user.id }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '10m' });
    for (const token of [unsigned, hs512, wrongKey, expired, noVersion, 'garbage']) {
      expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`)).status, token.slice(0, 20)).toBe(401);
    }
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${user.token}`)).status).toBe(200);
    expect(jwt.decode(user.token, { complete: true }).header.alg).toBe('HS256');
  });

  it('ends every session when the password changes, and hands back a fresh token', async () => {
    const user = await createUser({ roles: ['operations'], password: 'the-first-password' });
    const call = (token) => request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const second = await startSession(user);
    expect((await call(second)).status).toBe(200);
    const changed = await request(app).post('/api/auth/change-password').set('Authorization', `Bearer ${user.token}`)
      .send({ current_password: 'the-first-password', new_password: STRONG });
    expect(changed.status).toBe(200);
    expect((await call(user.token)).status).toBe(401);
    expect((await call(second)).status).toBe(401);
    expect((await call(changed.body.token)).status).toBe(200);
    expect((await rows("select action from audit_log where entity = 'app_user' and entity_id = $1", [user.id])).map((r) => r.action)).toContain('change_password');
  });

  it('ends every session on an administrator reset, on deactivation, on a role change and on sign-out', async () => {
    const admin = await loginAs('admin');
    const call = (token) => request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const a = await createUser({ roles: ['operations'] });
    expect((await admin.post(`/api/admin/users/${a.id}/reset-password`, { password: STRONG })).status).toBe(204);
    expect((await call(a.token)).status).toBe(401);

    const b = await createUser({ roles: ['operations'] });
    expect((await admin.put(`/api/admin/users/${b.id}`, { active: false })).status).toBe(200);
    expect((await call(b.token)).status).toBe(401);
    await admin.put(`/api/admin/users/${b.id}`, { active: true });
    expect((await call(b.token)).status, 'an old token does not come back to life on reactivation').toBe(401);

    const c = await createUser({ roles: ['operations'] });
    expect((await admin.put(`/api/admin/users/${c.id}`, { roles: ['viewer'] })).status).toBe(200);
    expect((await call(c.token)).status).toBe(401);

    const d = await createUser({ roles: ['viewer'] });
    expect((await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${d.token}`)).status).toBe(204);
    expect((await call(d.token)).status).toBe(401);
  });
});

describe('signing in', () => {
  const attempt = (login, password) => request(app).post('/api/auth/login').send({ login, password });

  it('answers the same for an unknown login, a wrong password, an inactive user and a locked user', async () => {
    const user = await createUser({ login: 'enum.one', roles: ['viewer'] });
    const inactive = await createUser({ login: 'enum.gone', roles: ['viewer'] });
    await query('update app_user set active = false where id = $1', [inactive.id]);
    const locked = await createUser({ login: 'enum.locked', roles: ['viewer'] });
    await query("update app_user set locked_until = now() + interval '10 minutes', failed_logins = 5 where id = $1", [locked.id]);
    const answers = [
      await attempt('nobody.here', 'whatever-it-is'), await attempt('enum.one', 'wrong-password'),
      await attempt('enum.gone', inactive.password), await attempt('enum.locked', locked.password),
    ];
    expect(new Set(answers.map((r) => r.status))).toEqual(new Set([401]));
    expect(new Set(answers.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(answers[0].body.error.code).toBe('invalid_login');
    expect((await attempt('  ENUM.One ', user.password)).status, 'case and spaces do not make a different login').toBe(200);
    const failed = await events('login_failed', (e) => e.detail?.reason === 'locked');
    expect(failed.map((e) => e.detail.reason)).toEqual(expect.arrayContaining(['unknown_login', 'wrong_password', 'inactive', 'locked']));
    expect(JSON.stringify(failed)).not.toContain('wrong-password');
  });

  it('counts failures atomically and locks whatever the case or spacing of the login', async () => {
    const user = await createUser({ login: 'lock.me', roles: ['viewer'] });
    await Promise.all(['lock.me', 'LOCK.ME', ' lock.me ', 'Lock.Me', 'lock.me', 'lock.me', 'LOCK.me'].map((l) => attempt(l, 'nope-nope')));
    const [row] = await rows('select failed_logins, locked_until from app_user where id = $1', [user.id]);
    expect(row.failed_logins).toBeGreaterThanOrEqual(config.login.maxFailed);
    expect(row.failed_logins).toBeLessThanOrEqual(7);
    expect(row.locked_until).not.toBeNull();
    expect((await attempt('lock.me', user.password)).status).toBe(401);
    expect((await events('login_locked', (e) => e.user_id === user.id)).some((e) => e.user_id === user.id)).toBe(true);
  });

  it('limits attempts per login and per address', async () => {
    const before = { ...config.login };
    try {
      config.login.perLoginMax = 3;
      const fresh = await authOnlyApp(); // its own counters
      const go = (login) => request(fresh).post('/api/auth/login').send({ login, password: 'x-x-x-x-x' });
      for (let i = 0; i < 3; i++) expect((await go('ghost.user')).status).toBe(401);
      const limited = await go('GHOST.user ');
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await go('someone.else')).status, 'other logins are not held back').toBe(401);
      config.login.perIpMax = 5; // five attempts from this address have been made already
      expect((await go('third.person')).status).toBe(429);
      expect((await events('rate_limited')).length).toBeGreaterThan(0);
    } finally {
      Object.assign(config.login, before);
    }
  });

  it('limits password changes and records wrong current passwords', async () => {
    const before = { ...config.login };
    try {
      config.login.perLoginMax = 2;
      const fresh = await authOnlyApp();
      const user = await createUser({ roles: ['viewer'] });
      const change = () => request(fresh).post('/api/auth/change-password').set('Authorization', `Bearer ${user.token}`).send({ current_password: 'not-it', new_password: STRONG });
      expect((await change()).status).toBe(400);
      expect((await change()).status).toBe(400);
      expect((await change()).status).toBe(429);
      expect((await events('password_change_failed', (e) => e.user_id === user.id)).some((e) => e.user_id === user.id)).toBe(true);
    } finally {
      Object.assign(config.login, before);
    }
  });

  it('the limiter forgets old windows and stays bounded', () => {
    const limiter = createLimiter({ windowMs: 1000, max: 2, maxKeys: 3 });
    expect(limiter.hit('a', 0).allowed).toBe(true);
    expect(limiter.hit('a', 1).allowed).toBe(true);
    expect(limiter.hit('a', 2)).toMatchObject({ allowed: false, retryAfter: 1 });
    expect(limiter.hit('a', 1001).allowed).toBe(true);
    for (const k of ['b', 'c', 'd', 'e', 'f']) limiter.hit(k, 1002);
    expect(limiter.size).toBeLessThanOrEqual(4);
  });
});

describe('password policy', () => {
  it('is the same on create, reset and change: length, not the login, not a common one, longer for administrators', async () => {
    expect(passwordProblem('short', { roles: ['viewer'] })).toMatch(/at least 10/);
    expect(passwordProblem('twelve-chars', { roles: ['admin'] })).toMatch(/at least 14/);
    expect(passwordProblem('meera.ops-2024', { login: 'meera.ops', roles: ['viewer'] })).toMatch(/login name/);
    expect(passwordProblem('Password123', { roles: ['viewer'] })).toMatch(/too common/);
    expect(passwordProblem('aaaaaaaaaaaa', { roles: ['viewer'] })).toMatch(/different characters/);
    expect(passwordProblem('x'.repeat(73), { roles: ['viewer'] })).toMatch(/at most 72/);
    expect(passwordProblem(STRONG, { login: 'meera.ops', roles: ['admin'] })).toBeNull();

    const admin = await loginAs('admin');
    const create = (password, extra = {}) => admin.post('/api/admin/users', { login: 'policy.user', name: 'Policy User', roles: ['viewer'], password, ...extra });
    expect((await create('short')).body.error.details).toEqual([{ path: 'password', message: 'Use at least 10 characters' }]);
    expect((await create('policy.user')).body.error.details[0].path).toBe('password');
    expect((await create('twelve-chars', { roles: ['admin'] })).status).toBe(400);
    const made = await create('twelve-chars');
    expect(made.status).toBe(201);
    expect((await admin.post(`/api/admin/users/${made.body.id}/reset-password`, { password: 'short' })).status).toBe(400);
    expect((await admin.post(`/api/admin/users/${made.body.id}/reset-password`, { password: 'policy.user' })).status).toBe(400);
    const me = await createUser({ roles: ['viewer'], password: 'the-first-password' });
    const change = (new_password) => request(app).post('/api/auth/change-password').set('Authorization', `Bearer ${me.token}`).send({ current_password: 'the-first-password', new_password });
    expect((await change('short')).body.error.details).toEqual([{ path: 'new_password', message: 'Use at least 10 characters' }]);
    expect((await change(me.login)).status).toBe(400);
    expect((await change('the-first-password')).status).toBe(400);
  });
});

describe('user administration', () => {
  it('only administrators manage users, roles and access rules; role names come from the fixed list', async () => {
    const admin = await loginAs('admin');
    const target = await createUser({ roles: ['viewer'] });
    for (const role of ['operations', 'checker', 'compliance', 'viewer']) {
      const u = await loginAs(role);
      expect((await u.post('/api/admin/users', { login: 'sneaky', name: 'S', roles: ['admin'], password: STRONG })).status, role).toBe(403);
      expect((await u.put(`/api/admin/users/${u.user.id}`, { roles: ['admin'] })).status, role).toBe(403);
      expect((await u.put(`/api/admin/users/${u.user.id}/scopes`, { scopes: [] })).status, role).toBe(403);
      expect((await u.post(`/api/admin/users/${target.id}/reset-password`, { password: STRONG })).status, role).toBe(403);
      expect((await u.post('/api/user-scopes', { user_id: u.user.id, scope_kind: 'firm' })).status, role).toBe(403);
      expect((await u.get('/api/user-scopes')).status, role).toBe(403);
      expect((await u.put('/api/parameters/1', { value: 'true' })).status, role).toBe(403);
    }
    expect((await admin.put(`/api/admin/users/${target.id}`, { roles: ['superuser'] })).status).toBe(400);
    expect((await admin.put(`/api/admin/users/${target.id}`, { roles: ['viewer'], password_hash: 'x', token_version: 99, login: 'renamed' })).status).toBe(200);
    const [row] = await rows('select login, password_hash, token_version from app_user where id = $1', [target.id]);
    expect(row.login).toBe(target.login);
    expect(row.password_hash).toBe(target.password_hash);
    expect(row.token_version).toBe(0);
    expect((await admin.post(`/api/admin/users/${admin.user.id}/reset-password`, { password: STRONG })).status, 'own password only with the current one').toBe(422);
    expect((await admin.post('/api/user-scopes', { user_id: target.id, scope_kind: 'account' })).status, 'a rule needs a target').toBe(400);
  });

  it('never returns password hashes and audits changes without them', async () => {
    const admin = await loginAs('admin');
    const made = await admin.post('/api/admin/users', { login: 'hash.check', name: 'Hash Check', roles: ['viewer'], password: STRONG });
    const seen = [made, await admin.get('/api/admin/users'), await admin.get(`/api/admin/users/${made.body.id}`), await admin.get('/api/admin/users/lookup'),
      await admin.put(`/api/admin/users/${made.body.id}`, { name: 'Hash Checked' }), await admin.get('/api/admin/audit-log', { entity: 'app_user' })];
    for (const res of seen) expect(JSON.stringify(res.body)).not.toMatch(/password_hash|\$2[aby]\$/);
    await audit(db, admin.user, 'app_user', made.body.id, 'update', (await rows('select * from app_user where id = $1', [made.body.id]))[0], null);
    expect(JSON.stringify(await rows("select before from audit_log where entity = 'app_user'"))).not.toMatch(/password_hash|\$2[aby]\$/);
  });

  it('allow_self_approval can only be changed by an administrator, and the change is audited', async () => {
    const admin = await loginAs('admin');
    const [param] = await rows("select id from parameter where key = 'allow_self_approval'");
    expect((await (await loginAs('checker')).put(`/api/parameters/${param.id}`, { value: 'true' })).status).toBe(403);
    expect((await admin.put(`/api/parameters/${param.id}`, { value: 'true' })).status).toBe(200);
    expect((await admin.put(`/api/parameters/${param.id}`, { value: 'false' })).status).toBe(200);
    const log = await rows("select action, user_id, after from audit_log where entity = 'parameter' and entity_id = $1 order by id", [param.id]);
    expect(log.map((l) => [l.action, l.user_id, l.after.value])).toEqual([['update', admin.user.id, 'true'], ['update', admin.user.id, 'false']]);
  });
});

describe('HTTP hardening', () => {
  it('sends security headers on every response, including errors and sign-in', async () => {
    const user = await createUser({ roles: ['viewer'] });
    const responses = [
      await request(app).get('/api/health'), await request(app).get('/api/brokers'), await request(app).post('/api/auth/login').send({}),
      await request(app).get('/api/brokers').set('Authorization', `Bearer ${user.token}`), await request(app).get('/nothing/here'),
    ];
    for (const res of responses) {
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['content-security-policy']).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/json/);
    }
    expect(responses[4].status).toBe(404);
  });

  it('adds HSTS when asked (production default)', async () => {
    const { securityHeaders } = await import('../src/lib/security.js');
    const headers = {};
    securityHeaders({ corsOrigins: [], hsts: true })({}, { set: (h, v) => (typeof h === 'string' ? (headers[h] = v) : Object.assign(headers, h)) }, () => {});
    expect(headers['Strict-Transport-Security']).toMatch(/max-age=31536000/);
    expect(loadConfig({}, { test: false, production: true }).hsts).toBe(true);
  });

  it('CORS is closed unless the origin is on the list; a wildcard is never honoured', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await request(app).options('/api/brokers').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(preflight.status).toBe(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    const { cors } = await import('../src/lib/security.js');
    const run = (origin, method = 'GET', extra = {}) => {
      const out = { headers: {}, status: null };
      const res2 = { set: (h) => Object.assign(out.headers, h), vary: () => {}, status: (s) => { out.status = s; return { end: () => {}, json: () => {} }; } };
      cors({ corsOrigins: ['https://app.example', '*'] })({ method, headers: { origin, ...extra } }, res2, () => { out.next = true; });
      return out;
    };
    expect(run('https://app.example').headers['Access-Control-Allow-Origin']).toBe('https://app.example');
    expect(run('https://evil.example').headers['Access-Control-Allow-Origin']).toBeUndefined();
    expect(run('*').headers['Access-Control-Allow-Origin']).toBeUndefined();
    expect(run('https://app.example', 'OPTIONS', { 'access-control-request-method': 'PUT' })).toMatchObject({ status: 204 });
    expect(run('https://app.example').headers['Access-Control-Allow-Credentials']).toBeUndefined();
  });

  it('keeps JSON bodies small except on the routes that take many rows', async () => {
    const admin = await loginAs('admin');
    const big = 'x'.repeat(300 * 1024);
    const refused = await admin.post('/api/brokers', { code: 'BIG', name: big });
    expect(refused.status).toBe(413);
    expect(refused.body.error.code).toBe('too_large');
    const allowed = await admin.post('/api/prices/bulk', { rows: [], padding: big });
    expect(allowed.status).not.toBe(413);
    const login = await request(app).post('/api/auth/login').send({ login: 'a', password: big });
    expect(login.status).toBe(413);
    const broken = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"login":');
    expect(broken.status).toBe(400);
    expect(JSON.stringify(broken.body)).not.toMatch(/SyntaxError|at JSON|stack/);
  });

  it('never repeats PostgreSQL details, which can hold values from rows the caller cannot see', async () => {
    const admin = await loginAs('admin');
    await admin.post('/api/brokers', { code: 'SECRET-CODE-77', name: 'Hidden Broker' });
    const dup = await admin.post('/api/brokers', { code: 'SECRET-CODE-77', name: 'Again' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.details).toEqual([{ path: 'code', message: 'Already in use' }]);
    expect(JSON.stringify(dup.body)).not.toMatch(/SECRET-CODE-77|Key \(|constraint/);
    const mapped = fromPgError({ code: '23503', detail: 'Key (owner_id)=(42) is not present in table "owner".', constraint: 'account_owner_id_fkey' });
    expect(mapped.details).toEqual([{ path: 'owner_id', message: 'Refers to, or is used by, another record' }]);
    expect(fromPgError({ code: '23505', detail: 'Key (lower(login))=(root) already exists.' }).details).toBeUndefined();
    const odd = await admin.get('/api/brokers', { id: 'abc', page: 'Infinity', pageSize: '1.5', sort: 'name; drop table broker', dir: 'desc; --' });
    expect(odd.status).toBe(200);
    expect(odd.body).toMatchObject({ page: 1, pageSize: 1 });
  });
});

describe('per-client isolation in the CRUD engine', () => {
  let admin; let mine; let other; let rm; let ops;
  beforeAll(async () => {
    admin = await loginAs('admin');
    const client = async (label) => {
      const group = await makeFamilyGroup({ name: `${label} family` });
      const owner = await makeOwner({ family_group_id: group.id, name: `${label} owner`, tax_id: `${label.toUpperCase()}PAN1234X`, date_of_birth: '1980-02-03' });
      const account = await makeAccount({ owner_id: owner.id, name: `${label} account`, kyc_ref: `KYC-${label}-998877` });
      const bank = await insert(db, 'account_bank', { account_id: account.id, bank_id: (await makeBank()).id, account_no: `${label === 'mine' ? '11' : '22'}00998877` });
      const holder = await insert(db, 'account_holder', { account_id: account.id, name: `${label} holder`, tax_id: 'HOLDR5678Y', date_of_birth: '1975-05-05' });
      const commitment = await insert(db, 'commitment', { account_id: account.id, amount: '1000', date: '2024-04-01' });
      const held = await insert(db, 'held_away_asset', { owner_id: owner.id, description: `${label} house`, value: '5', as_of: '2024-04-01' });
      return { group, owner, account, bank, holder, commitment, held };
    };
    mine = await client('mine');
    other = await client('other');
    rm = await loginAs('relationship_manager');
    ops = await loginAs('operations');
    await scopeTo(rm.user, 'account', mine.account.id);
    await scopeTo(ops.user, 'family_group', mine.group.id);
  });

  const RESOURCES = [
    ['accounts', 'account'], ['owners', 'owner'], ['family-groups', 'group'], ['account-banks', 'bank'], ['account-holders', 'holder'],
    ['commitments', 'commitment'], ['held-away-assets', 'held'],
  ];

  it('lists, lookups and single reads show a limited user only their own clients', async () => {
    for (const [resource, key] of RESOURCES) {
      const list = await rm.get(`/api/${resource}`, { pageSize: 500 });
      expect(list.body.rows.map((r) => r.id), resource).toEqual([mine[key].id]);
      expect(list.body.total, resource).toBe(1);
      expect((await rm.get(`/api/${resource}`, { lookup: 1 })).body.map((r) => r.id), resource).toEqual([mine[key].id]);
      expect((await rm.get(`/api/${resource}/${mine[key].id}`)).status, resource).toBe(200);
      const hidden = await rm.get(`/api/${resource}/${other[key].id}`);
      expect(hidden.status, resource).toBe(404);
      expect(hidden.body, resource).toEqual((await rm.get(`/api/${resource}/99999999`)).body); // same answer as a record that does not exist
      expect((await rm.get(`/api/${resource}`, { id: other[key].id })).body.rows, resource).toEqual([]);
      expect((await admin.get(`/api/${resource}`, { pageSize: 500 })).body.total, resource).toBeGreaterThanOrEqual(2);
    }
    expect((await rm.get('/api/account-banks', { account_id: other.account.id })).body.rows).toEqual([]);
  });

  it('a limited user cannot change, delete, approve or create records of other clients', async () => {
    for (const [resource, key] of RESOURCES) {
      expect((await ops.put(`/api/${resource}/${other[key].id}`, {})).status, resource).toBe(404);
      expect((await ops.delete(`/api/${resource}/${other[key].id}`)).status, resource).toBe(404);
    }
    const checker = await loginAs('checker');
    await scopeTo(checker.user, 'account', mine.account.id);
    await query("update owner set approval_status = 'pending' where id = $1", [other.owner.id]);
    expect((await checker.post(`/api/owners/${other.owner.id}/approve`)).status).toBe(404);
    expect((await checker.get('/api/approvals/pending')).body.rows.map((r) => r.id)).not.toContain(other.owner.id);
    expect((await (await loginAs('checker')).get('/api/approvals/pending')).body.rows.map((r) => r.id)).toContain(other.owner.id);

    const bankId = (await makeBank()).id;
    expect((await ops.post('/api/account-banks', { account_id: other.account.id, bank_id: bankId, account_no: '5550001' })).status).toBe(403);
    expect((await ops.post('/api/account-banks', { account_id: mine.account.id, bank_id: bankId, account_no: '5550002' })).status).toBe(201);
    expect((await ops.put(`/api/account-banks/${mine.bank.id}`, { account_id: other.account.id })).status, 'cannot move a record to another client').toBe(403);
    expect((await ops.post('/api/owners', { family_group_id: other.group.id, code: 'OWN-X1', name: 'Planted' })).status).toBe(403);
    const created = await ops.post('/api/owners', { family_group_id: mine.group.id, code: 'OWN-M2', name: 'New in my family' });
    expect(created.status).toBe(201);
    expect((await ops.get(`/api/owners/${created.body.id}`)).status, 'a record created inside the coverage is visible straight away').toBe(200);
    expect((await ops.post('/api/family-groups', { code: 'FG-NEW', name: 'Somebody new' })).status).toBe(403);
    expect((await rows('select count(*)::int as n from account_bank where account_no = $1', ['5550001']))[0].n).toBe(0);
    expect((await events('permission_denied', (e) => e.user_id === ops.user.id)).some((e) => e.user_id === ops.user.id && e.path === '/api/account-banks')).toBe(true);
  });

  it('account routes of the clients module follow the same rule', async () => {
    expect((await rm.get(`/api/accounts/${mine.account.id}/full`)).status).toBe(200);
    expect((await rm.get(`/api/accounts/${other.account.id}/full`)).status).toBe(404);
    expect((await rm.get(`/api/accounts/${other.account.id}/documents`)).status).toBe(404);
    expect((await ops.post(`/api/accounts/${other.account.id}/suspend`, { effective_date: '2024-06-01' })).status).toBe(404);
    const pdf = Buffer.from('%PDF-1.4 sample');
    const upload = (client, id, bytes = pdf, name = 'kyc.pdf') => request(app).post(`/api/accounts/${id}/documents`).set('Authorization', `Bearer ${client.token}`).attach('file', bytes, { filename: name, contentType: 'application/pdf' });
    expect((await upload(ops, other.account.id)).status).toBe(404);
    const doc = await upload(admin, other.account.id);
    expect(doc.status).toBe(201);
    expect((await rm.get(`/api/account-documents/${doc.body.id}/download`)).status).toBe(404);
    expect((await ops.delete(`/api/account-documents/${doc.body.id}`)).status).toBe(404);
    expect((await admin.get(`/api/account-documents/${doc.body.id}/download`)).status).toBe(200);
    expect((await rm.get('/api/clients/search', { q: 'other' })).body).toEqual([]);
  });

  it('stored documents are checked by content and always come back as downloads of a safe type', async () => {
    const upload = (bytes, name, type) => request(app).post(`/api/accounts/${mine.account.id}/documents`).set('Authorization', `Bearer ${admin.token}`).attach('file', bytes, { filename: name, contentType: type });
    const html = '<html><script>alert(1)</script></html>';
    expect((await upload(Buffer.from(html), 'page.html', 'text/html')).status).toBe(400);
    expect((await upload(Buffer.from(html), 'page.pdf', 'application/pdf')).status, 'the extension and the claimed type are not believed').toBe(400);
    expect((await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), 'pic.svg', 'image/svg+xml')).status).toBe(400);
    expect((await upload(Buffer.from('MZ\u0090\u0000\u0003'), 'tool.exe', 'application/octet-stream')).status).toBe(400);
    const ok = await upload(Buffer.from('%PDF-1.4 real enough'), '../../etc/pass"wd\r\nX-Injected: 1.pdf', 'text/html');
    expect(ok.status).toBe(201);
    expect(ok.body.content_type).toBe('application/pdf');
    expect(ok.body.file_name).not.toMatch(/[\/\\"\r\n]/);
    const download = await request(app).get(`/api/account-documents/${ok.body.id}/download`).set('Authorization', `Bearer ${admin.token}`);
    expect(download.headers['content-disposition']).toMatch(/^attachment; filename="[\w.\- ()]+"$/);
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['x-injected']).toBeUndefined();
    await query("update account_document set content_type = 'text/html' where id = $1", [ok.body.id]);
    const relabelled = await request(app).get(`/api/account-documents/${ok.body.id}/download`).set('Authorization', `Bearer ${admin.token}`);
    expect(relabelled.headers['content-type']).toMatch(/^application\/octet-stream/);
    const csv = await upload(Buffer.from('a,b\n1,2\n'), 'notes.csv', 'text/csv');
    expect(csv.body.content_type).toBe('text/csv');
  });

  it('a user with a firm rule, or with no rules, sees everything', async () => {
    const wide = await loginAs('viewer');
    await scopeTo(wide.user, 'firm', null);
    expect((await wide.get(`/api/accounts/${other.account.id}`)).status).toBe(200);
    expect((await (await loginAs('viewer')).get(`/api/accounts/${other.account.id}`)).status).toBe(200);
    const nothing = await loginAs('viewer');
    await scopeTo(nothing.user, 'strategy', 987654); // a rule that matches nothing grants nothing
    expect((await nothing.get('/api/accounts')).body.total).toBe(0);
    expect((await nothing.get(`/api/accounts/${other.account.id}`)).status).toBe(404);
  });

  it('the audit log, security events and job list are not for users limited to some clients', async () => {
    const compliance = await loginAs('compliance');
    expect((await compliance.get('/api/admin/audit-log')).status).toBe(200);
    expect((await compliance.get('/api/admin/security-events')).status).toBe(200);
    await scopeTo(compliance.user, 'account', mine.account.id);
    const limited = await loginAs('compliance');
    await scopeTo(limited.user, 'account', mine.account.id);
    for (const path of ['/api/admin/audit-log', '/api/admin/audit-log/entities', '/api/admin/security-events', '/api/admin/jobs']) {
      expect((await limited.get(path)).status, path).toBe(403);
    }
    expect((await (await loginAs('viewer')).get('/api/admin/security-events')).status).toBe(403);
  });

  describe('sensitive fields', () => {
    it('are masked in lists and lookups for everyone, and on the record for users who cannot edit', async () => {
      const list = (await admin.get('/api/owners', { id: mine.owner.id })).body.rows[0];
      expect(list.tax_id).toBe(mask('MINEPAN1234X'));
      expect(list.tax_id).toMatch(/234X$/);
      expect(list.tax_id).not.toContain('MINEPAN');
      expect(list.date_of_birth).toBeNull();
      expect((await admin.get('/api/account-banks', { lookup: 1, account_id: mine.account.id })).body[0].label).not.toContain('1100998877');
      expect((await admin.get(`/api/owners/${mine.owner.id}`)).body).toMatchObject({ tax_id: 'MINEPAN1234X', date_of_birth: '1980-02-03' });
      const viewer = await loginAs('viewer');
      expect((await viewer.get(`/api/owners/${mine.owner.id}`)).body).toMatchObject({ tax_id: mask('MINEPAN1234X'), date_of_birth: null });
      expect((await viewer.get(`/api/account-banks/${mine.bank.id}`)).body.account_no).toBe(mask('1100998877'));
      const full = (await viewer.get(`/api/accounts/${mine.account.id}/full`)).body;
      expect([full.kyc_ref, full.banks[0].account_no, full.holders[0].tax_id, full.holders[0].date_of_birth]).toEqual([mask('KYC-mine-998877'), mask('1100998877'), mask('HOLDR5678Y'), null]);
      expect((await admin.get(`/api/accounts/${mine.account.id}/full`)).body.banks[0].account_no).toBe('1100998877');
    });

    it('cannot be read out through search, filters or sorting', async () => {
      const viewer = await loginAs('viewer');
      expect((await viewer.get('/api/owners', { q: 'MINEPAN' })).body.total, 'no partial match on a masked column').toBe(0);
      expect((await viewer.get('/api/owners', { q: 'minepan1234x' })).body.total, 'a full value still finds its record').toBe(1);
      const sorted = await viewer.get('/api/owners', { sort: 'tax_id' });
      expect(sorted.status).toBe(200);
      expect(sorted.body.rows.map((r) => r.id)).toEqual((await viewer.get('/api/owners')).body.rows.map((r) => r.id));
      expect((await viewer.get('/api/brokers', { q: '%' })).body.total, 'wildcards in a search are literal').toBe(0);
    });

    it('a masked value sent back from a form leaves the stored value alone', async () => {
      const masked = (await admin.get('/api/account-banks', { id: mine.bank.id })).body.rows[0].account_no;
      expect((await admin.put(`/api/account-banks/${mine.bank.id}`, { account_no: masked, kind: 'current' })).status).toBe(200);
      expect(revealRow('account_bank', (await rows('select account_no, kind from account_bank where id = $1', [mine.bank.id]))[0])).toEqual({ account_no: '1100998877', kind: 'current' });
      expect((await admin.put(`/api/account-banks/${mine.bank.id}`, { account_no: `${mask('0000')}9999` })).status).toBe(400);
      expect((await admin.post('/api/account-banks', { account_id: mine.account.id, bank_id: mine.bank.bank_id, account_no: masked })).status).toBe(400);
    });

    it('never reach the audit log in full', async () => {
      await admin.put(`/api/owners/${mine.owner.id}`, { tax_id: 'NEWPAN9999Z' });
      const log = await rows("select before, after from audit_log where entity in ('owner', 'account_bank', 'account_holder', 'account')");
      const text = JSON.stringify(log);
      expect(text).not.toMatch(/MINEPAN1234X|NEWPAN9999Z|1100998877|1980-02-03/);
      expect(text).toContain(mask('NEWPAN9999Z'));
      expect(redact({ password_hash: 'x', nested: [{ account_no: '123456789', content: Buffer.from('abc') }], date_of_birth: '1990-01-01' }))
        .toEqual({ nested: [{ account_no: mask('123456789') }], date_of_birth: '[hidden]' });
    });
  });
});

describe('maker-checker in the CRUD engine', () => {
  it('nobody who made or edited a record since its last approval can approve it, whatever roles they hold', async () => {
    const both = await loginAs('operations', 'checker');
    const colleague = await loginAs('operations', 'checker');
    const third = await loginAs('checker');
    const made = await both.post('/api/distributors', { code: 'DST-MC1', name: 'First Distribution' });
    expect(made.body.approval_status).toBe('pending');
    expect((await both.post(`/api/distributors/${made.body.id}/approve`)).status).toBe(403);
    // A colleague edits: the first maker's content is still in the record, so neither may approve.
    expect((await colleague.put(`/api/distributors/${made.body.id}`, { name: 'First Distribution Ltd' })).status).toBe(200);
    expect((await both.post(`/api/distributors/${made.body.id}/approve`)).status).toBe(403);
    expect((await colleague.post(`/api/distributors/${made.body.id}/approve`)).status).toBe(403);
    expect((await both.post(`/api/distributors/${made.body.id}/reject`, { reason: 'mine' })).status).toBe(403);
    expect((await third.post(`/api/distributors/${made.body.id}/approve`)).status).toBe(200);
    expect((await third.post(`/api/distributors/${made.body.id}/approve`)).status, 'only once').toBe(422);
    // After an approval the slate is clean: a new edit by the colleague can be approved by the first maker.
    await colleague.put(`/api/distributors/${made.body.id}`, { name: 'First Distribution Limited' });
    expect((await both.post(`/api/distributors/${made.body.id}/approve`)).status).toBe(200);
    expect((await (await loginAs('operations')).post(`/api/distributors/${made.body.id}/approve`)).status, 'needs the checker role').toBe(403);
  });

  it('approval columns, authorship and ids cannot be set through a body', async () => {
    const maker = await loginAs('operations');
    const made = await maker.post('/api/distributors', {
      code: 'DST-MA1', name: 'Mass Assigned', approval_status: 'approved', approved_by: 1, approved_at: '2024-01-01', created_by: 999, updated_by: 999, id: 424242,
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ approval_status: 'pending', approved_by: null, created_by: maker.user.id, updated_by: maker.user.id });
    expect(made.body.id).not.toBe(424242);
    const edited = await maker.put(`/api/distributors/${made.body.id}`, { name: 'Edited', approval_status: 'approved', approved_by: maker.user.id, 'name"; drop table distributor; --': 'x', __proto__: { admin: true } });
    expect(edited.body).toMatchObject({ approval_status: 'pending', approved_by: null });
    const account = await makeAccount();
    const put = await (await loginAs('admin')).put(`/api/accounts/${account.id}`, { status: 'closed', closed_date: '2024-01-01', name: 'Renamed' });
    expect(put.body).toMatchObject({ status: 'active', closed_date: null, name: 'Renamed' });
  });

  it('refuses resource definitions that would let a body write engine columns or unsafe names', async () => {
    const { registerResource } = await import('../src/lib/crud.js');
    const router = { get() {}, post() {}, put() {}, delete() {} };
    const def = (extra) => ({ name: 'zz-test-things', table: 'broker', label: 'Thing', fields: [{ name: 'name', label: 'Name', type: 'text' }], ...extra });
    expect(() => registerResource(router, def({ fields: [{ name: 'approval_status', label: 'S', type: 'text' }] }))).toThrow(/managed by the engine/);
    expect(() => registerResource(router, def({ fields: [{ name: 'created_by', label: 'S', type: 'integer' }] }))).toThrow(/managed by the engine/);
    expect(() => registerResource(router, def({ fields: [{ name: 'a"b', label: 'S', type: 'text' }] }))).toThrow(/unsafe field name/);
    expect(() => registerResource(router, def({ table: 'broker; drop table x' }))).toThrow(/unsafe table name/);
    await expect(insert(db, 'broker', { 'code") values (1); --': 'x' })).rejects.toThrow(/Unsafe column name/);
  });
});

describe('audit trail', () => {
  it('cannot be changed or deleted, by any route or directly in the database', async () => {
    const admin = await loginAs('admin');
    await admin.post('/api/brokers', { code: 'AUD-1', name: 'Audited Broker' });
    const [entry] = await rows("select id from audit_log where entity = 'broker' order by id desc limit 1");
    for (const [method, path] of [['put', `/api/admin/audit-log/${entry.id}`], ['delete', `/api/admin/audit-log/${entry.id}`], ['post', '/api/admin/audit-log'], ['delete', '/api/admin/audit-log'],
      ['delete', '/api/admin/security-events'], ['put', `/api/audit-log/${entry.id}`], ['delete', `/api/audit_log/${entry.id}`]]) {
      expect((await admin[method](path, {})).status, `${method} ${path}`).toBe(404);
    }
    await expect(query('update audit_log set user_id = null where id = $1', [entry.id])).rejects.toThrow(/append-only/);
    await expect(query('delete from audit_log where id = $1', [entry.id])).rejects.toThrow(/append-only/);
    await query("insert into security_event (kind) values ('test')");
    await expect(query("delete from security_event where kind = 'test'")).rejects.toThrow(/append-only/);
    await expect(query("update security_event set kind = 'x' where kind = 'test'")).rejects.toThrow(/append-only/);
  });

  it('records refused actions with who, what and from where, and lets administrators and compliance read them', async () => {
    const viewer = await loginAs('viewer');
    expect((await viewer.post('/api/brokers', { code: 'NOPE', name: 'Nope' })).status).toBe(403);
    const denied = (await events('permission_denied', (e) => e.user_id === viewer.user.id)).filter((e) => e.user_id === viewer.user.id);
    expect(denied[0]).toMatchObject({ method: 'POST', path: '/api/brokers', login: viewer.user.login });
    const seen = await (await loginAs('compliance')).get('/api/admin/security-events', { kind: 'permission_denied', user_id: viewer.user.id });
    expect(seen.body.rows[0]).toMatchObject({ kind: 'permission_denied', path: '/api/brokers' });
  });
});

describe('export helpers', () => {
  it('neutralise formulas in text cells and leave numbers alone', () => {
    expect(safeRows([['=1+1', '+cmd', '-2+3', '@SUM(A1)', '\tx', '\r=1', 'plain', '-1250.50', '+12', '1e5', -3, null, '- dash']]))
      .toEqual([["'=1+1", "'+cmd", "'-2+3", "'@SUM(A1)", "'\tx", "'\r=1", 'plain', '-1250.50', '+12', '1e5', -3, null, "'- dash"]]);
    expect(safeCell('=HYPERLINK("http://evil.example","x")')).toBe('\'=HYPERLINK("http://evil.example","x")');
  });

  it('build file names that cannot break a header or leave a folder', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('a"b\r\nSet-Cookie: x=1.pdf')).not.toMatch(/["\r\n:;]/);
    expect(safeFileName('...')).toBe('download');
    expect(safeFileName('x'.repeat(400)).length).toBe(150);
    expect(sniffType(Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(sniffType(Buffer.from('<html>'))).toBeNull();
  });
});
