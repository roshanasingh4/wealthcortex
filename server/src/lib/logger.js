// Server logging. In production every line is one JSON object (time, level, message, request id, fields) so that a
// log collector can parse it; in development it stays plain text. Nothing here ever writes request bodies, query
// strings or headers, and whatever is passed in is scrubbed of passwords, tokens and client identifiers first.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import util from 'node:util';
import { config } from '../config.js';
import { redact } from './sensitive.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// Field names whose values never belong in a log, whatever they hold.
const SECRET_KEY = /pass(word|phrase|wd)?|secret|token|authori[sz]ation|cookie|api[_-]?key|jwt|data[_-]?key|credential|otp|totp|recovery/i;
// Things that look like credentials inside free text (error messages, stack traces).
const TEXT_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[redacted-token]'],
  [/\b(postgres(?:ql)?:\/\/[^:\s/@]+):[^@\s]+@/gi, '$1:[redacted]@'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|jwt_secret|wc_data_key|pgpassword)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1$2[redacted]'],
];

/** Free text with anything that looks like a credential replaced. */
export function scrubText(text) {
  let s = String(text);
  for (const [pattern, replacement] of TEXT_PATTERNS) s = s.replace(pattern, replacement);
  return s.length > 8000 ? `${s.slice(0, 8000)}… [cut]` : s;
}

/**
 * A copy of `value` that is safe to log: secrets removed by key name, client identifiers masked (lib/sensitive.js),
 * credentials inside strings replaced, errors reduced to name, message, code and stack.
 */
export function scrub(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (value instanceof Error) {
    return { name: value.name, message: scrubText(value.message), ...(value.code ? { code: String(value.code) } : {}), ...(value.stack ? { stack: scrubText(value.stack) } : {}) };
  }
  if (depth > 5) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrub(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY.test(k)) out[k] = '[redacted]';
    else if (v !== null && typeof v === 'object') out[k] = scrub(v, depth + 1);
    else {
      // lib/sensitive.js knows the columns that hold client identifiers: masked, hidden or dropped there.
      const safe = redact({ [k]: v });
      out[k] = k in safe ? scrub(safe[k], depth + 1) : '[redacted]';
    }
  }
  return out;
}

const requestStore = new AsyncLocalStorage();
/** The id of the request being handled on this async path, or null outside a request. */
export const currentRequestId = () => requestStore.getStore()?.id ?? null;

/**
 * A logger. `format` is 'json' (one object per line) or 'text'; `write` receives each finished line.
 * log.info('message', { fields }) — fields are scrubbed; the request id is added by itself inside a request.
 */
export function createLogger({ format = config.logFormat, level = config.logLevel, write = (line) => process.stdout.write(`${line}\n`), now = () => new Date() } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, message, fields) => {
    if (LEVELS[lvl] < threshold) return;
    const reqId = currentRequestId();
    const safe = fields === undefined ? {} : scrub(fields instanceof Error ? { err: fields } : fields);
    const msg = scrubText(message instanceof Error ? message.message : message);
    if (format === 'json') {
      // Fixed keys last so that a field cannot overwrite them.
      write(JSON.stringify({ ...safe, time: now().toISOString(), level: lvl, msg, ...(reqId ? { req_id: reqId } : {}) }));
    } else {
      const extra = Object.keys(safe).length ? ` ${util.inspect(safe, { depth: 4, breakLength: Infinity, compact: true })}` : '';
      write(`${lvl === 'info' ? '' : `[${lvl}] `}${msg}${extra}`);
    }
  };
  return {
    format,
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

export const log = createLogger();

/**
 * Route console.log/info/warn/error through a logger, so that modules which print with console (and the
 * error middleware, which prints stack traces) still produce one scrubbed JSON line per call. Returns a
 * function that puts the original console methods back.
 */
export function captureConsole(logger = log, target = console) {
  const original = { log: target.log, info: target.info, warn: target.warn, error: target.error };
  const via = (lvl) => (...args) => logger[lvl](util.format(...args.map((a) => (a instanceof Error ? a.stack || a.message : a))));
  target.log = via('info');
  target.info = via('info');
  target.warn = via('warn');
  target.error = via('error');
  return () => Object.assign(target, original);
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Express middleware. Gives every request an id (the caller's X-Request-Id when it is a plain token, a new one
 * otherwise), returns it in the X-Request-Id response header and makes it available to every log line written
 * while the request is handled. When `enabled`, writes one line per finished request: method, path without the
 * query string, status, duration, response size, client address and the signed-in user's id. Never bodies,
 * headers or query strings.
 */
export function requestLog({ logger = log, enabled = config.logRequests, quietPaths = ['/api/health', '/api/ready'] } = {}) {
  const quiet = new Set(quietPaths);
  return (req, res, next) => {
    const given = req.headers['x-request-id'];
    const id = typeof given === 'string' && SAFE_REQUEST_ID.test(given) ? given : crypto.randomUUID();
    req.id = id;
    res.set('X-Request-Id', id);
    if (enabled) {
      const started = process.hrtime.bigint();
      let done = false;
      const finish = (aborted) => {
        if (done) return;
        done = true;
        const path = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 300);
        // Probes arrive every few seconds; only the ones that fail are worth a line.
        if (quiet.has(path) && res.statusCode < 400 && !aborted) return;
        const fields = {
          method: req.method,
          path,
          status: res.statusCode,
          ms: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
          bytes: Number(res.getHeader('content-length')) || undefined,
          ip: req.ip || req.socket?.remoteAddress || undefined,
          user_id: req.user?.id,
          ...(aborted ? { aborted: true } : {}),
        };
        requestStore.run({ id }, () => logger[res.statusCode >= 500 ? 'error' : 'info']('request', fields));
      };
      res.on('finish', () => finish(false));
      res.on('close', () => finish(!res.writableFinished));
    }
    requestStore.run({ id }, next);
  };
}
