// Single sign-on (OpenID Connect) against a small provider started inside the test: a local HTTP server with its
// own RSA key that serves discovery, keys and the token endpoint, and checks PKCE and the client secret itself.
import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config, loadConfig } from '../src/config.js';
import { query } from '../src/db.js';
import { isEncrypted } from '../src/lib/datakey.js';
import { resetOidcCache } from '../src/lib/oidc.js';
import { codeAt, stepAt } from '../src/lib/totp.js';
import { closeDb, createUser, getApp, resetDb } from './helpers.js';

const rows = async (sql, params) => (await query(sql, params)).rows;
const events = async (kind, wanted = () => true, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    const found = await rows('select * from security_event where kind = $1 order by id', [kind]);
    if (found.some(wanted)) return found.filter(wanted);
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
};
const PASSWORD = 'Quiet-Harbour-Lantern-71';
const CLIENT_ID = 'wealthcortex-test';
const CLIENT_SECRET = 'test-client-secret-not-a-real-one';
const REDIRECT = 'http://localhost:5173/api/auth/sso/callback';

/** The stand-in identity provider. `next` says who signs in and lets a test break one thing at a time. */
function mockProvider() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = { issued: new Map(), tokenCalls: [], next: {}, jwksCalls: 0, kid: 'key-1' };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const issuer = state.issuer;
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: state.next.discoveryIssuer || issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (url.pathname === '/jwks') {
      state.jwksCalls += 1;
      return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: state.kid, use: 'sig', alg: 'RS256' }] });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
      state.tokenCalls.push({ form: Object.fromEntries(form), basic });
      const grant = state.issued.get(form.get('code'));
      state.issued.delete(form.get('code')); // a code works once
      if (basic !== `${CLIENT_ID}:${CLIENT_SECRET}`) return json(401, { error: 'invalid_client' });
      if (!grant || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== REDIRECT) return json(400, { error: 'invalid_grant' });
      // PKCE: the verifier must hash to the challenge sent at the start
      if (crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') !== grant.code_challenge) return json(400, { error: 'invalid_grant', error_description: 'pkce' });
      const claims = { sub: 'provider-user-1', email: grant.email, email_verified: true, nonce: grant.nonce, ...grant.claims };
      const options = { algorithm: 'RS256', keyid: grant.kid ?? state.kid, issuer: grant.iss ?? issuer, audience: grant.aud ?? CLIENT_ID, expiresIn: grant.expiresIn ?? 300 };
      let id_token = jwt.sign(claims, grant.wrongKey ? other.privateKey : privateKey, options);
      if (grant.hs256) id_token = jwt.sign(claims, publicKey.export({ type: 'spki', format: 'pem' }), { ...options, algorithm: 'HS256' });
      if (grant.unsigned) id_token = `${Buffer.from(JSON.stringify({ alg: 'none', kid: state.kid })).toString('base64url')}.${id_token.split('.')[1]}.`;
      return json(200, { access_token: 'opaque-access-token', token_type: 'Bearer', id_token });
    }
    json(404, { error: 'not_found' });
  });
  return {
    state,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      state.issuer = `http://127.0.0.1:${server.address().port}`;
      return state.issuer;
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
    /** What the provider does when the browser arrives at /authorize: sign the user in and hand back a code. */
    authorize(authorizeUrl, email, extra = {}) {
      const p = new URL(authorizeUrl).searchParams;
      const code = crypto.randomBytes(12).toString('hex');
      state.issued.set(code, { email, nonce: p.get('nonce'), code_challenge: p.get('code_challenge'), ...extra });
      return { code, state: p.get('state') };
    },
  };
}

let app; let provider; let saved;
const start = () => request(app).post('/api/auth/sso/start').send({});
const callback = (params) => request(app).get('/api/auth/sso/callback').query(params);
const exchange = (code, browser_key) => request(app).post('/api/auth/sso/exchange').send({ code, browser_key });
const fragment = (res) => Object.fromEntries(new URLSearchParams(String(res.headers.location).split('#')[1] || ''));
/** The whole flow for one email address; returns the last response and what was seen on the way. */
async function signInWith(email, extra = {}) {
  const begun = await start();
  const sent = provider.authorize(begun.body.url, email, extra);
  const back = await callback(sent);
  const { sso_code, sso_error } = fragment(back);
  return { begun, back, sso_code, sso_error, done: sso_code ? await exchange(sso_code, begun.body.browser_key) : null };
}

