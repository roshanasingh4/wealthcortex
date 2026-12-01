// Filing packs (build, review, file, export, compare) and the complaints register.

import { insert, many, one, update, withTx } from '../../db.js';
import { badRequest, conflict, forbidden, notFound, rule } from '../../http.js';
import { assertAccountVisible, assertUnrestricted } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { daysBetween, isDate } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { mayDecideOn } from '../../lib/params.js';
import { safeCell } from '../../lib/safeCell.js';
import { exportContext, exportReport, FORMATS } from '../reports/export/index.js';
import { PACK_SECTIONS, WORKING_NOTE, ageBucket } from './builders.js';

export const FILING_KINDS = { portfolio_manager: 'Portfolio manager periodic report', alternative_fund: 'Alternative fund periodic report' };
const NUMERIC = ['money', 'percent', 'quantity', 'price', 'integer'];
const PREPARE_ROLES = ['compliance', 'operations'];
const REVIEW_ROLES = ['compliance'];
const hasAny = (user, roles) => !!user?.roles?.some((r) => r === 'admin' || roles.includes(r));
const field = (path, message) => [{ path, message }];
const inTx = (db, fn) => (typeof db.release === 'function' ? fn(db) : withTx(fn));
const NOTES_MAX = 5000;
/** Notes typed by the user: text only, trimmed, at most NOTES_MAX characters; anything else is a 400. */
function cleanNotes(notes) {
  if (notes === null || notes === undefined || notes === '') return null;
  if (typeof notes !== 'string') throw badRequest('notes must be text', field('notes', 'Must be text'));
  if (notes.length > NOTES_MAX) throw badRequest(`notes can be at most ${NOTES_MAX} characters`, field('notes', 'Too long'));
  return notes.trim() || null;
}
const FIRM_WIDE_FILING = 'A filing covers every client, and your access is limited to some of them';

/** Accounts a filing of this kind covers: client portfolios for a portfolio manager, fund accounts for a fund. */
export async function filingAccounts(db, user, kind) {
  const ids = await resolveAccounts(db, user, 'firm', null);
  if (!ids.length) return [];
  const rows = await many(db, 'select id, service_type from account where id = any($1)', [ids]);
  return rows.filter((a) => (kind === 'alternative_fund' ? a.service_type === 'fund_account' : !['fund_account', 'fund_investor'].includes(a.service_type))).map((a) => a.id);
}

/** Run every builder of the kind and return the snapshot stored with the filing. */
export async function buildPack(db, { kind, period_from: from, period_to: to, strategy_id: rawStrategyId = null }, user) {
  // A filing is about the whole firm: it is never built from the part of the book one user happens to cover.
  await assertUnrestricted(db, user, FIRM_WIDE_FILING);
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(PACK_SECTIONS, kind)) throw badRequest(`kind must be one of: ${Object.keys(PACK_SECTIONS).join(', ')}`, field('kind', 'Unknown kind'));
  if (!isDate(from)) throw badRequest('period_from must be a date (YYYY-MM-DD)', field('period_from', 'Not a date'));
  if (!isDate(to)) throw badRequest('period_to must be a date (YYYY-MM-DD)', field('period_to', 'Not a date'));
  if (from > to) throw badRequest('The period must not end before it starts', field('period_to', 'Before the start'));
  if (daysBetween(from, to) > 3660) throw badRequest('Choose a period of at most ten years', field('period_from', 'Too long'));
  const given = rawStrategyId !== null && rawStrategyId !== undefined && rawStrategyId !== '';
  const strategyId = given ? Number(rawStrategyId) : null;
  if (given && !(Number.isSafeInteger(strategyId) && strategyId > 0)) throw badRequest('The strategy does not exist', field('strategy_id', 'Not found'));
  const strategy = strategyId ? await one(db, 'select id, code, name from strategy where id = $1', [strategyId]) : null;
  if (strategyId && !strategy) throw badRequest('The strategy does not exist', field('strategy_id', 'Not found'));
  const accountIds = await filingAccounts(db, user, kind);
  const sections = [];
  for (const build of PACK_SECTIONS[kind]) sections.push(await build(db, { accountIds, from, to, strategy_id: strategy?.id ?? null }));
  return {
    kind, title: FILING_KINDS[kind], period_from: from, period_to: to, strategy: strategy ? { id: strategy.id, name: strategy.name } : null,
    accounts: accountIds.length, generated_at: new Date().toISOString(), sections, notes: [WORKING_NOTE],
  };
}

