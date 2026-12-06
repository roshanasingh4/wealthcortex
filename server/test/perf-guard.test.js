// Performance regression guard. Timings are not asserted (they depend on the machine); statement counts are:
// the busiest reads must cost the same number of statements for eight accounts as for one, so a
// query-per-account or query-per-row loop cannot come back unnoticed. See docs/performance.md.
import { beforeAll, describe, expect, it } from 'vitest';
import { dbStats, poolSettings, query, trackQueries, withTx } from '../src/db.js';
import { parseArgs, refusal } from '../src/cli/loadgen.js';
import { ensureDaily, computeReturns } from '../src/modules/performance/service.js';
import { twrDaily } from '../src/modules/performance/returns.js';
import { addDays, eachDay } from '../src/lib/dates.js';
import { D, Decimal } from '../src/lib/money.js';
import { listTransactions } from '../src/modules/transactions/service.js';
import { rebuildDaily, valuationAsOf } from '../src/modules/valuation/service.js';
import { api, makeAccount, makePrice, makeSecurity, postTxn, resetDb, seedBasics } from './helpers.js';

const db = { query };
const accounts = [];
const securities = [];
let client;

/** Statements run by fn and everything it awaits (work elsewhere in the process is not counted). */
const statements = async (fn) => (await trackQueries(fn)).queries;

beforeAll(async () => {
  await resetDb();
  const base = await seedBasics();
  securities.push(base.equity, await makeSecurity({ name: 'Beta Mills' }), await makeSecurity({ name: 'Gamma Works' }));
  accounts.push(base.account);
  for (let i = 0; i < 7; i += 1) accounts.push(await makeAccount({ owner_id: base.owner.id, strategy_id: base.strategy.id, name: `Guard account ${i}` }));
  for (const [k, s] of securities.entries()) {
    await makePrice(s.id, '2024-05-02', String(10 + k));
    await makePrice(s.id, '2024-06-03', String(12 + k));
    await makePrice(s.id, '2024-06-03', String(12.5 + k), { source: 'vendor' }); // two rows for one day: the later row wins
  }
  for (const a of accounts) {
    await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '100000' });
    for (const [k, s] of securities.entries()) await postTxn({ account_id: a.id, type: 'BUY', security_id: s.id, trade_date: '2024-05-02', quantity: '100', price: String(10 + k) });
    await postTxn({ account_id: a.id, type: 'SELL', security_id: securities[0].id, trade_date: '2024-06-01', quantity: '40', price: '12' });
  }
  client = await api();
});

describe('statement counts do not grow with the number of accounts', () => {
  const ids = (n) => accounts.slice(0, n).map((a) => a.id);

  it('valuation as of a date', async () => {
    const one = await statements(() => valuationAsOf(db, ids(1), '2024-06-30'));
    const eight = await statements(() => valuationAsOf(db, ids(8), '2024-06-30'));
    expect(eight).toBe(one);
    expect(one).toBeLessThanOrEqual(8);
  });

  it('the latest price is the last row on or before the date, also when a day has two', async () => {
    const { holdings } = await valuationAsOf(db, ids(1), '2024-06-30');
    expect(holdings.map((h) => [h.price, h.price_date])).toEqual([['12.500000', '2024-06-03'], ['13.500000', '2024-06-03'], ['14.500000', '2024-06-03']]);
    const earlier = await valuationAsOf(db, ids(1), '2024-05-20');
    expect(earlier.holdings.map((h) => h.price)).toEqual(['10.000000', '11.000000', '12.000000']);
    expect((await valuationAsOf(db, ids(1), '2024-05-01')).holdings).toEqual([]);
  });

  it('transaction list', async () => {
    const one = await statements(() => listTransactions(db, ids(1), { pageSize: 50 }));
    const eight = await statements(() => listTransactions(db, ids(8), { pageSize: 50 }));
    expect(eight).toBe(one);
    expect(one).toBeLessThanOrEqual(3);
  });

  it('daily valuation rebuild (one chunk)', async () => {
    const one = await statements(() => withTx((tx) => rebuildDaily(tx, ids(1), '2024-05-01', '2024-06-30')));
    const eight = await statements(() => withTx((tx) => rebuildDaily(tx, ids(8), '2024-05-01', '2024-06-30')));
    expect(eight).toBe(one);
  });

  it('returns by account, once the daily values are there', async () => {
    await computeReturns(db, ids(8), { from: '2024-05-01', to: '2024-06-30' });
    const one = await statements(() => computeReturns(db, ids(1), { from: '2024-05-01', to: '2024-06-30' }));
    const eight = await statements(() => computeReturns(db, ids(8), { from: '2024-05-01', to: '2024-06-30' }));
    expect(eight).toBe(one);
    expect(one).toBeLessThanOrEqual(12);
  });

  it('holdings and transactions over HTTP', async () => {
    // The request runs on the server's side of a socket, so it is counted in the process-wide total; a warm-up
    // call first lets session bookkeeping settle.
    const count = async (url) => {
      await client.get(url);
      const before = dbStats.queries;
      const res = await client.get(url);
      expect(res.status).toBe(200);
      return dbStats.queries - before;
    };
    const holdingsOne = await count(`/api/valuation/holdings?scope_kind=account&scope_id=${accounts[0].id}&as_of=2024-06-30`);
    const holdingsFirm = await count('/api/valuation/holdings?scope_kind=firm&as_of=2024-06-30');
    expect(holdingsFirm).toBeLessThanOrEqual(holdingsOne);
    expect(holdingsOne).toBeLessThanOrEqual(24);
    const txnOne = await count(`/api/transactions?scope_kind=account&scope_id=${accounts[0].id}`);
    const txnFirm = await count('/api/transactions?scope_kind=firm');
    expect(txnFirm).toBeLessThanOrEqual(txnOne);
    expect(txnOne).toBeLessThanOrEqual(10);
  });
});

