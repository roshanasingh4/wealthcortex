// Performance service: period returns, period table, stored series, segment performance,
// contribution, attribution, composites and risk. Arithmetic lives in returns.js.
//
// Period convention (the same everywhere): a period runs from the CLOSE of `from` to the close
// of `to`. The beginning value is account_value_daily.net_value on `from`; flows and expenses
// dated after `from` up to and including `to` belong to the period. "Since inception" therefore
// starts on the day before the start date, where the value is zero.
//
// Results carry each return twice: as a fraction with 8 decimals (`return`: '0.05000000') for
// further calculation, and as a percentage with 4 decimals (`return_pct`: '5.0000') for display.

import { many, one, withTx } from '../../db.js';
import { badRequest, notFound } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { addDays, addMonths, addYears, daysBetween, eachDay, fyStart, isDate, isWeekend, monthEnd, today } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';
import { ensureParam, getParam } from '../../lib/params.js';
import { benchmarkReturn } from '../securities/prices.js';
import { rebuildDaily } from '../valuation/service.js';
import {
  annualize, beta, dietz, flowWeight, informationRatio, maxDrawdown, modifiedDietz, sharpe, simpleReturn, sortino, trackingError,
  twrDaily, volatility, xirr,
} from './returns.js';

export const METHODS = ['simple', 'dietz', 'modified_dietz', 'twr_daily', 'xirr'];
export const METHOD_LABELS = {
  simple: 'Simple return', dietz: 'Dietz', modified_dietz: 'Modified Dietz', twr_daily: 'Time-weighted, daily valuation', xirr: 'Money-weighted (XIRR)',
};
export const SEGMENT_LEVELS = ['asset_class', 'security_type', 'sector', 'security'];

const ONE = new Decimal(1);
const fr = (d) => (d === null || d === undefined ? null : D(d).toFixed(8));
const pc = (d) => (d === null || d === undefined ? null : D(d).times(100).toFixed(4));
const f4 = (d) => D(d).toFixed(4);
const minus = (a, b) => (a === null || b === null || a === undefined || b === undefined ? null : D(a).minus(D(b)));
const isTxClient = (db) => typeof db?.release === 'function';
/** Run fn in a transaction: the caller's when it gave us one, otherwise a new one. */
const inTx = (db, fn) => (isTxClient(db) ? fn(db) : withTx(fn));

// ---- parameters ----

export async function ensurePerformanceParams(db) {
  await ensureParam(db, {
    category: 'Performance', key: 'risk_free_rate_pct', value: '6.5', data_type: 'decimal',
    description: 'Annual risk-free rate, in percent, used for Sharpe and Sortino ratios',
  });
}

/** The return method to use when none is asked for: the `default_return_method` parameter if it is one we compute. */
export async function defaultMethod(db) {
  const m = await getParam(db, 'default_return_method', 'twr_daily');
  return METHODS.includes(m) ? m : 'twr_daily';
}

export async function annualizeThreshold(db) {
  const v = await getParam(db, 'annualize_after_days', 365);
  return Number.isFinite(Number(v)) ? Number(v) : 365;
}

async function resolveMethod(db, method) {
  if (!method) return defaultMethod(db);
  if (!METHODS.includes(method)) throw badRequest(`method must be one of ${METHODS.join(', ')}`, [{ path: 'method', message: 'Unknown return method' }]);
  return method;
}

/** The firm's processing date, else today. */
export async function processingDate(db) {
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}

// ---- daily values ----

/**
 * Make sure account_value_daily (and the other daily tables) has a row for every date from..to for
 * each account, calling valuation's rebuildDaily for the part that is missing. Rows that exist are
 * trusted: after back-dated postings or price changes pass `{ refresh: true }` (or run the batch).
 * @returns { rebuilt: number of accounts rebuilt }
 */
export async function ensureDaily(db, accountIds, from, to, { refresh = false } = {}) {
  if (!accountIds?.length || from > to) return { rebuilt: 0 };
  const expected = daysBetween(from, to) + 1;
  const plan = async (q) => {
    const rows = await many(q, `
      select a.id, count(v.date)::int as n, min(v.date) as lo, max(v.date) as hi
      from unnest($1::bigint[]) as a(id)
      left join account_value_daily v on v.account_id = a.id and v.date between $2 and $3
      group by a.id`, [accountIds, from, to]);
    const starts = new Map(); // rebuild start date -> [account ids]
    for (const r of rows) {
      let start = null;
      if (refresh || r.n === 0) start = from;
      else if (r.n !== expected) start = r.lo === from && r.n === daysBetween(r.lo, r.hi) + 1 ? addDays(r.hi, 1) : from;
      if (start) starts.set(start, [...(starts.get(start) ?? []), r.id]);
    }
    return starts;
  };
  if (!refresh && (await plan(db)).size === 0) return { rebuilt: 0 };
  return inTx(db, async (tx) => {
    // One rebuild at a time: two requests filling the same range would collide on the primary key.
    await tx.query("select pg_advisory_xact_lock(hashtext('wc_performance_ensure_daily'))");
    const starts = await plan(tx);
    let rebuilt = 0;
    for (const [start, ids] of starts) {
      await rebuildDaily(tx, ids, start, to);
      rebuilt += ids.length;
    }
    return { rebuilt };
  });
}

/** Summed daily values over the accounts: Map(date -> { value, flow, expenses }) as Decimals. */
async function loadTotals(db, accountIds, from, to) {
  const rows = accountIds.length ? await many(db, `
    select date, sum(net_value) as value, sum(net_flow) as flow, sum(expenses) as expenses
    from account_value_daily where account_id = any($1) and date between $2 and $3 group by date`, [accountIds, from, to]) : [];
  return new Map(rows.map((r) => [r.date, { value: D(r.value), flow: D(r.flow), expenses: D(r.expenses) }]));
}

/** The same per account: Map(account_id -> Map(date -> { value, flow, expenses })). */
async function loadByAccount(db, accountIds, from, to) {
  const rows = accountIds.length ? await many(db, `
    select account_id, date, net_value as value, net_flow as flow, expenses
    from account_value_daily where account_id = any($1) and date between $2 and $3`, [accountIds, from, to]) : [];
  const out = new Map(accountIds.map((id) => [id, new Map()]));
  for (const r of rows) out.get(r.account_id)?.set(r.date, { value: D(r.value), flow: D(r.flow), expenses: D(r.expenses) });
  return out;
}

const EMPTY_DAY = { value: ZERO, flow: ZERO, expenses: ZERO };

/** Daily rows for the calculators: [{ date, value, flow, addBack, expenses }] for every date from..to. */
function toDays(byDate, from, to, beforeExpenses) {
  return eachDay(from, to).map((date) => {
    const r = byDate.get(date) ?? EMPTY_DAY;
    return { date, value: r.value, flow: r.flow, expenses: r.expenses, addBack: beforeExpenses ? r.expenses : ZERO };
  });
}

/**
 * One period from daily rows (days[0] is the opening valuation).
 * Before-expenses: TWR adds the day's expenses back to its closing value; the other methods treat
 * expenses as money taken out (a negative flow on the day charged).
 * @returns Decimals: { begin, end, flow, expenses, gain, ret, irr, flagged }
 */
