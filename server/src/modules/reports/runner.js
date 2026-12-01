// Runs a registered report: validates parameters, resolves coverage, enforces roles and normalises the result
// to { code, title, subtitle, coverage_label, generated_at, params, sections, notes }.

import { one } from '../../db.js';
import { badRequest, forbidden, notFound } from '../../http.js';
import { assertScopeVisible } from '../../lib/access.js';
import { consolidation, resolveAccounts, SCOPE_KINDS, scopeLabel, visibility } from '../../lib/coverage.js';
import { addYears, fmt, fyStart, isDate, monthStart, toDate, today } from '../../lib/dates.js';
import { allReports, getReport } from '../../lib/reports.js';

export const CONSOLIDATE_LEVELS = ['account', 'owner', 'family_group', 'strategy', 'firm'];
export const CATEGORY_ORDER = ['Appraisal', 'Accounting', 'Income and gains', 'Performance', 'Fixed income', 'Allocation', 'Management', 'Fees', 'Fund', 'Compliance', 'Operations'];
export const DATE_DEFAULTS = ['processing_date', 'month_start', 'fy_start', 'year_ago'];
const RELATIVE_DEFAULTS = ['month_start', 'fy_start', 'year_ago'];
/** Request keys the runner reads itself; everything else must be declared in the definition's params. */
export const STANDARD_KEYS = ['scope_kind', 'scope_id', 'consolidate_by', 'format'];

const blank = (v) => v === undefined || v === null || v === '';

/** The firm's processing date, else today. */
export async function processingDate(db) {
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}

/** Coerce one raw value (from JSON or a query string) to the parameter's type. Returns { value } or { error }. */
export function coerceParam(param, raw) {
  switch (param.type) {
    case 'date':
      // isDate accepts 2025-02-30 (it rolls over to March); a real date survives the round trip.
      return isDate(raw) && fmt(toDate(raw)) === raw ? { value: raw } : { error: 'Must be a date (YYYY-MM-DD)' };
    case 'integer': {
      const n = typeof raw === 'number' ? raw : /^-?\d+$/.test(String(raw).trim()) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) return { error: 'Must be a whole number' };
      if (param.min !== undefined && n < param.min) return { error: `Must be at least ${param.min}` };
      if (param.max !== undefined && n > param.max) return { error: `Must be at most ${param.max}` };
      return { value: n };
    }
    case 'decimal':
      return /^-?\d+(\.\d+)?$/.test(String(raw).trim()) ? { value: String(raw).trim() } : { error: 'Must be a number' };
    case 'boolean':
      if (raw === true || raw === 'true' || raw === '1' || raw === 1) return { value: true };
      if (raw === false || raw === 'false' || raw === '0' || raw === 0) return { value: false };
      return { error: 'Must be true or false' };
    case 'select': {
      const hit = (param.options || []).find((o) => String(o.value) === String(raw));
      return hit ? { value: hit.value } : { error: `Must be one of: ${(param.options || []).map((o) => o.value).join(', ')}` };
    }
    case 'ref': {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? { value: n } : { error: 'Must be a record id' };
    }
    default:
      if (raw !== null && typeof raw === 'object') return { error: 'Must be text' };
      return String(raw).length > 500 ? { error: 'At most 500 characters' } : { value: String(raw) };
  }
}

/**
 * Validate raw parameters against a definition and fill in defaults.
 * Date defaults: 'processing_date' (firm.processing_date, else today); 'month_start', 'fy_start' (1 April) and
 * 'year_ago' are worked out from the report's as-of date: its `as_of` parameter, else `to`, else the processing date.
 * @returns the resolved params object. Throws 400 with one detail per bad field.
 */
export async function resolveParams(db, def, raw = {}) {
  const params = {};
  const details = [];
  const pending = [];
  let processing = null;
  const getProcessing = async () => (processing ??= await processingDate(db));

  for (const p of def.params || []) {
    // Own properties only: a parameter called "constructor" must not pick up what every object inherits.
    const given = Object.prototype.hasOwnProperty.call(raw, p.name) ? raw[p.name] : undefined;
    if (!blank(given)) {
      const { value, error } = coerceParam(p, given);
      if (error) details.push({ path: p.name, message: error });
      else params[p.name] = value;
    } else if (p.type === 'date' && RELATIVE_DEFAULTS.includes(p.default)) {
      pending.push(p);
    } else if (p.type === 'date' && p.default === 'processing_date') {
      params[p.name] = await getProcessing();
    } else if (!blank(p.default)) {
      const { value, error } = coerceParam(p, p.default);
      if (error) throw new Error(`Report ${def.code}: default of ${p.name} is not valid (${error})`);
      params[p.name] = value;
    } else if (p.required) {
      details.push({ path: p.name, message: 'Required' });
    } else {
      params[p.name] = p.type === 'boolean' ? false : null;
    }
  }
  if (pending.length) {
    const anchor = params.as_of ?? params.to ?? await getProcessing();
    for (const p of pending) {
      params[p.name] = p.default === 'month_start' ? monthStart(anchor) : p.default === 'fy_start' ? fyStart(anchor) : addYears(anchor, -1);
    }
  }
  if (params.from && params.to && isDate(params.from) && isDate(params.to) && params.from > params.to) {
    details.push({ path: 'from', message: 'Must not be after the to date' });
  }
  if (details.length) throw badRequest('Some report parameters are not valid', details);
  return params;
}