const FILING_SELECT = `
  select f.id, f.kind, f.period_from, f.period_to, f.strategy_id, s.name as strategy_name, f.status, f.prepared_by, p.name as prepared_by_name, f.reviewed_by, r.name as reviewed_by_name,
    f.reviewed_at, f.filed_on, f.filed_by, fb.name as filed_by_name, f.notes, f.created_at, f.updated_at`;
const FILING_FROM = `
  from regulatory_filing f left join strategy s on s.id = f.strategy_id left join app_user p on p.id = f.prepared_by
    left join app_user r on r.id = f.reviewed_by left join app_user fb on fb.id = f.filed_by`;

const textOf = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);

export const listFilings = (db, { status = null, kind = null } = {}) => many(db, `${FILING_SELECT} ${FILING_FROM}
  where ($1::text is null or f.status = $1) and ($2::text is null or f.kind = $2) order by f.period_to desc, f.id desc`, [textOf(status), textOf(kind)]);

export async function getFiling(db, id) {
  const row = await one(db, `${FILING_SELECT}, f.snapshot ${FILING_FROM} where f.id = $1`, [Number(id) || 0]);
  if (!row) throw notFound('Filing');
  return { ...row, kind_label: FILING_KINDS[row.kind] ?? row.kind };
}

/** Build the pack for a period and store it as a draft filing. */
export async function createFiling(db, input, user) {
  const notes = cleanNotes(input?.notes);
  return inTx(db, async (tx) => {
    const snapshot = await buildPack(tx, input ?? {}, user);
    const row = await insert(tx, 'regulatory_filing', {
      kind: snapshot.kind, period_from: snapshot.period_from, period_to: snapshot.period_to, strategy_id: snapshot.strategy?.id ?? null, status: 'draft', prepared_by: user?.id ?? null,
      snapshot: JSON.stringify(snapshot), notes, created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'regulatory_filing', row.id, 'prepare', null, { kind: row.kind, period_from: row.period_from, period_to: row.period_to, strategy_id: row.strategy_id });
    return getFiling(tx, row.id);
  });
}

async function locked(tx, id) {
  const row = await one(tx, 'select id, kind, period_from, period_to, strategy_id, status, prepared_by, reviewed_by, notes, created_by, updated_by from regulatory_filing where id = $1 for update', [Number(id) || 0]);
  if (!row) throw notFound('Filing');
  return row;
}

/**
 * Everyone whose work is in the draft as it stands: whoever prepared or rebuilt it or changed its notes since it
 * was last reviewed (from the audit log), the user recorded as preparer and the last user to touch the row.
 */
async function filingMakers(tx, f) {
  const { rows } = await tx.query(`
    select distinct user_id from audit_log
    where entity = 'regulatory_filing' and entity_id = $1 and action in ('prepare', 'rebuild', 'notes') and user_id is not null
      and id > coalesce((select max(id) from audit_log where entity = 'regulatory_filing' and entity_id = $1 and action = 'review'), 0)`, [f.id]);
  const everReviewed = await one(tx, "select 1 as yes from audit_log where entity = 'regulatory_filing' and entity_id = $1 and action = 'review' limit 1", [f.id]);
  return [f.prepared_by, f.updated_by, ...(everReviewed ? [] : [f.created_by]), ...rows.map((r) => r.user_id)];
}
const immutable = () => conflict('This filing has been filed. Its figures are a record of what was filed and can no longer change.');

/** Run the builders again on a draft or reviewed filing. It goes back to draft: a review covers the figures reviewed. */
export async function rebuildFiling(db, id, user) {
  return inTx(db, async (tx) => {
    const f = await locked(tx, id);
    if (f.status === 'filed') throw immutable();
    const snapshot = await buildPack(tx, f, user);
    await update(tx, 'regulatory_filing', f.id, { snapshot: JSON.stringify(snapshot), status: 'draft', prepared_by: user?.id ?? f.prepared_by, reviewed_by: null, reviewed_at: null, updated_by: user?.id ?? null });
    await audit(tx, user, 'regulatory_filing', f.id, 'rebuild', { status: f.status }, { status: 'draft' });
    return getFiling(tx, f.id);
  });
}

/**
 * Mark a draft as reviewed. Needs the compliance role and a user who had no hand in the draft: not the one who
 * prepared or rebuilt it, and not one who changed its notes (see filingMakers).
 */
export async function reviewFiling(db, id, user) {
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE_FILING);
    const f = await locked(tx, id);
    if (f.status === 'filed') throw immutable();
    if (f.status !== 'draft') throw rule('This filing is already reviewed');
    if (!hasAny(user, REVIEW_ROLES)) throw forbidden('Only compliance can review a filing');
    if (!(await mayDecideOn(tx, user, await filingMakers(tx, f)))) throw forbidden('You prepared this filing, so someone else has to review it');
    await update(tx, 'regulatory_filing', f.id, { status: 'reviewed', reviewed_by: user.id, reviewed_at: new Date(), updated_by: user.id });
    await audit(tx, user, 'regulatory_filing', f.id, 'review', { status: f.status }, { status: 'reviewed' });
    return getFiling(tx, f.id);
  });
}