export function calcPeriod(days, method) {
  const from = days[0].date;
  const to = days[days.length - 1].date;
  const begin = days[0].value;
  const end = days[days.length - 1].value;
  let flow = ZERO;
  let expenses = ZERO;
  let addedBack = ZERO;
  const flows = [];
  for (let i = 1; i < days.length; i += 1) {
    flow = flow.plus(days[i].flow);
    expenses = expenses.plus(days[i].expenses);
    addedBack = addedBack.plus(days[i].addBack);
    const adj = days[i].flow.minus(days[i].addBack);
    if (!adj.isZero()) flows.push({ date: days[i].date, amount: adj });
  }
  const adjFlow = flow.minus(addedBack);
  let ret = null;
  let irr = null;
  let flagged = 0;
  if (days.length > 1) {
    switch (method) {
      case 'simple': ret = simpleReturn(begin, end, adjFlow); break;
      case 'dietz': ret = dietz(begin, end, adjFlow); break;
      case 'modified_dietz': ret = modifiedDietz(begin, end, flows, from, to); break;
      case 'xirr': {
        // Investor's side: capital in is negative. A flow at the start of day d is dated d - 1 (the previous close).
        const cash = [{ date: from, amount: begin.neg() }, ...flows.map((f) => ({ date: addDays(f.date, -1), amount: f.amount.neg() })), { date: to, amount: end }]
          .filter((c) => !c.amount.isZero());
        irr = xirr(cash);
        if (irr !== null) {
          // Compound the rate over the days capital was at work: first cash flow to last. For an account that
          // was emptied before `to` this stops at the last withdrawal instead of compounding on to the period end.
          const first = cash.reduce((m, c) => (c.date < m ? c.date : m), to);
          const last = cash.reduce((m, c) => (c.date > m ? c.date : m), first);
          ret = ONE.plus(irr).pow(new Decimal(daysBetween(first, last)).div(365)).minus(ONE);
        }
        break;
      }
      default: {
        const t = twrDaily(days);
        ret = t.return;
        flagged = t.days.filter((d) => d.flagged && !d.empty).length;
      }
    }
  }
  return { begin, end, flow, expenses, gain: end.minus(begin).minus(adjFlow), ret, irr, flagged };
}

/** Annualized figure for a period result, or null when the period is not longer than the threshold. */
function annualized(calc, method, days, threshold) {
  if (calc.ret === null || !(days > threshold)) return null;
  if (method === 'xirr' && calc.irr !== null) return calc.irr;
  return annualize(calc.ret, days, { method: 'compound', threshold });
}

/** Shape a calcPeriod result for output. `days` is the length used for annualization. */
function shape(calc, method, days, threshold) {
  const ann = annualized(calc, method, days, threshold);
  return {
    begin_value: f4(calc.begin), end_value: f4(calc.end), net_flow: f4(calc.flow), expenses: f4(calc.expenses), gain: f4(calc.gain),
    days,
    return: fr(calc.ret),
    annualized_return: fr(ann),
    annualized: ann !== null,
    return_pct: pc(ann ?? calc.ret),
    flagged_days: calc.flagged,
  };
}

async function accountMeta(db, accountIds) {
  if (!accountIds.length) return [];
  return many(db, `
    select a.id, a.code, a.name, a.strategy_id, a.inception_date, a.performance_start_date,
      coalesce(a.performance_start_date, a.inception_date) as start_date
    from account a where a.id = any($1) order by a.code, a.id`, [accountIds]);
}

const earliest = (dates) => dates.filter(Boolean).sort()[0] ?? null;
/** Days used for annualization: from the later of `from` and the day before the start date. */
const effectiveDays = (from, to, startDate) => {
  const eff = startDate && addDays(startDate, -1) > from ? addDays(startDate, -1) : from;
  return Math.max(0, daysBetween(eff, to));
};

