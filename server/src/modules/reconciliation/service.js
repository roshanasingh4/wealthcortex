// Reconciliation runs: compare the books with a validated statement batch and record the breaks.
// Functions take the database client first; the ones that write expect a transaction client.
import { stringify } from 'csv-stringify/sync';
import { many, one } from '../../db.js';
import { badRequest, forbidden, notFound, rule } from '../../http.js';
import { accountFilter, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { fmt, isDate, today } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { mayDecideOn } from '../../lib/params.js';
import { safeRows } from '../../lib/safeCell.js';
import { cashBalance, holdingsAsOf } from '../valuation/service.js';
import { ageBucket, ageBuckets, compareBalances, matchTransactions, toleranceOf } from './match.js';
import { TEMPLATE_FOR_KIND } from './templates.js';

export const KINDS = Object.keys(TEMPLATE_FOR_KIND);
export const BREAK_STATUSES = ['open', 'explained', 'resolved'];
export const MAX_BULK_BREAKS = 5000;
export const MAX_NOTE_LENGTH = 2000;
/** Why a break was explained or resolved. */
export const REASON_CODES = [
  { code: 'timing', label: 'Timing: clears on settlement' },
  { code: 'missing_transaction', label: 'Transaction not booked yet' },
  { code: 'corporate_action', label: 'Corporate action not applied yet' },
  { code: 'booking_error', label: 'Error in the books' },
  { code: 'statement_error', label: 'Error on the statement' },
  { code: 'fees_charges', label: 'Fees, charges or interest' },
  { code: 'rounding', label: 'Rounding' },
  { code: 'other', label: 'Other' },
];
const REASONS = new Set(REASON_CODES.map((r) => r.code));
export const reasonLabel = (code) => REASON_CODES.find((r) => r.code === code)?.label || code || '';
const idList = (ids, max, what) => {
  const given = Array.isArray(ids) ? ids : typeof ids === 'number' ? [ids] : [];
  if (given.length > max) throw badRequest(`Choose at most ${max} ${what} at a time`, [{ path: 'ids', message: 'Too many' }]);
  const list = [...new Set(given.filter((n) => typeof n === 'number' || typeof n === 'string').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!list.length) throw badRequest(`Choose at least one ${what.replace(/s$/, '')}`, [{ path: 'ids', message: 'Required' }]);
  return list;
};

/**
 * The tolerance rules in force for a kind: the approved, active rows of recon_tolerance as
 * { default: { abs, pct, date_window_days, group_matching }, by_type: { [security_type_id]: { abs, pct } } }.
 * Without a default row a difference must be exact, dates must agree and group matching is on.
 */
export async function loadToleranceRules(db, kind) {
  const rows = await many(db, "select * from recon_tolerance where kind = $1 and active and approval_status = 'approved' order by id", [kind]);
  const rules = { default: { abs: '0', pct: '0', date_window_days: 0, group_matching: true }, by_type: {} };
  for (const r of rows) {
    const t = { abs: D(r.abs_tolerance).toFixed(), pct: D(r.pct_tolerance).toFixed() };
    if (r.security_type_id === null) rules.default = { ...t, date_window_days: Number(r.date_window_days) || 0, group_matching: r.group_matching !== false };
    else rules.by_type[String(r.security_type_id)] = t;
  }
  return rules;
}

async function securityTypes(db, securityIds) {
  const ids = [...new Set(securityIds.filter((id) => id !== null && id !== undefined).map(Number))];
  if (!ids.length) return new Map();
  return new Map((await many(db, 'select id, security_type_id from security where id = any($1::bigint[])', [ids])).map((s) => [Number(s.id), s.security_type_id]));
}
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
export async function compareHoldings(db, rows, { asOf = null, tolerance = 0, rules = null } = {}) {
  const lines = [];
  for (const [date, group] of groupBy(rows, (r) => asOf || r.as_of)) {
    const accountIds = [...new Set(group.map((r) => r.account_id))];
    const held = await holdingsAsOf(db, accountIds, date);
    const ours = held.map((h) => ({ key: `${h.account_id}|${h.security_id}`, value: h.quantity, account_id: h.account_id, security_id: h.security_id }));
    const theirs = group.map((r) => ({ key: `${r.account_id}|${r.security_id}`, value: r.quantity, account_id: r.account_id, security_id: r.security_id, row_no: r.row_no }));
    // With rules, each security is allowed the tolerance of its type.
    const typeOf = rules ? await securityTypes(db, [...ours, ...theirs].map((x) => x.security_id)) : null;
    const allowed = rules ? (item) => toleranceOf(rules, typeOf.get(Number(item.security_id))) : tolerance;
    for (const line of compareBalances(ours, theirs, { tolerance: allowed, type: 'quantity' }).lines) {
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
export async function compareCash(db, rows, { asOf = null, tolerance = 0, rules = null } = {}) {
  const lines = [];
  for (const [date, group] of groupBy(rows, (r) => asOf || r.date)) {
    const accountIds = [...new Set(group.map((r) => r.account_id))];
    const ours = (await cashBalance(db, accountIds, date)).map((b) => ({ key: String(b.account_id), value: b.balance, account_id: b.account_id }));
    const theirs = group.map((r) => ({ key: String(r.account_id), value: r.balance, account_id: r.account_id, row_no: r.row_no }));
    for (const line of compareBalances(ours, theirs, { tolerance: rules ? toleranceOf(rules) : tolerance, type: 'amount' }).lines) {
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
export async function compareTransactions(db, rows, { from = null, to = null, tolerance = 0, rules = null } = {}) {
  const period = { from: from || minOf(rows.map((r) => r.trade_date)), to: to || maxOf(rows.map((r) => r.trade_date)) };
  const inPeriod = rows.filter((r) => r.trade_date >= period.from && r.trade_date <= period.to);
  const accountIds = [...new Set(inPeriod.map((r) => r.account_id))];
  // With a date window, book entries that many days either side of the period may pair with a statement line;
  // those outside the period that pair with nothing are not this statement's business and are left out below.
  const window = rules ? Math.max(0, Number(rules.default?.date_window_days) || 0) : 0;
  const booked = accountIds.length ? await many(
    db,
    `select t.id, t.account_id, t.security_id, t.trade_date as date, t.quantity, t.net_amount as amount, t.external_ref as reference, tt.code as type, s.security_type_id
     from txn t join txn_type tt on tt.id = t.txn_type_id join security s on s.id = t.security_id
     where t.account_id = any($1::bigint[]) and t.trade_date between ($2::date - $4::int) and ($3::date + $4::int) and t.status = 'posted' and tt.qty_effect <> 0
     order by t.trade_date, t.id`,
    [accountIds, period.from, period.to, window],
  ) : [];
  const theirs = inPeriod.map((r) => ({
    id: r.row_no, account_id: r.account_id, security_id: r.security_id, date: r.trade_date, quantity: r.quantity, amount: r.amount ?? null,
    reference: r.reference ?? null, type: r.type ?? null,
  }));
  const result = matchTransactions(booked, theirs, rules
    ? { toleranceFor: (o) => toleranceOf(rules, o.security_type_id), dateWindow: window, groups: rules.default?.group_matching !== false }
    : { tolerance });
  const sumAbs = (items, k) => (items.every((x) => x[k] !== null && x[k] !== undefined) ? items.reduce((acc, x) => acc.plus(D(x[k]).abs()), D(0)).toFixed(6) : null);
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
  // Several lines on one side that add up to one on the other: one matched line.
  for (const g of result.groups) {
    const head = g.one === 'ours' ? g.ours[0] : g.theirs[0];
    const o = sumAbs(g.ours, 'quantity');
    const t = sumAbs(g.theirs, 'quantity');
    lines.push({
      account_id: head.account_id, security_id: head.security_id, key: label(g.theirs[0]), ours: o, theirs: t, difference: f6(D(o).minus(D(t))), status: 'matched', date: head.date,
      detail: { date: head.date, matched_by: 'group', txn_ids: g.ours.map((x) => x.id), row_nos: g.theirs.map((x) => x.id), our_amount: sumAbs(g.ours, 'amount'), their_amount: sumAbs(g.theirs, 'amount') },
    });
  }
  for (const t of result.unmatched_theirs) {
    lines.push({
      account_id: t.account_id, security_id: t.security_id, key: label(t), ours: null, theirs: abs(t.quantity), difference: f6(D(t.quantity).abs().neg()),
      status: 'missing_ours', date: t.date, detail: { date: t.date, row_no: t.id, type: t.type, their_amount: abs(t.amount), reference: t.reference },
    });
  }
  for (const o of result.unmatched_ours) {
    if (o.date < period.from || o.date > period.to) continue;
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
  // A run made before tolerance rules existed has only its one figure, and was matched one to one.
  const rules = run.params?.rules || { default: { abs: run.tolerance, pct: '0', date_window_days: 0, group_matching: false }, by_type: {} };
  if (run.kind === 'holdings') return compareHoldings(db, rows, { asOf, rules });
  if (run.kind === 'cash') return compareCash(db, rows, { asOf, rules });
  return compareTransactions(db, rows, { from, to, rules });
}

const breakKey = (type, b) => `${type}|${b.account_id}|${b.security_id}|${b.key}`;

/**
 * The breaks to carry forward from: for each account of this run, the breaks of the latest earlier finished run
 * of the same kind whose statement covered that account. Keyed like breakKey.
 */
async function previousBreaks(db, run, accountIds) {
  if (!accountIds.length) return new Map();
  const rows = await many(
    db,
    `with prev as (
       select distinct on (a.account_id) a.account_id, r.id as run_id
       from unnest($1::bigint[]) as a(account_id)
       join recon_run r on r.kind = $2 and r.status = 'done' and r.id < $3 and a.account_id = any(r.account_ids)
       order by a.account_id, r.id desc)
     select k.* from prev p join recon_break k on k.recon_run_id = p.run_id and k.account_id = p.account_id`,
    [accountIds, run.kind, run.id],
  );
  return new Map(rows.map((k) => [breakKey(k.break_type, k), k]));
}

const seenOn = (k) => k.first_seen_on || (k.created_at ? fmt(new Date(k.created_at)) : today());

/**
 * Store the breaks of a result. `own` holds the run's breaks before a rerun. A break that was already there
 * (same type, account, security and key), in this run or in the previous run covering the account, keeps its
 * first-seen date, its comment thread and the person it is assigned to. Its status, note and reason survive
 * only while the difference is the same size: always within a rerun, and from an earlier run when it was
 * explained (a break marked resolved that is still on the next statement is open again, flagged `recurred`).
 */
async function store(db, run, result, user, own = new Map()) {
  const breaks = result.lines.filter((l) => l.status !== 'matched');
  const accountIds = [...new Set(result.lines.map((l) => l.account_id).filter((id) => id !== null && id !== undefined).map(Number))];
  const previous = await previousBreaks(db, run, accountIds);
  const now = today();
  for (let i = 0; i < breaks.length; i += 500) {
    const chunk = breaks.slice(i, i + 500).map((b) => {
      const key = breakKey(b.status, b);
      const mine = own.get(key) || null;
      const prev = mine ? null : previous.get(key) || null;
      const src = mine || prev;
      const same = Boolean(src) && D(src.difference).eq(D(b.difference));
      const keep = same && (mine ? mine.status !== 'open' : prev.status === 'explained') ? src : null;
      const recurred = Boolean(mine?.detail?.recurred) || (prev?.status === 'resolved');
      return {
        ...b, keep, detail: recurred ? { ...(b.detail || {}), recurred: true } : b.detail,
        first_seen_on: src ? seenOn(src) : b.date || now, lineage_id: src ? src.lineage_id ?? src.id : null,
        carried_from_run_id: mine ? mine.carried_from_run_id ?? null : prev ? prev.recon_run_id : null, assigned_to: src?.assigned_to ?? null,
      };
    });
    await db.query(
      `insert into recon_break (recon_run_id, account_id, security_id, key, ours, theirs, difference, break_type, status, note, resolved_by, resolved_at, detail,
                                first_seen_on, lineage_id, carried_from_run_id, assigned_to, reason_code, created_by, updated_by)
       select $1, t.account_id, t.security_id, t.key, t.ours, t.theirs, t.difference, t.break_type, t.status, t.note, t.resolved_by, t.resolved_at, t.detail::jsonb,
              t.first_seen_on, t.lineage_id, t.carried_from_run_id, t.assigned_to, t.reason_code, $2, $2
       from unnest($3::bigint[], $4::bigint[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[], $10::text[], $11::text[], $12::bigint[], $13::timestamptz[], $14::text[],
                   $15::date[], $16::bigint[], $17::bigint[], $18::bigint[], $19::text[])
         as t(account_id, security_id, key, ours, theirs, difference, break_type, status, note, resolved_by, resolved_at, detail, first_seen_on, lineage_id, carried_from_run_id, assigned_to, reason_code)`,
      [run.id, user?.id ?? null, chunk.map((b) => b.account_id), chunk.map((b) => b.security_id), chunk.map((b) => b.key), chunk.map((b) => b.ours),
        chunk.map((b) => b.theirs), chunk.map((b) => b.difference), chunk.map((b) => b.status), chunk.map((b) => b.keep?.status ?? 'open'),
        chunk.map((b) => b.keep?.note ?? null), chunk.map((b) => b.keep?.resolved_by ?? null), chunk.map((b) => b.keep?.resolved_at ?? null),
        chunk.map((b) => JSON.stringify(b.detail || {})), chunk.map((b) => b.first_seen_on), chunk.map((b) => b.lineage_id), chunk.map((b) => b.carried_from_run_id),
        chunk.map((b) => b.assigned_to), chunk.map((b) => b.keep?.reason_code ?? null)],
    );
  }
  // A break seen for the first time starts its own chain.
  await db.query('update recon_break set lineage_id = id where recon_run_id = $1 and lineage_id is null', [run.id]);
  return one(
    db,
    `update recon_run set status = 'done', error = null, compared_count = $2, matched_count = $3, break_count = $4,
            as_of = $5, period_from = $6, period_to = $7, account_ids = $9::bigint[], last_run_by = $8, updated_at = now(), updated_by = $8 where id = $1 returning *`,
    [run.id, result.lines.length, result.lines.length - breaks.length, breaks.length, result.as_of ?? null, result.from ?? null, result.to ?? null, user?.id ?? null, accountIds],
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
  // No tolerance in the request means "use the tolerance rules".
  let tolerance = null;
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
 * the period, which otherwise spans the statement. Without `tolerance` the approved tolerance rules of the kind
 * apply (see loadToleranceRules); with it, that one absolute figure applies to every line. The rules used are
 * kept in `params.rules`, so a rerun compares the same way. Returns the recon_run row.
 */
export async function runRecon(db, input, user) {
  const { kind, batchId, asOf, from, to, tolerance } = cleanInput(input || {});
  const batch = await one(db, 'select id, template_code, status, file_name from import_batch where id = $1', [batchId]);
  if (!batch) throw notFound('Statement batch');
  if (batch.template_code !== TEMPLATE_FOR_KIND[kind]) {
    throw rule(`A ${kind} reconciliation needs a statement loaded with the "${TEMPLATE_FOR_KIND[kind]}" template; batch ${batch.id} was loaded with "${batch.template_code}"`);
  }
  if (batch.status !== 'validated') throw rule(`Statement batch ${batch.id} is ${batch.status}; only a validated statement can be compared`);
  const stored = await loadToleranceRules(db, kind);
  const rules = tolerance === null ? stored : { default: { ...stored.default, abs: tolerance, pct: '0' }, by_type: {} };
  const run = await one(
    db,
    `insert into recon_run (kind, source_batch_id, file_name, tolerance, params, status, created_by, updated_by)
     values ($1, $2, $3, $4, $5::jsonb, 'running', $6, $6) returning *`,
    [kind, batch.id, batch.file_name, rules.default.abs, JSON.stringify({ as_of: asOf, from, to, tolerance_source: tolerance === null ? 'rules' : 'request', rules }), user?.id ?? null],
  );
  const result = await compute(db, run);
  const done = await store(db, run, result, user);
  await audit(db, user, 'recon_run', done.id, 'run', null, { kind, batch_id: batch.id, compared: done.compared_count, breaks: done.break_count });
  return done;
}

/**
 * Compare again with the same statement, dates and tolerance (after corrections were posted).
 * The breaks are replaced; a break that is still there keeps its first-seen date, comments and assignee, and
 * its status and note while the difference is the same. A signed-off run must be reopened first.
 */
export async function rerunRecon(db, id, user) {
  const run = await one(db, 'select * from recon_run where id = $1 for update', [Number(id) || 0]);
  if (!run) throw notFound('Reconciliation run');
  if (run.signed_off_at) throw rule('This run has been signed off. Reopen it before running it again');
  const batch = await one(db, 'select status from import_batch where id = $1', [run.source_batch_id]);
  if (!batch || batch.status !== 'validated') throw rule('The statement this run was made from has been deleted, so it cannot be run again');
  const old = await many(db, 'select * from recon_break where recon_run_id = $1', [run.id]);
  const carried = new Map(old.map((b) => [breakKey(b.break_type, b), b]));
  await db.query('delete from recon_break where recon_run_id = $1', [run.id]);
  const result = await compute(db, run);
  const done = await store(db, run, result, user, carried);
  await audit(db, user, 'recon_run', done.id, 'rerun', { breaks: run.break_count }, { breaks: done.break_count });
  return done;
}

const RUN_SELECT = `
  select r.*, u.name as created_by_name, b.status as batch_status, su.name as signed_off_by_name,
         (select count(*)::int from recon_break k where k.recon_run_id = r.id and k.status = 'open') as open_count
  from recon_run r left join app_user u on u.id = r.created_by left join import_batch b on b.id = r.source_batch_id
  left join app_user su on su.id = r.signed_off_by`;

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

const FIRST_SEEN = 'coalesce(k.first_seen_on, k.created_at::date)';
const BREAK_FROM = `
  from recon_break k join recon_run r on r.id = k.recon_run_id
  left join account a on a.id = k.account_id left join security s on s.id = k.security_id`;
const BREAK_SELECT = `
  select k.*, r.kind, (r.signed_off_at is not null) as signed_off, ${FIRST_SEEN} as first_seen_on, (current_date - ${FIRST_SEEN})::int as age_days,
         a.code as account_code, a.name as account_name, s.code as security_code, s.name as security_name, s.isin,
         u.name as resolved_by_name, au.name as assigned_to_name,
         (select count(*)::int from recon_break_comment c where c.lineage_id = coalesce(k.lineage_id, k.id)) as comment_count
  ${BREAK_FROM} left join app_user u on u.id = k.resolved_by left join app_user au on au.id = k.assigned_to`;
/**
 * A break that still stands for the state of its account: holdings and cash are states, so a later finished run
 * of the same kind covering the account replaces it; transactions cover a period, so every statement counts
 * (only a later run of the same statement replaces an earlier one).
 */
const CURRENT = `not exists (
  select 1 from recon_run n where n.kind = r.kind and n.status = 'done' and n.id > r.id
    and case when r.kind = 'transactions' then n.source_batch_id = r.source_batch_id else k.account_id = any(n.account_ids) end)`;

/**
 * Breaks with account and security names, age and assignee.
 * Filters: run_id, status, break_type, account_id, kind, q, assigned_to, mine (the caller's), unassigned,
 * reason_code, min_age (days since first seen), current (leave out breaks replaced by a later run), sort=age.
 * With `user`, a user whose access is limited to some clients gets the breaks of their own accounts only.
 */
export async function listBreaks(db, filters = {}, user = null) {
  const where = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  const on = (v) => ['1', 'true'].includes(String(v));
  const vis = await visibility(db, user);
  // A break without an account belongs to no client in particular: only users who see every client get it.
  if (vis.restricted) where.push(`k.account_id = any(${add(accountFilter(vis))}::bigint[])`);
  if (text(String(filters.run_id ?? ''))) where.push(`k.recon_run_id = ${add(Number(filters.run_id) || 0)}`);
  if (text(filters.status)) where.push(`k.status = ${add(text(filters.status))}`);
  if (text(filters.break_type)) where.push(`k.break_type = ${add(text(filters.break_type))}`);
  if (text(String(filters.account_id ?? ''))) where.push(`k.account_id = ${add(Number(filters.account_id) || 0)}`);
  if (text(filters.kind)) where.push(`r.kind = ${add(text(filters.kind))}`);
  if (on(filters.mine) && user) where.push(`k.assigned_to = ${add(user.id)}`);
  else if (on(filters.unassigned)) where.push('k.assigned_to is null');
  else if (text(String(filters.assigned_to ?? ''))) where.push(`k.assigned_to = ${add(Number(filters.assigned_to) || 0)}`);
  if (text(filters.reason_code)) where.push(`k.reason_code = ${add(text(filters.reason_code))}`);
  if (text(String(filters.min_age ?? ''))) where.push(`(current_date - ${FIRST_SEEN}) >= ${add(Math.min(100000, Math.max(0, Number.parseInt(filters.min_age, 10) || 0)))}`);
  if (on(filters.current)) where.push(CURRENT);
  if (text(filters.q)) {
    const p = add(likeText(filters.q));
    where.push(`(a.code ilike ${p} or a.name ilike ${p} or s.code ilike ${p} or s.name ilike ${p} or s.isin ilike ${p} or k.key ilike ${p})`);
  }
  const w = where.length ? `where ${where.join(' and ')}` : '';
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(1000, Math.max(1, Number(filters.pageSize) || 100));
  const order = filters.sort === 'age' ? `${FIRST_SEEN}, k.id` : 'a.code nulls last, s.code nulls last, k.id';
  const total = (await one(db, `select count(*)::int as n ${BREAK_FROM} ${w}`, params)).n;
  const rows = await many(db, `${BREAK_SELECT} ${w} order by ${order} limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  return { rows, total, page, pageSize };
}

/**
 * Lock breaks for a change and check the caller may touch every one of them. A break of a client outside the
 * user's coverage answers like one that does not exist, and nothing is changed.
 */
async function lockBreaks(db, list, user) {
  const before = await many(
    db,
    `select k.id, k.status, k.note, k.account_id, k.reason_code, k.assigned_to, k.lineage_id, r.signed_off_at
     from recon_break k join recon_run r on r.id = k.recon_run_id where k.id = any($1::bigint[]) for update of k`,
    [list],
  );
  const vis = await visibility(db, user);
  const hidden = vis.restricted && before.some((k) => k.account_id === null || !vis.accountSet.has(Number(k.account_id)));
  if (before.length !== list.length || hidden) throw notFound('Reconciliation break');
  return before;
}

/**
 * Mark breaks open, explained or resolved. A note is required unless they are being reopened; `reason_code`
 * (one of REASON_CODES) says why and is cleared on reopening. Breaks of a signed-off run cannot be changed.
 * Returns the updated rows.
 */
export async function setBreakStatus(db, ids, { status, note, reason_code: reasonCode } = {}, user) {
  const list = idList(ids, MAX_BULK_BREAKS, 'breaks');
  if (typeof status !== 'string' || !BREAK_STATUSES.includes(status)) throw badRequest('Choose a status', [{ path: 'status', message: `Must be one of: ${BREAK_STATUSES.join(', ')}` }]);
  if (note !== null && note !== undefined && typeof note !== 'string') throw badRequest('The note must be text', [{ path: 'note', message: 'Must be text' }]);
  const text = note === null || note === undefined ? '' : note.trim();
  if (text.length > MAX_NOTE_LENGTH) throw badRequest('The note is too long', [{ path: 'note', message: `At most ${MAX_NOTE_LENGTH} characters` }]);
  if (status !== 'open' && !text) throw badRequest(`Write a note saying how the break${list.length === 1 ? ' was' : 's were'} ${status}`, [{ path: 'note', message: 'Required' }]);
  const reason = reasonCode === null || reasonCode === undefined || reasonCode === '' ? null : reasonCode;
  if (reason !== null && (typeof reason !== 'string' || !REASONS.has(reason))) throw badRequest('Choose a reason from the list', [{ path: 'reason_code', message: 'Unknown reason' }]);
  const before = await lockBreaks(db, list, user);
  if (before.some((k) => k.signed_off_at)) throw rule('This reconciliation has been signed off. Reopen the run before changing its breaks');
  const closing = status !== 'open';
  const rows = await many(
    db,
    `update recon_break set status = $2, note = coalesce(nullif($3, ''), note), resolved_by = $4, resolved_at = case when $5 then now() else null end,
            reason_code = case when $5 then coalesce($7, reason_code) else null end, updated_at = now(), updated_by = $6
     where id = any($1::bigint[]) returning *`,
    [list, status, text, closing ? user?.id ?? null : null, closing, user?.id ?? null, reason],
  );
  for (const b of before) {
    await audit(db, user, 'recon_break', b.id, status === 'open' ? 'reopen' : status === 'explained' ? 'explain' : 'resolve',
      { status: b.status, note: b.note, reason_code: b.reason_code }, { status, note: text || b.note, reason_code: closing ? reason ?? b.reason_code : null });
  }
  return rows;
}

/** Give breaks to a person to look into (`assignedTo` null takes them back). Returns the updated rows. */
export async function assignBreaks(db, ids, assignedTo, user) {
  const list = idList(ids, MAX_BULK_BREAKS, 'breaks');
  let assignee = null;
  if (assignedTo !== null && assignedTo !== undefined && assignedTo !== '') {
    assignee = Number(assignedTo);
    if (!Number.isSafeInteger(assignee) || assignee <= 0 || typeof assignedTo === 'object' || !(await one(db, 'select id from app_user where id = $1 and active', [assignee]))) {
      throw badRequest('Choose a person who can be given breaks', [{ path: 'assigned_to', message: 'Not an active user' }]);
    }
  }
  const before = await lockBreaks(db, list, user);
  const rows = await many(db, 'update recon_break set assigned_to = $2, updated_at = now(), updated_by = $3 where id = any($1::bigint[]) returning *', [list, assignee, user?.id ?? null]);
  for (const b of before) {
    if (Number(b.assigned_to ?? 0) !== Number(assignee ?? 0)) await audit(db, user, 'recon_break', b.id, 'assign', { assigned_to: b.assigned_to }, { assigned_to: assignee });
  }
  return rows;
}

/** One break the user may see (404 otherwise), as listBreaks returns it. */
export async function getBreak(db, id, user) {
  const row = await one(db, `${BREAK_SELECT} where k.id = $1`, [Number(id) || 0]);
  const vis = await visibility(db, user);
  if (!row || (vis.restricted && (row.account_id === null || !vis.accountSet.has(Number(row.account_id))))) throw notFound('Reconciliation break');
  return row;
}

/** The comment thread of a break, oldest first. It belongs to the break's chain, so it follows the break from run to run. */
export async function listComments(db, breakId, user) {
  const k = await getBreak(db, breakId, user);
  return many(
    db,
    `select c.id, c.body, c.created_at, c.created_by, u.name as created_by_name
     from recon_break_comment c left join app_user u on u.id = c.created_by where c.lineage_id = $1 order by c.id limit 500`,
    [k.lineage_id ?? k.id],
  );
}

/** Add a comment to a break's thread. Returns the comment. */
export async function addComment(db, breakId, body, user) {
  if (typeof body !== 'string' || !body.trim()) throw badRequest('Write the comment first', [{ path: 'body', message: 'Required' }]);
  const textBody = body.trim();
  if (textBody.length > MAX_NOTE_LENGTH) throw badRequest('The comment is too long', [{ path: 'body', message: `At most ${MAX_NOTE_LENGTH} characters` }]);
  const [k] = await lockBreaks(db, [Number(breakId) || 0], user);
  const row = await one(
    db,
    'insert into recon_break_comment (lineage_id, body, created_by, updated_by) values ($1, $2, $3, $3) returning id, body, created_at, created_by',
    [k.lineage_id ?? k.id, textBody, user?.id ?? null],
  );
  await audit(db, user, 'recon_break', k.id, 'comment', null, { comment_id: row.id });
  return { ...row, created_by_name: user?.name ?? null };
}

/**
 * Sign a finished run off: every break is explained or resolved and somebody else has looked. Refused while a
 * break is open, and to the person who started the run or ran it last (maker-checker; the firm's
 * `allow_self_approval` parameter applies as everywhere else).
 */
export async function signOffRun(db, id, { note } = {}, user) {
  if (note !== null && note !== undefined && typeof note !== 'string') throw badRequest('The note must be text', [{ path: 'note', message: 'Must be text' }]);
  const textNote = (note || '').trim();
  if (textNote.length > MAX_NOTE_LENGTH) throw badRequest('The note is too long', [{ path: 'note', message: `At most ${MAX_NOTE_LENGTH} characters` }]);
  const run = await one(db, 'select * from recon_run where id = $1 for update', [Number(id) || 0]);
  if (!run) throw notFound('Reconciliation run');
  if (run.status !== 'done') throw rule('Only a finished reconciliation can be signed off');
  if (run.signed_off_at) throw rule('This reconciliation has already been signed off');
  const open = (await one(db, "select count(*)::int as n from recon_break where recon_run_id = $1 and status = 'open'", [run.id])).n;
  if (open) throw rule(`${open} ${open === 1 ? 'break is' : 'breaks are'} still open. Explain or resolve ${open === 1 ? 'it' : 'them'} before signing off`);
  if (!(await mayDecideOn(db, user, [run.created_by, run.last_run_by]))) throw forbidden('A reconciliation is signed off by someone other than the person who ran it');
  const done = await one(
    db,
    'update recon_run set signed_off_by = $2, signed_off_at = now(), sign_off_note = $3, updated_at = now(), updated_by = $2 where id = $1 returning *',
    [run.id, user?.id ?? null, textNote || null],
  );
  await audit(db, user, 'recon_run', run.id, 'sign_off', null, { note: textNote || null, breaks: run.break_count });
  return done;
}

/** Take a sign-off back so the run can be rerun or its breaks changed. A reason is required. */
export async function reopenRun(db, id, { reason } = {}, user) {
  if (typeof reason !== 'string' || !reason.trim()) throw badRequest('Say why the sign-off is being taken back', [{ path: 'reason', message: 'Required' }]);
  if (reason.trim().length > MAX_NOTE_LENGTH) throw badRequest('The reason is too long', [{ path: 'reason', message: `At most ${MAX_NOTE_LENGTH} characters` }]);
  const run = await one(db, 'select * from recon_run where id = $1 for update', [Number(id) || 0]);
  if (!run) throw notFound('Reconciliation run');
  if (!run.signed_off_at) throw rule('This reconciliation is not signed off');
  const done = await one(
    db,
    'update recon_run set signed_off_by = null, signed_off_at = null, sign_off_note = null, updated_at = now(), updated_by = $2 where id = $1 returning *',
    [run.id, user?.id ?? null],
  );
  await audit(db, user, 'recon_run', run.id, 'reopen', { signed_off_by: run.signed_off_by, signed_off_at: run.signed_off_at, note: run.sign_off_note }, { reason: reason.trim() });
  return done;
}

/**
 * Open breaks by age: how long each has been open since it was first seen, counted to today.
 * Only breaks that still stand are counted (see CURRENT), and a user limited to some clients gets their own
 * accounts only. Returns { buckets: [{ key, label, from, to }], rows: [{ kind, total, oldest_days, unassigned, <bucket key>: n }], total }.
 */
export async function ageingSummary(db, user = null, { kind = null } = {}) {
  const vis = await visibility(db, user);
  const rows = await many(
    db,
    `select r.kind, (current_date - ${FIRST_SEEN})::int as age_days, count(*)::int as n, count(*) filter (where k.assigned_to is null)::int as unassigned
     ${BREAK_FROM}
     where k.status = 'open' and r.status = 'done' and ${CURRENT} and ($1::bigint[] is null or k.account_id = any($1::bigint[])) and ($2::text is null or r.kind = $2)
     group by r.kind, 2`,
    [accountFilter(vis), KINDS.includes(kind) ? kind : null],
  );
  const buckets = ageBuckets();
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.kind)) out.set(r.kind, { kind: r.kind, total: 0, oldest_days: 0, unassigned: 0, ...Object.fromEntries(buckets.map((b) => [b.key, 0])) });
    const line = out.get(r.kind);
    line[ageBucket(r.age_days)] += r.n;
    line.total += r.n;
    line.unassigned += r.unassigned;
    line.oldest_days = Math.max(line.oldest_days, r.age_days);
  }
  const list = KINDS.filter((k) => out.has(k)).map((k) => out.get(k));
  return { buckets, rows: list, total: list.reduce((n, r) => n + r.total, 0) };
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
    ['Account', 'Account name', 'Security', 'Security name', 'ISIN', 'Reference', 'Date', 'Break', 'Ours', 'Theirs', 'Difference', 'Status', 'Note',
      'First seen', 'Reason', 'Assigned to'],
    ...all.map((b) => [b.account_code, b.account_name, b.security_code, b.security_name, b.isin, b.key, b.detail?.date ?? '', breakLabel(b.break_type),
      b.ours, b.theirs, b.difference, b.status, b.note, b.first_seen_on, reasonLabel(b.reason_code), b.assigned_to_name]),
  ]));
}

/** Every line of a holdings run, matched or not, recomputed from the statement and today's books. */
export async function holdingsStatement(db, runId) {
  const run = await one(db, 'select * from recon_run where id = $1', [Number(runId) || 0]);
  if (!run) throw notFound('Reconciliation run');
  if (run.kind !== 'holdings') throw rule('This is not a holdings reconciliation');
  const rows = await statementRows(db, run.source_batch_id);
  const { lines } = await compareHoldings(db, rows, { asOf: run.params?.as_of ?? null, ...(run.params?.rules ? { rules: run.params.rules } : { tolerance: run.tolerance }) });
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
