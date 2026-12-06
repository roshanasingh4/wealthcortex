// Load test runner. Starts the API as a separate process against a scratch database built by
// `npm run loadgen`, measures it, and writes the results as JSON (and a summary to the terminal).
//
//   npm run bench -w server -- --db wealthcortex_load_s --suite reads,pickers,load --label before
//   npm run bench -w server -- --db wealthcortex_load_s --suite writes,batch --out /tmp/s-writes.json
//
// Suites: reads (each read endpoint on its own, one user), pickers (payload size of every picker and list),
// load (a weighted mix of the reads under 1, 10 and 50 users), writes (posting, a 5,000-row import, a corporate
// action for every holder, a firm fee run, a model rebalance, a block order), batch (daily processing, valuation
// and performance rebuilds, accruals, alerts, regulatory output). `writes` and `batch` change the database;
// they undo what can be undone (import deleted, corporate action reversed, fee run cancelled) so they can be
// repeated, and the processing date moves forward one business day per run.
//
// Options: --port (default 4100), --users 1,10,50, --seconds 20 (per load level), --iterations 15, --read-timeout 300,
// --pool N (PG_POOL_MAX of the API), --only <text> (reads whose name contains it), --skip <regex> (reads to leave out), --import-rows 5000,
// --server-dir <path> (start the API from another checkout of server/, to compare two versions of the code).
// See docs/performance.md.

import fs from 'node:fs';
import pg from 'pg';
import { environment, login, percentile, sleep, startApi, summarise, timed } from './lib.js';
import { PICKERS, READS } from './scenarios.js';

const args = { port: 4100, suite: 'reads,pickers,load', users: '1,10,50', seconds: 20, iterations: 15, label: '', 'import-rows': 5000 };
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i].replace(/^--/, '');
  args[key] = process.argv[i += 1];
}
if (!args.db) { console.error('Name the scratch database: --db wealthcortex_load_<name>'); process.exit(2); }
const password = process.env.LOADGEN_PASSWORD || 'loadgen-scratch-pass';
const suites = String(args.suite).split(',');
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, Number);
const db = new pg.Pool({ host: process.env.PGHOST || 'localhost', port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER || process.env.USER, password: process.env.PGPASSWORD || undefined, database: args.db, max: 2 });
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const col = async (sql, params) => (await rows(sql, params)).map((r) => Object.values(r)[0]);

/** Ids and dates to aim the requests at, the same every run. */
async function sampleContext() {
  const asOf = (await rows('select processing_date from firm limit 1'))[0].processing_date;
  const n = Number((await rows('select count(*) as n from account'))[0].n);
  const step = Math.max(1, Math.floor(n / 40));
  return {
    asOf, pastDate: addDays(asOf, -365), monthAgo: addDays(asOf, -30), y1: addDays(asOf, -365), y3: addDays(asOf, -1095), y5: addDays(asOf, -1826),
    accountCount: n,
    accounts: await col('select id from (select id, row_number() over (order by id) as r from account) a where r % $1 = 0 limit 40', [step]),
    families: await col('select family_group_id from (select o.family_group_id, count(*) as n from account a join owner o on o.id = a.owner_id group by 1 order by n desc, 1 limit 30) x'),
    securities: await col('select security_id from (select security_id, count(*) as n from tax_lot where quantity_remaining > 0 group by 1 order by n desc limit 20) x'),
    widelyHeld: (await rows("select l.security_id, count(distinct l.account_id) as holders from tax_lot l join security s on s.id = l.security_id join security_type st on st.id = s.security_type_id where l.quantity_remaining > 0 and st.family = 'equity' group by 1 order by 2 desc limit 1"))[0],
    txns: await col('select id from txn where id % greatest(1, (select max(id) / 40 from txn)) = 0 limit 40'),
    refs: await col("select external_ref from txn where external_ref is not null and id % greatest(1, (select max(id) / 10 from txn)) = 0 limit 10"),
    nameQueries: ['sha', 'iye', 'red', 'meh', 'nai', 'gup', 'kul', 'ban', 'LA0001', 'fam'],
    secQueries: ['ar', 'bha', 'dev', 'fund', 'ncd', 'ind', 'kal', 'bank', 'INEZ', 'pra'],
    rmStaffId: (await rows("select staff_id from app_user where login = 'rm'"))[0].staff_id,
    strategyId: (await rows('select id from strategy order by id limit 1'))[0].id,
    brokerId: (await rows('select id from broker order by id limit 1'))[0].id,
    exchangeId: (await rows('select id from exchange order by id limit 1'))[0].id,
  };
}