function checkRange(from, to) {
  const details = [['from', from], ['to', to]].filter(([, v]) => !isDate(v)).map(([k]) => ({ path: k, message: 'Required date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give a from and a to date', details);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
}

/**
 * Return for one period, per account and for the accounts together.
 * The total is computed on summed values and flows (it is not an average of the account returns).
 *
 * @param opts { from, to, method = default_return_method, beforeExpenses = false }
 * @returns {
 *   from, to, method, before_expenses, annualize_after_days,
 *   rows: [{ account_id, account_code, account_name, begin_value, end_value, net_flow, expenses, gain, days,
 *            return, annualized_return, annualized, return_pct, flagged_days }],
 *   total: { same fields without the account } }
 *   `return` is the cumulative period return; `annualized_return` is null unless the period is longer than the
 *   threshold; `return_pct` is the figure to show (annualized when there is one). `flagged_days` counts days on
 *   which a TWR could not be computed (no capital at the start of the day).
 */
export async function computeReturns(db, accountIds, { from, to, method, beforeExpenses = false } = {}) {
  checkRange(from, to);
  const m = await resolveMethod(db, method);
  const threshold = await annualizeThreshold(db);
  await ensureDaily(db, accountIds, from, to);
  const meta = await accountMeta(db, accountIds);
  const byAccount = await loadByAccount(db, accountIds, from, to);
  const totals = new Map();
  const rows = meta.map((a) => {
    const mine = byAccount.get(a.id) ?? new Map();
    for (const [date, r] of mine) {
      const t = totals.get(date);
      totals.set(date, t ? { value: t.value.plus(r.value), flow: t.flow.plus(r.flow), expenses: t.expenses.plus(r.expenses) } : r);
    }
    const calc = calcPeriod(toDays(mine, from, to, beforeExpenses), m);
    return { account_id: a.id, account_code: a.code, account_name: a.name, ...shape(calc, m, effectiveDays(from, to, a.start_date), threshold) };
  });
  const total = shape(calcPeriod(toDays(totals, from, to, beforeExpenses), m), m, effectiveDays(from, to, earliest(meta.map((a) => a.start_date))), threshold);
  return { from, to, method: m, before_expenses: !!beforeExpenses, annualize_after_days: threshold, rows, total };
}

// ---- benchmark ----

/**
 * The benchmark to compare a set of accounts with on a date: each account's own portfolio-level
 * account_benchmark (latest valid_from on or before the date, asset_class_id null), else its strategy's.
 * When the accounts do not share one, the benchmark covering the largest net value is used and `mixed` is true.
 * @returns { id, code, name, mixed } | null
 */
export async function resolveBenchmark(db, accountIds, asOf) {
  if (!accountIds.length) return null;
  const rows = await many(db, `
    select a.id, coalesce(ab.benchmark_id, s.benchmark_id) as benchmark_id, coalesce(v.net_value, 0) as net_value
    from account a
    left join strategy s on s.id = a.strategy_id
    left join lateral (
      select benchmark_id from account_benchmark where account_id = a.id and asset_class_id is null and valid_from <= $2
      order by valid_from desc, id desc limit 1) ab on true
    left join account_value_daily v on v.account_id = a.id and v.date = $2
    where a.id = any($1)`, [accountIds, asOf]);
  const weight = new Map();
  for (const r of rows) {
    const k = r.benchmark_id ?? 0;
    const w = weight.get(k) ?? { value: ZERO, count: 0 };
    weight.set(k, { value: w.value.plus(Decimal.max(D(r.net_value), ZERO)), count: w.count + 1 });
  }
  const ranked = [...weight.entries()].filter(([k]) => k !== 0).sort((a, b) => b[1].value.cmp(a[1].value) || b[1].count - a[1].count || a[0] - b[0]);
  if (!ranked.length) return null;
  const bm = await one(db, 'select id, code, name from benchmark where id = $1', [ranked[0][0]]);
  return bm ? { ...bm, mixed: weight.size > 1 } : null;
}

async function safeBenchmarkReturn(db, benchmarkId, from, to) {
  if (!benchmarkId || from > to) return null;
  try {
    const r = await benchmarkReturn(db, benchmarkId, from, to);
    return r === null ? null : D(r);
  } catch (err) {
    if (err?.status) return null;
    throw err;
  }
}

/**
 * Benchmark level on each of `dates`, rebased to 100 on dates[0] (latest value on or before each date).
 * An index is read in one query. A blend is priced with one benchmarkReturn call per date, so keep the list short.
 * @returns Map(date -> Decimal); dates without a value are absent
 */
export async function benchmarkLevels(db, benchmarkId, dates) {
  const out = new Map();
  if (!benchmarkId || !dates.length) return out;
  const blend = await one(db, `
    select b.id from benchmark b where b.id = $1 and b.kind = 'blend'
      and exists (select 1 from benchmark_component c where c.benchmark_id = b.id)`, [benchmarkId]);
  if (blend) {
    for (const d of dates) {
      const r = await safeBenchmarkReturn(db, benchmarkId, dates[0], d);
      if (r !== null) out.set(d, ONE.plus(r).times(100));
    }
    return out;
  }
  const values = await many(db, 'select date, value from benchmark_value where benchmark_id = $1 and date <= $2 order by date', [benchmarkId, dates[dates.length - 1]]);
  let i = 0;
  let current = null;
  let base = null;
  for (const d of dates) {
    while (i < values.length && values[i].date <= d) {
      current = D(values[i].value);
      i += 1;
    }
    if (current === null || current.isZero()) continue;
    base ??= current;
    out.set(d, current.div(base).times(100));
  }
  return out;
}

// ---- period table ----

export const PERIODS = [
  { key: '1m', label: '1 month', start: (asOf) => addMonths(asOf, -1) },
  { key: '3m', label: '3 months', start: (asOf) => addMonths(asOf, -3) },
  { key: '6m', label: '6 months', start: (asOf) => addMonths(asOf, -6) },
  { key: '1y', label: '1 year', start: (asOf) => addYears(asOf, -1) },
  { key: '3y', label: '3 years', start: (asOf) => addYears(asOf, -3) },
  { key: '5y', label: '5 years', start: (asOf) => addYears(asOf, -5) },
  { key: 'fytd', label: 'Financial year to date', start: (asOf) => addDays(fyStart(asOf), -1) },
  { key: 'si', label: 'Since inception', start: (asOf, inception) => (inception ? addDays(inception, -1) : null) },
];

/**
 * Standard period table as of a date: 1M, 3M, 6M, 1Y, 3Y, 5Y, financial year to date (from 1 April) and since
 * inception (from the earliest performance_start_date, else inception_date, of the accounts), each with the
 * benchmark return and the excess. Returns over the `annualize_after_days` threshold are annualized (compound);
 * the benchmark is annualized the same way and the excess is the difference of the figures shown.
 * A period that starts before the accounts existed is not available (`available: false`, returns null).
 *
 * @param opts { method = default_return_method, beforeExpenses = false }
 * @returns {
 *   as_of, method, before_expenses, annualize_after_days, inception_date,
 *   benchmark: { id, code, name, mixed } | null,
 *   periods: [{ key, label, from, to, days, available, begin_value, end_value, net_flow, expenses, gain,
 *               return, annualized_return, annualized, return_pct, flagged_days,
 *               benchmark_return, benchmark_annualized_return, benchmark_return_pct, excess_return, excess_return_pct }],
 *   notes: [string] }
 */
export async function periodTable(db, accountIds, asOf, { method, beforeExpenses = false } = {}) {
  if (!isDate(asOf)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
  const m = await resolveMethod(db, method);
  const threshold = await annualizeThreshold(db);
  const meta = await accountMeta(db, accountIds);
  const inception = earliest(meta.map((a) => a.start_date));
  const first = inception ? addDays(inception, -1) : null;
  const notes = [];
  let totals = new Map();
  if (first && first <= asOf) {
    await ensureDaily(db, accountIds, first, asOf);
    totals = await loadTotals(db, accountIds, first, asOf);
  }
  const benchmark = await resolveBenchmark(db, accountIds, asOf);
  if (benchmark?.mixed) notes.push(`The accounts have different benchmarks; ${benchmark.name} covers the largest value and is shown.`);
  if (!meta.length) notes.push('No accounts in this coverage.');
  else if (!inception) notes.push('None of the accounts has an inception date, so no period can be measured.');

  const periods = [];
  let flagged = 0;
  for (const p of PERIODS) {
    const from = p.start(asOf, inception);
    const days = from ? daysBetween(from, asOf) : 0;
    const available = !!from && !!first && from >= first && from < asOf;
    const row = {
      key: p.key, label: p.label, from, to: asOf, days, available,
      begin_value: null, end_value: null, net_flow: null, expenses: null, gain: null,
      return: null, annualized_return: null, annualized: false, return_pct: null, flagged_days: 0,
      benchmark_return: null, benchmark_annualized_return: null, benchmark_return_pct: null, excess_return: null, excess_return_pct: null,
    };
    if (available) {
      const calc = calcPeriod(toDays(totals, from, asOf, beforeExpenses), m);
      Object.assign(row, shape(calc, m, days, threshold));
      flagged += calc.flagged;
      const shown = annualized(calc, m, days, threshold) ?? calc.ret;
      if (benchmark) {
        const b = await safeBenchmarkReturn(db, benchmark.id, from, asOf);
        const bShown = b === null ? null : annualize(b, days, { method: 'compound', threshold });
        row.benchmark_return = fr(b);
        row.benchmark_annualized_return = b !== null && days > threshold ? fr(bShown) : null;
        row.benchmark_return_pct = pc(bShown);
        const excess = minus(shown, bShown);
        row.excess_return = fr(excess);
        row.excess_return_pct = pc(excess);
      }
    }
    periods.push(row);
  }
  if (flagged) notes.push('On some days there was no capital at the start of the day; those days count as a zero return.');
  if (periods.some((p) => p.annualized)) notes.push(`Returns for periods longer than ${threshold} days are annualized.`);
  return { as_of: asOf, method: m, before_expenses: !!beforeExpenses, annualize_after_days: threshold, inception_date: inception, benchmark, periods, notes };
}

// ---- daily audit and chart ----

/**
 * Daily valuation audit: everything needed to check a time-weighted return by hand.
 * Row 1 is the opening valuation (index 100). For each later day:
 *   daily return = (closing value [+ expenses when before expenses]) / (opening value + flow) - 1
 *   linked index = previous index x (1 + daily return)
 * @returns { from, to, before_expenses, rows: [{ date, opening_value, flow, expenses, closing_value, daily_return,
 *            daily_return_pct, linked_index, flagged }], totals: { net_flow, expenses, return, return_pct, linked_index, flagged_days } }
 */
export async function dailyAudit(db, accountIds, from, to, { beforeExpenses = false } = {}) {
  checkRange(from, to);
  await ensureDaily(db, accountIds, from, to);
  const days = toDays(await loadTotals(db, accountIds, from, to), from, to, beforeExpenses);
  const t = twrDaily(days);
  const rows = [
    { date: from, opening_value: null, flow: null, expenses: null, closing_value: f4(days[0].value), daily_return: null, daily_return_pct: null, linked_index: '100.000000', flagged: false },
    ...t.days.map((d, i) => ({
      date: d.date, opening_value: f4(d.open), flow: f4(d.flow), expenses: f4(days[i + 1].expenses), closing_value: f4(d.close),
      daily_return: d.return.toFixed(10), daily_return_pct: d.return.times(100).toFixed(6), linked_index: d.index.toFixed(6),
      flagged: d.flagged && !d.empty,
    })),
  ];
  return {
    from, to, before_expenses: !!beforeExpenses, rows,
    totals: {
      net_flow: f4(days.slice(1).reduce((s, d) => s.plus(d.flow), ZERO)), expenses: f4(days.slice(1).reduce((s, d) => s.plus(d.expenses), ZERO)),
      return: fr(t.return), return_pct: pc(t.return), linked_index: t.index.toFixed(6), flagged_days: rows.filter((r) => r.flagged).length,
    },
  };
}

/**
 * Portfolio index against benchmark index, both rebased to 100 on `from` (time-weighted, daily).
 * @param opts { beforeExpenses, benchmarkId } (benchmark defaults to resolveBenchmark on `to`)
 * @returns { from, to, benchmark, rows: [{ date, portfolio_index, benchmark_index }] }
 */
export async function chartSeries(db, accountIds, from, to, { beforeExpenses = false, benchmarkId } = {}) {
  checkRange(from, to);
  await ensureDaily(db, accountIds, from, to);
  const t = twrDaily(toDays(await loadTotals(db, accountIds, from, to), from, to, beforeExpenses));
  const benchmark = benchmarkId
    ? await one(db, 'select id, code, name from benchmark where id = $1', [benchmarkId])
    : await resolveBenchmark(db, accountIds, to);
  const dates = eachDay(from, to);
  let levels = new Map();
  if (benchmark) {
    // A blend costs one calculation per point: sample it to about sixty points.
    const blend = await one(db, "select 1 as x from benchmark b where b.id = $1 and b.kind = 'blend' and exists (select 1 from benchmark_component c where c.benchmark_id = b.id)", [benchmark.id]);
    const step = blend ? Math.max(1, Math.ceil(dates.length / 60)) : 1;
    const wanted = dates.filter((d, i) => i % step === 0 || i === dates.length - 1);
    levels = await benchmarkLevels(db, benchmark.id, wanted);
  }
  const rows = [{ date: from, portfolio_index: '100.0000', benchmark_index: levels.has(from) ? levels.get(from).toFixed(4) : null }];
  for (const d of t.days) rows.push({ date: d.date, portfolio_index: d.index.toFixed(4), benchmark_index: levels.has(d.date) ? levels.get(d.date).toFixed(4) : null });
  return { from, to, benchmark, rows };
}

// ---- stored series ----

const scopeKey = (scopeKind, scopeId, beforeExpenses) => [scopeKind, scopeId ?? 0, !!beforeExpenses];
const SERIES_WHERE = "scope_kind = $1 and scope_id = $2 and level = 'portfolio' and level_id = 0 and method = 'twr_daily' and before_expenses = $3";

/**
 * Compute the daily time-weighted series of the accounts together and store it in return_series under the
 * scope (level 'portfolio', method 'twr_daily'). The linked index starts at 100 on `from` when nothing earlier
 * is stored, otherwise it continues from the latest stored row on or before `from`. Rows after `to` are
 * rescaled so the index stays continuous. Use scope id 0 for the firm.
 * @param opts { beforeExpenses = false, ensure = true (fill missing daily values first) }
 * @returns { scope_kind, scope_id, from, to, rows, linked_index }
 */
export async function storeSeries(db, scopeKind, scopeId, accountIds, from, to, opts = {}) {
  checkRange(from, to);
  const key = scopeKey(scopeKind, scopeId, opts.beforeExpenses);
  if (opts.ensure !== false) await ensureDaily(db, accountIds, from, to);
  const days = toDays(await loadTotals(db, accountIds, from, to), from, to, !!opts.beforeExpenses);
  return inTx(db, async (tx) => {
    const prior = await one(tx, `select date, linked_index from return_series where ${SERIES_WHERE} and date <= $4 order by date desc limit 1`, [...key, from]);
    const oldEnd = await one(tx, `select linked_index from return_series where ${SERIES_WHERE} and date = $4`, [...key, to]);
    const t = twrDaily(days, { base: prior ? prior.linked_index : 100 });
    const rows = t.days.map((d) => [d.date, d.return.toFixed(12), d.index.toFixed(10)]);
    if (!prior) rows.unshift([from, '0', '100']);
    await tx.query(`delete from return_series where ${SERIES_WHERE} and date > $4 and date <= $5`, [...key, from, to]);
    if (rows.length) {
      await tx.query(`
        insert into return_series (scope_kind, scope_id, level, level_id, method, before_expenses, date, period_return, linked_index)
        select $1, $2, 'portfolio', 0, 'twr_daily', $3, d, r, i from unnest($4::date[], $5::numeric[], $6::numeric[]) as t(d, r, i)`,
      [...key, rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2])]);
    }
    if (oldEnd && !D(oldEnd.linked_index).isZero() && from < to) {
      const factor = t.index.div(D(oldEnd.linked_index));
      if (!factor.eq(1)) await tx.query(`update return_series set linked_index = round(linked_index * $5::numeric, 10) where ${SERIES_WHERE} and date > $4`, [...key, to, factor.toFixed(20)]);
    }
    return { scope_kind: scopeKind, scope_id: key[1], from, to, rows: rows.length, linked_index: t.index.toFixed(10) };
  });
}

/** Stored series rows for a scope: [{ date, period_return, linked_index }] in date order. */
export function readSeries(db, scopeKind, scopeId, from, to, { beforeExpenses = false } = {}) {
  return many(db, `select date, period_return, linked_index from return_series where ${SERIES_WHERE} and date between $4 and $5 order by date`,
    [...scopeKey(scopeKind, scopeId, beforeExpenses), from, to]);
}

/**
 * Batch: rebuild daily valuations and store the daily series (after and before expenses) for every active
 * account, 25 accounts per transaction, and record a job_run ('performance_batch'). An account that fails is
 * reported in the summary and does not stop the others.
 * @param opts { from, to, user }
 * @returns { job_run_id, status, accounts, failed: [{ account_id, error }], days, series_rows }
 */
export async function runPerformanceBatch(db, { from, to, user } = {}) {
  checkRange(from, to);
  const job = await one(db, `
    insert into job_run (job, business_date, params, status, created_by, updated_by) values ('performance_batch', $1, $2, 'running', $3, $3) returning id`,
  [to, JSON.stringify({ from, to }), user?.id ?? null]);
  const finish = (status, summary, error = null) => db.query(
    'update job_run set status = $2, summary = $3, error = $4, finished_at = now(), updated_at = now() where id = $1', [job.id, status, JSON.stringify(summary), error]);
  try {
    const accounts = await many(db, "select id from account where status = 'active' order by id");
    const failed = [];
    let seriesRows = 0;
    let done = 0;
    const one1 = async (tx, ids) => {
      await rebuildDaily(tx, ids, from, to);
      let n = 0;
      for (const id of ids) {
        for (const beforeExpenses of [false, true]) n += (await storeSeries(tx, 'account', id, [id], from, to, { beforeExpenses, ensure: false })).rows;
      }
      return n;
    };
    for (let i = 0; i < accounts.length; i += 25) {
      const ids = accounts.slice(i, i + 25).map((a) => a.id);
      try {
        seriesRows += await withTx((tx) => one1(tx, ids));
        done += ids.length;
      } catch {
        // Retry one by one so a single bad account is isolated.
        for (const id of ids) {
          try {
            seriesRows += await withTx((tx) => one1(tx, [id]));
            done += 1;
          } catch (err) {
            failed.push({ account_id: id, error: err.message });
          }
        }
      }
    }
    const summary = { accounts: done, failed, days: daysBetween(from, to) + 1, series_rows: seriesRows };
    const status = failed.length && !done ? 'failed' : 'done';
    await finish(status, summary, failed.length ? `${failed.length} account(s) failed` : null);
    return { job_run_id: job.id, status, ...summary };
  } catch (err) {
    await finish('failed', {}, err.message);
    throw err;
  }
}

// ---- segments, contribution, attribution ----

const CASH_SEGMENT = {
  security_id: null, security_code: 'CASH', security_name: 'Cash and other net assets', sector: null,
  security_type_code: 'CASH', security_type: 'Cash', asset_class_id: null, asset_class_code: 'CASH', asset_class: 'Cash and equivalents', asset_class_order: 70,
};

const SEGMENT_KEYS = {
  security: (s) => [s.security_id === null ? 'CASH' : String(s.security_id), s.security_name, s.security_code],
  asset_class: (s) => [s.asset_class_code, s.asset_class, s.asset_class_code],
  security_type: (s) => [s.security_type_code, s.security_type, s.security_type_code],
  sector: (s) => (s.security_id === null ? ['CASH', 'Cash', 'CASH'] : [s.sector || 'Unclassified', s.sector || 'Unclassified', null]),
};

/**
 * Raw material for segment performance: per security the value at the close of `from` and of `to`
 * (market value + accrued income, from position_daily) and its dated flows, plus a cash segment that
 * holds everything else so that segments add up to the portfolio in value and in flows.
 */
async function segmentData(db, accountIds, from, to, { beforeExpenses = false } = {}) {
  checkRange(from, to);
  await ensureDaily(db, accountIds, from, to);
  const values = accountIds.length ? await many(db, `
    select security_id, date, sum(market_value + accrued_income) as value from position_daily
    where account_id = any($1) and date in ($2, $3) group by security_id, date`, [accountIds, from, to]) : [];
  // Money moving into (+) or out of (-) a security position. See the README for the rules.
  const flows = accountIds.length ? await many(db, `
    select t.security_id, t.trade_date as date, sum(case
        when tt.code = 'DIV_REINVEST' then 0
        when cf.amount is not null then cf.amount
        when tt.cash_effect <> 0 then -t.net_amount
        when tt.lot_action in ('open', 'open_short') then coalesce(t.cost_override, t.quantity * t.price)
        when tt.lot_action in ('close', 'close_short') then -(case when t.price > 0 then t.quantity * t.price else coalesce(lc.cost, 0) end)
        else 0 end) as amount
    from txn t
    join txn_type tt on tt.id = t.txn_type_id
    left join lateral (select sum(amount) as amount from capital_flow where txn_id = t.id) cf on true
    left join lateral (select sum(cost) as cost from lot_closure where close_txn_id = t.id) lc on true
    where t.account_id = any($1) and t.status = 'posted' and t.security_id is not null
      and t.trade_date > $2 and t.trade_date <= $3 and (tt.lot_action <> 'none' or tt.income_kind is not null)
    group by t.security_id, t.trade_date`, [accountIds, from, to]) : [];
  const ids = [...new Set([...values.map((v) => v.security_id), ...flows.map((f) => f.security_id)])];
  const secs = ids.length ? await many(db, `
    select s.id as security_id, s.code as security_code, s.name as security_name, s.sector,
      st.code as security_type_code, st.name as security_type,
      ac.id as asset_class_id, ac.code as asset_class_code, ac.name as asset_class, ac.sort_order as asset_class_order
    from security s join security_type st on st.id = s.security_type_id join asset_class ac on ac.id = st.asset_class_id
    where s.id = any($1)`, [ids]) : [];
  const segs = new Map(secs.map((s) => [s.security_id, { ...s, begin: ZERO, end: ZERO, flows: new Map() }]));
  for (const v of values) {
    const s = segs.get(v.security_id);
    if (v.date === from) s.begin = s.begin.plus(D(v.value));
    if (v.date === to) s.end = s.end.plus(D(v.value)); // from === to: both
  }
  for (const f of flows) {
    const s = segs.get(f.security_id);
    s.flows.set(f.date, (s.flows.get(f.date) ?? ZERO).plus(D(f.amount)));
  }

  const totals = await loadTotals(db, accountIds, from, to);
  const days = toDays(totals, from, to, beforeExpenses);
  const total = { begin: days[0].value, end: days[days.length - 1].value, flows: new Map() };
  for (const d of days.slice(1)) {
    const adj = d.flow.minus(d.addBack);
    if (!adj.isZero()) total.flows.set(d.date, adj);
  }
  const cash = { ...CASH_SEGMENT, begin: total.begin, end: total.end, flows: new Map(total.flows) };
  for (const s of segs.values()) {
    cash.begin = cash.begin.minus(s.begin);
    cash.end = cash.end.minus(s.end);
    for (const [date, amount] of s.flows) cash.flows.set(date, (cash.flows.get(date) ?? ZERO).minus(amount));
  }
  return { from, to, days, total, segments: [...segs.values(), cash] };
}

/** Modified Dietz pieces of one segment: { flow, weighted, capital, gain, ret } as Decimals (ret null when capital <= 0). */
function dietzParts(seg, from, to) {
  let flow = ZERO;
  let weighted = ZERO;
  const list = [];
  for (const [date, amount] of seg.flows) {
    flow = flow.plus(amount);
    weighted = weighted.plus(amount.times(flowWeight(date, from, to)));
    list.push({ date, amount });
  }
  const capital = seg.begin.plus(weighted);
  return { flow, weighted, capital, gain: seg.end.minus(seg.begin).minus(flow), ret: from < to ? modifiedDietz(seg.begin, seg.end, list, from, to) : null };
}

function groupSegments(segments, level) {
  const keyOf = SEGMENT_KEYS[level];
  if (!keyOf) throw badRequest(`level must be one of ${SEGMENT_LEVELS.join(', ')}`, [{ path: 'level', message: 'Unknown level' }]);
  const groups = new Map();
  for (const s of segments) {
    const [key, label, code] = keyOf(s);
    if (!groups.has(key)) groups.set(key, { ...s, key, label, code, begin: ZERO, end: ZERO, flows: new Map(), securities: 0 });
    const g = groups.get(key);
    g.begin = g.begin.plus(s.begin);
    g.end = g.end.plus(s.end);
    if (s.security_id !== null) g.securities += 1;
    for (const [date, amount] of s.flows) g.flows.set(date, (g.flows.get(date) ?? ZERO).plus(amount));
  }
  return [...groups.values()];
}

/**
 * Performance by segment for a period. Method: modified Dietz per segment. A segment's value is the
 * market value plus accrued income of its securities; its flows are the purchases (+) and the sales and
 * income received (-) in those securities. "Cash and other net assets" is the rest of the portfolio, and
 * bears the expenses. Contribution = segment gain / portfolio average capital (= average weight x segment
 * return), so the contributions add up to the portfolio's modified Dietz return exactly.
 *
 * @param opts { level: 'asset_class' | 'security_type' | 'sector' | 'security' (default 'asset_class'), beforeExpenses }
 * @returns { from, to, level, rows: [{ key, label, code, securities, asset_class, asset_class_code, begin_value, end_value,
 *            net_flow, gain, return, return_pct, avg_weight_pct, end_weight_pct, contribution, contribution_pct }],
 *            totals: { begin_value, end_value, net_flow, gain, return, return_pct, contribution_pct } }  (totals are the portfolio, modified Dietz)
 */
export async function bySegment(db, accountIds, from, to, { level = 'asset_class', beforeExpenses = false } = {}) {
  const data = await segmentData(db, accountIds, from, to, { beforeExpenses });
  const tot = dietzParts(data.total, from, to);
  const rows = groupSegments(data.segments, level).map((g) => {
    const p = dietzParts(g, from, to);
    const contribution = tot.capital.gt(0) ? p.gain.div(tot.capital) : null;
    return {
      key: g.key, label: g.label, code: g.code, securities: g.securities,
      security_id: level === 'security' ? g.security_id : undefined,
      asset_class: g.asset_class, asset_class_code: g.asset_class_code, asset_class_order: g.asset_class_order,
      begin_value: f4(g.begin), end_value: f4(g.end), net_flow: f4(p.flow), gain: f4(p.gain),
      return: fr(p.ret), return_pct: pc(p.ret),
      avg_weight_pct: tot.capital.gt(0) ? pc(p.capital.div(tot.capital)) : null,
      end_weight_pct: data.total.end.gt(0) ? pc(g.end.div(data.total.end)) : null,
      contribution: fr(contribution), contribution_pct: pc(contribution),
    };
  }).filter((r) => !(D(r.begin_value).isZero() && D(r.end_value).isZero() && D(r.net_flow).isZero() && D(r.gain).isZero()) || r.key === 'CASH');
  rows.sort((a, b) => (level === 'security' || level === 'asset_class' ? a.asset_class_order - b.asset_class_order : 0)
    || (a.key === 'CASH') - (b.key === 'CASH') || String(a.label).localeCompare(String(b.label)));
  return {
    from, to, level, before_expenses: !!beforeExpenses, rows,
    totals: {
      begin_value: f4(data.total.begin), end_value: f4(data.total.end), net_flow: f4(tot.flow), gain: f4(tot.gain),
      return: fr(tot.ret), return_pct: pc(tot.ret), contribution_pct: pc(tot.ret), avg_weight_pct: tot.capital.gt(0) ? '100.0000' : null,
      end_weight_pct: data.total.end.gt(0) ? '100.0000' : null,
    },
  };
}

export const byAssetClass = (db, accountIds, from, to, opts = {}) => bySegment(db, accountIds, from, to, { ...opts, level: 'asset_class' });
export const bySecurity = (db, accountIds, from, to, opts = {}) => bySegment(db, accountIds, from, to, { ...opts, level: 'security' });

/**
 * Contribution analysis: each security's contribution to the portfolio return (average weight x return),
 * with the sum, the portfolio return by the chosen method, and the residual between the two. The
 * contributions add up to the modified Dietz return; the residual is the difference between that and
 * the chosen method (zero when the method is modified_dietz).
 * @param opts { method = default_return_method, beforeExpenses }
 * @returns { from, to, method, rows (as bySecurity), totals: { contribution_sum, contribution_sum_pct, modified_dietz_return_pct,
 *            portfolio_return, portfolio_return_pct, residual, residual_pct } }
 */
export async function contribution(db, accountIds, from, to, { method, beforeExpenses = false } = {}) {
  const m = await resolveMethod(db, method);
  const seg = await bySecurity(db, accountIds, from, to, { beforeExpenses });
  const sum = seg.rows.reduce((s, r) => (r.contribution === null ? s : s.plus(D(r.contribution))), ZERO);
  const days = toDays(await loadTotals(db, accountIds, from, to), from, to, beforeExpenses);
  const portfolio = calcPeriod(days, m).ret;
  const residual = minus(portfolio, sum);
  return {
    from, to, method: m, before_expenses: !!beforeExpenses, rows: seg.rows,
    totals: {
      contribution_sum: fr(sum), contribution_sum_pct: pc(sum), modified_dietz_return_pct: seg.totals.return_pct,
      portfolio_return: fr(portfolio), portfolio_return_pct: pc(portfolio), residual: fr(residual), residual_pct: pc(residual),
    },
  };
}

/**
 * Brinson-style attribution by asset class (Brinson-Fachler allocation, with a separate interaction term):
 *   allocation  = (wp - wb) x (Rb_i - Rb)
 *   selection   = wb x (Rp_i - Rb_i)
 *   interaction = (wp - wb) x (Rp_i - Rb_i)
 * wp and Rp_i are the portfolio's average weight and modified Dietz return per asset class (from bySegment).
 *
 * @param benchmarkWeights [{ asset_class_code, weight, return?, benchmark_id? }] or null. Weights are normalised
 *   (60/40 and 0.6/0.4 are the same). The benchmark return of a class is `return` (a fraction) when given,
 *   else the return of `benchmark_id` over the period. Without benchmark weights the effects are null and a note says why.
 * @returns { from, to, rows: [{ asset_class_code, asset_class, portfolio_weight_pct, benchmark_weight_pct, portfolio_return_pct,
 *            benchmark_return_pct, allocation_pct, selection_pct, interaction_pct, total_effect_pct }],
 *            totals: { portfolio_return_pct, benchmark_return_pct, active_return_pct, allocation_pct, selection_pct, interaction_pct, total_effect_pct },
 *            notes: [string] }
 */
export async function attribution(db, accountIds, benchmarkWeights, from, to, { beforeExpenses = false } = {}) {
  const seg = await byAssetClass(db, accountIds, from, to, { beforeExpenses });
  const notes = ['Portfolio returns by asset class are modified Dietz; weights are average invested weights over the period.'];
  const supplied = Array.isArray(benchmarkWeights) ? benchmarkWeights.filter((w) => w && w.asset_class_code && D(w.weight).gt(0)) : [];
  const names = new Map((await many(db, 'select code, name, sort_order from asset_class')).map((a) => [a.code, a]));
  const bench = new Map();
  const totalWeight = supplied.reduce((s, w) => s.plus(D(w.weight)), ZERO);
  for (const w of supplied) {
    if (!names.has(w.asset_class_code)) throw badRequest(`Unknown asset class "${w.asset_class_code}"`, [{ path: 'benchmark_weights', message: 'Unknown asset class' }]);
    let ret = null;
    if (w.return !== undefined && w.return !== null && w.return !== '') ret = D(w.return);
    else if (w.benchmark_id) ret = await safeBenchmarkReturn(db, Number(w.benchmark_id), from, to);
    const prev = bench.get(w.asset_class_code);
    bench.set(w.asset_class_code, { weight: D(w.weight).div(totalWeight).plus(prev?.weight ?? ZERO), ret: ret ?? prev?.ret ?? null });
  }
  const have = bench.size > 0;
  const complete = have && [...bench.values()].every((b) => b.ret !== null);
  if (!have) notes.push('No benchmark asset-class weights were supplied, so allocation, selection and interaction cannot be computed.');
  else if (!complete) notes.push('A benchmark return is missing for at least one asset class, so the effects cannot be computed.');
  const rb = complete ? [...bench.values()].reduce((s, b) => s.plus(b.weight.times(b.ret)), ZERO) : null;

  const codes = [...new Set([...seg.rows.map((r) => r.asset_class_code), ...bench.keys()])];
  const sums = { allocation: ZERO, selection: ZERO, interaction: ZERO, rp: ZERO };
  const rows = codes.map((code) => {
    const p = seg.rows.find((r) => r.asset_class_code === code);
    const b = bench.get(code);
    const wp = p?.avg_weight_pct ? D(p.avg_weight_pct).div(100) : ZERO;
    const rp = p?.return !== null && p?.return !== undefined ? D(p.return) : null;
    const wb = b?.weight ?? ZERO;
    const rbi = b?.ret ?? null;
    sums.rp = sums.rp.plus(wp.times(rp ?? ZERO));
    let allocation = null;
    let selection = null;
    let interaction = null;
    if (complete) {
      // A class held by only one side has no return on the other: use the benchmark total (allocation only).
      const rbUse = rbi ?? rb;
      const rpUse = rp ?? rbUse;
      allocation = wp.minus(wb).times(rbUse.minus(rb));
      selection = wb.times(rpUse.minus(rbUse));
      interaction = wp.minus(wb).times(rpUse.minus(rbUse));
      sums.allocation = sums.allocation.plus(allocation);
      sums.selection = sums.selection.plus(selection);
      sums.interaction = sums.interaction.plus(interaction);
    }
    return {
      asset_class_code: code, asset_class: p?.asset_class ?? names.get(code)?.name ?? code, order: p?.asset_class_order ?? names.get(code)?.sort_order ?? 999,
      portfolio_weight_pct: pc(wp), benchmark_weight_pct: have ? pc(wb) : null,
      portfolio_return_pct: pc(rp), benchmark_return_pct: pc(rbi),
      allocation_pct: pc(allocation), selection_pct: pc(selection), interaction_pct: pc(interaction),
      total_effect_pct: complete ? pc(allocation.plus(selection).plus(interaction)) : null,
    };
  }).sort((a, b) => a.order - b.order);
  const effects = complete ? sums.allocation.plus(sums.selection).plus(sums.interaction) : null;
  return {
    from, to, before_expenses: !!beforeExpenses, rows,
    totals: {
      portfolio_weight_pct: '100.0000', benchmark_weight_pct: have ? '100.0000' : null,
      portfolio_return_pct: pc(sums.rp), benchmark_return_pct: pc(rb), active_return_pct: pc(minus(sums.rp, rb)),
      allocation_pct: complete ? pc(sums.allocation) : null, selection_pct: complete ? pc(sums.selection) : null,
      interaction_pct: complete ? pc(sums.interaction) : null, total_effect_pct: pc(effects),
    },
    notes,
  };
}

// ---- history by period ----

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (d) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/**
 * Split (from, to] into consecutive periods ending on month, calendar-quarter or financial-year (31 March) ends.
 * @returns [{ label, from, to }] where each `from` is the closing date before the period
 */
export function splitPeriods(from, to, frequency = 'monthly') {
  const out = [];
  let cursor = from;
  while (cursor < to) {
    const first = addDays(cursor, 1);
    let end;
    let label;
    if (frequency === 'yearly') {
      const fy = fyStart(first);
      end = `${Number(fy.slice(0, 4)) + 1}-03-31`;
      label = `FY ${fy.slice(0, 4)}-${String(Number(fy.slice(0, 4)) + 1).slice(2)}`;
    } else if (frequency === 'quarterly') {
      const month = Number(first.slice(5, 7));
      const qEnd = Math.ceil(month / 3) * 3;
      end = monthEnd(`${first.slice(0, 4)}-${String(qEnd).padStart(2, '0')}-01`);
      label = `${MONTHS[qEnd - 3]}-${MONTHS[qEnd - 1]} ${first.slice(0, 4)}`;
    } else {
      end = monthEnd(first);
      label = monthLabel(first);
    }
    if (end > to) end = to;
    out.push({ label, from: cursor, to: end });
    cursor = end;
  }
  return out;
}

/**
 * Returns period by period (monthly, quarterly or by financial year) with the benchmark alongside.
 * Period returns are not annualized. `cumulative_return_pct` links the rows from the start.
 * @param opts { frequency = 'monthly', method, beforeExpenses }
 * @returns { from, to, frequency, method, benchmark, rows: [{ label, from, to, begin_value, net_flow, expenses, end_value, gain,
 *            return, return_pct, cumulative_return_pct, benchmark_return_pct, excess_return_pct }], totals: { net_flow, expenses, gain, return_pct, benchmark_return_pct, excess_return_pct } }
 */
export async function periodHistory(db, accountIds, from, to, { frequency = 'monthly', method, beforeExpenses = false } = {}) {
  checkRange(from, to);
  if (!['monthly', 'quarterly', 'yearly'].includes(frequency)) throw badRequest('frequency must be monthly, quarterly or yearly', [{ path: 'frequency', message: 'Unknown frequency' }]);
  const m = await resolveMethod(db, method);
  await ensureDaily(db, accountIds, from, to);
  const totals = await loadTotals(db, accountIds, from, to);
  const benchmark = await resolveBenchmark(db, accountIds, to);
  let linked = ONE;
  const rows = [];
  for (const p of splitPeriods(from, to, frequency)) {
    const calc = calcPeriod(toDays(totals, p.from, p.to, beforeExpenses), m);
    if (calc.ret !== null) linked = linked.times(ONE.plus(calc.ret));
    const b = benchmark ? await safeBenchmarkReturn(db, benchmark.id, p.from, p.to) : null;
    rows.push({
      label: p.label, from: p.from, to: p.to, begin_value: f4(calc.begin), net_flow: f4(calc.flow), expenses: f4(calc.expenses), end_value: f4(calc.end), gain: f4(calc.gain),
      return: fr(calc.ret), return_pct: pc(calc.ret), cumulative_return_pct: pc(linked.minus(ONE)),
      benchmark_return_pct: pc(b), excess_return_pct: pc(minus(calc.ret, b)),
    });
  }
  const whole = calcPeriod(toDays(totals, from, to, beforeExpenses), m);
  const bWhole = benchmark ? await safeBenchmarkReturn(db, benchmark.id, from, to) : null;
  return {
    from, to, frequency, method: m, before_expenses: !!beforeExpenses, benchmark, rows,
    totals: { label: 'Whole period', net_flow: f4(whole.flow), expenses: f4(whole.expenses), gain: f4(whole.gain), return_pct: pc(whole.ret), benchmark_return_pct: pc(bWhole), excess_return_pct: pc(minus(whole.ret, bWhole)) },
  };
}

// ---- composites ----

async function getComposite(db, compositeId) {
  const c = await one(db, `
    select c.*, s.name as strategy_name, b.name as benchmark_name
    from composite c left join strategy s on s.id = c.strategy_id left join benchmark b on b.id = c.benchmark_id where c.id = $1`, [compositeId]);
  if (!c) throw notFound('Composite');
  return c;
}

/** Longest period a composite is computed over in one go (day by day, for every member). */
export const MAX_COMPOSITE_DAYS = 7320;

/**
 * 404 unless the composite exists and every one of its member accounts is inside the user's coverage (a composite
 * mixes its members into one figure, so seeing part of it is not possible). Users who are not limited to some
 * clients always pass. `orOwnEmpty` also lets a limited user through to an empty composite they created.
 */
export async function assertCompositeVisible(db, user, compositeId, { orOwnEmpty = false } = {}) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const composite = await one(db, 'select id, created_by from composite where id = $1', [compositeId]);
  const members = composite ? await many(db, 'select account_id from composite_member where composite_id = $1', [compositeId]) : [];
  const ok = members.length ? members.every((m) => vis.accountSet.has(m.account_id)) : !!composite && orOwnEmpty && composite.created_by === user.id;
  if (!ok) throw notFound('Composite');
}

