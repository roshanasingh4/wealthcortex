// Scale data generator: builds an invented firm of any size in a scratch database, for load tests.
//
//   npm run loadgen -w server -- --db wealthcortex_load_s --accounts 500 --securities 300 --years 3
//   npm run loadgen -w server -- --db wealthcortex_load_m --accounts 2000 --securities 800 --years 4
//   npm run loadgen -w server -- --db wealthcortex_load_l --accounts 10000 --securities 2000 --years 5
//
// Options: --seed N (default 20240501), --as-of YYYY-MM-DD (default: the last business day before today),
// --txn-per-year N (trades per account per year, default 22; income, fees and flows come on top), --verify N
// (accounts replayed through the real posting service, default 25), --daily-years Y (how many years of daily
// valuations and returns to build with the real batch, default: all; 0 = none), --keep (do not drop an existing
// database of that name first), --verify-only (generate nothing: apply pending migrations to an existing scratch
// database and replay the same --verify sample through the posting service as it is now; a database that the
// benchmark's write suites have changed is refused).
//
// Safety: the database name must start with "wealthcortex_load_"; it is dropped and created again. The dev
// database is never touched, and the generator refuses to run with NODE_ENV=production. Every name, code,
// identifier and figure is invented. The sign-ins it creates share LOADGEN_PASSWORD (default below), which is
// why this is for a scratch database on your own machine only.
//
// How it stays honest: writing millions of transactions one at a time through postTransaction would take hours,
// so transactions are generated in date order in memory, their amounts come from the posting service's own
// `computeAmounts`, and lots, closures, ledger entries and capital flows come from the engine's own `applyTxn`,
// then everything is inserted in bulk. Afterwards a sample of accounts is replayed, transaction by transaction,
// through the real `postTransaction` into shadow accounts and every stored column is compared; the shadow copies
// are rolled back. Daily valuations and returns are then built by the real performance batch.
// See docs/performance.md.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DB_PREFIX = 'wealthcortex_load_';
export const LOADGEN_PASSWORD = 'loadgen-scratch-pass';