/** Record that a reviewed filing was filed. From here on nothing about it can change. */
export async function fileFiling(db, id, { filed_on: filedOn } = {}, user) {
  if (!isDate(filedOn)) throw badRequest('Give the date it was filed (YYYY-MM-DD)', field('filed_on', 'Not a date'));
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE_FILING);
    const f = await locked(tx, id);
    if (f.status === 'filed') throw immutable();
    if (f.status !== 'reviewed') throw rule('A filing has to be reviewed before it is marked as filed');
    if (!hasAny(user, REVIEW_ROLES)) throw forbidden('Only compliance can mark a filing as filed');
    if (filedOn < f.period_to) throw badRequest('The filing date cannot be before the end of the period', field('filed_on', 'Before the period end'));
    await update(tx, 'regulatory_filing', f.id, { status: 'filed', filed_on: filedOn, filed_by: user.id, updated_by: user.id });
    await audit(tx, user, 'regulatory_filing', f.id, 'file', { status: f.status }, { status: 'filed', filed_on: filedOn });
    return getFiling(tx, f.id);
  });
}

/** Change the notes of a filing. A reviewed filing goes back to draft: a review covers what was reviewed, notes included. */
export async function updateFilingNotes(db, id, rawNotes, user) {
  const notes = cleanNotes(rawNotes);
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE_FILING);
    const f = await locked(tx, id);
    if (f.status === 'filed') throw immutable();
    const back = f.status === 'reviewed' ? { status: 'draft', reviewed_by: null, reviewed_at: null } : {};
    await update(tx, 'regulatory_filing', f.id, { notes, ...back, updated_by: user?.id ?? null });
    await audit(tx, user, 'regulatory_filing', f.id, 'notes', { status: f.status, notes: f.notes }, { status: 'draft', notes });
    return getFiling(tx, f.id);
  });
}

