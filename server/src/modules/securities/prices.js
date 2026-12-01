// Price and benchmark lookups. Every function takes the database client first so it
// composes inside a caller's transaction.
import { many, one } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { isDate } from '../../lib/dates.js';
import { D, Decimal } from '../../lib/money.js';

/** A price is stale when the latest one is more than this many calendar days before the date. */
export const STALE_AFTER_DAYS = 5;

// A figure as it is stored: at most 14 digits before the point (numeric(20,6); extra decimals are rounded by the database). Bounded, so that
// neither the pattern nor the arithmetic is ever run over an arbitrarily long string.
const NUMBER = /^-?\d{1,14}(\.\d{1,20})?$/;
export const MAX_SOURCE_LENGTH = 40;
const scalar = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : null);

/**
 * Latest price row on or before `date` (any source), or null.
 * When several sources have a price for that day, the row entered last (highest id) wins.
 */
export function getPrice(db, securityId, date) {
  return one(db, 'select * from price where security_id = $1 and date <= $2 order by date desc, id desc limit 1', [securityId, date]);
}

/** Latest price on or before `date` for many securities in one query: Map(securityId -> { close, date }). */
export async function getPrices(db, securityIds, date) {
  const out = new Map();
  const ids = [...new Set((securityIds || []).map(Number))];
  if (!ids.length) return out;
  const rows = await many(
    db,
    `select distinct on (security_id) security_id, close, date from price
     where security_id = any($1::bigint[]) and date <= $2
     order by security_id, date desc, id desc`,
    [ids, date],
  );
  for (const r of rows) out.set(r.security_id, { close: r.close, date: r.date });
  return out;
}

/** Check and tidy one price. Throws a 400 listing every problem. */
export function normalizePrice(input) {
  const details = [];
  const p = input || {};
  const securityId = Number(p.security_id);
  if (!Number.isInteger(securityId) || securityId <= 0) details.push({ path: 'security_id', message: 'Required' });
  if (!isDate(p.date)) details.push({ path: 'date', message: 'Must be a date (YYYY-MM-DD)' });
  const close = scalar(p.close) ?? '';
  if (!NUMBER.test(close)) details.push({ path: 'close', message: 'Must be a number' });
  else if (!D(close).gt(0)) details.push({ path: 'close', message: 'Must be greater than zero' });
  let settle = null;
  if (p.settle !== null && p.settle !== undefined && p.settle !== '') {
    settle = scalar(p.settle) ?? '';
    if (!NUMBER.test(settle) || !D(settle).gt(0)) details.push({ path: 'settle', message: 'Must be a number greater than zero' });
  }
  let source = 'manual';
  if (p.source !== null && p.source !== undefined && p.source !== '') {
    source = scalar(p.source) || 'manual';
    if (scalar(p.source) === null) details.push({ path: 'source', message: 'Must be text' });
    else if (source.length > MAX_SOURCE_LENGTH) details.push({ path: 'source', message: `At most ${MAX_SOURCE_LENGTH} characters` });
  }
  if (details.length) throw badRequest('The price is not valid', details);
  return { security_id: securityId, date: p.date, close, settle, source };
}

/**
 * Insert or update the price for (security, date, source). `source` defaults to 'manual'.
 * Returns the stored row plus `inserted` (true when it was new, false when it replaced one).
 */
export function setPrice(db, price, user) {
  const p = normalizePrice(price);
  return one(
    db,
    `insert into price (security_id, date, source, close, settle, created_by, updated_by)
     values ($1, $2, $3, $4, $5, $6, $6)
     on conflict (security_id, date, source) do update
       set close = excluded.close, settle = coalesce(excluded.settle, price.settle), updated_at = now(), updated_by = excluded.updated_by
     returning *, (xmax = 0) as inserted`,
    [p.security_id, p.date, p.source, p.close, p.settle, user?.id ?? null],
  );
}

/**
 * Active securities whose latest price on or before `date` is missing or more than
 * STALE_AFTER_DAYS calendar days old. Cash, and instruments that matured or expired
 * before the date, are left out. Pass `securityIds` to look only at those (e.g. held ones).
 */