export function parseArgs(argv) {
  const out = { accounts: 500, securities: 300, years: 3, seed: 20240501, 'txn-per-year': 22, verify: 25, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument "${a}"`);
    const [key, inline] = a.slice(2).split('=');
    if (key === 'keep' || key === 'verify-only') { out[key] = true; continue; }
    const value = inline ?? argv[i += 1];
    if (value === undefined) throw new Error(`--${key} needs a value`);
    out[key] = ['db', 'as-of'].includes(key) ? value : Number(value);
    if (!['db', 'as-of'].includes(key) && !Number.isFinite(out[key])) throw new Error(`--${key} must be a number`);
  }
  return out;
}

/** Why the generator must not run, or null. Exported for the test. */
export function refusal(args, env = process.env) {
  if (env.NODE_ENV === 'production') return 'Refusing to run with NODE_ENV=production: the load generator drops and fills a database with invented data.';
  if (!args.db) return `Name the scratch database: --db ${DB_PREFIX}<name>`;
  if (!/^wealthcortex_load_[a-z0-9_]{1,40}$/.test(args.db)) return `The database must be named ${DB_PREFIX}<name> (lower-case letters, digits, underscores). "${args.db}" is refused so that a real database can never be dropped by mistake.`;
  if (!(args.accounts >= 1 && args.accounts <= 200000)) return '--accounts must be between 1 and 200000';
  if (!(args.securities >= 20 && args.securities <= 20000)) return '--securities must be between 20 and 20000';
  if (!(args.years >= 0.2 && args.years <= 15)) return '--years must be between 0.2 and 15';
  return null;
}

const SECTORS = ['Financials', 'Information Technology', 'Healthcare', 'Consumer Staples', 'Consumer Discretionary', 'Industrials', 'Energy and Utilities', 'Materials', 'Telecom and Media', 'Real Estate'];
const SECTOR_WORDS = {
  Financials: ['Bank', 'Finance', 'Capital', 'Insurance', 'Housing Finance'], 'Information Technology': ['Software', 'Infotech', 'Systems', 'Digital', 'Technologies'],
  Healthcare: ['Pharma', 'Lifesciences', 'Hospitals', 'Diagnostics', 'Biotech'], 'Consumer Staples': ['Foods', 'Agro', 'Dairy', 'Beverages', 'Consumer'],
  'Consumer Discretionary': ['Motors', 'Retail', 'Apparel', 'Hotels', 'Appliances'], Industrials: ['Engineering', 'Electricals', 'Logistics', 'Infra', 'Machines'],
  'Energy and Utilities': ['Power', 'Petrochem', 'Gas', 'Renewables', 'Energy'], Materials: ['Cement', 'Steel', 'Chemicals', 'Metals', 'Paints'],
  'Telecom and Media': ['Telecom', 'Media', 'Broadband', 'Networks', 'Entertainment'], 'Real Estate': ['Realty', 'Estates', 'Developers', 'Properties', 'Spaces'],
};
const SYL_A = ['Ar', 'Bha', 'Cha', 'Dev', 'Esh', 'Gan', 'Har', 'Ind', 'Jay', 'Kal', 'Lak', 'Mal', 'Nar', 'Om', 'Pra', 'Raj', 'Sar', 'Tar', 'Ud', 'Var', 'Yam', 'Zen', 'Kri', 'Shi', 'Vin', 'Mad', 'Pal', 'Sun', 'Tri', 'Vas'];
const SYL_B = ['ana', 'endra', 'ika', 'opal', 'unda', 'avi', 'eshwar', 'ini', 'osha', 'uri', 'adri', 'ekha', 'imala', 'onda', 'ura', 'angi', 'esha', 'ipra', 'olan', 'umati'];
const STRATEGY_DEFS = [
  ['LCE', 'Large Cap Core', 'large'], ['MSC', 'Mid and Small Cap Growth', 'midsmall'], ['MAA', 'Multi-Asset Allocation', 'multi'], ['DIV', 'Dividend Yield', 'large'],
  ['FOC', 'Focused Twenty', 'large'], ['QNT', 'Quality and Momentum', 'midsmall'], ['INC', 'Income Plus', 'multi'], ['FLX', 'Flexi Cap', 'large'],
];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const no = refusal(args);
  if (no) { console.error(no); process.exit(2); }
  process.env.PGDATABASE = args.db;
  process.env.WC_DISABLE_SCHEDULER = '1';
  if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = 'warn';

  const pg = (await import('pg')).default;
  const { config } = await import('../config.js');
  if (config.db.database !== args.db || config.isProduction) throw new Error('Configuration does not point at the scratch database');
  const started = Date.now();
  const say = (line) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(7)}s] ${line}`);
  const mem = () => `${Math.round(process.memoryUsage().rss / 1048576)} MB`;

  // ---- database ----
  if (!args.keep && !args['verify-only']) {
    const admin = new pg.Client({ ...config.db, database: 'postgres' });
    await admin.connect();
    await admin.query(`drop database if exists "${args.db}" with (force)`);
    await admin.end();
  }
  const { migrate } = await import('../migrate.js');
  await migrate(config.db);
  const { pool, withTx, insert } = await import('../db.js');
  const { hashPassword } = await import('../auth.js');
  const { addDays, addMonths, addYears, isWeekend, daysBetween } = await import('../lib/dates.js');
  const { D } = await import('../lib/money.js');
  const { protectRow } = await import('../lib/sensitive.js');
  const { makeRng } = await import('../seed/rng.js');
  const { holidayDates } = await import('../seed/masters.js');
  const { FIRST_NAMES_M, FIRST_NAMES_F, LAST_NAMES, CITIES, EXCHANGES, BROKERS, CUSTODIANS, BANKS } = await import('../seed/names.js');
  const { bulkInsert, insertAll, businessDays, pad } = await import('../seed/util.js');
  const engine = await import('../modules/transactions/engine.js');
  const { applyTxn, computeAmounts, holdingRule, newState } = engine;
  const { postTransaction, termThresholds, HOLDING_COLS } = await import('../modules/transactions/service.js');

  if (args['verify-only']) {
    // An existing scratch database (after migrations, above): replay the same sample again through the posting
    // service as it is now, so that a database generated by an earlier version of the code can be trusted or not.
    const accountIds = (await pool.query('select id from account where code like $1 order by id', ['LA%'])).rows.map((r) => r.id);
    if (!accountIds.length) throw new Error(`"${args.db}" has no generated accounts to verify`);
    // Generated transactions are stamped 10:00 UTC on their trade date and stay posted. Anything else was written
    // later (the benchmark's write suites post, reverse and cancel), and the replay would rightly disagree with it.
    const { n: changed } = (await pool.query(`select count(*)::int as n from txn
      where status <> 'posted' or created_at <> (trade_date::text || ' 10:00:00+00')::timestamptz`)).rows[0];
    if (changed) throw new Error(`"${args.db}" has ${changed.toLocaleString('en-US')} transactions the generator did not write as they are now (the write and batch suites of the benchmark post, reverse and cancel some). Generate it again to verify it.`);
    const ops = (await pool.query("select id from app_user where login = 'ops'")).rows[0];
    say(`"${args.db}": verifying ${Math.min(args.verify, accountIds.length)} of ${accountIds.length} accounts against the current posting service`);
    await verifySample({ pool, insert, postTransaction, accountIds, count: args.verify, seed: args.seed, userId: ops?.id ?? null, say });
    await pool.end();
    return;
  }
  if ((await pool.query('select count(*)::int as n from account')).rows[0].n) throw new Error(`"${args.db}" already has accounts; run without --keep to start again`);
  const root = makeRng(args.seed);

  const today = new Date();
  let asOf = args['as-of'] || addDays(`${today.getFullYear()}-${pad(today.getMonth() + 1, 2)}-${pad(today.getDate(), 2)}`, -1);
  const isHoliday = (x) => holidayDates(x, x).length > 0;
  while (isWeekend(asOf) || isHoliday(asOf)) asOf = addDays(asOf, -1);
  const histStart = addDays(asOf, -Math.round(args.years * 365));
  const holidayRows = holidayDates(addDays(histStart, -10), addDays(asOf, 120));
  const days = businessDays(histStart, asOf, new Set(holidayRows.map((h) => h.date)));
  const n = days.length;
  say(`"${args.db}": ${args.accounts} accounts, ${args.securities} securities, ${days[0]} to ${asOf} (${n} business days), seed ${args.seed}`);

  // ---- firm, people, masters ----
  const rngOrg = root.child('org');
  const firm = await insert(pool, 'firm', { name: 'Loadtest Wealth Managers', short_name: 'Loadtest', registration_no: 'INP000000000', tax_id: 'ZZZFL0000Z', address: 'Scratch data for load tests', base_currency: 'INR' });
  const branches = await insertAll(pool, 'branch', ['Bengaluru', 'Mumbai', 'Chennai', 'Delhi'].map((city, i) => ({ firm_id: firm.id, code: `B${i + 1}`, name: `${city} office`, city })));
  const person = (rng) => `${rng.pick(rng.chance(0.5) ? FIRST_NAMES_M : FIRST_NAMES_F)} ${rng.pick(LAST_NAMES)}`;
  const staffDefs = [];
  const nRm = Math.max(2, Math.round(args.accounts / 120));
  for (let i = 0; i < 8; i += 1) staffDefs.push({ code: `FM${pad(i + 1, 2)}`, role: 'fund_manager' });
  for (let i = 0; i < nRm; i += 1) staffDefs.push({ code: `RM${pad(i + 1, 3)}`, role: 'relationship_manager' });
  for (let i = 0; i < Math.max(1, Math.round(nRm / 4)); i += 1) staffDefs.push({ code: `AD${pad(i + 1, 3)}`, role: 'advisor' });
  staffDefs.push({ code: 'DL01', role: 'dealer' }, { code: 'OP01', role: 'operations' }, { code: 'CO01', role: 'compliance' });
  const staff = await insertAll(pool, 'staff', staffDefs.map((s, i) => ({ ...s, name: person(rngOrg), branch_id: branches[i % branches.length].id, email: `${s.code.toLowerCase()}@example.com`, start_date: addYears(histStart, -2) })));
  const staffBy = (role) => staff.filter((s) => s.role === role);
  const rms = staffBy('relationship_manager');
  const advisors = staffBy('advisor');
  const fms = staffBy('fund_manager');

  const password = process.env.LOADGEN_PASSWORD || LOADGEN_PASSWORD;
  const password_hash = await hashPassword(password);
  const users = {};
  const userDefs = [
    ['admin', ['admin'], null], ['ops', ['operations'], staffBy('operations')[0]], ['checker', ['checker'], null], ['fm', ['fund_manager', 'dealer'], fms[0]],
    ['rm', ['relationship_manager'], rms[0]], ['rm2', ['relationship_manager'], rms[1]], ['compliance', ['compliance'], staffBy('compliance')[0]], ['viewer', ['viewer'], null],
  ];
  for (const [login, roles, member] of userDefs) {
    users[login] = await insert(pool, 'app_user', { login, name: member?.name ?? `Loadtest ${login}`, roles, staff_id: member?.id ?? null, email: `${login}@example.com`, password_hash });
  }
  const maker = users.ops.id;
  const checker = users.checker.id;
  const approved = { approval_status: 'approved', created_by: maker, updated_by: maker, approved_by: checker };

  const exchanges = await insertAll(pool, 'exchange', EXCHANGES);
  const brokers = await insertAll(pool, 'broker', BROKERS);
  await insertAll(pool, 'custodian', CUSTODIANS);
  await insertAll(pool, 'bank', BANKS);
  await insertAll(pool, 'holiday', holidayRows.map((h) => ({ exchange_id: null, date: h.date, description: h.description })));
  const benchmarks = await insertAll(pool, 'benchmark', [
    { code: 'LT50', name: 'Loadtest Large Cap 50 Index', kind: 'index' }, { code: 'LT500', name: 'Loadtest Broad Market 500 Index', kind: 'index' }, { code: 'LTBOND', name: 'Loadtest Short Term Bond Index', kind: 'index' },
  ]);
  const walk = (rng, start, drift, vol) => {
    const out = new Float64Array(n);
    let v = start;
    for (let i = 0; i < n; i += 1) {
      if (i) v *= Math.exp((drift - vol * vol / 2) / 252 + vol / Math.sqrt(252) * rng.normal());
      out[i] = v;
    }
    return out;
  };
  const benchRows = [];
  [[18500, 0.11, 0.13], [14200, 0.12, 0.15], [4100, 0.07, 0.012]].forEach(([start, drift, vol], b) => {
    const series = walk(root.child(`bench${b}`), start, drift, vol);
    for (let i = 0; i < n; i += 1) benchRows.push({ benchmark_id: benchmarks[b].id, date: days[i], value: series[i].toFixed(4) });
  });
  await bulkInsert(pool, 'benchmark_value', ['benchmark_id', 'date', 'value'], benchRows, { returning: null });
  const strategies = await insertAll(pool, 'strategy', STRATEGY_DEFS.map(([code, name, flavour], i) => ({
    code, name, kind: 'pms', approach: flavour, fund_manager_id: fms[i % fms.length].id, benchmark_id: benchmarks[flavour === 'large' ? 0 : flavour === 'midsmall' ? 1 : 2].id,
    start_date: addYears(histStart, -1), min_investment: '5000000', min_additional: '500000', min_redemption: '500000',
  })));
  strategies.forEach((s, i) => { s.flavour = STRATEGY_DEFS[i][2]; });
  say(`org: ${staff.length} staff, ${Object.keys(users).length} users, ${strategies.length} strategies`);

  // ---- securities and prices ----
  const rngSec = root.child('securities');
  const subtypes = Object.fromEntries((await pool.query('select ss.code, ss.id, ss.security_type_id, ss.equity_oriented, st.family from security_subtype ss join security_type st on st.id = ss.security_type_id')).rows.map((r) => [r.code, r]));
  const nBond = Math.max(4, Math.round(args.securities * 0.08));
  const nFund = Math.max(4, Math.round(args.securities * 0.17));
  const nEq = args.securities - nBond - nFund;
  const usedCodes = new Set();
  const usedNames = new Set();
  const codeOf = (stem) => {
    const base = stem.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 7);
    let code = base;
    for (let k = 2; usedCodes.has(code); k += 1) code = `${base}${k}`;
    usedCodes.add(code);
    return code;
  };
  const secs = [];
  const secBase = (i, code, name, subtype, extra) => ({
    code, name, isin: `${subtype.startsWith('MF_') ? 'INF' : 'INE'}Z${pad(i % 100, 2)}Z${pad(Math.floor(i / 100) + 1, 3)}${pad(i % 1000, 3)}`,
    security_type_id: subtypes[subtype].security_type_id, security_subtype_id: subtypes[subtype].id, exchange_id: null, face_value: null, sector: null, market_cap_bucket: null,
    coupon_rate: null, coupon_frequency: null, day_count: null, issue_date: null, maturity_date: null, redemption_value: null, fund_plan: null, fund_option: null, ...approved, ...extra,
  });
  for (let i = 0; i < args.securities; i += 1) {
    const rng = rngSec.child(`s${i}`);
    let stem;
    do { stem = `${rng.pick(SYL_A)}${rng.pick(SYL_B)}${rng.chance(0.35) ? rng.pick(SYL_B) : ''}`; } while (usedNames.has(stem) && usedNames.size < 9000);
    usedNames.add(stem);
    if (i < nEq) {
      const sector = SECTORS[i % SECTORS.length];
      const cap = i < nEq * 0.2 ? 'Large' : i < nEq * 0.5 ? 'Mid' : 'Small';
      secs.push({ kind: 'equity', cap, dp: 2, units: 0, equityOriented: true, start: rng.range(80, 3200), drift: rng.range(0.02, 0.2), vol: cap === 'Large' ? rng.range(0.16, 0.26) : rng.range(0.24, 0.45),
        divYield: rng.chance(0.55) ? rng.range(0.004, 0.02) : 0, divDay: rng.int(0, 249),
        row: secBase(i, codeOf(stem), `${stem} ${rng.pick(SECTOR_WORDS[sector])} Ltd`, 'EQ_LISTED', { sector, market_cap_bucket: cap, face_value: '10', exchange_id: exchanges[i % 5 === 0 ? 1 : 0].id }) });
    } else if (i < nEq + nFund) {
      const debt = (i - nEq) % 3 === 2;
      secs.push({ kind: 'fund', dp: 4, units: 3, equityOriented: !debt, start: rng.range(12, 420), drift: debt ? 0.068 : rng.range(0.07, 0.15), vol: debt ? 0.012 : rng.range(0.11, 0.2), divYield: 0,
        row: secBase(i, codeOf(`${stem}F`), `${stem} ${debt ? 'Short Duration' : rng.pick(['Flexi Cap', 'Large Cap', 'Mid Cap', 'Value', 'Focused'])} Fund - Direct Growth`, debt ? 'MF_DEBT_OPEN' : 'MF_EQ_OPEN', { fund_plan: 'direct', fund_option: 'growth' }) });
    } else {
      const coupon = rng.int(650, 950) / 100;
      const issue = addMonths(histStart, -rng.int(2, 30));
      secs.push({ kind: 'bond', dp: 2, units: 0, equityOriented: false, start: rng.range(985, 1035), drift: 0, vol: 0.02, divYield: 0, coupon, issue,
        row: secBase(i, codeOf(`${stem}B`), `${stem} ${coupon.toFixed(2)}% NCD`, 'BOND_CORP', { face_value: '1000', coupon_rate: coupon.toFixed(2), coupon_frequency: 2, day_count: 'ACT/365', issue_date: issue, maturity_date: addYears(asOf, rng.int(2, 9)), redemption_value: '1000' }) });
    }
  }
  const secRows = await insertAll(pool, 'security', secs.map((s) => s.row));
  secs.forEach((s, i) => {
    s.id = secRows[i].id;
    s.idx = i;
    s.family = s.kind === 'equity' ? 'equity' : s.kind === 'fund' ? 'fund' : 'debt';
    s.px = walk(rngSec.child(`p${i}`), s.start, s.drift, s.vol);
    s.holders = new Set();
    s.info = { family: s.family, multiplier: null };
  });
  // The holding-period rule of each security, worked out exactly as the posting service does it (pairContext):
  // the subtype's holding-period class, whether it is equity oriented and whether it is listed, through the
  // engine's holdingRule, so that every closure's term comes from the engine's termOf.
  const thresholds = await termThresholds(pool);
  {
    const { rows } = await pool.query(`select s.id, ${HOLDING_COLS} from security s left join security_subtype ss on ss.id = s.security_subtype_id`);
    const by = new Map(rows.map((r) => [r.id, r]));
    for (const s of secs) s.term = { holdingRule: holdingRule(by.get(s.id), thresholds) };
  }
  {
    const client = await pool.connect();
    await client.query('set synchronous_commit = off');
    const B = 20000;
    let sid = []; let dt = []; let cl = [];
    const flush = async () => {
      if (!sid.length) return;
      await client.query("insert into price (security_id, date, source, close, created_by, updated_by) select s, d, 'vendor', c, $4, $4 from unnest($1::bigint[], $2::date[], $3::numeric[]) as v(s, d, c)", [sid, dt, cl, maker]);
      sid = []; dt = []; cl = [];
    };
    // Date order, as a price feed would have written them.
    for (let d = 0; d < n; d += 1) {
      for (const s of secs) { sid.push(s.id); dt.push(days[d]); cl.push(s.px[d].toFixed(s.dp)); }
      if (sid.length >= B) await flush();
    }
    await flush();
    client.release();
  }
  say(`securities: ${nEq} equities, ${nFund} funds, ${nBond} bonds; ${(args.securities * n).toLocaleString('en-US')} prices`);

  // ---- clients ----
  const rngCli = root.child('clients');
  const nGroups = Math.max(1, Math.round(args.accounts / 2.2));
  const groupSpecs = [];
  for (let i = 0; i < nGroups; i += 1) {
    const surname = rngCli.pick(LAST_NAMES);
    const [city, state, postal] = CITIES[i % CITIES.length];
    groupSpecs.push({ surname, row: {
      code: `FG${pad(i + 1, 6)}`, name: `${surname} Family ${pad(i + 1, 4)}`, contact_name: `${rngCli.pick(FIRST_NAMES_M)} ${surname}`, relationship_manager_id: rms[i % rms.length].id,
      advisor_id: i % 3 === 0 ? advisors[i % advisors.length].id : null, branch_id: branches[i % branches.length].id, email: `family${i + 1}@example.com`, city, state, postal_code: postal, contact_preference: 'email', ...approved,
    } });
  }
  const groups = await insertAll(pool, 'family_group', groupSpecs.map((g) => g.row));
  const nOwners = Math.max(nGroups, Math.round(args.accounts / 1.5));
  const ownerSpecs = [];
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let i = 0; i < nOwners; i += 1) {
    const gi = i < nGroups ? i : rngCli.int(0, nGroups - 1);
    const kind = i < nGroups ? 'individual' : rngCli.pick(['individual', 'individual', 'individual', 'huf', 'company', 'trust']);
    const surname = groupSpecs[gi].surname;
    const first = rngCli.pick(rngCli.chance(0.5) ? FIRST_NAMES_M : FIRST_NAMES_F);
    const name = kind === 'individual' ? `${first} ${surname}` : kind === 'huf' ? `${first} ${surname} HUF` : kind === 'trust' ? `${surname} Family Trust ${pad(i, 5)}` : `${rngCli.pick(SYL_A)}${rngCli.pick(SYL_B)} Holdings Pvt Ltd`;
    ownerSpecs.push({ family_group_id: groups[gi].id, code: `OW${pad(i + 1, 6)}`, name, kind,
      tax_id: `ZZZ${{ individual: 'P', huf: 'H', company: 'C', trust: 'T' }[kind]}${rngCli.pick([...LETTERS])}${pad(i % 10000, 4)}${LETTERS[Math.floor(i / 10000) % LETTERS.length]}`,
      date_of_birth: addDays(addYears(asOf, -rngCli.int(30, 75)), -rngCli.int(0, 364)), email: `owner${i + 1}@example.com`, is_head_of_family: i < nGroups, ...approved });
  }
  const owners = await insertAll(pool, 'owner', ownerSpecs);
  const lotMethods = ['fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'fifo', 'average', 'lifo', 'highest_cost'];
  const acctSpecs = [];
  for (let i = 0; i < args.accounts; i += 1) {
    const rng = rngCli.child(`a${i}`);
    const owner = owners[i < nOwners ? i : rng.int(0, nOwners - 1)];
    const si = i % strategies.length;
    // Six in ten accounts are older than the history; the rest open during it.
    const incIdx = rng.chance(0.6) ? rng.int(0, Math.min(n - 1, 15)) : rng.int(0, Math.max(0, n - 30));
    const opening = Math.round(Math.exp(rng.range(Math.log(2500000), Math.log(60000000))) / 100000) * 100000;
    acctSpecs.push({ i, si, incIdx, opening, lotMethod: lotMethods[i % lotMethods.length], row: {
      owner_id: owner.id, code: `LA${pad(i + 1, 6)}`, name: `${owner.name} - ${strategies[si].code}`, strategy_id: strategies[si].id, service_type: i % 7 === 3 ? 'non_discretionary' : 'discretionary',
      status: 'active', inception_date: days[incIdx], performance_start_date: days[incIdx], lot_method: lotMethods[i % lotMethods.length], residency: i % 13 === 6 ? 'nri' : 'resident',
      risk_profile: rng.pick(['conservative', 'moderate', 'balanced', 'growth', 'aggressive']), investor_class: opening >= 20000000 ? 'Ultra HNI' : 'HNI', kyc_status: 'verified', kyc_ref: `KYC-Z${pad(i + 1, 7)}`,
      email: owner.email, ...approved,
    } });
  }
  const acctRows = [];
  for (let i = 0; i < acctSpecs.length; i += 2000) {
    const chunk = acctSpecs.slice(i, i + 2000).map((a) => protectRow('account', a.row));
    acctRows.push(...await bulkInsert(pool, 'account', Object.keys(chunk[0]), chunk));
  }
  await pool.query("insert into account_status_history (account_id, status, effective_date, reason, created_by) select id, 'active', inception_date, 'Account opened', $1 from account", [maker]).catch(() => {});
  say(`clients: ${groups.length} family groups, ${owners.length} owners, ${acctRows.length} accounts`);

  // ---- activity: generated in date order, lots and ledger from the engine ----
  const types = Object.fromEntries((await pool.query('select * from txn_type')).rows.map((t) => [t.code, t]));
  const ledgerId = Object.fromEntries((await pool.query('select id, code from ledger_account')).rows.map((r) => [r.code, r.id]));
  const fix = (v, dp) => D(v).toFixed(dp);
  // Each strategy trades a slice of the security master.
  const universes = strategies.map((s, si) => {
    const rng = root.child(`universe${si}`);
    const eq = secs.filter((x) => x.kind === 'equity' && (s.flavour === 'large' ? x.cap !== 'Small' : s.flavour === 'midsmall' ? x.cap !== 'Large' : true));
    const size = Math.min(eq.length, Math.max(30, Math.round(nEq / 6)));
    const list = rng.sample(eq, size);
    list.push(...rng.sample(secs.filter((x) => x.kind === 'fund'), Math.max(3, Math.round(nFund / 5))));
    list.push(...rng.sample(secs.filter((x) => x.kind === 'bond'), s.flavour === 'multi' ? Math.max(3, Math.round(nBond / 2)) : Math.max(1, Math.round(nBond / 8))));
    return list;
  });
  const accounts = acctSpecs.map((a, k) => {
    const rng = root.child(`act${k}`);
    return { id: acctRows[k].id, ...a, rng, cash: 0, pos: new Map(), names: rng.sample(universes[a.si], rng.int(18, 34)), toBuild: rng.int(14, 24) };
  });

  class Buffer {
    constructor(table, cols, types) { Object.assign(this, { table, cols, types, data: cols.map(() => []), n: 0, total: 0 }); }
    add(values) { for (let c = 0; c < values.length; c += 1) this.data[c].push(values[c]); this.n += 1; }
    async flush(client) {
      if (!this.n) return;
      const overriding = this.cols[0] === 'id' ? ' overriding system value' : '';
      await client.query(`insert into ${this.table} (${this.cols.map((c) => `"${c}"`).join(', ')})${overriding} select * from unnest(${this.types.map((t, i) => `$${i + 1}::${t}[]`).join(', ')})`, this.data);
      this.total += this.n;
      this.data = this.cols.map(() => []);
      this.n = 0;
    }
  }
  const B = {
    txn: new Buffer('txn', ['id', 'account_id', 'txn_type_id', 'security_id', 'trade_date', 'settle_date', 'quantity', 'price', 'gross_amount', 'brokerage', 'taxes', 'other_charges', 'accrued_interest', 'net_amount',
      'broker_id', 'exchange_id', 'external_ref', 'narration', 'source', 'capital_treatment', 'status', 'created_by', 'updated_by', 'created_at', 'updated_at'],
    ['bigint', 'bigint', 'bigint', 'bigint', 'date', 'date', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'bigint', 'bigint', 'text', 'text', 'text', 'text', 'text', 'bigint', 'bigint', 'timestamptz', 'timestamptz']),
    lot: new Buffer('tax_lot', ['id', 'account_id', 'security_id', 'open_txn_id', 'open_date', 'acquired_date', 'side', 'quantity_open', 'quantity_remaining', 'cost_per_unit', 'cost_total', 'cost_remaining', 'created_by', 'updated_by'],
      ['bigint', 'bigint', 'bigint', 'bigint', 'date', 'date', 'text', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'bigint', 'bigint']),
    closure: new Buffer('lot_closure', ['tax_lot_id', 'close_txn_id', 'account_id', 'security_id', 'close_date', 'quantity', 'proceeds', 'cost', 'gain', 'holding_days', 'term', 'created_by', 'updated_by'],
      ['bigint', 'bigint', 'bigint', 'bigint', 'date', 'numeric', 'numeric', 'numeric', 'numeric', 'int', 'text', 'bigint', 'bigint']),
    ledger: new Buffer('ledger_entry', ['txn_id', 'account_id', 'ledger_account_id', 'date', 'debit', 'credit', 'security_id', 'narration', 'created_by', 'updated_by'],
      ['bigint', 'bigint', 'bigint', 'date', 'numeric', 'numeric', 'bigint', 'text', 'bigint', 'bigint']),
    flow: new Buffer('capital_flow', ['account_id', 'date', 'amount', 'txn_id', 'created_by', 'updated_by'], ['bigint', 'date', 'numeric', 'bigint', 'bigint', 'bigint']),
    audit: new Buffer('audit_log', ['entity', 'entity_id', 'action', 'after', 'user_id', 'at'], ['text', 'bigint', 'text', 'jsonb', 'bigint', 'timestamptz']),
  };
  const loader = await pool.connect();
  await loader.query('set synchronous_commit = off');
  // Lot rows are written when a lot is finished, after closures that point at them: checked in bulk afterwards instead.
  await loader.query('set session_replication_role = replica');
  const flushAll = async (force) => {
    for (const b of Object.values(B)) if (force || b.n >= 8000) await b.flush(loader);
  };

  let txnSeq = 0;
  let lotSeq = 0;
  let refSeq = 0;
  const emitLot = (lot, a, s) => {
    B.lot.add([lot.id, a.id, s.id, lot.open_txn_id, lot.open_date, lot.acquired_date, lot.side, fix(lot.quantity_open, 6), fix(lot.quantity_remaining, 6),
      lot.quantity_open.isZero() ? '0' : lot.cost_total.div(lot.quantity_open).toFixed(10), fix(lot.cost_total, 4), fix(lot.cost_remaining, 4), maker, maker]);
  };
  /** One transaction, exactly as prepare() + applyTxn would store it. `input` is what a caller of postTransaction would pass. */
  const post = (a, code, s, date, input) => {
    const type = types[code];
    const amounts = computeAmounts(type, input, s ? s.info : null);
    const id = (txnSeq += 1);
    const row = {
      id, account_id: a.id, security_id: s ? s.id : null, trade_date: date, acquired_date: null, quantity: fix(amounts.quantity, 6), price: fix(amounts.price, 6), gross_amount: fix(amounts.gross, 4),
      brokerage: fix(amounts.brokerage, 4), taxes: fix(amounts.taxes, 4), other_charges: fix(amounts.other_charges, 4), accrued_interest: fix(amounts.accrued_interest, 4), net_amount: fix(amounts.consideration, 4),
      cost_override: null, narration: input.narration ?? null, capital_treatment: type.capital_treatment,
      ...Object.fromEntries((engine.TAX_PARTS ?? []).map((k) => [k, fix(amounts[k] ?? 0, 4)])), stt_treatment: 'cost', carry_cost: false,
      type_code: type.code, type_family: type.family, qty_effect: type.qty_effect, cash_effect: type.cash_effect, lot_action: type.lot_action, income_kind: type.income_kind, expense_kind: type.expense_kind, native_treatment: type.capital_treatment,
    };
    const replayed = !!s && (type.lot_action !== 'none' || type.income_kind === 'interest');
    let step;
    if (replayed) {
      let p = a.pos.get(s.idx);
      if (!p) { p = { q: 0, state: newState(), paid: 0 }; a.pos.set(s.idx, p); }
      step = applyTxn(p.state, row, { lotMethod: a.lotMethod, ...s.term });
      if (step.opened) step.opened.id = (lotSeq += 1);
      if (step.closures.length) {
        p.state.lots = p.state.lots.filter((lot) => {
          if (lot.quantity_remaining.gt(0)) return true;
          emitLot(lot, a, s);
          return false;
        });
      }
    } else step = applyTxn(newState(), row);
    const stamp = `${date} 10:00:00+00`;
    B.txn.add([id, a.id, type.id, row.security_id, date, input.settle_date ?? null, row.quantity, row.price, row.gross_amount, row.brokerage, row.taxes, row.other_charges, row.accrued_interest, row.net_amount,
      input.broker_id ?? null, input.exchange_id ?? null, input.external_ref ?? null, row.narration, input.source ?? 'manual', row.capital_treatment, 'posted', maker, maker, stamp, stamp]);
    for (const c of step.closures) {
      B.closure.add([c.lot.id, id, a.id, s.id, c.close_date, fix(c.quantity, 6), fix(c.proceeds, 4), fix(c.cost, 4), fix(c.gain, 4), c.holding_days, c.term, maker, maker]);
    }
    for (const l of step.entries) B.ledger.add([id, a.id, ledgerId[l.code], date, fix(l.debit, 4), fix(l.credit, 4), row.security_id, row.narration, maker, maker]);
    if (step.flow) B.flow.add([a.id, date, fix(step.flow, 4), id, maker, maker]);
    B.audit.add(['txn', id, 'post', JSON.stringify({ account_id: a.id, type: code, security_id: row.security_id, trade_date: date, quantity: row.quantity, price: row.price, net_amount: row.net_amount, source: input.source ?? 'manual', source_ref: null, batch_id: null }), maker, stamp]);
    a.cash += Number(row.net_amount);
    return row;
  };

  const qty = (s, units) => (s.units ? units.toFixed(s.units) : String(units));
  const tradePrice = (s, d, rng) => (s.px[d] * (1 + rng.range(-0.004, 0.004))).toFixed(s.dp);
  const lastCoupon = (s, date) => {
    let c = s.issue;
    for (let k = 1; ; k += 1) { const next = addMonths(s.issue, 6 * k); if (next > date) break; c = next; }
    return c;
  };
  const accruedOn = (s, units, date) => (units * 1000 * s.coupon / 100 * daysBetween(lastCoupon(s, date), date) / 365).toFixed(2);
  const charges = (gross) => ({ brokerage: (gross * 0.001).toFixed(2), taxes: (gross * 0.00118).toFixed(2) });
  const tradeInput = (a, s, d, units, price, rng) => {
    const gross = units * Number(price);
    const imported = rng.chance(0.6);
    const input = { quantity: qty(s, units), price, settle_date: d + 1 < n ? days[d + 1] : null, ...(s.kind === 'fund' ? {} : charges(gross)),
      broker_id: s.kind === 'fund' ? null : brokers[a.i % brokers.length].id, exchange_id: s.row.exchange_id ?? null, source: imported ? 'import' : 'manual',
      external_ref: imported ? `CN${pad(refSeq += 1, 9)}` : null };
    if (s.kind === 'bond') input.accrued_interest = accruedOn(s, units, days[d]);
    return input;
  };
  const value = (a, d) => { let v = a.cash; for (const [si, p] of a.pos) v += p.q * secs[si].px[d]; return v; };
  const buy = (a, s, d, budget) => {
    const rng = a.rng;
    const price = tradePrice(s, d, rng);
    let units = budget / Number(price);
    units = s.units ? Math.floor(units * 1000) / 1000 : Math.floor(units);
    if (!(units > 0)) return false;
    const input = tradeInput(a, s, d, units, price, rng);
    const cost = units * Number(price) * 1.003 + Number(input.accrued_interest ?? 0);
    if (cost > a.cash) return false;
    post(a, 'BUY', s, days[d], input);
    const p = a.pos.get(s.idx);
    p.q = Math.round((p.q + units) * 1000) / 1000;
    s.holders.add(a);
    return true;
  };
  const sell = (a, s, d, fraction) => {
    const p = a.pos.get(s.idx);
    let units = fraction >= 1 ? p.q : p.q * fraction;
    if (fraction < 1) units = s.units ? Math.floor(units * 1000) / 1000 : Math.floor(units);
    if (!(units > 0)) return false;
    post(a, 'SELL', s, days[d], tradeInput(a, s, d, units, tradePrice(s, d, a.rng), a.rng));
    p.q = Math.round((p.q - units) * 1000) / 1000;
    if (p.q <= 0) { p.q = 0; s.holders.delete(a); }
    return true;
  };

  // Income events per business day: [security, kind]
  const events = Array.from({ length: n }, () => []);
  for (const s of secs) {
    if (s.kind === 'equity' && s.divYield) for (let d = s.divDay % 250; d < n; d += 250) events[d].push(s);
    if (s.kind === 'bond') {
      for (let k = 1; ; k += 1) {
        const date = addMonths(s.issue, 6 * k);
        if (date > asOf) break;
        const d = days.findIndex((x) => x >= date);
        if (date >= days[0] && d >= 0) events[d].push(s);
      }
    }
  }
  const pTrade = args['txn-per-year'] / 250;
  const quarterEnd = days.map((d, i) => ['03', '06', '09', '12'].includes(d.slice(5, 7)) && (i === n - 1 || days[i + 1].slice(5, 7) !== d.slice(5, 7)));
  const byInception = Array.from({ length: n }, () => []);
  for (const a of accounts) byInception[a.incIdx].push(a);
  const live = [];
  for (let d = 0; d < n; d += 1) {
    const date = days[d];
    for (const s of events[d]) {
      for (const a of s.holders) {
        const p = a.pos.get(s.idx);
        if (s.kind === 'bond') {
          const gross = p.q * 1000 * s.coupon / 200;
          post(a, 'INTEREST', s, date, { gross_amount: gross.toFixed(2), taxes: (gross * 0.1).toFixed(2), narration: 'Half-yearly coupon' });
        } else {
          const gross = p.q * s.px[d] * s.divYield;
          if (gross >= 1) post(a, 'DIVIDEND', s, date, { quantity: qty(s, p.q), gross_amount: gross.toFixed(2), taxes: gross >= 5000 ? (gross * 0.1).toFixed(2) : '0', narration: 'Dividend' });
        }
      }
    }
    for (const a of byInception[d]) { live.push(a); post(a, 'DEPOSIT', null, date, { gross_amount: String(a.opening), narration: 'Initial corpus' }); }
    for (const a of live) {
      const rng = a.rng;
      if (a.toBuild > 0) {
        if (d === a.incIdx) continue;
        // Building the portfolio: a few names a day until the corpus is invested.
        const each = a.opening * 0.92 / (a.toBuild + a.built || 1);
        for (let k = rng.int(1, 3); k > 0 && a.toBuild > 0; k -= 1) {
          const s = a.names[(a.built = (a.built ?? 0) + 1) - 1];
          a.toBuild -= 1;
          if (s) buy(a, s, d, Math.min(each, a.cash * 0.95));
        }
        continue;
      }
      if (rng.next() < pTrade) {
        const v = value(a, d);
        const held = [...a.pos.entries()].filter(([, p]) => p.q > 0);
        const wantBuy = a.cash > v * 0.1 ? true : a.cash < v * 0.03 ? false : rng.chance(0.52);
        if (wantBuy || !held.length) buy(a, rng.pick(a.names), d, Math.min(a.cash * 0.6, v * rng.range(0.015, 0.06)));
        else { const [si] = rng.pick(held); sell(a, secs[si], d, rng.chance(0.3) ? 1 : rng.range(0.2, 0.6)); }
      }
      if (rng.next() < 0.006) {
        const v = value(a, d);
        if (rng.chance(0.65)) post(a, 'DEPOSIT', null, date, { gross_amount: String(Math.round(v * rng.range(0.03, 0.15) / 10000) * 10000 + 100000), narration: 'Additional investment' });
        else if (a.cash > 200000) post(a, 'WITHDRAWAL', null, date, { gross_amount: String(Math.floor(a.cash * rng.range(0.2, 0.7) / 1000) * 1000), narration: 'Withdrawal' });
      }
      if (quarterEnd[d] && d - a.incIdx > 20) {
        const fee = value(a, d) * 0.00375;
        if (a.cash > fee * 1.3 && fee >= 1) post(a, 'MGMT_FEE', null, date, { gross_amount: fee.toFixed(2), taxes: (fee * 0.18).toFixed(2), narration: 'Management fee for the quarter', source: 'fee' });
        if (a.cash > 1000) post(a, 'BANK_INTEREST', null, date, { gross_amount: (a.cash * 0.0075).toFixed(2), narration: 'Savings account interest' });
      }
    }
    await flushAll(false);
    if (d % 250 === 249) say(`  ${date}: ${txnSeq.toLocaleString('en-US')} transactions so far (${mem()})`);
  }
  for (const a of accounts) for (const [si, p] of a.pos) for (const lot of p.state.lots) emitLot(lot, a, secs[si]);
  await flushAll(true);
  await loader.query('set session_replication_role = origin');
  loader.release();
  for (const t of ['txn', 'tax_lot']) await pool.query(`select setval(pg_get_serial_sequence('${t}', 'id'), (select coalesce(max(id), 1) from ${t}))`);
  say(`activity: ${B.txn.total.toLocaleString('en-US')} transactions, ${B.lot.total.toLocaleString('en-US')} lots, ${B.closure.total.toLocaleString('en-US')} closures, ${B.ledger.total.toLocaleString('en-US')} ledger entries, ${B.flow.total.toLocaleString('en-US')} capital flows`);
  await pool.query('analyze');

  // ---- integrity of the bulk load ----
  const checks = [
    ['closures without a lot', 'select count(*)::int as n from lot_closure c left join tax_lot l on l.id = c.tax_lot_id where l.id is null'],
    ['lots without their opening transaction', 'select count(*)::int as n from tax_lot l left join txn t on t.id = l.open_txn_id where t.id is null'],
    ['ledger out of balance', 'select count(*)::int as n from (select txn_id from ledger_entry group by txn_id having sum(debit) <> sum(credit)) x'],
    ['lots whose remaining quantity is not open less closed', 'select count(*)::int as n from tax_lot l left join (select tax_lot_id, sum(quantity) as q from lot_closure group by 1) c on c.tax_lot_id = l.id where l.quantity_remaining <> l.quantity_open - coalesce(c.q, 0)'],
    ['accounts with negative cash', "select count(*)::int as n from (select account_id from txn where status = 'posted' group by 1 having sum(net_amount) < 0) x"],
  ];
  for (const [label, sql] of checks) {
    const { n: bad } = (await pool.query(sql)).rows[0];
    if (bad) throw new Error(`Bulk load failed its check: ${bad} ${label}`);
  }
  say('integrity checks passed (no orphans, ledger balanced, lot quantities consistent, no negative cash)');

  // ---- replay a sample through the real posting service and compare ----
  await verifySample({ pool, insert, postTransaction, accountIds: accounts.map((a) => a.id), count: args.verify, seed: args.seed, userId: maker, say });

  // ---- fees, restricted users, processing date ----
  const { saveTemplate, decideTemplate, assignTemplate } = await import('../modules/fees/templates.js');
  const slab = (component, from_value, to_value, rate_pct) => ({ component, asset_class_id: null, from_value, to_value, rate_pct, distributor_share_pct: null });
  const common = { valid_from: '2000-01-01', valuation_basis: 'average_daily', rate_level: 'portfolio', frequency: 'quarterly', charge_at: 'end', slab_mode: 'stepped', tax_rate_pct: '18', day_basis: '365', active: true, min_annual: '0', fixed_annual: '0', performance_terms: null };
  const templates = [
    { ...common, name: 'Standard 1.50% tiered', description: '1.50% up to 5 crore, 1.25% above', slabs: [slab('management', '0', '50000000', '1.5'), slab('management', '50000000', null, '1.25')] },
    { ...common, name: 'Flat 2.00%', description: 'Flat 2.00% management fee', slab_mode: 'flat', slabs: [slab('management', '0', null, '2')] },
  ];
  for (let k = 0; k < templates.length; k += 1) {
    const t = await withTx((tx) => saveTemplate(tx, null, templates[k], users.ops));
    await withTx((tx) => decideTemplate(tx, t.id, 'approved', null, users.checker));
    const ids = accounts.filter((a) => (a.si % 2) === k).map((a) => a.id);
    for (let i = 0; i < ids.length; i += 500) await withTx((tx) => assignTemplate(tx, { account_ids: ids.slice(i, i + 500), fee_template_id: t.id, valid_from: '2000-01-01' }, users.ops));
  }
  await pool.query('insert into user_scope (user_id, scope_kind, scope_id) values ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)',
    [users.rm.id, 'relationship_manager', rms[0].id, users.rm2.id, 'relationship_manager', rms[1].id, users.viewer.id, 'family_group', groups[0].id]);
  say('fee templates assigned; rm, rm2 and viewer are limited to part of the firm');

  // ---- daily valuations and returns, by the real batch ----
  const dailyYears = args['daily-years'] ?? args.years;
  if (dailyYears > 0) {
    const { runPerformanceBatch } = await import('../modules/performance/service.js');
    const from = dailyYears >= args.years ? days[0] : addDays(asOf, -Math.round(dailyYears * 365));
    const t0 = Date.now();
    const res = await runPerformanceBatch(pool, { from, to: asOf, user: users.ops });
    const secsTaken = (Date.now() - t0) / 1000;
    const { n: positions } = (await pool.query('select count(*)::bigint as n from position_daily')).rows[0];
    say(`daily valuations ${from} to ${asOf}: ${res.accounts} accounts, ${Number(positions).toLocaleString('en-US')} position rows, ${res.series_rows.toLocaleString('en-US')} return rows in ${secsTaken.toFixed(0)}s (${(res.accounts / secsTaken).toFixed(1)} accounts/s)${res.failed.length ? `, ${res.failed.length} FAILED` : ''}`);
  }
  await pool.query('update firm set processing_date = $1', [asOf]);
  await pool.query('analyze');

  const size = (await pool.query('select pg_size_pretty(pg_database_size(current_database())) as s')).rows[0].s;
  say(`done: database size ${size}; sign in as admin, ops, checker, fm, rm, rm2, compliance or viewer with the scratch password (LOADGEN_PASSWORD)`);
  await pool.end();
}