export async function deleteFiling(db, id, user) {
  return inTx(db, async (tx) => {
    await assertUnrestricted(tx, user, FIRM_WIDE_FILING);
    const f = await locked(tx, id);
    if (f.status !== 'draft') throw f.status === 'filed' ? immutable() : rule('Only a draft filing can be deleted');
    await tx.query('delete from regulatory_filing where id = $1', [f.id]);
    await audit(tx, user, 'regulatory_filing', f.id, 'delete', { kind: f.kind, period_from: f.period_from, period_to: f.period_to }, null);
  });
}

const subtitleOf = (f) => `${f.period_from} to ${f.period_to}${f.snapshot.strategy ? `, ${f.snapshot.strategy.name}` : ''}`;
const statusLine = (f) => `Status: ${f.status}${f.filed_on ? `, filed on ${f.filed_on}` : ''}. Prepared by ${f.prepared_by_name ?? 'unknown'}${f.reviewed_by_name ? `, reviewed by ${f.reviewed_by_name}` : ''}.`;

/** One report result per section of the pack (what the PDF exporter merges into one document). */
export function filingResults(f) {
  return (f.snapshot.sections ?? []).map((s, i) => ({
    code: `regulatory-filing-${s.key}`, title: `${i + 1}. ${s.title}`, subtitle: subtitleOf(f), category: 'Compliance', coverage_label: f.kind_label, coverage: null, consolidate_by: null,
    generated_at: f.snapshot.generated_at, params: { from: f.period_from, to: f.period_to }, sections: (s.tables ?? []).map((t) => ({ ...t, totals: t.totals ?? null })),
    notes: [...(s.notes ?? []), ...(i === 0 ? [WORKING_NOTE, statusLine(f)] : [])], row_count: (s.tables ?? []).reduce((n, t) => n + t.rows.length, 0),
  }));
}

/** The whole pack as one result (for Excel: one sheet per table). */
export function filingResult(f) {
  const parts = filingResults(f);
  return {
    code: 'regulatory-filing', title: `${f.kind_label} ${f.id}`, subtitle: subtitleOf(f), category: 'Compliance', coverage_label: null, coverage: null, consolidate_by: null,
    generated_at: f.snapshot.generated_at, params: { from: f.period_from, to: f.period_to },
    sections: parts.flatMap((p, i) => p.sections.map((t, j) => ({ ...t, title: `${i + 1}.${j + 1} ${t.title}` }))),
    notes: [WORKING_NOTE, statusLine(f), ...parts.flatMap((p) => p.notes.filter((n) => n !== WORKING_NOTE && !n.startsWith('Status: ')).map((n) => `${p.title}: ${n}`))],
    row_count: parts.reduce((n, p) => n + p.row_count, 0),
  };
}

/** The same result with every text cell (and title, heading and note) made safe for a spreadsheet. Numeric cells are left alone. */
export function safeResult(result) {
  const safeText = (v) => (typeof v === 'string' ? safeCell(v) : v);
  const cells = (columns, row) => {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    for (const c of columns ?? []) if (!NUMERIC.includes(c.type) && typeof out[c.key] === 'string') out[c.key] = safeCell(out[c.key]);
    return out;
  };
  return {
    ...result, title: safeText(result.title), subtitle: safeText(result.subtitle), notes: (result.notes ?? []).map(safeText),
    sections: (result.sections ?? []).map((t) => ({
      ...t, title: safeText(t.title), columns: (t.columns ?? []).map((c) => ({ ...c, label: safeText(c.label) })),
      rows: (t.rows ?? []).map((r) => cells(t.columns, r)), totals: t.totals ? cells(t.columns, t.totals) : t.totals,
    })),
  };
}

