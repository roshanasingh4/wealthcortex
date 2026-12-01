import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// Shorthand available inside migration files.
const MACROS = {
  '/*audit*/':
    'created_at timestamptz not null default now(), created_by bigint, updated_at timestamptz not null default now(), updated_by bigint',
  '/*approval*/':
    "approval_status text not null default 'approved' check (approval_status in ('pending','approved','rejected')), approved_by bigint, approved_at timestamptz, rejection_reason text",
  '/*id*/': 'id bigint generated always as identity primary key',
};

export function expand(sql) {
  return Object.entries(MACROS).reduce((s, [k, v]) => s.split(k).join(v), sql);
}

export async function ensureDatabase(dbConfig = config.db) {
  const admin = new pg.Client({ ...dbConfig, database: 'postgres' });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('select 1 from pg_database where datname = $1', [dbConfig.database]);
    if (!rowCount) await admin.query(`create database "${dbConfig.database}"`);
  } finally {
    await admin.end();
  }
}

export async function migrate(dbConfig = config.db, { log = () => {} } = {}) {
  await ensureDatabase(dbConfig);
  const client = new pg.Client(dbConfig);
  await client.connect();
  try {
    await client.query('select pg_advisory_lock(727274)');
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    // WC_MIGRATION_PREFIXES=00,02 applies only files whose number starts with one of those two digits
    // (00x foundation, 02x fees, ...). Used when several people test in parallel; leave unset normally.
    const prefixes = process.env.WC_MIGRATION_PREFIXES ? process.env.WC_MIGRATION_PREFIXES.split(',').map((s) => s.trim()) : null;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).filter((f) => !prefixes || prefixes.includes(f.slice(0, 2))).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = expand(fs.readFileSync(path.join(dir, f), 'utf8'));
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [f]);
        await client.query('commit');
        log(`applied ${f}`);
      } catch (err) {
        await client.query('rollback');
        err.message = `${f}: ${err.message}`;
        throw err;
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock(727274)').catch(() => {});
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate(config.db, { log: console.log })
    .then(() => console.log(`database "${config.db.database}" is up to date`))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