describe('work that must not grow with the number of rows', () => {
  const ids = (n) => accounts.slice(0, n).map((a) => a.id);

  it('every transaction in one statement gives the same rows, in the same order, as reading every page', async () => {
    const filters = { status: 'posted', sort: 'trade_date', dir: 'asc' };
    const paged = [];
    for (let page = 1; ; page += 1) {
      const res = await listTransactions(db, ids(8), { ...filters, page, pageSize: 7 });
      paged.push(...res.rows);
      if (paged.length >= res.total) break;
    }
    const paging = await listTransactions(db, ids(8), { ...filters, pageSize: 7 });
    let all;
    const n = await statements(async () => { all = await listTransactions(db, ids(8), filters, { all: true }); });
    expect(n).toBe(1);
    expect(all.rows).toEqual(paged);
    expect(all.total).toBe(paging.total);
    expect(all.totals).toEqual(paging.totals);
  });

  it('the transaction statement report reads its rows in one statement, not a page at a time', async () => {
    const url = '/api/reports/transaction-statement/run?scope_kind=firm&from=2024-04-01&to=2024-06-30';
    await client.get(url);
    const before = dbStats.queries;
    const res = await client.get(url);
    expect(res.status).toBe(200);
    expect(res.body.row_count).toBe(accounts.length * 5);
    expect(dbStats.queries - before).toBeLessThanOrEqual(12);
  });

  it('a complete daily cache is confirmed with one statement', async () => {
    await ensureDaily(db, ids(8), '2024-05-01', '2024-06-30');
    expect(await statements(() => ensureDaily(db, ids(8), '2024-05-01', '2024-06-30'))).toBe(1);
  });

  it('the total alone is the same as the total worked out with every account', async () => {
    const full = await computeReturns(db, ids(8), { from: '2024-05-01', to: '2024-06-30' });
    const total = await computeReturns(db, ids(8), { from: '2024-05-01', to: '2024-06-30', totalOnly: true });
    expect(total.rows).toEqual([]);
    expect(total.total).toEqual(full.total);
    expect(full.rows).toHaveLength(8);
  });

  it('holdings for the whole firm, by account, cost no more statements than for one account', async () => {
    const count = async (url) => {
      await client.get(url);
      const before = dbStats.queries;
      const res = await client.get(url);
      expect(res.status).toBe(200);
      return { n: dbStats.queries - before, body: res.body };
    };
    const one = await count(`/api/reports/holdings/run?scope_kind=account&scope_id=${accounts[0].id}&as_of=2024-06-30`);
    const firm = await count('/api/reports/holdings/run?scope_kind=firm&as_of=2024-06-30');
    expect(firm.n).toBeLessThanOrEqual(one.n);
    // Three holdings and a cash line per account.
    expect(firm.body.row_count).toBe(accounts.length * 4);
    const plain = await count('/api/valuation/holdings?scope_kind=firm&as_of=2024-06-30');
    expect(plain.n).toBeLessThanOrEqual(one.n);
  });
});

