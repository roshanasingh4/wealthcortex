import fs from 'node:fs';
import path from 'node:path';
import { dataKeyProblem, securitySettings, securityWarnings } from './lib/securityConfig.js';

const env = process.env;
const isTest = env.NODE_ENV === 'test' || !!env.VITEST;
const isProduction = env.NODE_ENV === 'production' && !isTest;

/** The value the server falls back to on a developer's machine. Never accepted in production. */
export const DEV_JWT_SECRET = 'dev-only-secret-change-me';
export const MIN_JWT_SECRET_LENGTH = 32;
const PLACEHOLDER_SECRETS = new Set([DEV_JWT_SECRET, 'change-me', 'changeme', 'secret', 'jwt-secret', 'your-secret-here']);

/**
 * Why a JWT secret is not acceptable for production, or null when it is fine.
 * Exported so that the rule can be tested without starting a process.
 */
export function jwtSecretProblem(secret) {
  if (!secret) return 'JWT_SECRET is not set';
  if (PLACEHOLDER_SECRETS.has(secret) || PLACEHOLDER_SECRETS.has(secret.toLowerCase())) return 'JWT_SECRET is a placeholder or the development default';
  if (secret.length < MIN_JWT_SECRET_LENGTH) return `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`;
  if (new Set(secret).size < 8) return 'JWT_SECRET has too little variety; generate it randomly';
  return null;
}

const int = (value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);

/** `TRUST_PROXY`: unset/false = do not trust X-Forwarded-*; a number = that many proxy hops; otherwise an Express trust-proxy string. */
function trustProxy(value) {
  if (value === undefined || value === '' || value === 'false' || value === '0') return false;
  if (value === 'true') return 1; // "true" would trust any hop and let clients spoof their address; one hop is what is meant
  return /^\d+$/.test(value) ? Number(value) : value;
}

const WEAK_DB_PASSWORDS = new Set(['wealthcortex', 'postgres', 'password', 'admin', 'change-me', 'changeme', 'secret']);

/**
 * Everything that makes an environment unfit for production, as sentences an operator can act on (empty = fine).
 * All problems are collected so that one failed start lists them all. See docs/deploy.md.
 */
export function productionProblems(e = env) {
  const problems = [];
  const secret = jwtSecretProblem(e.JWT_SECRET || '');
  if (secret) problems.push(`${secret}. Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`);
  const dataKey = dataKeyProblem(e.WC_DATA_KEY || '');
  if (dataKey) problems.push(`${dataKey}. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" and keep a copy away from the database backups: without it the encrypted fields cannot be read`);
  if (!e.PGHOST) problems.push('PGHOST is not set: name the database server (it would default to localhost)');
  if (!e.PGUSER) problems.push('PGUSER is not set: name the application database role (it would default to the operating-system user)');
  if (!e.PGDATABASE) problems.push('PGDATABASE is not set: name the database');
  const socket = String(e.PGHOST || '').startsWith('/');
  if (!e.PGPASSWORD && !e.PGPASSFILE && !socket) problems.push('PGPASSWORD is not set (or PGPASSFILE, or a socket directory in PGHOST for peer authentication)');
  if (e.PGPASSWORD && WEAK_DB_PASSWORDS.has(e.PGPASSWORD.toLowerCase())) problems.push('PGPASSWORD is a well-known default: generate a random one');
  if (e.PGPASSWORD && e.JWT_SECRET && e.PGPASSWORD === e.JWT_SECRET) problems.push('JWT_SECRET and PGPASSWORD are the same value: generate them separately');
  if (e.PORT !== undefined && e.PORT !== '' && !(/^\d+$/.test(e.PORT) && Number(e.PORT) >= 1 && Number(e.PORT) <= 65535)) problems.push(`PORT is not a port number ("${e.PORT}")`);
  if (/^(\*|all|0\.0\.0\.0\/0|::\/0)$/i.test(e.TRUST_PROXY || '')) problems.push('TRUST_PROXY trusts every address: set it to the number of proxies in front of the server (usually 1)');
  if (e.WEB_DIST && !path.isAbsolute(e.WEB_DIST)) problems.push(`WEB_DIST must be an absolute path (got "${e.WEB_DIST}")`);
  else if (e.WEB_DIST && !fs.existsSync(path.join(e.WEB_DIST, 'index.html'))) problems.push(`WEB_DIST has no index.html (${e.WEB_DIST}): build the web app, or unset WEB_DIST if another server serves it`);
  return problems;
}

