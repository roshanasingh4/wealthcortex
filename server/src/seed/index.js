// Demo data: makes a fresh install look like a small working firm. See README.md in this folder.
//
//   npm run db:seed -w server                 refuses when the database already has accounts (or users, a firm, securities)
//   npm run db:seed -w server -- --reset      empties every non-reference table first
//
//   NODE_ENV=production                       refused, unless --allow-production is passed AND SEED_PASSWORD is set to a
//                                             strong password of your own (the demo sign-ins include an administrator)
//
// Environment: SEED_AS_OF (YYYY-MM-DD, default: the last business day before today), SEED_PROFILE (full | tiny),
// SEED_PASSWORD (default demo-password), SEED_NUMBER (the random seed, default 20240501).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { pool } from '../db.js';
import { addDays, addMonths, isDate, isWeekend } from '../lib/dates.js';
import { passwordProblem } from '../lib/password.js';
import { migrate } from '../migrate.js';
import { accountValue } from '../modules/valuation/service.js';
import { seedClients, seedCommitments, seedNotesAndTasks } from './clients.js';
import { buildPlan, holidayDates, seedOrg, seedPrices, seedSecurities } from './masters.js';
import { runProcessing, seedAlerts, seedImports, seedPendingCorporateActions, seedReconciliation, seedReports } from './operations.js';
import { makeRng } from './rng.js';
import { closeAndSuspend, runStory, seedFeeTemplates } from './story.js';
import { reviewConstraints, seedTrading } from './trading.js';
import { businessDays, inr, optional, startApi } from './util.js';

export const PROFILES = {
  // about 34 accounts and two years of history
  full: { name: 'full', months: 24, equities: 45, funds: 8, bonds: 6, deposits: 3, pendingSecurities: 3, groups: 14, owners: 22, accounts: 31, closed: 1, pending: 2, buildDays: 15, turnover: [12, 18], processingDays: 15 },
  // three accounts, eight listed equities (plus one of each other instrument) and three months: for the test
  tiny: { name: 'tiny', months: 3, equities: 8, funds: 3, bonds: 3, deposits: 1, pendingSecurities: 1, groups: 2, owners: 3, accounts: 3, closed: 0, pending: 0, buildDays: 6, turnover: [9, 13], processingDays: 4 },
};

const MAJOR_TABLES = [
  'app_user', 'staff', 'strategy', 'security', 'price', 'benchmark_value', 'family_group', 'owner', 'account', 'txn', 'ledger_entry', 'tax_lot', 'lot_closure', 'capital_flow',
  'corporate_action', 'corporate_action_application', 'income_accrual', 'fee_run', 'invoice', 'fee_accrual', 'position_daily', 'account_value_daily', 'return_series',
  'processing_step_run', 'job_run', 'import_batch', 'import_row', 'recon_run', 'recon_break', 'alert_rule', 'alert_event', 'note', 'task', 'report_pack', 'report_schedule', 'report_run',
  'model', 'model_version', 'model_assignment', 'constraint_rule', 'constraint_breach', 'rebalance_run', 'rebalance_proposal', 'trade_order', 'order_block', 'deal', 'systematic_plan',
];

export class SeedRefused extends Error {}

export const DEMO_PASSWORD = 'demo-password';

/**
 * The demo sign-ins share one password and include an administrator, so seeding is a way to plant well-known
 * credentials. In production it is refused unless explicitly allowed, and then only with a strong password that
 * was set on purpose. Returns the warnings to print; throws SeedRefused otherwise.
 */
