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
  return cfg;
}

export const config = loadConfig();

/**
 * Called before the server listens. Throws when the configuration is not safe for production,
 * and returns warnings worth printing otherwise.
 */
export function checkConfig(cfg = config) {
  const warnings = [];
  void cfg.jwtSecret; // throws in production when missing or weak
  if (cfg.usingDevSecret && !cfg.isTest) {
    warnings.push('JWT_SECRET is not set: using the built-in development secret. Anyone can forge sessions for this server. Never expose it beyond localhost.');
  }
  if (cfg.isProduction && !cfg.corsOrigins.length) {
    warnings.push('CORS_ORIGINS is empty: browsers on other origins cannot call this API (fine when the web app is served from the same origin).');
  }
  if (cfg.isProduction && cfg.trustProxy === false) {
    warnings.push('TRUST_PROXY is not set: behind a reverse proxy every client appears to come from the proxy address, so per-address limits are shared. Set TRUST_PROXY=1 when there is exactly one proxy in front.');
  }
  return warnings;
}