const out = { label: args.label, database: args.db, started_at: new Date().toISOString(), suites: {} };
const line = (...cells) => console.log(cells.join('  '));
const cell = (v, w) => String(v ?? '-').padStart(w);

async function main() {
  out.environment = await environment(db);
  out.size = (await rows(`select pg_database_size(current_database()) as bytes,
    (select count(*) from account) as accounts, (select count(*) from security) as securities, (select count(*) from txn) as transactions,
    (select count(*) from tax_lot) as lots, (select count(*) from ledger_entry) as ledger_entries, (select count(*) from price) as prices,
    (select reltuples::bigint from pg_class where relname = 'position_daily') as position_daily_rows,
    (select reltuples::bigint from pg_class where relname = 'account_value_daily') as account_value_daily_rows,
    (select reltuples::bigint from pg_class where relname = 'return_series') as return_series_rows`))[0];
  out.tables = await rows(`select relname as table, pg_total_relation_size(c.oid) as bytes, reltuples::bigint as rows from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' order by 2 desc limit 15`);
  const ctx = await sampleContext();
  const api = await startApi({ database: args.db, port: Number(args.port), env: args.pool ? { PG_POOL_MAX: String(args.pool) } : {}, ...(args['server-dir'] ? { cwd: args['server-dir'] } : {}) });
  out.api = { pool: args.pool ? Number(args.pool) : 'default', rss_idle_mb: api.rss() };
  console.log(`API pid ${api.pid} on ${api.base} against ${args.db}: ${ctx.accountCount} accounts, as of ${ctx.asOf}`);
  try {
    const tokens = {};
    for (const u of ['admin', 'ops', 'checker', 'fm', 'rm', 'rm2', 'compliance']) tokens[u] = await login(api.base, u, password);
    // A session can end during a very slow request (idle timeout): sign in again once and repeat, instead of
    // recording every later request as a 401. Reads give up after --read-timeout seconds (default 300).
    const call = async (user, method, url, body, opts = {}) => {
      // The API died (out of memory, say): report why and stop instead of recording thousands of refused requests.
      if (api.exited()) throw Object.assign(new Error(`The API process has exited. Its last output:\n${api.output()}`), { apiDied: true });
      const o = { ...(method === 'GET' ? { timeoutMs: Number(args['read-timeout'] ?? 300) * 1000 } : {}), ...opts };
      let r = await timed(api.base, tokens[user], method, url, body, o);
      if (r.status === 401) {
        tokens[user] = await login(api.base, user, password);
        r = await timed(api.base, tokens[user], method, url, body, o);
      }
      return r;
    };

    if (suites.includes('reads')) {
      api.resetPeak();
      const results = [];
      line(cell('p50', 8), cell('p95', 8), cell('max', 8), cell('db p50', 8), cell('queries', 7), cell('KB', 8), cell('peak MB', 8), ' read');
      for (const s of READS.filter((r) => (!args.only || r.name.includes(args.only)) && (!args.skip || !new RegExp(args.skip).test(r.name)))) {
        const n = s.heavy ? Math.min(5, Number(args.iterations)) : Number(args.iterations);
        api.resetPeak();
        const first = await call(s.user ?? 'admin', 'GET', s.path(ctx, 0)); // warm-up, kept apart: the first call may fill a cache
        const samples = [];
        const began = Date.now();
        for (let i = 0; i < n && Date.now() - began < 120000; i += 1) samples.push(await call(s.user ?? 'admin', 'GET', s.path(ctx, i + 1)));
        const r = { name: s.name, first_ms: Math.round(first.ms), ...summarise(samples), rss_peak_mb: api.peakRss(), error: samples.find((x) => x.error || x.status >= 400)?.json?.error?.message ?? samples.find((x) => x.error)?.error };
        results.push(r);
        line(cell(r.p50, 8), cell(r.p95, 8), cell(r.max, 8), cell(r.db_p50, 8), cell(r.queries, 7), cell(r.kb, 8), cell(r.rss_peak_mb, 8), ` ${s.name}${r.errors ? `  [${r.errors} errors ${r.statuses} ${r.error ?? ''}]` : ''}`);
      }
      out.suites.reads = { results, rss_peak_mb: api.peakRss() };
      console.log(`API memory after reads: ${api.rss()} MB (peak ${api.peakRss()} MB)`);
    }

    if (suites.includes('pickers')) {
      const results = [];
      for (const [url, name] of PICKERS) {
        const r = await call('admin', 'GET', url);
        const count = Array.isArray(r.json) ? r.json.length : Array.isArray(r.json?.rows) ? r.json.rows.length : null;
        results.push({ name, url, status: r.status, ms: Math.round(r.ms), kb: Math.round(r.bytes / 102.4) / 10, rows: count, total: r.json?.total ?? null });
        line(cell(Math.round(r.ms), 8), cell(`${Math.round(r.bytes / 1024)} KB`, 10), cell(count, 7), ` ${name} ${url}${r.status >= 400 ? ` [${r.status}]` : ''}`);
      }
      out.suites.pickers = { results };
    }

    if (suites.includes('load')) {
      const mix = READS.filter((r) => r.w);
      const wheel = mix.flatMap((s) => Array(s.w).fill(s));
      const levels = [];
      for (const users of String(args.users).split(',').map(Number)) {
        api.resetPeak();
        const samples = [];
        const until = Date.now() + Number(args.seconds) * 1000;
        let seed = 12345;
        const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
        const began = performance.now();
        await Promise.all(Array.from({ length: users }, async (_, u) => {
          for (let i = u * 7919; Date.now() < until; i += 1) {
            const s = wheel[next() % wheel.length];
            // Most people at a firm see part of it: two in three virtual users are relationship managers.
            const user = s.user ?? (u % 3 === 0 ? 'admin' : u % 3 === 1 ? 'rm' : 'rm2');
            const r = await call(user, 'GET', s.path(ctx, i));
            // A relationship manager aiming at somebody else's client gets a 404: counted as answered.
            samples.push({ ...r, json: null, name: s.name, status: r.status === 404 && user !== 'admin' ? 204 : r.status });
          }
        }));
        const secs = (performance.now() - began) / 1000;
        const by = {};
        for (const s of samples) (by[s.name] ??= []).push(s);
        const level = { users, seconds: Math.round(secs), requests: samples.length, rps: Math.round(samples.length / secs * 10) / 10, ...summarise(samples), rss_peak_mb: api.peakRss(),
          slowest: Object.entries(by).map(([name, list]) => ({ name, ...summarise(list) })).sort((a, b) => b.p95 - a.p95).slice(0, 8) };
        levels.push(level);
        console.log(`${users} users: ${level.rps} req/s, p50 ${level.p50} ms, p95 ${level.p95} ms, p99 ${level.p99} ms, ${level.errors} errors ${level.statuses}, API peak ${level.rss_peak_mb} MB`);
        for (const s of level.slowest.slice(0, 4)) console.log(`      p95 ${s.p95} ms  ${s.name}`);
      }
      out.suites.load = { levels };
    }

    const steps = [];
    /** One timed step of a write or batch scenario; a failure is recorded and the rest of that scenario is skipped. */
    const step = async (group, name, user, method, url, body, opts) => {
      api.resetPeak();
      const r = await call(user, method, url, body, opts);
      const ok = r.status >= 200 && r.status < 300;
      const s = { group, name, status: r.status, ms: Math.round(r.ms), db_ms: r.dbMs === null ? null : Math.round(r.dbMs), queries: r.queries, kb: Math.round(r.bytes / 1024), rss_peak_mb: api.peakRss(), error: ok ? undefined : (r.json?.error?.message ?? r.error ?? '').slice(0, 300) };
      steps.push(s);
      line(cell(s.ms, 9), cell(s.db_ms, 9), cell(s.queries, 8), cell(`${s.rss_peak_mb} MB`, 9), ` ${group}: ${name}${ok ? '' : `  [${r.status} ${s.error}]`}`);
      if (!ok) throw Object.assign(new Error(`${group}: ${name} failed`), { handled: true });
      return r.json;
    };
    const scenario = async (fn) => { try { await fn(); } catch (err) { if (!err.handled) { console.error(err); steps.push({ group: 'driver', name: String(err.message), status: 0 }); } } };
    const approveAction = async (group, res) => { if (res?.pending_approval) await step(group, 'second approval', 'checker', 'POST', `/action-requests/${res.action_request.id}/approve`, {}); };

    if (suites.includes('writes')) {
      line(cell('ms', 9), cell('db ms', 9), cell('queries', 8), cell('API peak', 9), ' write');
      const price = async (sid) => (await rows('select close from price where security_id = $1 and date <= $2 order by date desc limit 1', [sid, ctx.asOf]))[0].close;
      const sec = ctx.widelyHeld.security_id;
      const px = await price(sec);
      const stamp = Date.now().toString(36);

      await scenario(async () => {
        const samples = [];
        for (let i = 0; i < 30; i += 1) {
          samples.push(await call('ops', 'POST', '/transactions', { account_id: ctx.accounts[i % ctx.accounts.length], type: 'BUY', security_id: ctx.securities[i % ctx.securities.length], trade_date: ctx.asOf, quantity: '1', price: await price(ctx.securities[i % ctx.securities.length]), external_ref: `BENCH-${stamp}-${i}` }));
        }
        const s = summarise(samples);
        steps.push({ group: 'post a transaction', name: '30 single postings, one after another', ms: s.p50, p95: s.p95, db_ms: s.db_p50, queries: s.queries, status: s.errors ? samples.find((x) => x.status >= 400)?.status : 201, error: samples.find((x) => x.status >= 400)?.json?.error?.message });
        line(cell(s.p50, 9), cell(s.db_p50, 9), cell(s.queries, 8), cell('', 9), ` post a transaction: p50 of 30 (p95 ${s.p95} ms)${s.errors ? ` [${s.errors} errors]` : ''}`);
        const batch = Array.from({ length: 500 }, (_, i) => ({ account_id: ctx.accounts[i % ctx.accounts.length], type: 'BUY', security_id: sec, trade_date: ctx.asOf, quantity: '1', price: px }));
        await step('post a transaction', 'POST /transactions/batch with 500 rows', 'ops', 'POST', '/transactions/batch', { transactions: batch });
      });

      await scenario(async () => {
        const n = Number(args['import-rows']);
        const accts = await rows('select id, code from account order by id limit 500');
        const secs = await rows("select s.code, (select close from price p where p.security_id = s.id and p.date <= $1 order by date desc limit 1) as close from security s join security_type st on st.id = s.security_type_id where st.family = 'equity' order by s.id limit 50", [ctx.asOf]);
        const lines = ['Account,Type,Security,Trade date,Quantity,Price,Brokerage,External ref'];
        for (let i = 0; i < n; i += 1) { const s = secs[i % secs.length]; lines.push(`${accts[i % accts.length].code},BUY,${s.code},${ctx.asOf},${1 + (i % 7)},${s.close},${(Number(s.close) * 0.001).toFixed(2)},IMP-${stamp}-${i}`); }
        const form = () => { const f = new FormData(); f.set('template_code', 'transactions'); f.set('file', new Blob([lines.join('\n')], { type: 'text/csv' }), `bench-${stamp}.csv`); return f; };
        const g = `import ${n} transactions`;
        const batch = await step(g, 'upload, validate and dry run', 'ops', 'POST', '/imports/batches', undefined, { form: form() });
        await step(g, 'list its rows (first page)', 'ops', 'GET', `/imports/batches/${batch.id}/rows?page=1&pageSize=100`);
        await step(g, 'submit for approval', 'ops', 'POST', `/imports/batches/${batch.id}/submit`, {});
        await step(g, 'approve', 'checker', 'POST', `/imports/batches/${batch.id}/approve`, {});
        await step(g, 'post', 'ops', 'POST', `/imports/batches/${batch.id}/post`, {});
        const del = await step(g, 'delete the posted batch (ask)', 'ops', 'POST', `/imports/batches/${batch.id}/delete`, { reason: 'Load test clean-up' });
        await approveAction(g, del);
      });

      await scenario(async () => {
        const g = `corporate action for ${ctx.widelyHeld.holders} holders`;
        const ca = await step(g, 'create a cash dividend', 'ops', 'POST', '/corporate-actions', { security_id: sec, kind: 'dividend', ex_date: ctx.asOf, record_date: ctx.asOf, payment_date: ctx.asOf, rate: '2.50', rate_is_percent: false, tds_rate: '10', tds_threshold: '5000', taxable: true, notes: 'Load test dividend' });
        await step(g, 'approve', 'checker', 'POST', `/corporate-actions/${ca.id}/approve`, {});
        await step(g, 'preview entitlements', 'ops', 'GET', `/corporate-actions/${ca.id}/entitlements`);
        await step(g, 'apply to every holder', 'ops', 'POST', `/corporate-actions/${ca.id}/apply`, {});
        await step(g, 'reverse', 'ops', 'POST', `/corporate-actions/${ca.id}/reverse`, { reason: 'Load test clean-up' });
      });

      await scenario(async () => {
        const g = `fee run for the firm (${ctx.accountCount} accounts)`;
        // The last quarter that ended before the as-of date.
        const y = Number(ctx.asOf.slice(0, 4)); const m = Number(ctx.asOf.slice(5, 7));
        const qEndMonth = Math.floor((m - 1) / 3) * 3; // 0, 3, 6, 9
        const to = qEndMonth === 0 ? `${y - 1}-12-31` : new Date(Date.UTC(y, qEndMonth, 0)).toISOString().slice(0, 10);
        const from = `${to.slice(0, 5)}${String(Number(to.slice(5, 7)) - 2).padStart(2, '0')}-01`;
        await step(g, `calculate (preview) ${from} to ${to}`, 'ops', 'POST', '/fees/calculate', { scope_kind: 'firm', from, to, components: ['management'] });
        const run = await step(g, 'create the run', 'ops', 'POST', '/fees/runs', { scope_kind: 'firm', from, to, components: ['management'] });
        await step(g, 'open the run', 'ops', 'GET', `/fees/runs/${run.id}`);
        await step(g, 'approve', 'checker', 'POST', `/fees/runs/${run.id}/approve`, {});
        await step(g, 'post', 'ops', 'POST', `/fees/runs/${run.id}/post`, {});
        await step(g, 'invoice list, first page', 'ops', 'GET', '/fees/invoices?page=1&pageSize=50');
        const cancel = await step(g, 'cancel the posted run (ask)', 'ops', 'POST', `/fees/runs/${run.id}/cancel`, { reason: 'Load test clean-up' });
        await approveAction(g, cancel);
      });

      await scenario(async () => {
        const accountsIn = Number((await rows('select count(*) as n from account where strategy_id = $1', [ctx.strategyId]))[0].n);
        const g = `model rebalance for a strategy (${accountsIn} accounts)`;
        const held = await col("select security_id from (select l.security_id, count(*) as n from tax_lot l join account a on a.id = l.account_id join security s on s.id = l.security_id join security_type st on st.id = s.security_type_id where a.strategy_id = $1 and l.quantity_remaining > 0 and st.family = 'equity' group by 1 order by n desc limit 19) x", [ctx.strategyId]);
        const linesIn = [...held.map((id) => ({ security_id: id, weight_pct: '5' })), { line_kind: 'cash', weight_pct: String(100 - held.length * 5) }];
        const model = await step(g, 'create a model', 'fm', 'POST', '/models', { code: `BM${stamp}`.toUpperCase(), name: `Load test model ${stamp}`, strategy_id: ctx.strategyId, kind: 'static', versions: [{ effective_date: ctx.y1, note: 'Initial', lines: linesIn }] });
        await step(g, 'approve it', 'checker', 'POST', `/models/${model.id}/approve`, {});
        await step(g, 'assign it to the strategy', 'ops', 'POST', '/model-assignments', { model_id: model.id, scope_kind: 'strategy', scope_id: ctx.strategyId, valid_from: ctx.y1 });
        await step(g, 'drift screen', 'fm', 'GET', `/rebalance/drift?scope_kind=strategy&scope_id=${ctx.strategyId}`);
        const run = await step(g, 'preview the rebalance', 'fm', 'POST', '/rebalance/preview', { scope_kind: 'strategy', scope_id: ctx.strategyId, as_of: ctx.asOf, options: { cash: 'to_model', drift_threshold: 0, min_trade_value: 0, not_in_model: 'hold' } });
        await step(g, 'open the run again', 'fm', 'GET', `/rebalance/runs/${run.id}`);
        await step(g, 'discard it', 'fm', 'POST', `/rebalance/runs/${run.id}/discard`, {});
      });

      await scenario(async () => {
        const n = Math.min(200, ctx.accountCount);
        const g = `block order across ${n} accounts`;
        const accts = await col('select a.id from account a where exists (select 1 from txn t where t.account_id = a.id) order by a.id limit $1', [n]);
        const created = await step(g, 'create the orders', 'fm', 'POST', '/orders', { as_of: ctx.asOf, orders: accts.map((id) => ({ account_id: id, security_id: sec, side: 'buy', quantity: '10', order_type: 'market', note: 'Load test' })) });
        const ids = created.orders.map((o) => o.id);
        const verified = await step(g, 'verify (constraint checks)', 'ops', 'POST', '/orders/verify', { ids, as_of: ctx.asOf });
        const okIds = verified.verified.map((o) => o.id);
        if (!okIds.length) throw Object.assign(new Error('no order passed verification'), { handled: false });
        const blocks = await step(g, `block ${okIds.length} orders`, 'ops', 'POST', '/orders/blocks', { order_ids: okIds, broker_id: ctx.brokerId, exchange_id: ctx.exchangeId });
        const block = blocks.blocks[0];
        await step(g, 'send to the broker', 'ops', 'POST', `/orders/blocks/${block.id}/send`, {});
        const gross = Number(block.total_quantity) * Number(px);
        const deal = await step(g, 'enter the deal', 'ops', 'POST', `/orders/blocks/${block.id}/deals`, { trade_date: ctx.asOf, quantity: String(block.total_quantity), price: px, brokerage: (gross * 0.001).toFixed(2), taxes: (gross * 0.001).toFixed(2), deal_ref: `BENCH-${stamp}` });
        await step(g, 'allocate', 'ops', 'POST', `/orders/deals/${deal.id}/allocate`, {});
        await step(g, 'post the allocations', 'ops', 'POST', `/orders/deals/${deal.id}/post`, {});
        await step(g, 'orders list, first page', 'ops', 'GET', '/orders?page=1&pageSize=50');
      });
      out.suites.writes = { steps: steps.splice(0) };
    }

    if (suites.includes('batch')) {
      line(cell('ms', 9), cell('db ms', 9), cell('queries', 8), cell('API peak', 9), ' batch');
      await scenario(async () => {
        const g = 'alerts';
        if (!Number((await rows('select count(*) as n from alert_rule'))[0].n)) {
          await step(g, 'create a rule (cash below 2%)', 'ops', 'POST', '/alert-rules', { name: 'Cash below 2% of portfolio', kind: 'portfolio', scope_kind: 'firm', condition: { type: 'cash_pct_below', pct: '2', level: 'account' }, frequency: 'daily', keep_open: true });
          await step(g, 'create a rule (holding above 12%)', 'ops', 'POST', '/alert-rules', { name: 'Single holding above 12%', kind: 'portfolio', scope_kind: 'firm', condition: { type: 'position_weight_above', pct: '12' }, frequency: 'daily', keep_open: true });
          await step(g, 'create a rule (price moved 5%)', 'ops', 'POST', '/alert-rules', { name: 'Price moved 5% in a day', kind: 'market', scope_kind: 'firm', condition: { type: 'price_change_pct', days: 1, pct: '5', direction: 'either' }, frequency: 'daily' });
        }
        await step(g, 'evaluate every rule', 'ops', 'POST', '/alerts/evaluate', { date: ctx.asOf, force: true });
      });
      await scenario(async () => {
        const g = 'daily processing';
        const status = await step(g, 'status (next day)', 'ops', 'GET', '/processing/status');
        const date = status.date;
        await step(g, `run ${date}, every step`, 'ops', 'POST', '/processing/run', { date });
        const after = await step(g, 'status afterwards', 'ops', 'GET', `/processing/status?date=${date}`);
        for (const s of after.steps) {
          steps.push({ group: 'daily processing step', name: s.step, status: s.status, ms: s.duration_ms, text: s.summary?.text?.slice(0, 160) });
          line(cell(s.duration_ms, 9), cell('', 9), cell('', 8), cell('', 9), `   ${s.step}: ${s.status}  ${s.summary?.text?.slice(0, 110) ?? s.error ?? ''}`);
        }
      });
      await scenario(async () => {
        await step('valuation', 'rebuild the daily cache, whole firm, 30 days', 'ops', 'POST', '/valuation/rebuild', { scope_kind: 'firm', from: ctx.monthAgo, to: ctx.asOf });
        await step('valuation', 'performance batch, whole firm, 30 days', 'ops', 'POST', '/performance/batch', { from: ctx.monthAgo, to: ctx.asOf });
      });
      await scenario(async () => {
        await step('accruals', 'income accruals, whole firm, 30 days', 'ops', 'POST', '/processing/accruals', { from: ctx.monthAgo, to: ctx.asOf, scope_kind: 'firm' });
        await step('accruals', 'fee accruals, whole firm, 30 days', 'ops', 'POST', '/fees/accruals/run', { scope_kind: 'firm', from: ctx.monthAgo, to: ctx.asOf });
      });
      await scenario(async () => {
        const g = 'regulatory';
        const y = Number(ctx.asOf.slice(0, 4)); const m = Number(ctx.asOf.slice(5, 7));
        const mFrom = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
        const mTo = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
        const qEndMonth = Math.floor((m - 1) / 3) * 3;
        const qTo = qEndMonth === 0 ? `${y - 1}-12-31` : new Date(Date.UTC(y, qEndMonth, 0)).toISOString().slice(0, 10);
        const qFrom = `${qTo.slice(0, 5)}${String(Number(qTo.slice(5, 7)) - 2).padStart(2, '0')}-01`;
        await scenario(() => step(g, `monthly report to the regulator (${mFrom})`, 'compliance', 'POST', '/regulatory/formats/pms-monthly-sebi/generate', { period_from: mFrom, period_to: mTo, notes: 'Load test' }));
        await scenario(() => step(g, `quarterly disclosure tables (${qFrom})`, 'compliance', 'POST', '/regulatory/formats/pms-disclosure-tables/generate', { period_from: qFrom, period_to: qTo, notes: 'Load test' }));
        await scenario(() => step(g, 'portfolio manager filing for the quarter', 'compliance', 'POST', '/regulatory/filings', { kind: 'portfolio_manager', period_from: qFrom, period_to: qTo, notes: 'Load test' }));
        await scenario(() => step(g, 'client statement, one account', 'compliance', 'POST', '/regulatory/formats/pms-client-quarterly/generate', { period_from: qFrom, period_to: qTo, subject_id: ctx.accounts[0], notes: 'Load test' }));
        const members = Number((await rows('select count(*) as n from account where strategy_id = $1', [ctx.strategyId]))[0].n);
        await scenario(() => step(g, `investor disclosure statements (PDF) for one strategy, ${members} accounts`, 'compliance', 'POST', '/regulatory/disclosure/generate-all', { from: qFrom, to: qTo, scope_kind: 'strategy', scope_id: ctx.strategyId }));
      });
      out.suites.batch = { steps: steps.splice(0) };
    }
    out.api.rss_end_mb = api.rss();
    out.size_after = (await rows('select pg_database_size(current_database()) as bytes'))[0];
  } catch (err) {
    if (!err.apiDied) throw err;
    out.api_died = err.message;
    console.error(err.message);
  } finally {
    await api.stop();
    await db.end();
  }
  out.finished_at = new Date().toISOString();
  if (args.out) { fs.writeFileSync(args.out, JSON.stringify(out, null, 1)); console.log(`results written to ${args.out}`); }
}

main().catch((err) => { console.error(err); process.exit(1); });
export { percentile, sleep };