beforeAll(async () => {
  await resetDb();
  app = await getApp();
  provider = mockProvider();
  const issuer = await provider.start();
  saved = { ...config.oidc, clientSecret: config.oidc.clientSecret };
  Object.assign(config.oidc, { issuer, clientId: CLIENT_ID, redirectUri: REDIRECT, allowedDomains: [], mfaAtProvider: false, loginUrl: '/login' });
  config.oidc.clientSecret = CLIENT_SECRET;
  resetOidcCache();
});
afterAll(async () => {
  Object.assign(config.oidc, { issuer: saved.issuer, clientId: saved.clientId, redirectUri: saved.redirectUri, allowedDomains: saved.allowedDomains, mfaAtProvider: saved.mfaAtProvider });
  config.oidc.clientSecret = saved.clientSecret;
  resetOidcCache();
  await provider.stop();
  await closeDb();
});
beforeEach(async () => {
  provider.state.next = {};
  await query("update parameter set value = 'true' where key = 'sso_password_sign_in'");
  await query("update parameter set value = '' where key = 'mfa_required_roles'");
});

describe('configuration', () => {
  it('is off unless issuer, client and redirect address are all set, and says so on the sign-in page', async () => {
    expect(loadConfig({}, { test: false, production: false }).oidc.enabled).toBe(false);
    expect(loadConfig({ OIDC_ISSUER: 'https://id.example.com', OIDC_CLIENT_ID: 'x' }, { test: false, production: false }).oidc.enabled).toBe(false);
    const on = loadConfig({ OIDC_ISSUER: 'https://id.example.com/', OIDC_CLIENT_ID: 'x', OIDC_REDIRECT_URI: 'https://app.example.com/api/auth/sso/callback', OIDC_ALLOWED_DOMAINS: 'Example.com, @example.org' }, { test: false, production: false });
    expect(on.oidc).toMatchObject({ enabled: true, issuer: 'https://id.example.com', allowedDomains: ['example.com', 'example.org'], mfaAtProvider: false });

    expect((await request(app).get('/api/auth/config')).body).toEqual({ sso: { enabled: true, label: 'Sign in with single sign-on' } });
    const issuer = config.oidc.issuer;
    config.oidc.issuer = '';
    try {
      expect((await request(app).get('/api/auth/config')).body).toEqual({ sso: { enabled: false, label: null } });
      expect((await start()).status).toBe(404);
      expect(fragment(await callback({ code: 'x', state: 'y' })).sso_error).toBe('off');
    } finally {
      config.oidc.issuer = issuer;
    }
  });
});

