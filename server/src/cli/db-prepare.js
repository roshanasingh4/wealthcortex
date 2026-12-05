// The migration step, run with the database OWNER role before a release is started:
//
//   npm run db:prepare -w server            (PGUSER / PGPASSWORD = the owner role)
//   docker compose -f docker-compose.prod.yml run --rm migrate
//
// 1. applies pending migrations;
// 2. when WC_APP_DB_USER is set, makes sure that role exists and holds exactly what the running server needs:
//    read and write rows, nothing else. It cannot change the schema, cannot truncate, can only add to the
//    append-only tables (audit_log, security_event) and can only read schema_migrations.
//    WC_APP_DB_PASSWORD (optional) sets or rotates its password; without it the role must already exist.
//
// Safe to run again at any time: every statement is idempotent.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../config.js';
import { migrate } from '../migrate.js';

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Create (or re-password) the application role and grant it the least it needs. `client` is connected as the owner. */
export async function grantAppRole(client, { role, password = null, log = () => {} }) {
  if (!ROLE_NAME.test(role)) throw new Error(`WC_APP_DB_USER must be a plain lower-case role name (got "${role}")`);
  const { rows: [me] } = await client.query('select current_user as owner, current_database() as db');
  if (role === me.owner) throw new Error(`WC_APP_DB_USER ("${role}") is the role running the migrations. The application role must be a different, less privileged one.`);
  const run = async (template, ...args) => {
    if (!args.length) return client.query(template);
    // format() quotes identifiers (%I) and literals (%L) in the database, so nothing is spliced by hand.
    const { rows: [{ sql }] } = await client.query(`select format($1, ${args.map((_, i) => `$${i + 2}::text`).join(', ')}) as sql`, [template, ...args]);
    await client.query(sql);
  };
  const exists = (await client.query('select 1 from pg_roles where rolname = $1', [role])).rowCount > 0;
  if (!exists && !password) throw new Error(`The role "${role}" does not exist and WC_APP_DB_PASSWORD is not set. Set it so the role can be created, or create the role yourself.`);
  if (!exists) {
    await run('create role %I login password %L nosuperuser nocreatedb nocreaterole noinherit', role, password);
    log(`created role ${role}`);
  } else if (password) {
    await run('alter role %I login password %L nosuperuser nocreatedb nocreaterole', role, password);
  }
  await run('grant connect on database %I to %I', me.db, role);
  await run('revoke create on schema public from public');
  await run('revoke all on schema public from %I', role);
  await run('grant usage on schema public to %I', role);
  await run('revoke all on all tables in schema public from %I', role);
  await run('grant select, insert, update, delete on all tables in schema public to %I', role);
  await run('grant usage, select on all sequences in schema public to %I', role);
  // Append-only tables are found by their trigger, so a table protected by a later migration is covered too.
  const { rows: appendOnly } = await client.query(`
    select distinct c.relname as name from pg_trigger t
    join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid
    where n.nspname = 'public' and p.proname = 'wc_append_only' and not t.tgisinternal order by 1`);
  for (const { name } of appendOnly) await run('revoke update, delete on %I from %I', name, role);
  await run('revoke insert, update, delete on schema_migrations from %I', role);
  // Tables a later migration creates get the same rights even before this step is run again.
  await run('alter default privileges in schema public grant select, insert, update, delete on tables to %I', role);
  await run('alter default privileges in schema public grant usage, select on sequences to %I', role);
  log(`granted row access to ${role} (append-only: ${appendOnly.map((t) => t.name).join(', ') || 'none'})`);
  return { role, appendOnly: appendOnly.map((t) => t.name) };
}

export async function prepare({ dbConfig = config.db, env = process.env, log = console.log } = {}) {
  await migrate(dbConfig, { log });
  log(`database "${dbConfig.database}" is up to date`);
  if (!env.WC_APP_DB_USER) {
    log('WC_APP_DB_USER is not set: no application role was created or granted (the server would run as the owner role)');
    return;
  }
  const client = new pg.Client(dbConfig);
  await client.connect();
  try {
    await client.query('begin');
    await grantAppRole(client, { role: env.WC_APP_DB_USER, password: env.WC_APP_DB_PASSWORD || null, log });
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  prepare().catch((err) => {
    // The statement that sets the role's password must never be echoed back with an error.
    console.error(String(err.message).replace(/password\s+'[^']*'/gi, "password '[redacted]'"));
    process.exit(1);
  });
}