export function checkSeedSafety({ production, allowProduction, password, passwordIsExplicit }) {
  const warnings = [];
  if (production) {
    if (!allowProduction) {
      throw new SeedRefused('Refusing to seed demo data with NODE_ENV=production. Demo data creates sign-ins (one of them an administrator) that share one password. If this really is what you want, pass --allow-production and set SEED_PASSWORD.');
    }
    if (!passwordIsExplicit || password === DEMO_PASSWORD) {
      throw new SeedRefused('Seeding with NODE_ENV=production needs SEED_PASSWORD set to a password of your own; the default demo password is never used there.');
    }
    const problem = passwordProblem(password, { roles: ['admin'] });
    if (problem) throw new SeedRefused(`SEED_PASSWORD is not strong enough for production: ${problem}`);
    warnings.push('Seeding a PRODUCTION database with demo data. Every demo sign-in shares SEED_PASSWORD: change or deactivate them before real use.');
  } else if (password === DEMO_PASSWORD) {
    warnings.push(`Demo sign-ins use the well-known password "${DEMO_PASSWORD}". Never expose this database or server beyond your own machine.`);
  }
  return warnings;
}

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** The as-of date: SEED_AS_OF moved back to a business day if needed, else the last business day before today. */
export function resolveAsOf(value) {
  if (value && !isDate(value)) throw new Error(`SEED_AS_OF must be a date (YYYY-MM-DD), got "${value}"`);
  let d = value || addDays(localToday(), -1);
  const isHoliday = (x) => holidayDates(x, x).length > 0;
  while (isWeekend(d) || isHoliday(d)) d = addDays(d, -1);
  return d;
}

/** Empty every table that is not reference data (the same rule as resetDb in test/helpers.js). */
export async function resetDatabase(db = pool) {
  const { rows } = await db.query(`
    select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'schema_migrations'
      and coalesce(obj_description(c.oid, 'pg_class'), '') <> 'reference'`);
  if (rows.length) await db.query(`truncate ${rows.map((r) => `"${r.name}"`).join(', ')} restart identity cascade`);
}

/** Rows per table for every table in the database. */
export async function rowCounts(db = pool) {
  const { rows } = await db.query("select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1");
  const out = {};
  for (const r of rows) out[r.name] = (await db.query(`select count(*)::int as n from "${r.name}"`)).rows[0].n;
  return out;
}

