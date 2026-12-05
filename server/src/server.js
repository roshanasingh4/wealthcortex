import { createApp } from './app.js';
import { checkConfig, config } from './config.js';
import { pool } from './db.js';
import { migrationStatus, setShuttingDown } from './lib/health.js';
import { installShutdown } from './lib/lifecycle.js';
import { captureConsole, log } from './lib/logger.js';
import { migrate } from './migrate.js';

// In production every line this process prints is one JSON object, including what modules print with console.
if (config.logFormat === 'json') captureConsole(log);

const refuse = (message) => {
  // One log line per line of the message, so that a list of problems stays readable in `docker logs`.
  for (const line of String(message).split('\n')) log.error(line);
  process.exit(1);
};

// Refuse to start with an unsafe configuration (see docs/security.md, docs/deploy.md) before touching the database.
try {
  for (const warning of checkConfig()) log.warn(`[security] ${warning}`);
} catch (err) {
  refuse(err.message);
}

if (config.migrateOnStart) {
  // Development (and installs that opt in with MIGRATE_ON_START=true): bring the database up to date here.
  await migrate(config.db, { log: (line) => log.info(line) });
} else {
  // Production: migrating is a step of its own, run with the owner role (npm run db:prepare -w server).
  // This process only checks, with its least-privilege role, that the step has been done.
  let status;
  try {
    status = await migrationStatus(pool);
  } catch (err) {
    refuse(`Cannot reach the database "${config.db.database}" on ${config.db.host}:${config.db.port} as "${config.db.user}": ${err.message}`);
  }
  if (status.pending.length) {
    refuse(`The database is ${status.pending.length} migration(s) behind this build (first: ${status.pending[0]}). Run the migration step, then start the server again: npm run db:prepare -w server (Docker Compose: docker compose run --rm migrate).`);
  }
  if (status.unknown.length) {
    log.warn(`The database has ${status.unknown.length} migration(s) this build does not know (first: ${status.unknown[0]}): it was migrated by a newer release. See "Rolling back" in docs/deploy.md.`);
  }
}

const app = await createApp();
const onListening = () => log.info(`WealthCortex API listening on http://${config.host || 'localhost'}:${config.port}${config.webDist ? ' (serving the web app)' : ''}`);
const server = config.host ? app.listen(config.port, config.host, onListening) : app.listen(config.port, onListening);
server.on('error', (err) => refuse(`Cannot listen on ${config.host || 'localhost'}:${config.port}: ${err.message}`));
// Slow or stalled clients must not hold connections open for ever.
server.requestTimeout = config.requestTimeoutMs;
server.headersTimeout = Math.min(60000, config.requestTimeoutMs);
server.keepAliveTimeout = 65000;

// SIGTERM (docker stop, a rolling restart) and Ctrl-C: stop taking traffic, let requests in flight finish, close the pool.
installShutdown(server, {
  timeoutMs: config.shutdownTimeoutMs,
  log: (line) => log.info(line),
  onStart: async () => {
    setShuttingDown();
    // The report scheduler's timer must not start new work during the drain.
    await import('./modules/reports/schedule.js').then((m) => m.stopScheduler?.()).catch(() => {});
  },
  closeResources: () => pool.end(),
});