/** Placeholders for the form: what each date default resolves to right now. */
export async function resolvedDefaults(db) {
  const processing = await processingDate(db);
  return { processing_date: processing, month_start: monthStart(processing), fy_start: fyStart(processing), year_ago: addYears(processing, -1) };
}

export const canRun = (def, user) => !def.roles?.length || !!user?.roles?.some((r) => r === 'admin' || def.roles.includes(r));

/**
 * A report with `coverage: false` is not cut down to a set of accounts: whatever it shows, it shows for every
 * client. Users whose access is limited to some clients may only run one that declares `referenceData: true`
 * (models, restricted lists, price checks: nothing that belongs to a client) or `selfScoped: true` (its run()
 * limits what it returns to what the user may see by itself).
 */
export const isFirmWide = (def) => def.coverage === false && def.referenceData !== true && def.selfScoped !== true;
const FIRM_WIDE = 'This report covers every client, and your access is limited to some of them';

/** The selections whose own name belongs to a client; the others (a strategy, a list, a staff member) do not. */
const CLIENT_SCOPES = ['account', 'owner', 'family_group'];

/**
 * Check a coverage selection and resolve it for this user: { scopeKind, scopeId, accountIds, label }.
 * A user limited to some clients gets a 404 for an account, owner or family group outside their coverage (so
 * that its name is never printed as the coverage of an empty report); wider selections are cut down to what
 * they may see.
 */
export async function resolveCoverage(db, user, rawKind, rawId) {
  const scopeKind = blank(rawKind) ? 'firm' : rawKind;
  if (typeof scopeKind !== 'string' || !SCOPE_KINDS.includes(scopeKind)) throw badRequest('Unknown coverage type', [{ path: 'scope_kind', message: 'Unknown coverage type' }]);
  const scopeId = scopeKind === 'firm' || blank(rawId) ? null : Number(rawId);
  if (scopeId !== null && !(Number.isSafeInteger(scopeId) && scopeId > 0)) throw badRequest('scope_id is not valid', [{ path: 'scope_id', message: 'Must be a record id' }]);
  if (scopeId !== null && CLIENT_SCOPES.includes(scopeKind)) await assertScopeVisible(db, user, scopeKind, scopeId, 'Coverage');
  const accountIds = await resolveAccounts(db, user, scopeKind, scopeId);
  return { scopeKind, scopeId, accountIds, label: await scopeLabel(db, scopeKind, scopeId) };
}

function publicDef(def) {
  return {
    code: def.code, name: def.name, category: def.category, description: def.description ?? '', coverage: def.coverage !== false,
    splittable: !!def.splittable, roles: def.roles ?? [],
    params: (def.params || []).map(({ name, label, type = 'text', options, required, default: dflt, resource, help, min, max }) => (
      { name, label: label ?? name, type, options, required: !!required, default: dflt ?? null, resource, help, min, max })),
  };
}

/** Every report the user may run, grouped by category in the standard order. `restricted`: leave out firm-wide reports. */
export function catalogue(user, { restricted = false } = {}) {
  const groups = new Map();
  for (const def of allReports()) {
    if (!canRun(def, user)) continue;
    if (restricted && isFirmWide(def)) continue;
    if (!groups.has(def.category)) groups.set(def.category, []);
    groups.get(def.category).push(publicDef(def));
  }
  const rank = (c) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length);
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0])).map(([category, reports]) => ({ category, reports }));
}

function normaliseSection(s, fallbackTitle = '') {
  return {
    title: s.title ?? fallbackTitle,
    ...(s.group ? { group: s.group } : {}),
    columns: (s.columns || []).map((c) => ({ ...c, label: c.label ?? c.key, type: c.type || 'text' })),
    rows: Array.isArray(s.rows) ? s.rows : [],
    totals: s.totals && Object.keys(s.totals).length ? s.totals : null,
  };
}