/**
 * Replay a deterministic sample of generated accounts, transaction by transaction, through the real postTransaction
 * into shadow accounts, and compare every stored row: transactions column by column, then tax lots, closures, ledger
 * entries, capital flows, audit rows, positions (quantity and cost by security) and balances (by ledger account,
 * cash among them). Everything is rolled back. Throws on the first difference.
 */
async function verifySample({ pool, insert, postTransaction, accountIds, count, seed, userId, say }) {
  const { makeRng } = await import('../seed/rng.js');
  const sample = makeRng(seed).child('verify').sample(accountIds, Math.min(count, accountIds.length));
  const verifyStarted = Date.now();
  let compared = 0;
  const client = await pool.connect();
  try {
    await client.query('begin');
    for (const accountId of sample) {
      const orig = (await client.query('select * from account where id = $1', [accountId])).rows[0];
      const { id: _id, created_at: _c, updated_at: _u, ...copy } = orig;
      const shadow = await insert(client, 'account', { ...copy, code: `${orig.code}-V`, kyc_ref: null, kyc_ref_bidx: null });
      const txns = (await client.query('select t.*, tt.code as type_code, tt.qty_effect from txn t join txn_type tt on tt.id = t.txn_type_id where t.account_id = $1 order by t.id', [accountId])).rows;
      const map = new Map();
      for (const t of txns) {
        // The input a user or an import would have sent: quantity and price for trades, an amount otherwise.
        const input = { account_id: shadow.id, type: t.type_code, security_id: t.security_id, trade_date: t.trade_date, settle_date: t.settle_date, brokerage: t.brokerage, taxes: t.taxes, other_charges: t.other_charges,
          accrued_interest: t.accrued_interest, broker_id: t.broker_id, exchange_id: t.exchange_id, external_ref: t.external_ref, narration: t.narration, source: t.source };
        if (t.qty_effect !== 0) Object.assign(input, { quantity: t.quantity, price: t.price });
        else { input.gross_amount = t.gross_amount; if (Number(t.quantity)) input.quantity = t.quantity; }
        const res = await postTransaction(client, input, { id: userId });
        map.set(t.id, res.txn.id);
        for (const k of ['txn_type_id', 'security_id', 'trade_date', 'settle_date', 'quantity', 'price', 'gross_amount', 'brokerage', 'taxes', 'stt', 'stamp_duty', 'gst', 'stt_treatment', 'carry_cost',
          'other_charges', 'accrued_interest', 'net_amount', 'fx_rate', 'broker_id', 'exchange_id', 'external_ref', 'narration', 'source', 'status', 'capital_treatment', 'cost_override', 'acquired_date', 'created_by']) {
          if (String(t[k]) !== String(res.txn[k])) throw new Error(`Verification failed: account ${orig.code} transaction ${t.id} column ${k}: bulk ${t[k]} vs engine ${res.txn[k]}`);
        }
      }
      const pairs = [[...map.keys()], [...map.values()]];
      const diff = async (label, sql) => {
        const { rows } = await client.query(`
          with m as (select * from unnest($3::bigint[], $4::bigint[]) as m(o, s)),
          a as (${sql.replaceAll('#ACC', '$1').replaceAll('#T', 'm.o')}), b as (${sql.replaceAll('#ACC', '$2').replaceAll('#T', 'm.s')})
          select (select count(*) from a)::int as na, (select count(*) from b)::int as nb,
            (select count(*) from (select * from a except all select * from b) x)::int as only_bulk, (select count(*) from (select * from b except all select * from a) x)::int as only_engine`, [accountId, shadow.id, ...pairs]);
        const r = rows[0];
        if (r.na !== r.nb || r.only_bulk || r.only_engine) {
          const show = async (x, y, acc) => (await client.query(`with m as (select * from unnest($2::bigint[], $3::bigint[]) as m(o, s)), a as (${sql.replaceAll('#ACC', '$1').replaceAll('#T', 'm.o')}), b as (${sql.replaceAll('#ACC', '$4').replaceAll('#T', 'm.s')}) select * from ${x} except all select * from ${y} limit 3`, acc)).rows;
          console.error('only in bulk:', await show('a', 'b', [accountId, ...pairs, shadow.id]), 'only from the engine:', await show('b', 'a', [accountId, ...pairs, shadow.id]));
          throw new Error(`Verification failed: account ${orig.code} ${label}: ${r.na} bulk rows vs ${r.nb} from the engine, ${r.only_bulk} only in bulk, ${r.only_engine} only from the engine`);
        }
        compared += r.na;
      };
      // Rows are matched on the original transaction they belong to (m.o), never on generated ids.
      await diff('tax lots', 'select m.o, l.security_id, l.open_date, l.acquired_date, l.side, l.quantity_open, l.quantity_remaining, l.cost_per_unit, l.cost_total, l.cost_remaining from tax_lot l join m on #T = l.open_txn_id where l.account_id = #ACC');
      await diff('lot closures', 'select m.o, (select m2.o from m m2 join tax_lot l on l.open_txn_id in (m2.o, m2.s) where l.id = c.tax_lot_id and l.account_id = #ACC limit 1) as lot_of, c.security_id, c.close_date, c.quantity, c.proceeds, c.cost, c.gain, c.holding_days, c.term from lot_closure c join m on #T = c.close_txn_id where c.account_id = #ACC');
      await diff('ledger entries', 'select m.o, e.ledger_account_id, e.date, e.debit, e.credit, e.security_id, e.narration from ledger_entry e join m on #T = e.txn_id where e.account_id = #ACC');
      await diff('capital flows', 'select m.o, f.date, f.amount from capital_flow f join m on #T = f.txn_id where f.account_id = #ACC');
      await diff('audit rows', "select m.o, l.action, l.after - 'account_id' as after, l.user_id from audit_log l join m on #T = l.entity_id where l.entity = 'txn' and (l.after ->> 'account_id')::bigint = #ACC");
      await diff('positions', 'select l.security_id, sum(l.quantity_remaining) as quantity, sum(l.cost_remaining) as cost from tax_lot l where l.account_id = #ACC group by 1 having sum(l.quantity_remaining) <> 0');
      await diff('balances (cash and every other ledger account)', 'select e.ledger_account_id, sum(e.debit) - sum(e.credit) as balance from ledger_entry e where e.account_id = #ACC group by 1');
      compared += txns.length;
    }
  } finally {
    await client.query('rollback').catch(() => {});
    client.release();
  }
  say(`verified ${sample.length} accounts against postTransaction: ${compared.toLocaleString('en-US')} rows identical (transactions, lots, closures, ledger, capital flows, audit, positions, balances; ${((Date.now() - verifyStarted) / 1000).toFixed(1)}s, rolled back)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
