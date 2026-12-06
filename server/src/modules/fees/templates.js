// Fee templates (with their slabs and performance terms) and their assignment to accounts.

import { z } from 'zod';
import { insert, many, one, update } from '../../db.js';
import { badRequest, forbidden, notFound, rule, validate } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { isDate } from '../../lib/dates.js';
import { assertAccountVisible } from '../../lib/access.js';
import { makersSinceApproval, mayDecideOn } from '../../lib/params.js';
import { formatInr, D } from '../../lib/money.js';
import { COMPONENTS } from './calc.js';

export const VALUATION_BASES = ['average_daily', 'period_end', 'period_start', 'average_month_end'];
export const FREQUENCIES = ['monthly', 'quarterly', 'half_yearly', 'annual'];

const TEMPLATE_FIELDS = ['name', 'description', 'valid_from', 'valuation_basis', 'rate_level', 'frequency', 'charge_at', 'slab_mode', 'min_annual', 'max_annual', 'fixed_annual', 'tax_rate_pct', 'day_basis', 'basis_excludes_cash', 'aggregate_family', 'active'];
const TERM_FIELDS = ['hurdle_rate_pct', 'hurdle_type', 'benchmark_id', 'high_water_mark', 'hwm_reset', 'charge_frequency', 'catch_up', 'before_expenses', 'first_charge_after_months', 'partial_withdrawal'];

// At most 14 digits before the point and 6 after: what the numeric columns hold, so an absurd value is a 400 and not a database error.
const NUMBER = /^\d{1,14}(\.\d{1,6})?$/;
const decimal = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).refine((v) => NUMBER.test(v), 'Must be a number that is not negative');
const optionalDecimal = z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim()))
  .refine((v) => v === null || NUMBER.test(v), 'Must be a number that is not negative');
const date = z.string().refine(isDate, 'Must be a date (YYYY-MM-DD)');
const optionalId = z.union([z.number(), z.string(), z.null()]).optional().transform((v) => (v === null || v === undefined || v === '' ? null : Number(v)))
  .refine((v) => v === null || (Number.isInteger(v) && v > 0), 'Must be a record id');

const slabSchema = z.object({
  component: z.enum(COMPONENTS),
  asset_class_id: optionalId,
  from_value: decimal.default('0'),
  to_value: optionalDecimal,
  rate_pct: decimal,
  distributor_share_pct: optionalDecimal,
});

const termsSchema = z.object({
  hurdle_rate_pct: decimal.default('0'),
  hurdle_type: z.enum(['fixed', 'benchmark', 'none']).default('none'),
  benchmark_id: optionalId,
  high_water_mark: z.boolean().default(true),
  hwm_reset: z.enum(['on_charge', 'never']).default('on_charge'),
  charge_frequency: z.enum(['annual', 'quarterly', 'on_anniversary']).default('annual'),
  catch_up: z.boolean().default(false),
  before_expenses: z.boolean().default(false),
  first_charge_after_months: z.coerce.number().int().min(0).max(600).default(0),
  partial_withdrawal: z.enum(['crystallize_proportionally', 'none']).default('crystallize_proportionally'),
});

const templateSchema = z.object({
  name: z.string().trim().min(1, 'Required').max(200),
  description: z.string().max(4000).nullable().optional(),
  valid_from: date.default('1900-01-01'),
  valuation_basis: z.enum(VALUATION_BASES).default('average_daily'),
  rate_level: z.enum(['portfolio', 'asset_class']).default('portfolio'),
  frequency: z.enum(FREQUENCIES).default('quarterly'),
  charge_at: z.enum(['end', 'begin']).default('end'),
  slab_mode: z.enum(['stepped', 'flat']).default('stepped'),
  min_annual: decimal.default('0'),
  max_annual: optionalDecimal,
  fixed_annual: decimal.default('0'),
  tax_rate_pct: decimal.default('18'),
  day_basis: z.union([z.string(), z.number()]).transform(String).refine((v) => ['365', 'actual'].includes(v), 'Must be 365 or actual').default('365'),
  basis_excludes_cash: z.boolean().default(false),
  aggregate_family: z.boolean().default(false),
  active: z.boolean().default(true),
  slabs: z.array(slabSchema).max(200).default([]),
  performance_terms: termsSchema.nullable().optional(),
});