/**
 * Daily composite rows. On each day the composite is the accounts that are members that day (entry_date to
 * exit_date inclusive): opening = their values at the previous close, flow and closing = theirs for the day.
 * So an account contributes its own return for each day it is a member, weighted by its opening assets.
 */
async function compositeDays(db, compositeId, from, to) {
  const members = await many(db, 'select account_id, entry_date, exit_date from composite_member where composite_id = $1 order by entry_date, id', [compositeId]);
  const accountIds = [...new Set(members.map((m) => m.account_id))];
  await ensureDaily(db, accountIds, from, to);
  const byAccount = await loadByAccount(db, accountIds, from, to);
  const isMember = (accountId, date) => members.some((m) => m.account_id === accountId && m.entry_date <= date && (!m.exit_date || date <= m.exit_date));
  const dates = eachDay(from, to);
  const rows = [];
  let index = new Decimal(100);
  for (let i = 1; i < dates.length; i += 1) {
    let open = ZERO;
    let flow = ZERO;
    let close = ZERO;
    let accounts = 0;
    for (const id of accountIds) {
      if (!isMember(id, dates[i])) continue;
      const series = byAccount.get(id);
      const prev = series.get(dates[i - 1]) ?? EMPTY_DAY;
      const cur = series.get(dates[i]) ?? EMPTY_DAY;
      open = open.plus(prev.value);
      flow = flow.plus(cur.flow);
      close = close.plus(cur.value);
      accounts += 1;
    }
    const denom = open.plus(flow);
    const flagged = accounts > 0 && denom.lte(0) && !(denom.isZero() && close.isZero());
    const ret = denom.gt(0) ? close.div(denom).minus(ONE) : ZERO;
    index = index.times(ONE.plus(ret));
    rows.push({ date: dates[i], open, flow, close, accounts, return: ret, index, flagged });
  }
  return { members, rows };
}