/** Sections of a raw run() result: its `sections`, or its top-level columns/rows as one section. */
export function sectionsOf(out) {
  if (Array.isArray(out?.sections)) return out.sections.map((s) => normaliseSection(s));
  // The report title is already printed above a single table, so the section itself is untitled.
  if (out?.columns) return [normaliseSection({ ...out, title: '' })];
  return [];
}

/** Accounts of a coverage grouped by a consolidation level: [{ key, label, accountIds }]. */
export async function consolidationGroups(db, accountIds, by) {
  if (!accountIds.length) return [];
  if (!CONSOLIDATE_LEVELS.includes(by)) throw badRequest('consolidate_by is not valid', [{ path: 'consolidate_by', message: 'Unknown level' }]);
  const c = consolidation(by);
  const { rows } = await db.query(
    `select a.id, ${c.key} as key, ${c.label} as label from account a ${c.join} where a.id = any($1) order by 3, 2, 1`, [accountIds]);
  const groups = new Map();
  for (const r of rows) {
    const key = String(r.key ?? 'none');
    if (!groups.has(key)) groups.set(key, { key, label: r.label, accountIds: [] });
    groups.get(key).accountIds.push(r.id);
  }
  return [...groups.values()];
}

/**
 * Run a report.
 * @param rawParams the definition's params plus scope_kind, scope_id and consolidate_by
 * @returns { code, title, subtitle, coverage_label, generated_at, params, sections: [{ title, group?, columns, rows, totals }],
 *            groups?: [{ key, label, sections }], notes, row_count, coverage, consolidate_by }
 */
export async function runReport(db, code, rawParams = {}, user = null) {
  const def = getReport(code);
  if (!def) throw notFound('Report');
  if (!canRun(def, user)) throw forbidden('Your role does not allow running this report');
  if (isFirmWide(def) && (await visibility(db, user)).restricted) throw forbidden(FIRM_WIDE);
  const raw = rawParams && typeof rawParams === 'object' ? rawParams : {};
  const params = await resolveParams(db, def, raw);

  let consolidateBy = null;
  if (!blank(raw.consolidate_by)) {
    // The level is spliced into SQL by consolidation(): only one of the known words gets that far.
    if (typeof raw.consolidate_by !== 'string' || !CONSOLIDATE_LEVELS.includes(raw.consolidate_by)) {
      throw badRequest('consolidate_by is not valid', [{ path: 'consolidate_by', message: `Must be one of: ${CONSOLIDATE_LEVELS.join(', ')}` }]);
    }
    consolidateBy = raw.consolidate_by;
  }

  let accountIds = [];
  let coverage = null;
  if (def.coverage !== false) {
    const c = await resolveCoverage(db, user, raw.scope_kind, raw.scope_id);
    accountIds = c.accountIds;
    coverage = { scope_kind: c.scopeKind, scope_id: c.scopeId, label: c.label, consolidate_by: consolidateBy };
  }

  const call = (ids, extra = {}) => def.run(db, { accountIds: ids, params, user, coverage: coverage ? { ...coverage, ...extra } : null });
  let first;
  let sections;
  let groups;
  const notes = [];
  const split = def.splittable && coverage && consolidateBy && consolidateBy !== 'firm' ? await consolidationGroups(db, accountIds, consolidateBy) : [];
  if (split.length) {
    groups = [];
    for (const g of split) {
      const out = await call(g.accountIds, { group: { key: g.key, label: g.label } });
      first ??= out;
      const own = sectionsOf(out).map((s) => ({ ...s, group: g.label }));
      groups.push({ key: g.key, label: g.label, sections: own });
      for (const n of out?.notes || []) if (!notes.includes(n)) notes.push(n);
    }
    sections = groups.flatMap((g) => g.sections);
  } else {
    first = await call(accountIds);
    sections = sectionsOf(first);
    notes.push(...(first?.notes || []));
  }

  const result = {
    code: def.code,
    title: first?.title ?? def.name,
    subtitle: first?.subtitle ?? null,
    category: def.category,
    coverage_label: coverage?.label ?? null,
    coverage: coverage ? { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id } : null,
    consolidate_by: groups ? consolidateBy : null,
    generated_at: new Date().toISOString(),
    params,
    sections,
    ...(groups ? { groups } : {}),
    notes,
    // group headings and subtotals inside a table are not counted
    row_count: sections.reduce((n, s) => n + s.rows.filter((r) => !r?._style).length, 0),
  };
  // Which accounts the figures are about: kept with a stored file so that it can be shown later only to users who
  // cover all of them. Null for a firm-wide report. Not enumerable, so it is not part of the JSON answer.
  Object.defineProperty(result, 'accountIds', { value: def.coverage !== false ? accountIds : isFirmWide(def) ? null : [], enumerable: false });
  return result;
}
