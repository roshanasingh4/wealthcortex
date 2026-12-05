// The isolated workspace of a parallel run: a PostgreSQL schema of its own (prw_<run id>) holding a complete,
// empty copy of the database structure, built from the same migration files as the live one.
//
// Isolation guarantee: every statement a run executes goes through withWorkspace(), which opens a transaction
// and sets its search_path to the workspace schema ONLY. Unqualified table names therefore resolve to the
// workspace's own account, txn, tax_lot, price, ... tables and can never reach the live ones in `public`;
// and nothing in the rest of the application ever names a prw_ schema, so workspace accounts cannot appear
// in firm AUM, dashboards, fee runs, regulatory output or reports. There is no flag to forget to filter on.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../../db.js';
import { expand } from '../../migrate.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'migrations');
const SCHEMA = /^prw_[0-9]{1,12}$/;

export const schemaName = (runId) => {
  const n = Number(runId);
  if (!Number.isInteger(n) || n <= 0) throw new Error('Bad run id');
  return `prw_${n}`;
};
const checked = (schema) => {
  if (!SCHEMA.test(schema)) throw new Error('Not a parallel-run workspace');
  return schema;
};

/** Run fn(client) in a transaction that can only see the workspace schema. */
export async function withWorkspace(schema, fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`set local search_path to "${checked(schema)}"`);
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

export async function workspaceExists(schema) {
  const { rows } = await pool.query('select 1 from information_schema.schemata where schema_name = $1', [checked(schema)]);
  return rows.length > 0;
}

export async function dropWorkspace(schema) {
  await pool.query(`drop schema if exists "${checked(schema)}" cascade`);
}

/**
 * Create (or re-create, empty) the workspace: the migrations the live database has applied, in the same order,
 * run inside the new schema. Reference rows seeded by migrations (transaction types, security types, ledger
 * accounts, parameters) come with them; no client, account, security, price or transaction does.
 */
export async function createWorkspace(schema) {
  checked(schema);
  const applied = (await pool.query('select name from public.schema_migrations order by name')).rows.map((r) => r.name);
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`drop schema if exists "${schema}" cascade`);
    await client.query(`create schema "${schema}"`);
    await client.query(`set local search_path to "${schema}"`);
    for (const name of applied) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      try {
        await client.query(expand(fs.readFileSync(file, 'utf8')));
      } catch (err) {
        err.message = `Could not build the workspace (${name}): ${err.message}`;
        throw err;
      }
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return schema;
}