function compositeDefaultFrom(composite, members) {
  const start = composite.inception_date ?? earliest(members.map((m) => m.entry_date));
  return start ? addDays(start, -1) : null;
}

/**
 * Composite return for a period: the asset-weighted time-weighted return of the member accounts, each counted
 * only on the days it was a member.
 * @returns { composite: { id, code, name, ... }, from, to, days, return, annualized_return, annualized, return_pct,
 *            accounts (members on `to`), assets (their value on `to`), flagged_days }
 */
export async function compositeReturn(db, compositeId, from, to) {
  checkRange(from, to);
  if (daysBetween(from, to) > MAX_COMPOSITE_DAYS) throw badRequest('Choose a period of at most twenty years', [{ path: 'from', message: 'Range too long' }]);
  const composite = await getComposite(db, compositeId);
  const threshold = await annualizeThreshold(db);
  const { rows } = await compositeDays(db, compositeId, from, to);
  const ret = rows.reduce((acc, r) => acc.times(ONE.plus(r.return)), ONE).minus(ONE);
  const days = daysBetween(from, to);
  const ann = days > threshold ? annualize(ret, days, { threshold }) : null;
  const last = rows[rows.length - 1];
  return {
    composite, from, to, days, return: fr(ret), annualized_return: fr(ann), annualized: ann !== null, return_pct: pc(ann ?? ret),
    accounts: last?.accounts ?? 0, assets: f4(last?.close ?? ZERO), flagged_days: rows.filter((r) => r.flagged).length,
  };
}

