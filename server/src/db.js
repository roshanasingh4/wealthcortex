import pg from 'pg';
import { config } from './config.js';
import { protectRow, revealRow } from './lib/sensitive.js';

// date -> 'YYYY-MM-DD' string, bigint -> number (ids), numeric stays a string.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  ...config.db,
  max: 10,
  // PG_STATEMENT_TIMEOUT_MS stops runaway statements (0 = no limit). Long jobs need a generous value.
  ...(config.statementTimeoutMs ? { statement_timeout: config.statementTimeoutMs } : {}),
});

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