/** Render a filing: { buffer, file_name, content_type }. PDF or Excel. */
export async function exportFiling(db, id, format) {
  if (!['pdf', 'xlsx'].includes(format)) throw badRequest('format must be pdf or xlsx', field('format', 'Unknown format'));
  const f = await getFiling(db, id);
  const ctx = await exportContext(db);
  // In a spreadsheet, text that starts with = + - @ would run as a formula: such cells get a leading apostrophe.
  const buffer = await exportReport(format === 'pdf' ? filingResults(f) : safeResult(filingResult(f)), format, ctx);
  return { buffer, content_type: FORMATS[format].contentType, file_name: `regulatory-filing-${f.id}_${f.kind.replaceAll('_', '-')}_${f.period_to}.${FORMATS[format].ext}` };
}

/**
 * Two filings side by side. Tables are matched by position within the same section, rows by the text in their
 * non-numeric columns; every numeric cell gives { a, b, diff } with diff = b - a.
 */
export function compareSnapshots(a, b) {
  const sections = [];
  const keys = [...new Set([...(a.sections ?? []), ...(b.sections ?? [])].map((s) => s.key))];
  for (const key of keys) {
    const sa = (a.sections ?? []).find((s) => s.key === key);
    const sb = (b.sections ?? []).find((s) => s.key === key);
    const tables = [];
    const count = Math.max(sa?.tables.length ?? 0, sb?.tables.length ?? 0);
    for (let i = 0; i < count; i += 1) {
      const ta = sa?.tables[i]; const tb = sb?.tables[i];
      const columns = (tb ?? ta).columns;
      const textCols = columns.filter((c) => !NUMERIC.includes(c.type));
      const numCols = columns.filter((c) => NUMERIC.includes(c.type));
      const labelOf = (row) => textCols.map((c) => row[c.key]).filter((v) => v !== null && v !== undefined && v !== '').join(' / ');
      const index = (t) => {
        const map = new Map(); const seen = new Map();
        for (const row of t?.rows ?? []) {
          const base = labelOf(row);
          const n = (seen.get(base) ?? 0) + 1;
          seen.set(base, n);
          map.set(n === 1 ? base : `${base} (${n})`, row);
        }
        if (t?.totals) map.set('Total', t.totals);
        return map;
      };
      const ia = index(ta); const ib = index(tb);
      const rows = [];
      for (const label of new Set([...ia.keys(), ...ib.keys()])) {
        const ra = ia.get(label); const rb = ib.get(label);
        const values = {};
        let changed = !ra || !rb;
        for (const c of numCols) {
          const va = ra?.[c.key] ?? null; const vb = rb?.[c.key] ?? null;
          const isNum = (v) => v !== null && v !== '' && !Number.isNaN(Number(v));
          const diff = isNum(va) && isNum(vb) ? D(vb).minus(D(va)) : null;
          if (diff ? !diff.isZero() : String(va ?? '') !== String(vb ?? '')) changed = true;
          values[c.key] = { a: va, b: vb, diff: diff === null ? null : diff.toFixed(c.type === 'integer' ? 0 : Math.max(D(va).decimalPlaces(), D(vb).decimalPlaces(), 2)) };
        }
        rows.push({ label, status: ra && rb ? 'both' : ra ? 'only_a' : 'only_b', changed, is_total: label === 'Total', values });
      }
      tables.push({ title: (tb ?? ta).title, title_a: ta?.title ?? null, title_b: tb?.title ?? null, columns: numCols, rows, changed: rows.filter((r) => r.changed).length });
    }
    sections.push({ key, title: (sb ?? sa).title, in_a: !!sa, in_b: !!sb, tables, changed: tables.reduce((n, t) => n + t.changed, 0) });
  }
  return sections;
}

export async function compareFilings(db, idA, idB) {
  const a = await getFiling(db, idA);
  const b = await getFiling(db, idB);
  const brief = ({ snapshot: _s, ...f }) => f;
  const sections = compareSnapshots(a.snapshot, b.snapshot);
  return { a: brief(a), b: brief(b), sections, changed: sections.reduce((n, s) => n + s.changed, 0) };
}

// ---- complaints ----

const today = () => new Date().toISOString().slice(0, 10);

