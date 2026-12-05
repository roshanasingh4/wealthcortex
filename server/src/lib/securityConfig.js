// Settings for field encryption, sessions, two-step sign-in and single sign-on. Kept apart from config.js so that
// the rules can be tested on their own; config.js calls securitySettings() once. This file must not import config.js.
import crypto from 'node:crypto';

const int = (value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
const flag = (value, fallback = false) => (value === undefined || value === '' ? fallback : value === 'true' || value === '1');

const GENERATE = `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`;

/** The 32 bytes of a data key written as base64 (or base64url), or null when it is not one. */
export function parseDataKey(value) {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) return null;
  const key = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return key.length === 32 ? key : null;
}

/** Why a data key is not acceptable, or null when it is fine. */
export function dataKeyProblem(value, name = 'WC_DATA_KEY') {
  if (!value) return `${name} is not set`;
  const key = parseDataKey(value);
  if (!key) return `${name} must be 32 random bytes in base64`;
  if (new Set(key).size < 12) return `${name} has too little variety; generate it randomly`;
  if (key.equals(devDataKey())) return `${name} is the development key`;
  return null;
}

/** The fixed key used on a developer's machine and in tests. Public knowledge: never accepted in production. */
export function devDataKey() {
  return crypto.createHash('sha256').update('wealthcortex development data key').digest();
}

/** Short public name of a key, written into every value it encrypts so that the right key is found again. */
export const dataKeyId = (key) => crypto.createHash('sha256').update('wc-data-key-id').update(key).digest('hex').slice(0, 8);

const derive = (key, info) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), info, 32));

function keyEntry(key) {
  return { id: dataKeyId(key), encryption: derive(key, 'wc-field-encryption-v1'), index: derive(key, 'wc-blind-index-v1') };
}

/**
 * Adds to `cfg`: `session`, `mfa`, `oidc`, `usingDevDataKey` and the hidden `dataKeys`
 * ({ current, ring: Map(id -> entry) }; entry = { id, encryption, index }, two keys derived from the data key).
 * Reading `dataKeys` throws in production when WC_DATA_KEY is missing or weak.
 */
export function securitySettings(cfg, e, { production }) {
  cfg.session = {
    /** A session nobody has used for this long is over (0 = no idle limit). Its absolute lifetime is JWT_TTL. */
    idleMinutes: int(e.SESSION_IDLE_MINUTES, 60, { min: 0, max: 60 * 24 * 30 }),
    /** How often "last seen" is written for a session in use. */
    touchSeconds: 60,
  };
  cfg.mfa = {
    /** Name shown in the authenticator app. */
    issuer: (e.MFA_ISSUER || 'WealthCortex').slice(0, 60),
    challengeSeconds: 300,
    recoveryCodes: 10,
  };

  const oidc = {
    issuer: (e.OIDC_ISSUER || '').replace(/\/+$/, ''),
    clientId: e.OIDC_CLIENT_ID || '',
    redirectUri: e.OIDC_REDIRECT_URI || '',
    /** Email domains that may sign in this way (empty = any verified address that matches a user). */
    allowedDomains: list(e.OIDC_ALLOWED_DOMAINS || e.OIDC_ALLOWED_DOMAIN).map((d) => d.toLowerCase().replace(/^@/, '')),
    scopes: e.OIDC_SCOPES || 'openid email profile',
    /** Where the browser lands after the provider: the web app's sign-in page. */
    loginUrl: e.OIDC_LOGIN_URL || '/login',
    /** Text on the button. */
    label: (e.OIDC_LABEL || 'Sign in with single sign-on').slice(0, 60),
    /** true = the provider already asks for a second step, so WealthCortex does not ask again after single sign-on. */
    mfaAtProvider: flag(e.OIDC_MFA_AT_PROVIDER),
  };
  Object.defineProperty(oidc, 'clientSecret', { enumerable: false, writable: true, configurable: true, value: e.OIDC_CLIENT_SECRET || '' });
  Object.defineProperty(oidc, 'enabled', { enumerable: true, get() { return !!(this.issuer && this.clientId && this.redirectUri); } });
  cfg.oidc = oidc;

  const provided = e.WC_DATA_KEY || '';
  const old = list(e.WC_DATA_KEYS_OLD);
  let cached = null;
  Object.defineProperty(cfg, 'dataKeys', {
    enumerable: false, // keeps key material out of anything that prints or serialises the config
    configurable: true,
    get() {
      if (cached) return cached;
      if (production) {
        const problem = dataKeyProblem(provided);
        if (problem) throw new Error(`Refusing to run in production: ${problem}. Generate one with: ${GENERATE}  (keep it safe: without it the encrypted fields cannot be read)`);
      } else if (provided && !parseDataKey(provided)) {
        throw new Error('WC_DATA_KEY must be 32 random bytes in base64');
      }
      const current = keyEntry(provided ? parseDataKey(provided) : devDataKey());
      const ring = new Map([[current.id, current]]);
      old.forEach((value, i) => {
        const key = parseDataKey(value);
        if (!key) throw new Error(`WC_DATA_KEYS_OLD: entry ${i + 1} is not 32 bytes in base64`);
        const entry = keyEntry(key);
        if (!ring.has(entry.id)) ring.set(entry.id, entry);
      });
      // Values written with the development key (before a real key was set) stay readable outside production.
      if (!production && provided) {
        const dev = keyEntry(devDataKey());
        if (!ring.has(dev.id)) ring.set(dev.id, dev);
      }
      cached = { current, ring };
      return cached;
    },
  });
  cfg.usingDevDataKey = !production && !provided;
  return cfg;
}

/** Throws when the security settings are unsafe for production; returns warnings worth printing otherwise. */
export function securityWarnings(cfg) {
  const warnings = [];
  void cfg.dataKeys; // throws in production when missing or weak
  if (cfg.usingDevDataKey && !cfg.isTest) {
    warnings.push('WC_DATA_KEY is not set: tax ids, bank account numbers and two-step sign-in secrets are encrypted with the built-in development key, which is public. Never use this server for real data.');
  }
  const o = cfg.oidc;
  const partly = [o.issuer, o.clientId, o.redirectUri].filter(Boolean).length;
  if (partly && !o.enabled) warnings.push('Single sign-on is off: OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URI must all be set.');
  if (o.enabled && cfg.isProduction) {
    for (const [name, value] of [['OIDC_ISSUER', o.issuer], ['OIDC_REDIRECT_URI', o.redirectUri]]) {
      if (!value.startsWith('https://')) throw new Error(`Refusing to run in production: ${name} must be an https:// address`);
    }
    if (!o.clientSecret) warnings.push('OIDC_CLIENT_SECRET is empty: single sign-on runs as a public client (PKCE only).');
  }
  if (cfg.isProduction && cfg.session.idleMinutes === 0) warnings.push('SESSION_IDLE_MINUTES is 0: sessions left open are never ended for being idle.');
  return warnings;
}
