// HTTP hardening shared by the whole API: response headers, CORS, rate limits and the security event log.
import { config } from '../config.js';
import { query } from '../db.js';
import { HttpError } from '../http.js';

/** Headers for every API response. The API only ever returns JSON or file downloads, so nothing may render or be framed. */
export function securityHeaders(cfg = config) {
  return (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox",
      'Cross-Origin-Resource-Policy': cfg.corsOrigins.length ? 'cross-origin' : 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'X-Permitted-Cross-Domain-Policies': 'none',
      // Client data must not be kept by browsers or intermediaries.
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
    if (cfg.hsts) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

/**
 * CORS, closed by default: without CORS_ORIGINS no cross-origin headers are sent at all. Origins on the list
 * may send the Authorization header. Cookies are never used, so credentials are not allowed.
 */
export function cors(cfg = config) {
  const allowed = new Set(cfg.corsOrigins.filter((o) => o !== '*')); // a wildcard is never honoured
  return (req, res, next) => {
    const origin = req.headers.origin;
    res.vary('Origin');
    const ok = origin && allowed.has(origin);
    if (ok) {
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'Content-Disposition, Retry-After' });
    }
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      if (!ok) return res.status(403).json({ error: { code: 'forbidden', message: 'This origin may not call the API' } });
      res.set({
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
        'Access-Control-Max-Age': '600',
      });
      return res.status(204).end();
    }
    next();
  };
}

/**
 * Fixed-window counter kept in memory (per process; several API processes each count on their own).
 * `hit(key)` counts one event and returns { allowed, retryAfter } (seconds).
 */
export function createLimiter({ windowMs, max, maxKeys = 50000 }) {
  const hits = new Map();
  const limitOf = () => (typeof max === 'function' ? max() : max);
  const windowOf = () => (typeof windowMs === 'function' ? windowMs() : windowMs);
  const prune = (now) => {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    // Under a flood of distinct keys, drop the oldest rather than grow without bound.
    while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
  };
  return {
    hit(key, now = Date.now()) {
      if (hits.size >= maxKeys) prune(now);
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowOf() };
        hits.delete(key);
        hits.set(key, entry);
      }
      entry.count += 1;
      return { allowed: entry.count <= limitOf(), retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    },
    /** Forget a key (after a success, so that honest users are not held back by earlier typos). */
    clear(key) { hits.delete(key); },
    reset() { hits.clear(); },
    get size() { return hits.size; },
  };
}

export const tooMany = (retryAfter) => Object.assign(new HttpError(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again'), { retryAfter });

/** Address of the caller. Honours X-Forwarded-For only as far as TRUST_PROXY allows (Express does that for req.ip). */
export const clientIp = (req) => req?.ip || req?.socket?.remoteAddress || null;

/**
 * Record something an auditor may want to see that is not a change to a record: a failed sign-in, a lockout,
 * a refused action, a rate limit. Never throws and never blocks the request; never give it secrets.
 */
export function securityEvent(kind, { req = null, user = null, login = null, detail = null } = {}) {
  const u = user ?? req?.user ?? null;
  const path = req ? String(req.originalUrl || req.url || '').split('?')[0].slice(0, 300) : null;
  return query(
    'insert into security_event (kind, user_id, login, ip, method, path, detail) values ($1, $2, $3, $4, $5, $6, $7)',
    [kind, u?.id ?? null, login ? String(login).slice(0, 200) : u?.login ?? null, clientIp(req), req?.method ?? null, path, detail ? JSON.stringify(detail) : null],
  ).catch((err) => {
    if (!config.isTest) console.error(`[security] could not record ${kind}: ${err.message}`);
  });
}