/** The complaints register with days open (to the day resolved, else to `asOf`) and an age band. */
export async function listComplaints(db, { status = null, as_of: asOf = null, q = null, accountIds = null } = {}) {
  const date = isDate(asOf) ? asOf : today();
  const term = textOf(q);
  // `accountIds` (null = no limit) keeps the complaints of those accounts, and the ones recorded against no account.
  const rows = await many(db, `
    select c.*, a.code as account_code, a.name as account_name from complaint c left join account a on a.id = c.account_id
    where ($1::text is null or c.status = $1) and ($2::text is null or c.complainant_name ilike $2 or c.description ilike $2)
      and ($3::bigint[] is null or c.account_id is null or c.account_id = any($3::bigint[]))
    order by (c.status = 'open') desc, c.received_date desc, c.id desc`, [textOf(status), term ? `%${term.replace(/[\\%_]/g, '\\$&')}%` : null, accountIds]);
  const out = rows.map((c) => {
    const days = Math.max(0, daysBetween(c.received_date, c.resolved_date ?? date));
    return { ...c, days_open: days, age: c.status === 'open' ? ageBucket(days) : null };
  });
  const open = out.filter((c) => c.status === 'open');
  const ageing = ['0-7 days', '8-21 days', '22-30 days', 'Over 30 days'].map((age) => ({ age, count: open.filter((c) => c.age === age).length }));
  return { as_of: date, rows: out, open: open.length, resolved: out.length - open.length, ageing };
}

export async function resolveComplaint(db, id, { resolved_date: resolvedDate, resolution } = {}, user) {
  if (!isDate(resolvedDate)) throw badRequest('Give the date it was resolved (YYYY-MM-DD)', field('resolved_date', 'Not a date'));
  if (typeof resolution !== 'string' || !resolution.trim()) throw badRequest('Say how the complaint was resolved', field('resolution', 'Required'));
  if (resolution.length > NOTES_MAX) throw badRequest(`The resolution can be at most ${NOTES_MAX} characters`, field('resolution', 'Too long'));
  return inTx(db, async (tx) => {
    const c = await one(tx, 'select * from complaint where id = $1 for update', [Number(id) || 0]);
    if (!c) throw notFound('Complaint');
    await assertAccountVisible(tx, user, c.account_id, 'Complaint');
    if (c.status === 'resolved') throw rule('This complaint is already resolved');
    if (resolvedDate < c.received_date) throw badRequest('The resolution date cannot be before the complaint was received', field('resolved_date', 'Before the date received'));
    const row = await update(tx, 'complaint', c.id, { status: 'resolved', resolved_date: resolvedDate, resolution: String(resolution).trim(), updated_by: user?.id ?? null });
    await audit(tx, user, 'complaint', c.id, 'resolve', c, row);
    return row;
  });
}

/** CRUD hook for complaints: status and resolution date must agree. */
export async function checkComplaint(db, data, { existing }) {
  const row = { ...(existing || {}), ...data };
  if (row.status === 'resolved') {
    if (!row.resolved_date) throw badRequest('A resolved complaint needs its resolution date', field('resolved_date', 'Required'));
    if (row.resolved_date < row.received_date) throw badRequest('The resolution date cannot be before the complaint was received', field('resolved_date', 'Before the date received'));
  } else if (row.resolved_date) {
    data.resolved_date = null;
  }
}

/** CRUD hook for related parties: a security or an issuer, and a sensible date range. */
export async function checkRelatedParty(db, data, { existing }) {
  const row = { ...(existing || {}), ...data };
  if (!row.security_id && !row.issuer_id) throw badRequest('Choose a security or an issuer', field('security_id', 'Choose a security or an issuer'));
  if (row.valid_to && row.valid_from && row.valid_to < row.valid_from) throw badRequest('Valid to cannot be before valid from', field('valid_to', 'Before valid from'));
}

export const mayPrepare = (user) => hasAny(user, PREPARE_ROLES);