/** Net value of every account on a date, added up, as a 2-decimal string. */
export async function totalAum(asOf, db = pool) {
  const ids = (await db.query('select id from account order by id')).rows.map((r) => r.id);
  if (!ids.length) return '0.00';
  const rows = await accountValue(db, ids, asOf);
  const cents = rows.reduce((s, r) => s + BigInt(Math.round(Number(r.net_value) * 100)), 0n);
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

let apiPromise = null;
async function api() {
  if (!apiPromise) {
    apiPromise = (async () => {
      process.env.WC_DISABLE_SCHEDULER = process.env.WC_DISABLE_SCHEDULER || '1';
      const { createApp } = await import('../app.js');
      return startApi(await createApp());
    })();
  }
  return apiPromise;
}
export async function stopApi() {
  if (!apiPromise) return;
  const a = await apiPromise;
  apiPromise = null;
  await a.close();
}

/**
 * Seed the database named by the environment (PGDATABASE, or WC_TEST_DB under vitest).
 * @returns { as_of, profile, elapsed_ms, counts (rows per table), aum, logins, password, problems }
 * @throws SeedRefused when the database already has accounts (or users, a firm or securities) and `reset` is false
 */
export async function runSeed({
  reset = false, profile: profileName = process.env.SEED_PROFILE || 'full', asOf: asOfInput = process.env.SEED_AS_OF,
  password: passwordInput, seed = Number(process.env.SEED_NUMBER) || 20240501, log = console.log,
  allowProduction = false, production = process.env.NODE_ENV === 'production',
} = {}) {
  const started = Date.now();
  const passwordIsExplicit = !!(passwordInput || process.env.SEED_PASSWORD);
  const password = passwordInput || process.env.SEED_PASSWORD || DEMO_PASSWORD;
  // Before anything is touched (also before a --reset empties the database).
  for (const warning of checkSeedSafety({ production, allowProduction, password, passwordIsExplicit })) log(`WARNING: ${warning}`);
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`Unknown SEED_PROFILE "${profileName}" (use full or tiny)`);
  const asOf = resolveAsOf(asOfInput);
  const say = (line) => log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${line}`);

  await migrate(config.db);
  if (!reset) {
    // Accounts mean somebody's data. Users, a firm or securities without accounts mean a database that is being set up
    // by hand; seeding on top of either would mix the two, so both need an explicit --reset.
    const found = [];
    for (const [table, label] of [['account', 'accounts'], ['app_user', 'users'], ['firm', 'firm records'], ['security', 'securities']]) {
      const n = (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n;
      if (n) found.push(`${n} ${label}`);
    }
    if (found.length) {
      throw new SeedRefused(`The database "${config.db.database}" already has ${found.join(', ')}. Run again with --reset to empty it and seed afresh (this deletes everything except reference data).`);
    }
  }
  say(`seeding "${config.db.database}": profile ${profile.name}, as of ${asOf}${reset ? ', after a reset' : ''}`);
  if (reset) await resetDatabase(pool);

  const histStart = addMonths(asOf, -profile.months);
  const holidayRows = holidayDates(addDays(histStart, -10), addDays(asOf, 90), new Set([asOf]));
  const holidays = new Set(holidayRows.map((h) => h.date));
  const days = businessDays(histStart, asOf, holidays);
  const S = {
    db: pool, api: await api(), profile, asOf, histStart, days, n: days.length, dayIndex: new Map(days.map((d, i) => [d, i])), holidays, holidayRows,
    rng: makeRng(seed), password, log: say, problems: [],
    counts: { transactions: 0, corporateActions: 0, corporateActionAccounts: 0, feeRuns: 0, feeRunsPosted: 0, invoices: 0, importedTransactions: 0 },
  };

  await seedOrg(S);
  buildPlan(S);
  await seedSecurities(S);
  await seedPrices(S);
  await seedClients(S);
  await seedFeeTemplates(S);
  await seedCommitments(S);
  await runStory(S);
  await seedPendingCorporateActions(S);
  await seedImports(S);
  await seedTrading(S);
  await runProcessing(S);
  await optional(S, 'alerts', () => seedAlerts(S));
  await optional(S, 'reconciliation', () => seedReconciliation(S));
  await reviewConstraints(S);
  await seedNotesAndTasks(S);
  await closeAndSuspend(S);
  await optional(S, 'reports', () => seedReports(S));

  const counts = await rowCounts(pool);
  const aum = await totalAum(asOf, pool);
  const logins = Object.values(S.users).map((u) => ({ login: u.login, roles: u.roles }));
  const elapsed = Date.now() - started;

  say('done');
  log('');
  log(`Demo data for ${S.org.firm.name}, as of ${asOf} (history from ${histStart}, ${days.length} business days)`);
  log(`  ${counts.account} accounts, ${counts.owner} owners, ${counts.family_group} family groups; ${counts.security} securities; ${counts.price.toLocaleString('en-US')} prices`);
  log(`  ${counts.txn.toLocaleString('en-US')} transactions, ${counts.tax_lot.toLocaleString('en-US')} tax lots, ${counts.ledger_entry.toLocaleString('en-US')} ledger entries`);
  log(`  ${counts.corporate_action} corporate actions, ${counts.fee_run} fee runs (${counts.invoice} invoices), ${counts.alert_event} alert events, ${counts.report_run} stored reports`);
  log(`  assets under management: INR ${inr(Number(aum))} (${aum})`);
  if (S.negativeCashAccount) log(`  left on purpose for the work queues: account ${S.negativeCashAccount.code} is overdrawn; two securities have stale prices and one has none`);
  // A password somebody chose is not repeated on the screen or in logs.
  log(`  sign in with any of: ${logins.map((u) => u.login).join(', ')}   password: ${password === DEMO_PASSWORD ? password : 'the SEED_PASSWORD you set'}`);
  if (password === DEMO_PASSWORD) log(`  WARNING: these sign-ins share the well-known password "${DEMO_PASSWORD}". Keep this database on your own machine.`);
  if (S.problems.length) {
    log(`  ${S.problems.length} problem(s) noted:`);
    for (const p of S.problems) log(`   - ${p}`);
  }
  log(`  finished in ${(elapsed / 1000).toFixed(1)}s`);

  return {
    as_of: asOf, hist_start: histStart, profile: profile.name, elapsed_ms: elapsed, counts, aum, logins, password, problems: S.problems,
    negative_cash_account_id: S.negativeCashAccount?.id ?? null, major: Object.fromEntries(MAJOR_TABLES.filter((t) => t in counts).map((t) => [t, counts[t]])),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const profileArg = args.find((a) => a.startsWith('--profile='))?.split('=')[1];
  runSeed({ reset: args.includes('--reset'), allowProduction: args.includes('--allow-production'), ...(profileArg ? { profile: profileArg } : {}) })
    .then(async () => {
      await stopApi();
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error(err instanceof SeedRefused ? err.message : err);
      await stopApi().catch(() => {});
      await pool.end().catch(() => {});
      process.exit(err instanceof SeedRefused ? 2 : 1);
    });
}