/** Build the configuration from an environment (process.env by default). */
export function loadConfig(e = env, { test = isTest, production = isProduction } = {}) {
  const cfg = {
    isTest: test,
    isProduction: production,
    port: Number(e.PORT || 4000),
    /** Interface to listen on. Put the API behind a TLS-terminating proxy and bind it to a private interface. */
    host: e.HOST || undefined,
    jwtTtl: e.JWT_TTL || '8h',
    // bcrypt work factor. 4 keeps the test suite fast; never below 10 elsewhere.
    bcryptRounds: test ? 4 : int(e.BCRYPT_ROUNDS, 12, { min: 10, max: 15 }),
    corsOrigins: list(e.CORS_ORIGINS),
    trustProxy: trustProxy(e.TRUST_PROXY),
    hsts: e.HSTS === undefined ? production : e.HSTS === 'true',
    jsonLimit: e.JSON_BODY_LIMIT || '256kb',
    jsonLimitLarge: e.JSON_BODY_LIMIT_LARGE || '5mb',
    requestTimeoutMs: int(e.REQUEST_TIMEOUT_MS, 120000, { min: 1000 }),
    statementTimeoutMs: int(e.PG_STATEMENT_TIMEOUT_MS, 0),
    /** Folder of the built web app (web/dist) for the API to serve on the same origin. Unset = the API serves /api only. */
    webDist: e.WEB_DIST || undefined,
    /** Apply pending migrations when the server starts. Off in production, where migration is its own step. */
    migrateOnStart: e.MIGRATE_ON_START === undefined || e.MIGRATE_ON_START === '' ? !production : e.MIGRATE_ON_START === 'true',
    /** How long SIGTERM waits for requests in flight before closing their connections. */
    shutdownTimeoutMs: int(e.SHUTDOWN_TIMEOUT_MS, 25000, { min: 0 }),
    /** 'json' = one JSON object per line (production default), 'text' = plain lines. */
    logFormat: e.LOG_FORMAT === 'json' || e.LOG_FORMAT === 'text' ? e.LOG_FORMAT : production ? 'json' : 'text',
    logLevel: ['debug', 'info', 'warn', 'error'].includes(e.LOG_LEVEL) ? e.LOG_LEVEL : 'info',
    /** One log line per request (method, path, status, duration; never bodies, headers or query strings). */
    logRequests: e.LOG_REQUESTS === undefined || e.LOG_REQUESTS === '' ? production : e.LOG_REQUESTS === 'true',
    password: {
      minLength: int(e.PASSWORD_MIN_LENGTH, 10, { min: 8, max: 64 }),
      adminMinLength: int(e.PASSWORD_ADMIN_MIN_LENGTH, 14, { min: 8, max: 64 }),
    },
    login: {
      maxFailed: int(e.LOGIN_MAX_FAILED, 5, { min: 1 }),
      lockMinutes: int(e.LOGIN_LOCK_MINUTES, 15, { min: 1 }),
      // In-memory limits (per process). Tests raise nothing: they use their own limiter instances.
      perIpMax: int(e.LOGIN_RATE_PER_IP, test ? 100000 : 30, { min: 1 }),
      perLoginMax: int(e.LOGIN_RATE_PER_LOGIN, test ? 100000 : 10, { min: 1 }),
      windowMs: int(e.LOGIN_RATE_WINDOW_MS, 15 * 60 * 1000, { min: 1000 }),
    },
    db: {
      host: e.PGHOST || 'localhost',
      port: Number(e.PGPORT || 5432),
      user: e.PGUSER || e.USER,
      password: e.PGPASSWORD || undefined,
      database: test ? e.WC_TEST_DB || 'wealthcortex_test' : e.PGDATABASE || 'wealthcortex',
    },
  };
  const provided = e.JWT_SECRET || '';
  Object.defineProperty(cfg, 'jwtSecret', {
    enumerable: false, // keeps the secret out of anything that prints or serialises the config
    configurable: true,
    get() {
      if (production) {
        const problem = jwtSecretProblem(provided);
        if (problem) throw new Error(`Refusing to run in production: ${problem}. Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`);
        return provided;
      }
      return provided || DEV_JWT_SECRET;
    },
  });
  cfg.usingDevSecret = !production && (!provided || provided === DEV_JWT_SECRET);
  // Field encryption key (WC_DATA_KEY), session idle time, two-step sign-in and single sign-on: lib/securityConfig.js.
  securitySettings(cfg, e, { test, production });
  cfg.problems = production ? productionProblems(e) : [];
  return cfg;
}

export const config = loadConfig();

/**
 * Called before the server listens. Throws when the configuration is not safe for production,
 * and returns warnings worth printing otherwise.
 */
export function checkConfig(cfg = config) {
  const warnings = [];
  if (cfg.isProduction && cfg.problems?.length) {
    throw new Error(`Refusing to run in production. Fix these settings (docs/deploy.md explains each):\n${cfg.problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  void cfg.jwtSecret; // throws in production when missing or weak
  if (cfg.usingDevSecret && !cfg.isTest) {
    warnings.push('JWT_SECRET is not set: using the built-in development secret. Anyone can forge sessions for this server. Never expose it beyond localhost.');
  }
  warnings.push(...securityWarnings(cfg)); // throws in production without a usable WC_DATA_KEY
  if (cfg.isProduction && !cfg.corsOrigins.length && !cfg.webDist) {
    warnings.push('CORS_ORIGINS is empty: browsers on other origins cannot call this API (fine when the web app is served from the same origin).');
  }
  if (cfg.isProduction && cfg.hsts === false) {
    warnings.push('HSTS is off: browsers will not be told to insist on HTTPS. Leave HSTS unset in production unless something in front of the server sends the header.');
  }
  if (cfg.isProduction && cfg.corsOrigins.some((o) => o === '*' || o.startsWith('http://'))) {
    warnings.push('CORS_ORIGINS has a wildcard (ignored) or a plain http:// origin: list https:// origins only.');
  }
  if (cfg.isProduction && cfg.trustProxy === false) {
    warnings.push('TRUST_PROXY is not set: behind a reverse proxy every client appears to come from the proxy address, so per-address limits are shared. Set TRUST_PROXY=1 when there is exactly one proxy in front.');
  }
  return warnings;
}
