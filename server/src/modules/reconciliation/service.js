// Reconciliation runs: compare the books with a validated statement batch and record the breaks.
// Functions take the database client first; the ones that write expect a transaction client.
import { stringify } from 'csv-stringify/sync';
import { many, one } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { accountFilter, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { safeRows } from '../../lib/safeCell.js';
import { cashBalance, holdingsAsOf } from '../valuation/service.js';
import { compareBalances, matchTransactions } from './match.js';
import { TEMPLATE_FOR_KIND } from './templates.js';

export const KINDS = Object.keys(TEMPLATE_FOR_KIND);
export const BREAK_STATUSES = ['open', 'explained', 'resolved'];
export const MAX_BULK_BREAKS = 5000;
export const MAX_NOTE_LENGTH = 2000;
const likeText = (q) => `%${String(q).slice(0, 200).replace(/[\\%_]/g, '\\$&')}%`;
const text = (v) => (typeof v === 'string' ? v : '');
const f6 = (v) => (v === null || v === undefined ? null : D(v).toFixed(6));

function groupBy(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const k = keyOf(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

async function statementRows(db, batchId) {
  const rows = await many(db, "select row_no, parsed from import_row where batch_id = $1 and status = 'valid' order by row_no", [batchId]);
  return rows.map((r) => ({ row_no: r.row_no, ...r.parsed }));
}

const maxOf = (values) => values.reduce((m, v) => (m === null || v > m ? v : m), null);
const minOf = (values) => values.reduce((m, v) => (m === null || v < m ? v : m), null);

/**
 * Holdings: quantity per account + security in the books against the statement.
 * Each statement date is compared with the books on that date (or all on `asOf` when given).
 * Returns { lines, as_of }; a line has account_id, security_id, key, ours, theirs, difference, status, date.
 */
export async function compareHoldings(db, rows, { asOf = null, tolerance = 0 } = {}) {
  const lines = [];
  for (const [date, group] of groupBy(rows, (r) => asOf || r.as_of)) {
    const accountIds = [...new Set(group.map((r) => r.account_id))];
    const held = await holdingsAsOf(db, accountIds, date);
    const ours = held.map((h) => ({ key: `${h.account_id}|${h.security_id}`, value: h.quantity, account_id: h.account_id, security_id: h.security_id }));
    const theirs = group.map((r) => ({ key: `${r.account_id}|${r.security_id}`, value: r.quantity, account_id: r.account_id, security_id: r.security_id, row_no: r.row_no }));
    for (const line of compareBalances(ours, theirs, { tolerance, type: 'quantity' }).lines) {
      const item = line.ours_item || line.theirs_item;
      lines.push({
        account_id: item.account_id, security_id: item.security_id, key: line.key, ours: line.ours, theirs: line.theirs, difference: line.difference,
        status: line.status, date, detail: { date, ...(line.theirs_item ? { row_no: line.theirs_item.row_no } : {}) },
      });
    }
  }
  return { lines, as_of: asOf || maxOf(rows.map((r) => r.as_of)) };
}

/** Cash: the book balance of each account on the statement against the statement balance. */
export async function compareCash(db, rows, { asOf = null, tolerance = 0 } = {}) {
  const lines = [];
  for (const [date, group] of groupBy(rows, (r) => asOf || r.date)) {
    const accountIds = [...new Set(group.map((r) => r.account_id))];
    const ours = (await cashBalance(db, accountIds, date)).map((b) => ({ key: String(b.account_id), value: b.balance, account_id: b.account_id }));
    const theirs = group.map((r) => ({ key: String(r.account_id), value: r.balance, account_id: r.account_id, row_no: r.row_no }));
    for (const line of compareBalances(ours, theirs, { tolerance, type: 'amount' }).lines) {
      const item = line.ours_item || line.theirs_item;
      lines.push({
        account_id: item.account_id, security_id: null, key: line.key, ours: line.ours, theirs: line.theirs, difference: line.difference,
        status: line.status, date, detail: { date, ...(line.theirs_item ? { row_no: line.theirs_item.row_no } : {}) },
      });
    }
  }
  return { lines, as_of: asOf || maxOf(rows.map((r) => r.date)) };
}

/**
 * Transactions: posted transactions that move a security, for the accounts on the statement and
 * within the period, matched one to one with the statement rows (see matchTransactions).
 */
export async function compareTransactions(db, rows, { from = null, to = null, tolerance = 0 } = {}) {
  const period = { from: from || minOf(rows.map((r) => r.trade_date)), to: to || maxOf(rows.map((r) => r.trade_date)) };
  const inPeriod = rows.filter((r) => r.trade_date >= period.from && r.trade_date <= period.to);
  const accountIds = [...new Set(inPeriod.map((r) => r.account_id))];
  const booked = accountIds.length ? await many(
    db,
    `select t.id, t.account_id, t.security_id, t.trade_date as date, t.quantity, t.net_amount as amount, t.external_ref as reference, tt.code as type
     from txn t join txn_type tt on tt.id = t.txn_type_id
     where t.account_id = any($1::bigint[]) and t.trade_date between $2 and $3 and t.status = 'posted' and t.security_id is not null and tt.qty_effect <> 0
     order by t.trade_date, t.id`,
    [accountIds, period.from, period.to],
  ) : [];
  const theirs = inPeriod.map((r) => ({
    id: r.row_no, account_id: r.account_id, security_id: r.security_id, date: r.trade_date, quantity: r.quantity, amount: r.amount ?? null,
    reference: r.reference ?? null, type: r.type ?? null,
  }));
  const result = matchTransactions(booked, theirs, { tolerance });
  const abs = (v) => (v === null || v === undefined ? null : D(v).abs().toFixed(6));
  const label = (x) => x.reference || `${x.date} ${x.type || ''} ${D(x.quantity).abs().toFixed()}`.replace(/\s+/g, ' ');
  const lines = [];
  for (const p of result.pairs) {
    const amount = p.status === 'amount';
    const o = amount ? abs(p.ours.amount) : abs(p.ours.quantity);
    const t = amount ? abs(p.theirs.amount) : abs(p.theirs.quantity);
    lines.push({
      account_id: p.ours.account_id, security_id: p.ours.security_id, key: label(p.theirs), ours: o, theirs: t, difference: f6(D(o).minus(D(t))),
      status: p.status, date: p.theirs.date,
      detail: { date: p.theirs.date, txn_id: p.ours.id, row_no: p.theirs.id, matched_by: p.by, type: p.ours.type, our_date: p.ours.date, our_amount: abs(p.ours.amount), their_amount: abs(p.theirs.amount) },
    });
  }
  for (const t of result.unmatched_theirs) {
    lines.push({
      account_id: t.account_id, security_id: t.security_id, key: label(t), ours: null, theirs: abs(t.quantity), difference: f6(D(t.quantity).abs().neg()),
      status: 'missing_ours', date: t.date, detail: { date: t.date, row_no: t.id, type: t.type, their_amount: abs(t.amount), reference: t.reference },
    });
  }
  for (const o of result.unmatched_ours) {
    lines.push({
      account_id: o.account_id, security_id: o.security_id, key: o.reference || `txn ${o.id}`, ours: abs(o.quantity), theirs: null, difference: abs(o.quantity),
      status: 'missing_theirs', date: o.date, detail: { date: o.date, txn_id: o.id, type: o.type, our_amount: abs(o.amount), reference: o.reference },
    });
  }
  return { lines, ...period };
}

async function compute(db, run) {
  const rows = await statementRows(db, run.source_batch_id);
  if (!rows.length) throw rule('The statement has no valid rows to compare. Correct its rows in Import history first.');
  const { as_of: asOf = null, from = null, to = null } = run.params || {};
  if (run.kind === 'holdings') return compareHoldings(db, rows, { asOf, tolerance: run.tolerance });
  if (run.kind === 'cash') return compareCash(db, rows, { asOf, tolerance: run.tolerance });
  return compareTransactions(db, rows, { from, to, tolerance: run.tolerance });
}

async function store(db, run, result, user, carried = new Map()) {
  const breaks = result.lines.filter((l) => l.status !== 'matched');
  for (let i = 0; i < breaks.length; i += 500) {
    const chunk = breaks.slice(i, i + 500).map((b) => {
      const before = carried.get(`${b.status}|${b.account_id}|${b.security_id}|${b.key}`);
      // An explanation survives a rerun only while the break is still the same size.
      const keep = before && D(before.difference).eq(D(b.difference)) ? before : null;
      return { ...b, keep };
    });
    await db.query(
      `insert into recon_break (recon_run_id, account_id, security_id, key, ours, theirs, difference, break_type, status, note, resolved_by, resolved_at, detail, created_by, updated_by)
       select $1, t.account_id, t.security_id, t.key, t.ours, t.theirs, t.difference, t.break_type, t.status, t.note, t.resolved_by, t.resolved_at, t.detail::jsonb, $2, $2
       from unnest($3::bigint[], $4::bigint[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[], $10::text[], $11::text[], $12::bigint[], $13::timestamptz[], $14::text[])
         as t(account_id, security_id, key, ours, theirs, difference, break_type, status, note, resolved_by, resolved_at, detail)`,
      [run.id, user?.id ?? null, chunk.map((b) => b.account_id), chunk.map((b) => b.security_id), chunk.map((b) => b.key), chunk.map((b) => b.ours),
        chunk.map((b) => b.theirs), chunk.map((b) => b.difference), chunk.map((b) => b.status), chunk.map((b) => b.keep?.status ?? 'open'),
        chunk.map((b) => b.keep?.note ?? null), chunk.map((b) => b.keep?.resolved_by ?? null), chunk.map((b) => b.keep?.resolved_at ?? null),
        chunk.map((b) => JSON.stringify(b.detail || {}))],
    );
  }
  return one(
    db,
    `update recon_run set status = 'done', error = null, compared_count = $2, matched_count = $3, break_count = $4,
            as_of = $5, period_from = $6, period_to = $7, updated_at = now(), updated_by = $8 where id = $1 returning *`,
    [run.id, result.lines.length, result.lines.length - breaks.length, breaks.length, result.as_of ?? null, result.from ?? null, result.to ?? null, user?.id ?? null],
  );
}

function cleanInput(input) {
  const details = [];
  const kind = input.kind;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) details.push({ path: 'kind', message: `Must be one of: ${KINDS.join(', ')}` });
  const batchId = Number(input.batchId ?? input.batch_id);
  if (!Number.isInteger(batchId) || batchId <= 0) details.push({ path: 'batch_id', message: 'Choose the statement to compare' });
  const date = (value, path) => {
    if (value === null || value === undefined || value === '') return null;
    if (!isDate(value)) details.push({ path, message: 'Must be a date (YYYY-MM-DD)' });
    return value;
  };
  const asOf = date(input.asOf ?? input.as_of, 'as_of');
  const from = date(input.from, 'from');
  const to = date(input.to, 'to');
  if (from && to && from > to) details.push({ path: 'from', message: 'Cannot be after the end of the period' });
  let tolerance = '0';
  if (input.tolerance !== null && input.tolerance !== undefined && input.tolerance !== '') {
    if (typeof input.tolerance === 'object' || !/^\d{1,12}(\.\d{1,6})?$/.test(String(input.tolerance).trim())) details.push({ path: 'tolerance', message: 'Must be zero or a positive number' });
    else tolerance = String(input.tolerance).trim();
  }
  if (details.length) throw badRequest('The reconciliation could not be started', details);
  return { kind, batchId, asOf, from, to, tolerance };
}

/**
 * Compare the books with a validated statement batch and store the breaks.
 *   holdings:     holdingsAsOf quantity per account + security against the statement (tolerance in units)
 *   cash:         cashBalance per account against the statement (tolerance in money)
 *   transactions: one-to-one match on reference, then on account, security, date, quantity and
 *                 amount within tolerance
 * `asOf` (holdings, cash) overrides the dates on the statement; `from` / `to` (transactions) narrow
 * the period, which otherwise spans the statement. Returns the recon_run row.
 */
export async function runRecon(db, input, user) {
  const { kind, batchId, asOf, from, to, tolerance } = cleanInput(input || {});
  const batch = await one(db, 'select id, template_code, status, file_name from import_batch where id = $1', [batchId]);
  if (!batch) throw notFound('Statement batch');
  if (batch.template_code !== TEMPLATE_FOR_KIND[kind]) {
    throw rule(`A ${kind} reconciliation needs a statement loaded with the "${TEMPLATE_FOR_KIND[kind]}" template; batch ${batch.id} was loaded with "${batch.template_code}"`);
  }
  if (batch.status !== 'validated') throw rule(`Statement batch ${batch.id} is ${batch.status}; only a validated statement can be compared`);
  const run = await one(
    db,
    `insert into recon_run (kind, source_batch_id, file_name, tolerance, params, status, created_by, updated_by)
     values ($1, $2, $3, $4, $5::jsonb, 'running', $6, $6) returning *`,
    [kind, batch.id, batch.file_name, tolerance, JSON.stringify({ as_of: asOf, from, to }), user?.id ?? null],
  );
  const result = await compute(db, run);
  const done = await store(db, run, result, user);
  await audit(db, user, 'recon_run', done.id, 'run', null, { kind, batch_id: batch.id, compared: done.compared_count, breaks: done.break_count });
  return done;
}

/**
 * Compare again with the same statement, dates and tolerance (after corrections were posted).
 * The breaks are replaced; a note on a break that is still there with the same difference is kept.
 */
export async function rerunRecon(db, id, user) {
  const run = await one(db, 'select * from recon_run where id = $1 for update', [Number(id) || 0]);
  if (!run) throw notFound('Reconciliation run');
  const batch = await one(db, 'select status from import_batch where id = $1', [run.source_batch_id]);
  if (!batch || batch.status !== 'validated') throw rule('The statement this run was made from has been deleted, so it cannot be run again');
  const old = await many(db, "select * from recon_break where recon_run_id = $1 and status <> 'open'", [run.id]);
  const carried = new Map(old.map((b) => [`${b.break_type}|${b.account_id}|${b.security_id}|${b.key}`, b]));
  await db.query('delete from recon_break where recon_run_id = $1', [run.id]);
  const result = await compute(db, run);
  const done = await store(db, run, result, user, carried);
  await audit(db, user, 'recon_run', done.id, 'rerun', { breaks: run.break_count }, { breaks: done.break_count });
  return done;
}

const RUN_SELECT = `
  select r.*, u.name as created_by_name, b.status as batch_status,
         (select count(*)::int from recon_break k where k.recon_run_id = r.id and k.status = 'open') as open_count
  from recon_run r left join app_user u on u.id = r.created_by left join import_batch b on b.id = r.source_batch_id`;

export async function listRuns(db, filters = {}) {
  const where = [];
  const params = [];
  if (text(filters.kind)) {
    params.push(text(filters.kind));
    where.push(`r.kind = $${params.length}`);
  }
  if (filters.batch_id !== undefined && filters.batch_id !== null && filters.batch_id !== '' && typeof filters.batch_id !== 'object') {
    params.push(Number(filters.batch_id) || 0);
    where.push(`r.source_batch_id = $${params.length}`);
  }
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const total = (await one(db, `select count(*)::int as n from recon_run r ${w}`, params)).n;
  const rows = await many(db, `${RUN_SELECT} ${w} order by r.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

/** A run with `summary`: one line per break type with counts by status. */
export async function getRun(db, id) {
  const run = await one(db, `${RUN_SELECT} where r.id = $1`, [Number(id) || 0]);
  if (!run) throw notFound('Reconciliation run');
  const summary = await many(
    db,
    `select break_type, count(*)::int as total, count(*) filter (where status = 'open')::int as open,
            count(*) filter (where status = 'explained')::int as explained, count(*) filter (where status = 'resolved')::int as resolved
     from recon_break where recon_run_id = $1 group by break_type order by break_type`,
    [run.id],
  );
  return { ...run, summary };
}

const BREAK_SELECT = `
  select k.*, r.kind, a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name, s.isin, u.name as resolved_by_name
  from recon_break k join recon_run r on r.id = k.recon_run_id
  left join account a on a.id = k.account_id left join security s on s.id = k.security_id left join app_user u on u.id = k.resolved_by`;

/**
 * Breaks with account and security names. Filters: run_id, status, break_type, account_id, kind, q.
 * With `user`, a user whose access is limited to some clients gets the breaks of their own accounts only.
 */
export async function listBreaks(db, filters = {}, user = null) {
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  const vis = await visibility(db, user);
  // A break without an account belongs to no client in particular: only users who see every client get it.
  if (vis.restricted) where.push(`k.account_id = any(${add(accountFilter(vis))}::bigint[])`);
  if (text(String(filters.run_id ?? ''))) where.push(`k.recon_run_id = ${add(Number(filters.run_id) || 0)}`);
  if (text(filters.status)) where.push(`k.status = ${add(text(filters.status))}`);
  if (text(filters.break_type)) where.push(`k.break_type = ${add(text(filters.break_type))}`);
  if (text(String(filters.account_id ?? ''))) where.push(`k.account_id = ${add(Number(filters.account_id) || 0)}`);
  if (text(filters.kind)) where.push(`r.kind = ${add(text(filters.kind))}`);
  if (text(filters.q)) {
    const p = add(likeText(filters.q));
    where.push(`(a.code ilike ${p} or a.name ilike ${p} or s.code ilike ${p} or s.name ilike ${p} or s.isin ilike ${p} or k.key ilike ${p})`);
  }
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(1000, Math.max(1, Number(filters.pageSize) || 100));
  const from = 'from recon_break k join recon_run r on r.id = k.recon_run_id left join account a on a.id = k.account_id left join security s on s.id = k.security_id';
  const total = (await one(db, `select count(*)::int as n ${from} ${w}`, params)).n;
  const rows = await many(db, `${BREAK_SELECT} ${w} order by a.code nulls last, s.code nulls last, k.id limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

/**
 * Mark breaks open, explained or resolved. A note is required unless they are being reopened.
 * Returns the updated rows.
 */
export async function setBreakStatus(db, ids, { status, note } = {}, user) {
  const given = Array.isArray(ids) ? ids : typeof ids === 'number' ? [ids] : [];
  if (given.length > MAX_BULK_BREAKS) throw badRequest(`Choose at most ${MAX_BULK_BREAKS} breaks at a time`, [{ path: 'ids', message: 'Too many' }]);
  const list = [...new Set(given.filter((n) => typeof n === 'number' || typeof n === 'string').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!list.length) throw badRequest('Choose at least one break', [{ path: 'ids', message: 'Required' }]);
  if (typeof status !== 'string' || !BREAK_STATUSES.includes(status)) throw badRequest('Choose a status', [{ path: 'status', message: `Must be one of: ${BREAK_STATUSES.join(', ')}` }]);
  if (note !== null && note !== undefined && typeof note !== 'string') throw badRequest('The note must be text', [{ path: 'note', message: 'Must be text' }]);
  const text = note === null || note === undefined ? '' : note.trim();
  if (text.length > MAX_NOTE_LENGTH) throw badRequest('The note is too long', [{ path: 'note', message: `At most ${MAX_NOTE_LENGTH} characters` }]);
  if (status !== 'open' && !text) throw badRequest(`Write a note saying how the break${list.length === 1 ? ' was' : 's were'} ${status}`, [{ path: 'note', message: 'Required' }]);
  const before = await many(db, 'select id, status, note, account_id from recon_break where id = any($1::bigint[]) for update', [list]);
  // A break of a client outside the user's coverage answers like one that does not exist, and nothing is changed.
  const vis = await visibility(db, user);
  const hidden = vis.restricted && before.some((k) => k.account_id === null || !vis.accountSet.has(Number(k.account_id)));
  if (before.length !== list.length || hidden) throw notFound('Reconciliation break');
  const closing = status !== 'open';
  const rows = await many(
    db,
    `update recon_break set status = $2, note = coalesce(nullif($3, ''), note), resolved_by = $4, resolved_at = case when $5 then now() else null end,
            updated_at = now(), updated_by = $6
     where id = any($1::bigint[]) returning *`,
    [list, status, text, closing ? user?.id ?? null : null, closing, user?.id ?? null],
  );
  for (const b of before) await audit(db, user, 'recon_break', b.id, status === 'open' ? 'reopen' : status === 'explained' ? 'explain' : 'resolve', { status: b.status, note: b.note }, { status, note: text || b.note });
  return rows;
}

const BREAK_LABELS = {
  missing_ours: 'On the statement, not in the books', missing_theirs: 'In the books, not on the statement',
  quantity: 'Quantity differs', amount: 'Amount differs', price: 'Price differs',
};
export const breakLabel = (type) => BREAK_LABELS[type] || type;

/** Every break of a run as CSV. */
export async function breaksCsv(db, runId) {
  const run = await one(db, 'select id from recon_run where id = $1', [Number(runId) || 0]);
  if (!run) throw notFound('Reconciliation run');
  const all = await many(db, `${BREAK_SELECT} where k.recon_run_id = $1 order by a.code nulls last, s.code nulls last, k.id`, [run.id]);
  // References come from the statement file and notes are typed by users: text a spreadsheet would run as a
  // formula is neutralised, while the figures (negative differences included) stay plain numbers.
  return stringify(safeRows([
    ['Account', 'Account name', 'Security', 'Security name', 'ISIN', 'Reference', 'Date', 'Break', 'Ours', 'Theirs', 'Difference', 'Status', 'Note'],
    ...all.map((b) => [b.account_code, b.account_name, b.security_code, b.security_name, b.isin, b.key, b.detail?.date ?? '', breakLabel(b.break_type),
      b.ours, b.theirs, b.difference, b.status, b.note]),
  ]));
}

/** Every line of a holdings run, matched or not, recomputed from the statement and today's books. */
export async function holdingsStatement(db, runId) {
  const run = await one(db, 'select * from recon_run where id = $1', [Number(runId) || 0]);
  if (!run) throw notFound('Reconciliation run');
  if (run.kind !== 'holdings') throw rule('This is not a holdings reconciliation');
  const rows = await statementRows(db, run.source_batch_id);
  const { lines } = await compareHoldings(db, rows, { asOf: run.params?.as_of ?? null, tolerance: run.tolerance });
  const accounts = new Map((await many(db, 'select id, code, name from account where id = any($1::bigint[])', [[...new Set(lines.map((l) => l.account_id))]])).map((a) => [a.id, a]));
  const securities = new Map((await many(db, 'select id, code, name, isin from security where id = any($1::bigint[])', [[...new Set(lines.map((l) => l.security_id))]])).map((s) => [s.id, s]));
  const notes = new Map((await many(db, 'select account_id, security_id, status, note from recon_break where recon_run_id = $1', [run.id])).map((b) => [`${b.account_id}|${b.security_id}`, b]));
  return {
    run,
    lines: lines.map((l) => ({
      ...l, account_code: accounts.get(l.account_id)?.code, account_name: accounts.get(l.account_id)?.name,
      security_code: securities.get(l.security_id)?.code, security_name: securities.get(l.security_id)?.name, isin: securities.get(l.security_id)?.isin,
      break_status: notes.get(l.key)?.status ?? null, note: notes.get(l.key)?.note ?? null,
    })).sort((x, y) => `${x.account_code}|${x.security_code}`.localeCompare(`${y.account_code}|${y.security_code}`)),
  };
}