/** Slabs of one component and asset class must run upwards without overlapping; only the last may be open ended. */
export function slabProblems(slabs) {
  const problems = [];
  const groups = new Map();
  slabs.forEach((s, index) => {
    const key = `${s.component}|${s.asset_class_id ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...s, index });
  });
  for (const group of groups.values()) {
    group.sort((a, b) => D(a.from_value).cmp(D(b.from_value)));
    group.forEach((s, i) => {
      if (s.to_value !== null && D(s.to_value).lte(D(s.from_value))) problems.push({ path: `slabs.${s.index}.to_value`, message: 'Must be more than the from value' });
      if (s.distributor_share_pct !== null && D(s.distributor_share_pct).gt(100)) problems.push({ path: `slabs.${s.index}.distributor_share_pct`, message: 'Must be between 0 and 100' });
      const prev = group[i - 1];
      if (!prev) return;
      if (prev.to_value === null) problems.push({ path: `slabs.${prev.index}.to_value`, message: 'Only the last slab can be open ended' });
      else if (D(s.from_value).lt(D(prev.to_value))) problems.push({ path: `slabs.${s.index}.from_value`, message: `Overlaps the slab that ends at ${formatInr(prev.to_value)}` });
    });
  }
  return problems;
}

function parseTemplate(body) {
  const data = validate(templateSchema, body ?? {});
  const problems = slabProblems(data.slabs);
  if (data.rate_level === 'portfolio' && data.slabs.some((s) => s.component === 'management' && s.asset_class_id)) {
    problems.push({ path: 'rate_level', message: 'Slabs for an asset class need the rate level "asset class"' });
  }
  if (data.performance_terms?.hurdle_type === 'benchmark' && !data.performance_terms.benchmark_id) problems.push({ path: 'performance_terms.benchmark_id', message: 'Choose the benchmark the hurdle follows' });
  if (data.slabs.some((s) => s.component === 'performance') && !data.performance_terms) problems.push({ path: 'performance_terms', message: 'Performance slabs need performance terms' });
  // Rates are percentages: more than 100 is a typing mistake (and would not fit the column).
  if (D(data.tax_rate_pct).gt(100)) problems.push({ path: 'tax_rate_pct', message: 'Must be between 0 and 100' });
  data.slabs.forEach((s, i) => { if (D(s.rate_pct).gt(100)) problems.push({ path: `slabs.${i}.rate_pct`, message: 'Must be between 0 and 100' }); });
  if (data.performance_terms && D(data.performance_terms.hurdle_rate_pct).gt(100)) problems.push({ path: 'performance_terms.hurdle_rate_pct', message: 'Must be between 0 and 100' });
  // A cap below the minimum could never be met: the top-up and the reduction would both apply.
  if (data.max_annual !== null && D(data.max_annual).gt(0) && D(data.max_annual).lt(D(data.min_annual))) problems.push({ path: 'max_annual', message: 'Must not be less than the minimum fee' });
  if (data.aggregate_family && data.rate_level !== 'portfolio') problems.push({ path: 'aggregate_family', message: 'Slabs on family assets need rates set for the whole portfolio' });
  if (problems.length) throw badRequest('Some fields are not valid', problems);
  return data;
}

/** A template with `slabs` and `performance_terms` (null when it has none). Throws 404. */
export async function getTemplate(db, id) {
  const template = await one(db, 'select * from fee_template where id = $1', [id]);
  if (!template) throw notFound('Fee template');
  // One after the other: `db` may be a transaction client, which runs one query at a time.
  const slabs = await many(db, `select s.id, s.component, s.asset_class_id, ac.name as asset_class_name, s.from_value, s.to_value, s.rate_pct, s.distributor_share_pct
    from fee_slab s left join asset_class ac on ac.id = s.asset_class_id where s.fee_template_id = $1
    order by array_position(array['management','performance','entry_load','exit_load'], s.component), s.asset_class_id nulls first, s.from_value, s.id`, [id]);
  const terms = await one(db, 'select t.*, b.name as benchmark_name from performance_fee_terms t left join benchmark b on b.id = t.benchmark_id where t.fee_template_id = $1', [id]);
  const usage = await one(db, 'select count(*)::int as accounts from account where fee_template_id = $1', [id]);
  return { ...template, slabs, performance_terms: terms, account_count: usage.accounts };
}

/** Many templates at once, keyed by id (used by the calculators). */
export async function loadTemplates(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const [templates, slabs, terms] = [
    await many(db, 'select * from fee_template where id = any($1)', [ids]),
    await many(db, 'select * from fee_slab where fee_template_id = any($1) order by fee_template_id, component, from_value, id', [ids]),
    await many(db, 'select * from performance_fee_terms where fee_template_id = any($1)', [ids]),
  ];
  for (const t of templates) out.set(t.id, { ...t, slabs: [], performance_terms: null });
  for (const s of slabs) out.get(s.fee_template_id)?.slabs.push(s);
  for (const t of terms) if (out.has(t.fee_template_id)) out.get(t.fee_template_id).performance_terms = t;
  return out;
}

export async function listTemplates(db, { q, active, approval_status } = {}) {
  return many(db, `
    select t.*, (select count(*)::int from fee_slab s where s.fee_template_id = t.id) as slab_count,
      (select count(*)::int from account a where a.fee_template_id = t.id) as account_count,
      exists (select 1 from performance_fee_terms p where p.fee_template_id = t.id) as has_performance_fee,
      (select min(s.rate_pct) from fee_slab s where s.fee_template_id = t.id and s.component = 'management') as min_rate_pct,
      (select max(s.rate_pct) from fee_slab s where s.fee_template_id = t.id and s.component = 'management') as max_rate_pct
    from fee_template t
    where ($1::text is null or t.name ilike '%' || $1 || '%') and ($2::boolean is null or t.active = $2) and ($3::text is null or t.approval_status = $3)
    order by lower(t.name), t.valid_from`, [q || null, active ?? null, approval_status || null]);
}

async function writeChildren(db, templateId, data, user) {
  await db.query('delete from fee_slab where fee_template_id = $1', [templateId]);
  for (const s of data.slabs) {
    await insert(db, 'fee_slab', { fee_template_id: templateId, ...s, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  }
  if (data.performance_terms) {
    const terms = Object.fromEntries(TERM_FIELDS.map((k) => [k, data.performance_terms[k]]));
    if (terms.hurdle_type !== 'benchmark') terms.benchmark_id = null;
    const existing = await one(db, 'select id from performance_fee_terms where fee_template_id = $1', [templateId]);
    if (existing) await update(db, 'performance_fee_terms', existing.id, { ...terms, updated_by: user?.id ?? null });
    else await insert(db, 'performance_fee_terms', { fee_template_id: templateId, ...terms, created_by: user?.id ?? null, updated_by: user?.id ?? null });
  } else if (data.performance_terms === null) {
    await db.query('delete from performance_fee_terms where fee_template_id = $1', [templateId]);
  }
}

/**
 * Create (id = null) or replace a template with its slabs and performance terms in one go.
 * The template goes back to "pending" and needs a checker. Call inside withTx.
 */
export async function saveTemplate(db, id, body, user) {
  const data = parseTemplate(body);
  const row = Object.fromEntries(TEMPLATE_FIELDS.map((k) => [k, data[k]]));
  if (data.performance_terms === undefined) data.performance_terms = null;
  let template;
  let before = null;
  if (id) {
    before = await one(db, 'select * from fee_template where id = $1 for update', [id]);
    if (!before) throw notFound('Fee template');
    template = await update(db, 'fee_template', id, { ...row, approval_status: 'pending', updated_by: user?.id ?? null });
    await db.query('update fee_template set approved_by = null, approved_at = null, rejection_reason = null where id = $1', [id]);
  } else {
    template = await insert(db, 'fee_template', { ...row, approval_status: 'pending', created_by: user?.id ?? null, updated_by: user?.id ?? null });
  }
  await writeChildren(db, template.id, data, user);
  const full = await getTemplate(db, template.id);
  await audit(db, user, 'fee_template', template.id, id ? 'update' : 'create', before, full);
  return full;
}

/** Copy a template (slabs and terms included) under a new name and/or a new valid-from date. */
export async function cloneTemplate(db, id, { name, valid_from } = {}, user) {
  const source = await getTemplate(db, id);
  if (valid_from && !isDate(valid_from)) throw badRequest('valid_from must be a date', [{ path: 'valid_from', message: 'Must be a date (YYYY-MM-DD)' }]);
  const body = {
    ...Object.fromEntries(TEMPLATE_FIELDS.map((k) => [k, source[k]])),
    name: (typeof name === 'string' ? name.trim().slice(0, 200) : '') || (valid_from && valid_from !== source.valid_from ? source.name : `${source.name} (copy)`),
    valid_from: valid_from || source.valid_from,
    slabs: source.slabs.map(({ component, asset_class_id, from_value, to_value, rate_pct, distributor_share_pct }) => ({ component, asset_class_id, from_value, to_value, rate_pct, distributor_share_pct })),
    performance_terms: source.performance_terms ? Object.fromEntries(TERM_FIELDS.map((k) => [k, source.performance_terms[k]])) : null,
  };
  return saveTemplate(db, null, body, user);
}

/**
 * Approve or reject a pending template. Nobody who created or edited it since it was last approved may decide on
 * it: not the last editor, and not an earlier one whose slabs or terms are still part of what is being approved.
 */
export async function decideTemplate(db, id, decision, rawReason, user) {
  const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 1000) : '';
  const existing = await one(db, 'select * from fee_template where id = $1 for update', [id]);
  if (!existing) throw notFound('Fee template');
  if (existing.approval_status !== 'pending') throw rule('This fee template is not waiting for approval');
  const everApproved = await one(db, "select 1 as yes from audit_log where entity = 'fee_template' and entity_id = $1 and action = 'approve' limit 1", [id]);
  const makers = [existing.updated_by, ...(everApproved ? [] : [existing.created_by]), ...(await makersSinceApproval(db, 'fee_template', id))];
  if (!(await mayDecideOn(db, user, makers))) throw forbidden('You cannot approve or reject your own change');
  if (decision === 'rejected' && !reason) throw badRequest('Give a reason for rejecting', [{ path: 'reason', message: 'Required' }]);
  await db.query('update fee_template set approval_status = $2, approved_by = $3, approved_at = now(), rejection_reason = $4 where id = $1',
    [id, decision, user.id, decision === 'rejected' ? reason : null]);
  const full = await getTemplate(db, id);
  await audit(db, user, 'fee_template', id, decision === 'approved' ? 'approve' : 'reject', existing, full);
  return full;
}

// ---- assignments ----

/** Point account.fee_template_id at the template of the account's latest assignment. */
export async function syncAccountTemplate(db, accountIds, { excludeAssignmentId = null } = {}) {
  if (!accountIds.length) return;
  await db.query(`
    update account a set fee_template_id = (
      select x.fee_template_id from account_fee_assignment x
      where x.account_id = a.id and ($2::bigint is null or x.id <> $2) order by x.valid_from desc, x.id desc limit 1)
    where a.id = any($1)`, [accountIds, excludeAssignmentId]);
}

/**
 * Assign a template to accounts from a date. An account that already has an assignment on that
 * date gets its template replaced. Returns the assignment rows. Call inside withTx.
 */
export async function assignTemplate(db, { account_ids, fee_template_id, valid_from }, user) {
  if (!isDate(valid_from)) throw badRequest('Give the date the template applies from', [{ path: 'valid_from', message: 'Must be a date (YYYY-MM-DD)' }]);
  const template = await one(db, 'select id, active from fee_template where id = $1', [Number(fee_template_id) || 0]);
  if (!template) throw badRequest('Choose a fee template', [{ path: 'fee_template_id', message: 'Not found' }]);
  if (!template.active) throw rule('This fee template is not active');
  const ids = [...new Set((account_ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw badRequest('Choose at least one account', [{ path: 'account_ids', message: 'Required' }]);
  const known = (await many(db, 'select id from account where id = any($1)', [ids])).map((r) => r.id);
  if (known.length !== ids.length) throw badRequest('Some accounts do not exist', [{ path: 'account_ids', message: 'Unknown account' }]);
  const { rows } = await db.query(`
    insert into account_fee_assignment (account_id, fee_template_id, valid_from, created_by, updated_by)
    select id, $2, $3, $4, $4 from unnest($1::bigint[]) as id
    on conflict (account_id, valid_from) do update set fee_template_id = excluded.fee_template_id, updated_by = excluded.updated_by, updated_at = now()
    returning *`, [ids, template.id, valid_from, user?.id ?? null]);
  await syncAccountTemplate(db, ids);
  await audit(db, user, 'account_fee_assignment', null, 'assign', null, { account_ids: ids, fee_template_id: template.id, valid_from });
  return rows;
}

export async function removeAssignment(db, id, user) {
  const row = await one(db, 'select * from account_fee_assignment where id = $1 for update', [id]);
  if (!row) throw notFound('Assignment');
  await assertAccountVisible(db, user, row.account_id, 'Assignment');
  await db.query('delete from account_fee_assignment where id = $1', [id]);
  await syncAccountTemplate(db, [row.account_id]);
  await audit(db, user, 'account_fee_assignment', id, 'delete', row, null);
}

/**
 * Assignment rows with account and template names. `current` marks the row in effect on asOf.
 * Filters: account_id, fee_template_id, strategy_id, accountIds (coverage), current_only.
 */
export async function listAssignments(db, { accountIds = null, account_id = null, fee_template_id = null, strategy_id = null, as_of = null, current_only = false } = {}) {
  const rows = await many(db, `
    select x.id, x.account_id, a.code as account_code, a.name as account_name, a.status as account_status, a.strategy_id, s.name as strategy_name,
      x.fee_template_id, t.name as fee_template_name, t.approval_status as template_approval_status, x.valid_from, x.created_at,
      x.id = (select y.id from account_fee_assignment y where y.account_id = x.account_id and y.valid_from <= coalesce($5::date, current_date)
              order by y.valid_from desc, y.id desc limit 1) as current
    from account_fee_assignment x join account a on a.id = x.account_id join fee_template t on t.id = x.fee_template_id
      left join strategy s on s.id = a.strategy_id
    where ($1::bigint[] is null or x.account_id = any($1)) and ($2::bigint is null or x.account_id = $2)
      and ($3::bigint is null or x.fee_template_id = $3) and ($4::bigint is null or a.strategy_id = $4)
    order by a.code, x.valid_from desc, x.id desc`, [accountIds, account_id, fee_template_id, strategy_id, as_of]);
  return current_only ? rows.filter((r) => r.current) : rows;
}

/**
 * The template each account is billed on as of a date: the assignment with the latest
 * valid_from on or before it; an account without any assignment falls back to account.fee_template_id.
 * @returns Map(account_id -> fee_template_id | null)
 */
export async function templatesInEffect(db, accountIds, asOf) {
  const rows = await many(db, `
    select a.id, coalesce(
      (select x.fee_template_id from account_fee_assignment x where x.account_id = a.id and x.valid_from <= $2 order by x.valid_from desc, x.id desc limit 1),
      case when not exists (select 1 from account_fee_assignment x where x.account_id = a.id) then a.fee_template_id end) as fee_template_id
    from account a where a.id = any($1)`, [accountIds, asOf]);
  return new Map(rows.map((r) => [r.id, r.fee_template_id]));
}