describe('helpers on the hot path give the same results as before', () => {
  it('eachDay lists the same dates as stepping addDays', () => {
    const stepped = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };
    for (const [from, to] of [['2023-12-25', '2025-03-05'], ['2024-02-28', '2024-03-01'], ['2024-06-30', '2024-06-30'], ['2024-07-01', '2024-06-30']]) {
      expect(eachDay(from, to)).toEqual(stepped(from, to));
    }
    expect(eachDay('2024-02-27', '2024-03-02')).toEqual(['2024-02-27', '2024-02-28', '2024-02-29', '2024-03-01', '2024-03-02']);
  });

  it('D returns a Decimal as it is and makes one from anything else', () => {
    const x = new Decimal('12.3400');
    expect(D(x)).toBe(x);
    expect(D('12.34').eq(x)).toBe(true);
    expect(D(null).isZero()).toBe(true);
    expect(D('').isZero()).toBe(true);
  });

  it('a time-weighted return without the daily series is the same return with the same flags', () => {
    const days = [
      { date: '2024-01-01', value: D('0'), flow: D('0'), addBack: D('0') },
      { date: '2024-01-02', value: D('1000'), flow: D('1000'), addBack: D('0') },
      { date: '2024-01-03', value: D('1012.5'), flow: D('0'), addBack: D('1.25') },
      { date: '2024-01-04', value: D('0'), flow: D('-1015'), addBack: D('0') },
      { date: '2024-01-05', value: D('0'), flow: D('0'), addBack: D('0') },
      { date: '2024-01-06', value: D('500'), flow: D('-10'), addBack: D('0') },
    ];
    const full = twrDaily(days);
    const lean = twrDaily(days, { series: false });
    expect(lean.return.toString()).toBe(full.return.toString());
    expect(lean.flagged).toEqual(full.flagged);
    expect(lean.flaggedLive).toBe(full.days.filter((d) => d.flagged && !d.empty).length);
    expect(lean.days).toEqual([]);
    expect(lean.index).toBeNull();
    expect(full.flaggedLive).toBe(1);
  });
});

describe('the daily cache is filled only where it is missing', () => {
  const dump = async (id) => ({
    values: (await query('select * from account_value_daily where account_id = $1 order by date', [id])).rows,
    positions: (await query('select * from position_daily where account_id = $1 order by date, security_id', [id])).rows,
    cash: (await query('select * from cash_daily where account_id = $1 order by date', [id])).rows,
  });

  it('a period that starts before and ends after the cached days adds the two ends and leaves the middle alone', async () => {
    const id = accounts[1].id;
    for (const t of ['account_value_daily', 'position_daily', 'cash_daily']) await query(`delete from ${t} where account_id = $1`, [id]);
    await withTx((tx) => rebuildDaily(tx, [id], '2024-05-10', '2024-06-10'));
    const version = async () => (await query("select xmin::text as v from account_value_daily where account_id = $1 and date = '2024-05-20'", [id])).rows[0].v;
    const before = await version();
    expect((await ensureDaily(db, [id], '2024-04-20', '2024-06-30')).rebuilt).toBe(1);
    expect(await version()).toBe(before); // the row that was there was not rewritten
    const filled = await dump(id);
    expect(filled.values).toHaveLength(72);
    expect((await ensureDaily(db, [id], '2024-04-20', '2024-06-30')).rebuilt).toBe(0);
    // The same rows as building the whole period in one go.
    await ensureDaily(db, [id], '2024-04-20', '2024-06-30', { refresh: true });
    expect(await dump(id)).toEqual(filled);
  });

  it('a hole inside the cached days rebuilds the whole period', async () => {
    const id = accounts[2].id;
    await ensureDaily(db, [id], '2024-05-01', '2024-06-30', { refresh: true });
    const whole = await dump(id);
    await query("delete from account_value_daily where account_id = $1 and date = '2024-05-15'", [id]);
    expect((await ensureDaily(db, [id], '2024-05-01', '2024-06-30')).rebuilt).toBe(1);
    expect(await dump(id)).toEqual(whole);
  });
});

