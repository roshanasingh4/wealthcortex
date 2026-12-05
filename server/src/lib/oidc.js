// Single sign-on with OpenID Connect: authorization-code flow with PKCE, state and nonce. Off unless OIDC_ISSUER,
// OIDC_CLIENT_ID and OIDC_REDIRECT_URI are set. No dependency beyond jsonwebtoken (already used for sessions).
//
//   start      -> a row in sso_login (state, nonce, PKCE verifier, the browser's key) and the provider's address
//   callback   -> code exchanged at the provider, ID token verified, user matched by verified email,
//                 a one-time code handed to the web app in the URL fragment
//   exchange   -> the web app posts the one-time code and its browser key and gets a session
//
// No token ever travels in a URL: the provider's code is single-use and bound to the PKCE verifier, and the
// one-time code is single-use, lives a minute, and is useless without the key kept by the browser that started.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { one } from '../db.js';
import { decrypt, encrypt } from './datakey.js';

const ID_TOKEN_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];
const FLOW_MINUTES = 10;
const CODE_SECONDS = 60;
const DISCOVERY_MS = 60 * 60 * 1000;
const JWKS_REFRESH_MS = 60 * 1000;
const TIMEOUT_MS = 10000;
const VERIFIER = 'sso_login.code_verifier';

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** Why single sign-on did not go through. `reason` is one of a fixed list the web app has words for. */
export class SsoError extends Error {
  constructor(reason, message, detail = null) {
    super(message);
    this.reason = reason;
    this.detail = detail;
  }
}

async function getJson(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json', ...(init.headers || {}) } });
  } catch (err) {
    throw new SsoError('provider', 'The sign-in provider could not be reached', { url: String(url).split('?')[0], cause: err.name });
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok || !body || typeof body !== 'object') {
    throw new SsoError('provider', 'The sign-in provider answered with an error', { url: String(url).split('?')[0], status: res.status, error: typeof body?.error === 'string' ? body.error.slice(0, 100) : undefined });
  }
  return body;
}

// In production every provider address must be https; elsewhere http is allowed for a provider on this machine.
function assertUrl(value, what) {
  let url;
  try { url = new URL(value); } catch { throw new SsoError('provider', `The sign-in provider's ${what} is not an address`); }
  if (url.protocol !== 'https:' && (config.isProduction || url.protocol !== 'http:')) throw new SsoError('provider', `The sign-in provider's ${what} must be https`);
  return url.toString();
}

let discovered = null; // { issuer, at, doc }
let keys = null; // { uri, at, jwks }

/** Forget what was learnt about the provider (tests, and after changing the settings). */
export function resetOidcCache() {
  discovered = null;
  keys = null;
}

/** The provider's endpoints, from <issuer>/.well-known/openid-configuration (kept for an hour). */
export async function discover() {
  const { issuer } = config.oidc;
  if (discovered && discovered.issuer === issuer && Date.now() - discovered.at < DISCOVERY_MS) return discovered.doc;
  const doc = await getJson(`${assertUrl(issuer, 'issuer').replace(/\/+$/, '')}/.well-known/openid-configuration`);
  // The document must describe the issuer that was configured, not some other one.
  if (String(doc.issuer || '').replace(/\/+$/, '') !== issuer) throw new SsoError('provider', 'The sign-in provider describes a different issuer than the one configured');
  for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) assertUrl(doc[key], key);
  discovered = { issuer, at: Date.now(), doc };
  return doc;
}

async function signingKey(doc, kid) {
  const find = (jwks) => (jwks?.keys || []).filter((k) => (k.use === undefined || k.use === 'sig') && (kid ? k.kid === kid : true));
  let found = keys && keys.uri === doc.jwks_uri ? find(keys.jwks) : [];
  // An unknown key id usually means the provider rotated its keys: fetch again, but not more than once a minute.
  if (!found.length && (!keys || keys.uri !== doc.jwks_uri || Date.now() - keys.at > JWKS_REFRESH_MS)) {
    keys = { uri: doc.jwks_uri, at: Date.now(), jwks: await getJson(doc.jwks_uri) };
    found = find(keys.jwks);
  }
  if (found.length !== 1) throw new SsoError('token', 'The sign-in provider signed with a key it does not publish');
  try {
    return crypto.createPublicKey({ key: found[0], format: 'jwk' });
  } catch {
    throw new SsoError('token', "The sign-in provider's signing key could not be read");
  }
}

/**
 * Verify an ID token: signature against the provider's published keys (asymmetric algorithms only), issuer,
 * audience (this client), expiry and the nonce of this attempt. Returns its claims.
 */
