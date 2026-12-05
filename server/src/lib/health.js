// Liveness and readiness. /api/health says "the process is up"; /api/ready says "send it traffic": the database
// answers, every migration shipped with this build has been applied, and the server is not shutting down.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/** Migration files shipped with this build, in the order they are applied. */
export const migrationFiles = (dir = migrationsDir) => fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

/**
 * Compare the files of this build with what the database has applied.
 * `pending`: shipped but not applied (run the migration step). `unknown`: applied but not shipped (the database
 * is ahead of this build, as after rolling the application back without restoring the database).
 */
export async function migrationStatus(db, files = migrationFiles()) {
  let applied;
  try {
    applied = (await db.query('select name from schema_migrations')).rows.map((r) => r.name);
  } catch (err) {
    if (err.code !== '42P01') throw err; // no schema_migrations table: nothing has been applied yet
    applied = [];
  }
  const done = new Set(applied);
  const shipped = new Set(files);
  return { pending: files.filter((f) => !done.has(f)), unknown: applied.filter((f) => !shipped.has(f)).sort() };
}

let shuttingDown = false;
/** Called when the server starts to shut down: readiness fails from then on so the proxy stops sending requests. */
export const setShuttingDown = (value = true) => { shuttingDown = value; };
export const isShuttingDown = () => shuttingDown;

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Why the server should not get traffic, or null when it is ready. The answer is public, so it is one of three
 * fixed words; the detail goes to `onProblem` (the server log).
 */
export async function readinessProblem(db, { files, timeoutMs = 3000, onProblem = () => {} } = {}) {
  if (shuttingDown) return 'shutting_down';
  let status;
  try {
    status = await withTimeout(migrationStatus(db, files), timeoutMs);
  } catch (err) {
    onProblem(`readiness: database not reachable: ${err.message}`);
    return 'database_unreachable';
  }
  if (status.pending.length) {
    onProblem(`readiness: ${status.pending.length} migration(s) not applied, first ${status.pending[0]}`);
    return 'migrations_pending';
  }
  return null;
}

/**
 * GET /api/ready. 200 { ok: true } or 503 { ok: false, reason }. A good answer is reused for `ttlMs` so that
 * probes (and anyone else: the route needs no sign-in) cannot turn into a stream of database queries.
 */
export function readyHandler(db, { ttlMs = 2000, timeoutMs = 3000, onProblem = () => {}, now = Date.now } = {}) {
  let goodUntil = 0;
  let lastReported = null;
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!shuttingDown && now() < goodUntil) return res.json({ ok: true });
    const problem = await readinessProblem(db, { timeoutMs, onProblem: (m) => { if (m !== lastReported) onProblem(m); lastReported = m; } });
    if (!problem) {
      goodUntil = now() + ttlMs;
      lastReported = null;
      return res.json({ ok: true });
    }
    goodUntil = 0;
    res.status(503).json({ ok: false, reason: problem });
  };
}