export function findStalePrices(db, date, securityIds = null) {
  const ids = securityIds ? [...new Set(securityIds.map(Number))] : null;
  return many(
    db,
    `select s.id, s.code, s.name, s.isin, st.family, lp.date as last_price_date, lp.close as last_close,
            ($1::date - lp.date) as days_stale
     from security s
     join security_type st on st.id = s.security_type_id
     left join lateral (
       select p.date, p.close from price p where p.security_id = s.id and p.date <= $1::date order by p.date desc, p.id desc limit 1
     ) lp on true
     where s.active and st.family <> 'cash'
       and coalesce(s.expiry_date, s.maturity_date, $1::date) >= $1::date
       and (lp.date is null or lp.date < $1::date - ${STALE_AFTER_DAYS})
       and ($2::bigint[] is null or s.id = any($2::bigint[]))
     order by s.name, s.id`,
    [date, ids],
  );
}

/** Latest stored value row of a benchmark on or before `date` ({ benchmark_id, date, value, ... }), or null. */
export function getBenchmarkValue(db, benchmarkId, date) {
  return one(db, 'select * from benchmark_value where benchmark_id = $1 and date <= $2 order by date desc limit 1', [benchmarkId, date]);
}

const MAX_BLEND_DEPTH = 5;

async function returnBetween(db, benchmarkId, from, to, depth) {
  const bm = await one(db, 'select id, kind from benchmark where id = $1', [benchmarkId]);
  if (!bm) throw notFound('Benchmark');
  const components = bm.kind === 'blend'
    ? await many(db, 'select component_id, weight, valid_from from benchmark_component where benchmark_id = $1 and valid_from <= $2 order by valid_from, id', [benchmarkId, to])
    : [];
  if (!components.length) {
    const [start, end] = [await getBenchmarkValue(db, benchmarkId, from), await getBenchmarkValue(db, benchmarkId, to)];
    if (!start || !end || D(start.value).isZero()) return null;
    return D(end.value).div(start.value).minus(1);
  }
  if (depth >= MAX_BLEND_DEPTH) throw rule('Blend benchmarks are nested too deeply, or refer to each other');

  // Compositions keyed by the date they take effect.
  const byDate = new Map();
  for (const c of components) {
    if (!byDate.has(c.valid_from)) byDate.set(c.valid_from, []);
    byDate.get(c.valid_from).push(c);
  }
  const dates = [...byDate.keys()].sort();
  const opening = dates.filter((d) => d <= from).pop();
  if (!opening) return null; // nothing in effect at the start of the period
  const cuts = [from, ...dates.filter((d) => d > from && d < to), to];
  let growth = new Decimal(1);
  let composition = byDate.get(opening);
  for (let i = 0; i < cuts.length - 1; i++) {
    if (byDate.has(cuts[i]) && cuts[i] > from) composition = byDate.get(cuts[i]);
    const totalWeight = composition.reduce((acc, c) => acc.plus(c.weight), new Decimal(0));
    if (totalWeight.isZero()) return null;
    let weighted = new Decimal(0);
    for (const c of composition) {
      const r = await returnBetween(db, c.component_id, cuts[i], cuts[i + 1], depth + 1);
      if (r === null) return null;
      weighted = weighted.plus(r.times(c.weight));
    }
    growth = growth.times(weighted.div(totalWeight).plus(1));
  }
  return growth.minus(1);
}

/**
 * Return of a benchmark from `from` to `to` as a decimal string with 8 decimals
 * ('0.04000000' = 4%), or null when a value needed for it is missing.
 *
 * Index: value(to) / value(from) - 1, each taken as the latest value on or before the date.
 * Blend: sum(weight x component return) / sum(weight) using the composition in effect at
 * `from`. When the composition changes inside the period (a later valid_from), the period is
 * split at that date and the pieces are chain-linked. There is no other rebalancing.
 */
export async function benchmarkReturn(db, benchmarkId, from, to) {
  if (!isDate(from) || !isDate(to) || from > to) throw badRequest('Give a from date that is not after the to date');
  const r = await returnBetween(db, benchmarkId, from, to, 0);
  return r === null ? null : r.toFixed(8);
}