describe('a rebuild writes only the days that differ', () => {
  const id = () => accounts[3].id;
  const rows = async (table) => (await query(`select t.*, t.xmin::text as version from ${table} t where account_id = $1 order by date${table === 'position_daily' ? ', security_id' : ''}`, [id()])).rows;
  const strip = (list) => list.map(({ version, ...r }) => r);

  it('running it twice leaves every row untouched the second time', async () => {
    await withTx((tx) => rebuildDaily(tx, [id()], '2024-05-01', '2024-06-30'));
    const first = { p: await rows('position_daily'), c: await rows('cash_daily'), v: await rows('account_value_daily') };
    expect(first.p.length).toBeGreaterThan(100);
    await withTx((tx) => rebuildDaily(tx, [id()], '2024-05-01', '2024-06-30'));
    expect({ p: await rows('position_daily'), c: await rows('cash_daily'), v: await rows('account_value_daily') }).toEqual(first);
  });

  it('a wrong, a missing and a surplus row are all put right, and only their days are rewritten', async () => {
    const before = { p: await rows('position_daily'), c: await rows('cash_daily'), v: await rows('account_value_daily') };
    await query("update position_daily set market_value = market_value + 1 where account_id = $1 and date = '2024-05-20' and security_id = $2", [id(), securities[1].id]);
    await query("delete from position_daily where account_id = $1 and date = '2024-05-21' and security_id = $2", [id(), securities[2].id]);
    await query("insert into position_daily (account_id, security_id, date, quantity, cost) values ($1, $2, '2024-05-01', 5, 50)", [id(), securities[0].id]); // nothing was held that day
    await query("update cash_daily set balance = 1 where account_id = $1 and date = '2024-05-22'", [id()]);
    await query("update account_value_daily set net_value = 1, expenses = 7 where account_id = $1 and date = '2024-05-23'", [id()]);
    await query("delete from account_value_daily where account_id = $1 and date = '2024-05-24'", [id()]);
    await withTx((tx) => rebuildDaily(tx, [id()], '2024-05-01', '2024-06-30'));
    const after = { p: await rows('position_daily'), c: await rows('cash_daily'), v: await rows('account_value_daily') };
    expect(strip(after.p)).toEqual(strip(before.p));
    expect(strip(after.c)).toEqual(strip(before.c));
    expect(strip(after.v)).toEqual(strip(before.v));
    const rewritten = (a, b) => a.filter((r, i) => r.version !== b[i].version).map((r) => r.date);
    expect([...new Set(rewritten(after.p, before.p))]).toEqual(['2024-05-20', '2024-05-21']);
    expect(rewritten(after.c, before.c)).toEqual(['2024-05-22']);
    expect(rewritten(after.v, before.v)).toEqual(['2024-05-23', '2024-05-24']);
  });

  it('a back-dated transaction changes the days from its date on, and a rebuild of part of the range matches a rebuild of all of it', async () => {
    await postTxn({ account_id: id(), type: 'BUY', security_id: securities[1].id, trade_date: '2024-06-10', quantity: '10', price: '11' });
    await withTx((tx) => rebuildDaily(tx, [id()], '2024-06-01', '2024-06-30'));
    const partial = { p: strip(await rows('position_daily')), c: strip(await rows('cash_daily')), v: strip(await rows('account_value_daily')) };
    for (const t of ['account_value_daily', 'position_daily', 'cash_daily']) await query(`delete from ${t} where account_id = $1`, [id()]);
    await withTx((tx) => rebuildDaily(tx, [id()], '2024-05-01', '2024-06-30'));
    expect({ p: strip(await rows('position_daily')), c: strip(await rows('cash_daily')), v: strip(await rows('account_value_daily')) }).toEqual(partial);
    expect(partial.p.find((r) => r.date === '2024-06-10' && r.security_id === securities[1].id).quantity).toBe('110.000000');
    expect(partial.p.find((r) => r.date === '2024-06-09' && r.security_id === securities[1].id).quantity).toBe('100.000000');
  });
});

describe('connection pool settings', () => {
  it('has limits by default', () => {
    expect(poolSettings.max).toBeGreaterThanOrEqual(10);
    expect(poolSettings.statementTimeoutMs).toBeGreaterThan(0);
    expect(poolSettings.idleInTransactionTimeoutMs).toBeGreaterThan(0);
    expect(poolSettings.acquireTimeoutMs).toBeGreaterThan(0);
  });

  it('the server enforces them on a connection', async () => {
    const { rows } = await query("select current_setting('statement_timeout') as statement, current_setting('idle_in_transaction_session_timeout') as idle");
    expect(rows[0].statement).not.toBe('0');
    expect(rows[0].idle).not.toBe('0');
  });
});

describe('load generator safety', () => {
  const args = (...list) => parseArgs(list);
  it('only ever touches a scratch database', () => {
    expect(refusal(args('--db', 'wealthcortex'))).toMatch(/must be named wealthcortex_load_/);
    expect(refusal(args('--db', 'wealthcortex_test'))).toMatch(/must be named/);
    expect(refusal(args('--db', 'wealthcortex_load_x; drop database y'))).toMatch(/must be named/);
    expect(refusal(args())).toMatch(/Name the scratch database/);
    expect(refusal(args('--db', 'wealthcortex_load_s'))).toBeNull();
  });
  it('refuses in production', () => {
    expect(refusal(args('--db', 'wealthcortex_load_s'), { NODE_ENV: 'production' })).toMatch(/production/);
  });
});