describe('signing in through the provider', () => {
  it('runs the code flow with PKCE, state and nonce, and ends in a session for the matching user', async () => {
    const user = await createUser({ roles: ['operations'], password: PASSWORD });
    await query('update app_user set email = $2 where id = $1', [user.id, 'Asha.Rao@example.com']);

    const begun = await start();
    expect(begun.status).toBe(200);
    const url = new URL(begun.body.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${config.oidc.issuer}/authorize`);
    const p = Object.fromEntries(url.searchParams);
    expect(p).toMatchObject({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: 'openid email profile', code_challenge_method: 'S256' });
    for (const k of ['state', 'nonce', 'code_challenge']) expect(p[k].length).toBeGreaterThanOrEqual(43);
    expect(begun.body.browser_key.length).toBeGreaterThanOrEqual(43);
    // nothing secret is stored in the clear
    const [flow] = await rows('select * from sso_login order by created_at desc limit 1');
    expect(flow.state_hash).toBe(crypto.createHash('sha256').update(p.state).digest('hex'));
    expect(isEncrypted(flow.code_verifier)).toBe(true);
    expect(JSON.stringify(flow)).not.toContain(begun.body.browser_key);

    const back = await callback(provider.authorize(begun.body.url, 'asha.rao@EXAMPLE.com'));
    expect(back.status).toBe(302);
    expect(back.headers.location).toMatch(/^\/login#sso_code=[A-Za-z0-9_-]{43}$/);
    expect(back.headers['cache-control']).toBe('no-store');
    expect(back.headers['referrer-policy']).toBe('no-referrer');
    // the redirect carries a one-time code, never a token
    expect(back.headers.location).not.toMatch(/eyJ/);
    const call = provider.state.tokenCalls.at(-1);
    expect(call.basic).toBe(`${CLIENT_ID}:${CLIENT_SECRET}`);
    expect(call.form).toMatchObject({ grant_type: 'authorization_code', redirect_uri: REDIRECT, client_id: CLIENT_ID });
    expect(crypto.createHash('sha256').update(call.form.code_verifier).digest('base64url')).toBe(p.code_challenge);

    const { sso_code } = fragment(back);
    const done = await exchange(sso_code, begun.body.browser_key);
    expect(done.status).toBe(200);
    expect(done.body.user).toMatchObject({ id: user.id, login: user.login });
    const session = jwt.decode(done.body.token);
    expect((await rows('select method, user_id from user_session where id = $1', [session.sid]))[0]).toEqual({ method: 'sso', user_id: user.id });
    const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${done.body.token}`);
    expect(meRes.body).toMatchObject({ id: user.id, session: { method: 'sso' } });
    expect((await rows('select last_login_at from app_user where id = $1', [user.id]))[0].last_login_at).not.toBeNull();
  });

  it('the one-time code works once, only with the key of the browser that started, and only for a minute', async () => {
    const user = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [user.id, 'once@example.com']);

    const stolen = await signInWith('once@example.com');
    expect(stolen.done.status).toBe(200);
    expect((await exchange(stolen.sso_code, stolen.begun.body.browser_key)).status, 'second use').toBe(401);

    // a code lifted from someone's address bar is no use in another browser
    const begun = await start();
    const { sso_code } = fragment(await callback(provider.authorize(begun.body.url, 'once@example.com')));
    const elsewhere = await start();
    expect((await exchange(sso_code, elsewhere.body.browser_key)).status).toBe(401);
    expect((await exchange(sso_code, 'made-up-key')).status).toBe(401);
    expect((await exchange(sso_code, begun.body.browser_key)).status, 'the right browser still can').toBe(200);

    const late = await start();
    const lateCode = fragment(await callback(provider.authorize(late.body.url, 'once@example.com'))).sso_code;
    await query("update sso_login set code_expires_at = now() - interval '1 second' where code_hash = $1", [crypto.createHash('sha256').update(lateCode).digest('hex')]);
    const refused = await exchange(lateCode, late.body.browser_key);
    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('sso_expired');
    expect((await exchange('', '')).status).toBe(400);
  });

  it('refuses a state it did not issue, a state used twice, and an attempt that took too long', async () => {
    const user = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [user.id, 'state@example.com']);
    expect(fragment(await callback({ code: 'anything', state: 'never-issued' })).sso_error).toBe('expired');
    expect(fragment(await callback({})).sso_error).toBe('expired');

    const begun = await start();
    const sent = provider.authorize(begun.body.url, 'state@example.com');
    expect(fragment(await callback(sent)).sso_code).toBeTruthy();
    const replay = provider.authorize(begun.body.url, 'state@example.com'); // same state, fresh provider code
    expect(fragment(await callback(replay)).sso_error).toBe('expired');

    const slow = await start();
    await query('update sso_login set expires_at = now() - interval \'1 second\' where state_hash = $1', [crypto.createHash('sha256').update(new URL(slow.body.url).searchParams.get('state')).digest('hex')]);
    expect(fragment(await callback(provider.authorize(slow.body.url, 'state@example.com'))).sso_error).toBe('expired');
    // the provider saying no
    const cancelled = await start();
    expect(fragment(await callback({ error: 'access_denied', state: new URL(cancelled.body.url).searchParams.get('state') })).sso_error).toBe('cancelled');
  });

  it('never creates a user: an unknown, inactive or unverified address is refused with a clear reason', async () => {
    const before = (await rows('select count(*)::int as n from app_user'))[0].n;
    const unknown = await signInWith('nobody@example.com');
    expect(unknown.back.status).toBe(302);
    expect(unknown.sso_error).toBe('no_account');
    expect(unknown.sso_code).toBeUndefined();
    expect((await events('sso_failed', (e) => e.detail?.reason === 'no_account' && e.login === 'nobody@example.com')).length).toBe(1);

    const gone = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2, active = false where id = $1', [gone.id, 'gone@example.com']);
    expect((await signInWith('gone@example.com')).sso_error).toBe('no_account');

    const real = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [real.id, 'real@example.com']);
    expect((await signInWith('real@example.com', { claims: { email_verified: false } })).sso_error).toBe('not_verified');
    expect((await signInWith('real@example.com', { claims: { email_verified: 'true' } })).sso_error, 'only a real true counts').toBe('not_verified');
    expect((await signInWith(undefined)).sso_error).toBe('not_verified');

    // two users with one address: nobody is picked
    const twin = await createUser({ roles: ['admin'] });
    await query('update app_user set email = $2 where id = $1', [twin.id, 'REAL@example.com']);
    expect((await signInWith('real@example.com')).sso_error).toBe('no_account');
    expect((await rows('select count(*)::int as n from app_user'))[0].n).toBe(before + 3);
  });

  it('can be limited to email domains', async () => {
    const inside = await createUser({ roles: ['viewer'] });
    const outside = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [inside.id, 'in@firm.example']);
    await query('update app_user set email = $2 where id = $1', [outside.id, 'out@elsewhere.example']);
    config.oidc.allowedDomains = ['firm.example'];
    try {
      expect((await signInWith('in@firm.example')).done.status).toBe(200);
      expect((await signInWith('out@elsewhere.example')).sso_error).toBe('domain');
      // not fooled by a look-alike
      expect((await signInWith('in@firm.example.elsewhere.example')).sso_error).toBe('domain');
    } finally {
      config.oidc.allowedDomains = [];
    }
  });

  it('checks the ID token: signature, algorithm, issuer, audience, expiry and nonce', async () => {
    const user = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [user.id, 'token@example.com']);
    const bad = {
      'signed with a key the provider does not publish': { wrongKey: true },
      'unsigned': { unsigned: true },
      'HS256 with the public key as the secret': { hs256: true },
      'another issuer': { iss: 'https://evil.example' },
      'issued to another application': { aud: 'some-other-client' },
      'expired': { expiresIn: -600 },
      'someone else\'s nonce': { claims: { nonce: 'not-the-nonce-of-this-attempt-xxxxxxxxxxxxxxxxxxx' } },
      'no nonce': { claims: { nonce: undefined } },
      'authorised party is another client': { claims: { azp: 'some-other-client' } },
      'an unknown key id': { kid: 'key-nobody-knows' },
    };
    for (const [what, extra] of Object.entries(bad)) {
      const res = await signInWith('token@example.com', extra);
      expect(res.sso_error, what).toBe('token');
      expect(res.sso_code, what).toBeUndefined();
    }
    expect((await events('sso_failed', (e) => e.detail?.reason === 'token')).length).toBeGreaterThanOrEqual(1);
    expect((await signInWith('token@example.com')).done.status, 'and a good one still works').toBe(200);
  });

  it('refuses a provider code that fails PKCE or was already used at the provider', async () => {
    const user = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [user.id, 'pkce@example.com']);
    const begun = await start();
    const sent = provider.authorize(begun.body.url, 'pkce@example.com');
    provider.state.issued.get(sent.code).code_challenge = 'a-challenge-from-some-other-attempt';
    expect(fragment(await callback(sent)).sso_error).toBe('provider');
    const again = await start();
    expect(fragment(await callback({ code: 'never-issued', state: new URL(again.body.url).searchParams.get('state') })).sso_error).toBe('provider');
  });

  it('refuses a provider whose discovery document names another issuer', async () => {
    resetOidcCache();
    provider.state.next = { discoveryIssuer: 'https://evil.example' };
    try {
      const res = await start();
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('sso_unavailable');
    } finally {
      provider.state.next = {};
      resetOidcCache();
    }
    expect((await start()).status).toBe(200);
  });

  it('still asks for the second step unless the provider is trusted to have done it', async () => {
    const user = await createUser({ roles: ['operations'], password: PASSWORD });
    await query('update app_user set email = $2 where id = $1', [user.id, 'mfa@example.com']);
    const token = (await request(app).post('/api/auth/login').send({ login: user.login, password: PASSWORD })).body.token;
    const auth = (r) => r.set('Authorization', `Bearer ${token}`);
    const setup = await auth(request(app).post('/api/auth/mfa/setup')).send({ password: PASSWORD });
    expect((await auth(request(app).post('/api/auth/mfa/enable')).send({ code: codeAt(setup.body.secret, stepAt()) })).status).toBe(200);

    const first = await signInWith('mfa@example.com');
    expect(first.done.body.mfa_required).toBe(true);
    expect(first.done.body.token).toBeUndefined();
    await query('update user_mfa set last_step = null where user_id = $1', [user.id]);
    const second = await request(app).post('/api/auth/mfa/verify').send({ challenge: first.done.body.challenge, code: codeAt(setup.body.secret, stepAt()) });
    expect(second.status).toBe(200);
    expect((await rows('select method from user_session where id = $1', [jwt.decode(second.body.token).sid]))[0].method).toBe('sso');

    config.oidc.mfaAtProvider = true;
    try {
      const trusted = await signInWith('mfa@example.com');
      expect(trusted.done.body.token).toBeTruthy();
      expect(trusted.done.body.mfa_required).toBeUndefined();
    } finally {
      config.oidc.mfaAtProvider = false;
    }
  });

  it('a firm can switch password sign-in off for everyone but administrators', async () => {
    const admin = await createUser({ roles: ['admin'], password: PASSWORD });
    const ops = await createUser({ roles: ['operations'], password: PASSWORD });
    await query('update app_user set email = $2 where id = $1', [ops.id, 'ops@example.com']);
    const signIn = (u, password = PASSWORD) => request(app).post('/api/auth/login').send({ login: u.login, password });
    expect((await signIn(ops)).status, 'on by default').toBe(200);

    await query("update parameter set value = 'false' where key = 'sso_password_sign_in'");
    const refused = await signIn(ops);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('password_sign_in_off');
    expect(refused.body.token).toBeUndefined();
    // a wrong password learns nothing about the setting
    expect((await signIn(ops, 'not-the-password')).status).toBe(401);
    expect((await signIn(admin)).status, 'administrators keep a way in').toBe(200);
    expect((await signInWith('ops@example.com')).done.status).toBe(200);

    // without single sign-on the setting does nothing: nobody is locked out by it
    const issuer = config.oidc.issuer;
    config.oidc.issuer = '';
    try {
      expect((await signIn(ops)).status).toBe(200);
    } finally {
      config.oidc.issuer = issuer;
    }
  });

  it('fetches the provider\'s keys again when it meets a new key id, but not on every bad token', async () => {
    const user = await createUser({ roles: ['viewer'] });
    await query('update app_user set email = $2 where id = $1', [user.id, 'rotate@example.com']);
    resetOidcCache();
    expect((await signInWith('rotate@example.com')).done.status).toBe(200);
    const calls = provider.state.jwksCalls;
    expect((await signInWith('rotate@example.com')).done.status).toBe(200);
    expect(provider.state.jwksCalls, 'keys are cached').toBe(calls);
    for (let i = 0; i < 3; i++) await signInWith('rotate@example.com', { kid: `unknown-${i}` });
    expect(provider.state.jwksCalls, 'unknown key ids do not hammer the provider').toBe(calls);
    // the provider rotates: the new key id is picked up once the cached set is a minute old
    provider.state.kid = 'key-2';
    resetOidcCache();
    expect((await signInWith('rotate@example.com')).done.status).toBe(200);
    provider.state.kid = 'key-1';
    resetOidcCache();
  });
});