/**
 * Monthly composite table: return, number of accounts and composite assets at each month end, benchmark and
 * cumulative return. `from` defaults to the day before the composite's inception date (else its first entry date).
 * @returns { composite, from, to, rows: [{ label, from, to, return, return_pct, cumulative_return_pct, accounts, assets,
 *            benchmark_return_pct, excess_return_pct }], total: compositeReturn-like summary }
 */
export async function compositeMonthly(db, compositeId, from, to) {
  const composite = await getComposite(db, compositeId);
  const memberRows = await many(db, 'select entry_date from composite_member where composite_id = $1', [compositeId]);
  const start = from ?? compositeDefaultFrom(composite, memberRows);
  if (!start || start >= to) return { composite, from: start, to, rows: [], total: null };
  if (daysBetween(start, to) > MAX_COMPOSITE_DAYS) throw badRequest('Choose a period of at most twenty years', [{ path: 'from', message: 'Range too long' }]);
  const threshold = await annualizeThreshold(db);
  const { rows: days } = await compositeDays(db, compositeId, start, to);
  const byDate = new Map(days.map((d) => [d.date, d]));
  let linked = ONE;
  const rows = [];
  for (const p of splitPeriods(start, to, 'monthly')) {
    let r = ONE;
    for (const d of eachDay(addDays(p.from, 1), p.to)) r = r.times(ONE.plus(byDate.get(d)?.return ?? ZERO));
    const ret = r.minus(ONE);
    linked = linked.times(r);
    const end = byDate.get(p.to);
    const b = composite.benchmark_id ? await safeBenchmarkReturn(db, composite.benchmark_id, p.from, p.to) : null;
    rows.push({
      label: p.label, from: p.from, to: p.to, return: fr(ret), return_pct: pc(ret), cumulative_return_pct: pc(linked.minus(ONE)),
      accounts: end?.accounts ?? 0, assets: f4(end?.close ?? ZERO), benchmark_return_pct: pc(b), excess_return_pct: pc(minus(ret, b)),
    });
  }
  const ret = linked.minus(ONE);
  const n = daysBetween(start, to);
  const ann = n > threshold ? annualize(ret, n, { threshold }) : null;
  const bWhole = composite.benchmark_id ? await safeBenchmarkReturn(db, composite.benchmark_id, start, to) : null;
  const bShown = bWhole === null ? null : annualize(bWhole, n, { threshold });
  const last = days[days.length - 1];
  return {
    composite, from: start, to, rows,
    total: {
      days: n, return: fr(ret), annualized_return: fr(ann), annualized: ann !== null, return_pct: pc(ann ?? ret),
      benchmark_return_pct: pc(bShown), excess_return_pct: pc(minus(ann ?? ret, bShown)),
      accounts: last?.accounts ?? 0, assets: f4(last?.close ?? ZERO), flagged_days: days.filter((d) => d.flagged).length,
    },
  };
}

