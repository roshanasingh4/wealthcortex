// Prices / NAVs and benchmark values.
import { many, one } from '../../../db.js';
import { rule } from '../../../http.js';
import { D } from '../../../lib/money.js';
import { setPrice } from '../../securities/prices.js';
import { col, registerTemplate, req } from './registry.js';

/** Flag a second row for the same key in the file: the later one would silently replace the earlier. */
function duplicates(rows, keyOf, describe) {
  const first = new Map();
  for (const row of rows) {
    if (row.errors.length) continue;
    const key = keyOf(row.parsed);
    if (first.has(key)) row.errors.push({ path: 'date', message: `${describe} is already on row ${first.get(key)} of this file` });
    else first.set(key, row.row_no);
  }
}

registerTemplate({
  code: 'prices',
  name: 'Prices and NAVs',
  description: 'Closing prices or NAVs by security and date, with the settlement price for derivative contracts.',
  target: 'price',
  requiresApproval: false,
  columns: [
    req('security', 'Security code or ISIN', 'code', { lookup: 'security', aliases: ['security', 'security code', 'isin', 'scrip', 'scrip code', 'symbol', 'scheme code'], example: 'ALPHAIND' }),
    req('date', 'Date', 'date', { aliases: ['price date', 'nav date', 'as of'], example: '2025-04-15' }),
    req('close', 'Close', 'number', { aliases: ['price', 'closing price', 'close price', 'nav', 'rate', 'last'], example: '251.40', positive: true }),
    col('settle', 'Settlement price', 'number', { aliases: ['settlement price', 'settle', 'settlement', 'settle price'], positive: true, help: 'Futures and options only. Left empty, a settlement price already stored is kept' }),
    col('source', 'Source', 'text', { aliases: ['price source', 'vendor'], example: 'exchange', default: 'import' }),
  ],
  prepare(ctx, rows) {
    duplicates(rows, (p) => `${p.security_id}|${p.date}|${String(p.source).toLowerCase()}`, 'A price for this security, date and source');
  },

  async preparePost(ctx, rows) {
    // What each price was before this batch, so deleting the batch can put it back. One query.
    const existing = await many(
      ctx.db,
      `select p.id, p.security_id, p.date, p.source, p.close, p.settle from price p
       join unnest($1::bigint[], $2::date[], $3::text[]) as t(security_id, date, source)
         on t.security_id = p.security_id and t.date = p.date and t.source = p.source`,
      [rows.map((r) => r.parsed.security_id), rows.map((r) => r.parsed.date), rows.map((r) => r.parsed.source)],
    );
    ctx.state.before = new Map(existing.map((p) => [`${p.security_id}|${p.date}|${p.source}`, p]));
  },
  async postRow(ctx, row) {
    const p = row.parsed;
    const before = ctx.state.before.get(`${p.security_id}|${p.date}|${p.source}`);
    const stored = await setPrice(ctx.db, { security_id: p.security_id, date: p.date, close: p.close, settle: p.settle ?? null, source: p.source }, ctx.user);
    return {
      status: 'posted',
      // `settle` is kept as well (null when there was none), so that deleting the batch puts both figures back.
      created_ref: { entity: 'price', id: stored.id, action: before ? 'updated' : 'created', ...(before ? { before: { close: before.close, settle: before.settle ?? null } } : {}) },
    };
  },
  async undoRow(ctx, row) {
    const ref = row.created_ref;
    if (!ref?.id) return;
    if (ref.action !== 'updated') await ctx.db.query('delete from price where id = $1', [ref.id]);
    // A batch posted before the settlement price was recorded has only the close to put back.
    else if (!('settle' in ref.before)) await ctx.db.query('update price set close = $2, updated_at = now(), updated_by = $3 where id = $1', [ref.id, ref.before.close, ctx.user?.id ?? null]);
    else await ctx.db.query('update price set close = $2, settle = $3, updated_at = now(), updated_by = $4 where id = $1', [ref.id, ref.before.close, ref.before.settle, ctx.user?.id ?? null]);
  },
});

registerTemplate({
  code: 'benchmark_values',
  name: 'Benchmark values',
  description: 'Index levels by benchmark and date.',
  target: 'benchmark_value',
  requiresApproval: false,
  columns: [
    req('benchmark', 'Benchmark code', 'code', { lookup: 'benchmark', aliases: ['benchmark', 'index', 'index code'], example: 'BM500' }),
    req('date', 'Date', 'date', { aliases: ['value date', 'as of'], example: '2025-04-15' }),
    req('value', 'Value', 'number', { aliases: ['close', 'level', 'index value', 'closing value'], example: '22519.40', positive: true }),
  ],
  prepare(ctx, rows) {
    duplicates(rows, (p) => `${p.benchmark_id}|${p.date}`, 'A value for this benchmark and date');
  },

  async preparePost(ctx, rows) {
    const existing = await many(
      ctx.db,
      `select v.id, v.benchmark_id, v.date, v.value from benchmark_value v
       join unnest($1::bigint[], $2::date[]) as t(benchmark_id, date) on t.benchmark_id = v.benchmark_id and t.date = v.date`,
      [rows.map((r) => r.parsed.benchmark_id), rows.map((r) => r.parsed.date)],
    );
    ctx.state.before = new Map(existing.map((v) => [`${v.benchmark_id}|${v.date}`, v]));
  },
  async postRow(ctx, row) {
    const p = row.parsed;
    if (!D(p.value).gt(0)) throw rule('Value must be greater than zero');
    const before = ctx.state.before.get(`${p.benchmark_id}|${p.date}`);
    const stored = await one(
      ctx.db,
      `insert into benchmark_value (benchmark_id, date, value, created_by, updated_by) values ($1, $2, $3, $4, $4)
       on conflict (benchmark_id, date) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by
       returning id`,
      [p.benchmark_id, p.date, p.value, ctx.user?.id ?? null],
    );
    return {
      status: 'posted',
      created_ref: { entity: 'benchmark_value', id: stored.id, action: before ? 'updated' : 'created', ...(before ? { before: { value: before.value } } : {}) },
    };
  },
  async undoRow(ctx, row) {
    const ref = row.created_ref;
    if (!ref?.id) return;
    if (ref.action === 'updated') await ctx.db.query('update benchmark_value set value = $2, updated_at = now(), updated_by = $3 where id = $1', [ref.id, ref.before.value, ctx.user?.id ?? null]);
    else await ctx.db.query('delete from benchmark_value where id = $1', [ref.id]);
  },
});
