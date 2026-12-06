import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { config } from './config.js';
import { protectRow, revealRow } from './lib/sensitive.js';

// date -> 'YYYY-MM-DD' string, bigint -> number (ids), numeric stays a string.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

const envInt = (name, fallback, min = 0) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
};

/**
 * Pool sizing and timeouts (see "Database connections" in docs/performance.md). All in milliseconds, 0 = no limit.
 *   PG_POOL_MAX                      connections this process may hold (default 20). Instances x this must stay
 *                                    below the server's max_connections with room for psql, backups and migrations.
 *   PG_STATEMENT_TIMEOUT_MS          one statement may run this long (default 5 minutes; the slowest statement
 *                                    of the nightly run at 10,000 accounts takes seconds, not minutes).
 *   PG_IDLE_IN_TX_TIMEOUT_MS         a transaction may sit idle between statements this long before the server
 *                                    ends the session and frees its locks (default 5 minutes).
 *   PG_LOCK_TIMEOUT_MS               waiting for a row or table lock (default 0 = wait: postings to one account queue
 *                                    behind each other and behind a batch that holds the account).
 *   PG_POOL_ACQUIRE_TIMEOUT_MS       waiting for a free connection before the request fails instead of hanging
 *                                    (default 30 seconds).
 *   PG_POOL_IDLE_MS                  an unused connection is closed after this long (default 30 seconds).
 */
export const poolSettings = Object.freeze({
  max: envInt('PG_POOL_MAX', 20, 1),
  statementTimeoutMs: process.env.PG_STATEMENT_TIMEOUT_MS === undefined || process.env.PG_STATEMENT_TIMEOUT_MS === '' ? 300000 : config.statementTimeoutMs,
  idleInTransactionTimeoutMs: envInt('PG_IDLE_IN_TX_TIMEOUT_MS', 300000),
  lockTimeoutMs: envInt('PG_LOCK_TIMEOUT_MS', 0),
  acquireTimeoutMs: envInt('PG_POOL_ACQUIRE_TIMEOUT_MS', 30000),
  idleMs: envInt('PG_POOL_IDLE_MS', 30000),
});

export const pool = new pg.Pool({
  ...config.db,
  max: poolSettings.max,
  idleTimeoutMillis: poolSettings.idleMs,
  ...(poolSettings.acquireTimeoutMs ? { connectionTimeoutMillis: poolSettings.acquireTimeoutMs } : {}),
  ...(poolSettings.statementTimeoutMs ? { statement_timeout: poolSettings.statementTimeoutMs } : {}),
  ...(poolSettings.idleInTransactionTimeoutMs ? { idle_in_transaction_session_timeout: poolSettings.idleInTransactionTimeoutMs } : {}),
  ...(poolSettings.lockTimeoutMs ? { lock_timeout: poolSettings.lockTimeoutMs } : {}),
});

// ---- query accounting ----
// How many statements ran and how long the process waited for them: in total (dbStats) and per piece of work
// (trackQueries). Tests use the counts to catch a query-per-row loop coming back; the load test uses the times
// to split a request into database time and application time. Counting costs two clock reads per statement.

export const dbStats = { queries: 0, ms: 0 };
const tracker = new AsyncLocalStorage();

function counted(original) {
  return function countedQuery(...args) {
    const store = tracker.getStore();
    const started = performance.now();
    const done = () => {
      const ms = performance.now() - started;
      dbStats.queries += 1;
      dbStats.ms += ms;
      if (store) { store.queries += 1; store.ms += ms; }
    };
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = (...result) => { done(); last(...result); };
      return original.apply(this, args);
    }
    const out = original.apply(this, args);
    if (!out || typeof out.then !== 'function') return out;
    return out.then((result) => { done(); return result; }, (err) => { done(); throw err; });
  };
}

// pool.query() is counted here, in the caller's context. A client handed out by pool.connect() counts its own
// statements until it is released; the callback form of connect() (which pool.query uses inside) is untouched.
const poolQuery = pool.query;
pool.query = counted(function (...args) { return poolQuery.apply(pool, args); });
const poolConnect = pool.connect;
pool.connect = function connect(callback) {
  if (typeof callback === 'function') return poolConnect.call(pool, callback);
  return poolConnect.call(pool).then((client) => {
    const rawQuery = client.query;
    const rawRelease = client.release;
    client.query = counted(rawQuery);
    client.release = function release(...args) {
      client.query = rawQuery;
      client.release = rawRelease;
      return rawRelease.apply(client, args);
    };
    return client;
  });
};

/** Run fn and report the statements it (and everything it awaits) ran: { result, queries, ms }. */
export async function trackQueries(fn) {
  const store = { queries: 0, ms: 0 };
  const result = await tracker.run(store, fn);
  return { result, queries: store.queries, ms: store.ms };
}

/**
 * Express middleware for load tests (mounted only when WC_SERVER_TIMING=1): adds
 * `Server-Timing: db;dur=<ms waiting for the database>;desc="<statements>", total;dur=<ms>` to every response.
 */
export function serverTiming() {
  return (req, res, next) => {
    const store = { queries: 0, ms: 0 };
    const started = performance.now();
    const writeHead = res.writeHead;
    res.writeHead = function timedWriteHead(...args) {
      if (!res.headersSent) res.setHeader('Server-Timing', `db;dur=${store.ms.toFixed(1)};desc="${store.queries}", total;dur=${(performance.now() - started).toFixed(1)}`);
      return writeHead.apply(this, args);
    };
    tracker.run(store, next);
  };
}

// Table and column names are spliced into SQL by insert() and update(); they must be plain identifiers.
const IDENT = /^[a-z_][a-z0-9_]*$/;
function assertIdentifiers(table, keys) {
  if (!IDENT.test(table)) throw new Error('Unsafe table name');
  for (const k of keys) if (!IDENT.test(k)) throw new Error('Unsafe column name');
}

/** Run one statement on the pool. */
export function query(sql, params) {
  return pool.query(sql, params);
}

/** Run fn inside a transaction. fn receives a client with .query(). */
export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** First row or null. */
export async function one(db, sql, params) {
  const { rows } = await db.query(sql, params);
  return rows[0] ?? null;
}

/** All rows. */
export async function many(db, sql, params) {
  const { rows } = await db.query(sql, params);
  return rows;
}

/** Insert a plain object into a table and return the row. */
export async function insert(db, table, values) {
  // Encrypted columns (lib/sensitive.js) are encrypted on the way in; the row that comes back is readable again.
  const data = protectRow(table, values);
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  assertIdentifiers(table, keys);
  if (keys.length === 0) return one(db, `insert into ${table} default values returning *`);
  const cols = keys.map((k) => `"${k}"`).join(', ');
  const vals = keys.map((_, i) => `$${i + 1}`).join(', ');
  return revealRow(table, await one(db, `insert into ${table} (${cols}) values (${vals}) returning *`, keys.map((k) => data[k])));
}

/** Update a row by id and return it. */
export async function update(db, table, id, values) {
  const data = protectRow(table, values);
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  assertIdentifiers(table, keys);
  if (keys.length === 0) return revealRow(table, await one(db, `select * from ${table} where id = $1`, [id]));
  const sets = keys.map((k, i) => `"${k}" = $${i + 2}`).join(', ');
  return revealRow(table, await one(db, `update ${table} set ${sets}, updated_at = now() where id = $1 returning *`, [id, ...keys.map((k) => data[k])]));
}