// ---- risk ----

/**
 * Risk-adjusted measures for a period, from daily time-weighted returns on weekdays (Saturday and Sunday are
 * folded into Monday; 252 periods a year). Leading days before the first capital are left out. The risk-free
 * rate is the `risk_free_rate_pct` parameter (default 6.5). Benchmark-relative measures need a benchmark with
 * values over the period.
 * @param opts { beforeExpenses, benchmarkId }
 * @returns { from, to, observations, risk_free_rate_pct, benchmark,
 *   portfolio: { return_pct, annualized_return_pct, volatility_pct, max_drawdown_pct, drawdown_peak_date, drawdown_trough_date, sharpe, sortino },
 *   benchmark_stats: { return_pct, volatility_pct, max_drawdown_pct } | null,
 *   relative: { excess_return_pct, beta, tracking_error_pct, information_ratio } | null, notes }
 */
export async function riskSummary(db, accountIds, from, to, { beforeExpenses = false, benchmarkId } = {}) {
  checkRange(from, to);
  await ensureDaily(db, accountIds, from, to);
  const threshold = await annualizeThreshold(db);
  const rfPct = D(await getParam(db, 'risk_free_rate_pct', '6.5'));
  const rf = rfPct.div(100);
  const t = twrDaily(toDays(await loadTotals(db, accountIds, from, to), from, to, beforeExpenses));
  const notes = ['Daily time-weighted returns on weekdays, annualized with 252 periods a year.'];

  // Index levels on weekdays, starting from the last day without capital (or `from`).
  let startAt = 0;
  while (startAt < t.days.length && t.days[startAt].flagged && t.days[startAt].empty) startAt += 1;
  const points = [{ date: startAt === 0 ? from : t.days[startAt - 1].date, index: new Decimal(100) }];
  for (const d of t.days.slice(startAt)) points.push({ date: d.date, index: d.index });
  const kept = points.filter((p, i) => i === 0 || i === points.length - 1 || !isWeekend(p.date));
  const returns = [];
  for (let i = 1; i < kept.length; i += 1) returns.push(kept[i].index.div(kept[i - 1].index).minus(ONE));
  const dates = kept.map((p) => p.date);

  const sixDp = (d) => (d === null ? null : d.toFixed(6));
  const total = returns.reduce((acc, r) => acc.times(ONE.plus(r)), ONE).minus(ONE);
  const span = dates.length > 1 ? daysBetween(dates[0], dates[dates.length - 1]) : 0;
  const dd = maxDrawdown(returns);
  const portfolio = {
    return_pct: pc(total), annualized_return_pct: span > threshold ? pc(annualize(total, span, { threshold })) : null,
    volatility_pct: pc(volatility(returns)), max_drawdown_pct: pc(dd.drawdown),
    drawdown_peak_date: dd.trough >= 0 ? dates[dd.peak + 1] : null, drawdown_trough_date: dd.trough >= 0 ? dates[dd.trough + 1] : null,
    sharpe: sixDp(sharpe(returns, rf)), sortino: sixDp(sortino(returns, rf)),
  };

  const benchmark = benchmarkId
    ? await one(db, 'select id, code, name from benchmark where id = $1', [benchmarkId])
    : await resolveBenchmark(db, accountIds, to);
  let benchmarkStats = null;
  let relative = null;
  if (!benchmark) notes.push('No benchmark is set for these accounts, so beta, tracking error and information ratio are not shown.');
  else if (returns.length) {
    const levels = await benchmarkLevels(db, benchmark.id, dates);
    if (dates.every((d) => levels.has(d))) {
      const bReturns = [];
      for (let i = 1; i < dates.length; i += 1) bReturns.push(levels.get(dates[i]).div(levels.get(dates[i - 1])).minus(ONE));
      const bTotal = bReturns.reduce((acc, r) => acc.times(ONE.plus(r)), ONE).minus(ONE);
      benchmarkStats = { return_pct: pc(bTotal), volatility_pct: pc(volatility(bReturns)), max_drawdown_pct: pc(maxDrawdown(bReturns).drawdown) };
      relative = {
        excess_return_pct: pc(total.minus(bTotal)), beta: sixDp(beta(returns, bReturns)),
        tracking_error_pct: pc(trackingError(returns, bReturns)), information_ratio: sixDp(informationRatio(returns, bReturns)),
      };
    } else notes.push(`${benchmark.name} has no values for part of the period, so benchmark-relative measures are not shown.`);
  }
  if (returns.length < 2) notes.push('There are too few daily returns in this period to measure risk.');
  return { from, to, before_expenses: !!beforeExpenses, observations: returns.length, risk_free_rate_pct: rfPct.toFixed(4), benchmark, portfolio, benchmark_stats: benchmarkStats, relative, notes };
}