export async function verifyIdToken(idToken, nonce) {
  const { issuer, clientId } = config.oidc;
  const doc = await discover();
  const header = jwt.decode(String(idToken), { complete: true })?.header;
  if (!header || !ID_TOKEN_ALGORITHMS.includes(header.alg)) throw new SsoError('token', 'The sign-in provider sent a token this server does not accept');
  const key = await signingKey(doc, header.kid);
  let claims;
  try {
    claims = jwt.verify(String(idToken), key, { algorithms: ID_TOKEN_ALGORITHMS, issuer: doc.issuer, audience: clientId, clockTolerance: 60 });
  } catch (err) {
    throw new SsoError('token', 'The sign-in provider sent a token that does not check out', { cause: err.name, message: String(err.message).slice(0, 100) });
  }
  if (String(doc.issuer).replace(/\/+$/, '') !== issuer) throw new SsoError('token', 'Token from another issuer');
  if (typeof claims.exp !== 'number') throw new SsoError('token', 'The token has no expiry');
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId) throw new SsoError('token', 'The token was issued to another application');
  if (claims.azp !== undefined && claims.azp !== clientId) throw new SsoError('token', 'The token was issued to another application');
  const sameNonce = typeof claims.nonce === 'string' && claims.nonce.length === nonce.length && crypto.timingSafeEqual(Buffer.from(claims.nonce), Buffer.from(nonce));
  if (!sameNonce) throw new SsoError('token', 'The token does not belong to this sign-in attempt');
  return claims;
}

/** Begin an attempt. Returns the provider address to send the browser to and the key the browser must keep. */
export async function startSso(db) {
  if (!config.oidc.enabled) throw new SsoError('off', 'Single sign-on is not set up on this server');
  const doc = await discover();
  const state = random();
  const nonce = random();
  const verifier = random(48);
  const browserKey = random();
  await db.query(
    `insert into sso_login (state_hash, nonce, code_verifier, browser_hash, expires_at) values ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
    [sha256(state), nonce, encrypt(verifier, VERIFIER), sha256(browserKey), FLOW_MINUTES]);
  db.query("delete from sso_login where expires_at < now() - interval '1 day'").catch(() => {});
  const url = new URL(doc.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: config.oidc.clientId, redirect_uri: config.oidc.redirectUri, scope: config.oidc.scopes,
    state, nonce, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })) url.searchParams.set(k, v);
  return { url: url.toString(), browser_key: browserKey };
}

async function redeem(doc, code, verifier) {
  const { clientId, clientSecret, redirectUri } = config.oidc;
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const methods = doc.token_endpoint_auth_methods_supported;
  if (clientSecret) {
    // client_secret_basic is the default of the specification; post only when the provider offers nothing else.
    if (Array.isArray(methods) && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')) form.set('client_secret', clientSecret);
    else headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
  }
  const body = await getJson(doc.token_endpoint, { method: 'POST', headers, body: form.toString() });
  if (typeof body.id_token !== 'string') throw new SsoError('provider', 'The sign-in provider sent no ID token');
  return body.id_token;
}

const emailDomain = (email) => String(email).split('@').pop().toLowerCase();

/**
 * Handle the provider's redirect. Returns the one-time code for the web app. Throws SsoError otherwise.
 * The user must already exist and be active, matched by an email address the provider says is verified:
 * nobody is created here.
 */
export async function finishSso(db, { state, code }) {
  if (!config.oidc.enabled) throw new SsoError('off', 'Single sign-on is not set up on this server');
  if (typeof state !== 'string' || typeof code !== 'string' || !state || !code) throw new SsoError('expired', 'This sign-in attempt is not known');
  // Single use: the row is claimed in the statement that finds it.
  const flow = await one(db, 'update sso_login set callback_at = now() where state_hash = $1 and callback_at is null and expires_at > now() returning *', [sha256(state)]);
  if (!flow) throw new SsoError('expired', 'This sign-in attempt has expired or was already used');
  const doc = await discover();
  const claims = await verifyIdToken(await redeem(doc, code, decrypt(flow.code_verifier, VERIFIER)), flow.nonce);
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email || claims.email_verified !== true) throw new SsoError('not_verified', 'The provider did not confirm an email address', { sub: String(claims.sub || '').slice(0, 100) });
  const { allowedDomains } = config.oidc;
  if (allowedDomains.length && !allowedDomains.includes(emailDomain(email))) throw new SsoError('domain', 'This email domain may not sign in here', { domain: emailDomain(email) });
  const { rows } = await db.query('select * from app_user where lower(email) = $1 and active order by id limit 2', [email]);
  if (rows.length !== 1) throw new SsoError('no_account', rows.length ? 'More than one user has this email address' : 'No user has this email address', { email, matches: rows.length });
  const oneTime = random();
  await db.query('update sso_login set user_id = $2, code_hash = $3, code_expires_at = now() + make_interval(secs => $4) where state_hash = $1', [flow.state_hash, rows[0].id, sha256(oneTime), CODE_SECONDS]);
  return { code: oneTime, user: rows[0] };
}

/** Trade the one-time code (with the key of the browser that started) for the user. Null when it is not good. */
export async function redeemOneTimeCode(db, { code, browserKey }) {
  if (typeof code !== 'string' || typeof browserKey !== 'string' || !code || !browserKey) return null;
  const flow = await one(db, `
    update sso_login set exchanged_at = now()
    where code_hash = $1 and browser_hash = $2 and exchanged_at is null and code_expires_at > now() returning user_id`, [sha256(code), sha256(browserKey)]);
  if (!flow) return null;
  return one(db, 'select * from app_user where id = $1 and active', [flow.user_id]);
}
