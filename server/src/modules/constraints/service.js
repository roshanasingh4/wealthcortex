// Constraint rules against real portfolios: loading, checking one account, and the batch review.

import { insert, many, one } from '../../db.js';
import { badRequest, forbidden, notFound, rule as businessRule } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { isDate, today } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { getPrices } from '../securities/prices.js';
import { valuationAsOf } from '../valuation/service.js';
import { RULE_KINDS, applicableRules, evaluate, ruleSentence, utilisation } from './evaluator.js';

export * from './evaluator.js';

const RULE_SQL = `
  select r.*,
    case r.scope_kind when 'account' then (select a.code || ' - ' || a.name from account a where a.id = r.scope_id)
      when 'family_group' then (select g.name from family_group g where g.id = r.scope_id)
      when 'strategy' then (select s.name from strategy s where s.id = r.scope_id)
      else 'All accounts' end as scope_label,
    case r.target_kind when 'security' then (select s.name from security s where s.id = r.target_id)
      when 'asset_class' then (select c.name from asset_class c where c.id = r.target_id)
      when 'security_type' then (select t.name from security_type t where t.id = r.target_id)
      when 'issuer' then (select i.name from issuer i where i.id = r.target_id)
      when 'sector' then r.target_text else null end as target_label
  from constraint_rule r`;

const withSentence = (r) => ({ ...r, sentence: ruleSentence(r) });
const own = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const isDecimal = (v) => (typeof v === 'string' || typeof v === 'number') && /^-?\d{1,18}(\.\d{1,10})?$/.test(String(v).trim());

/** Most proposed trades one what-if check takes, and the longest note on a breach decision. */
export const MAX_TRADES = 200;
const MAX_NOTE = 2000;

/**
 * Per-client isolation of a rule. Firm and strategy rules belong to no one client and stay readable; a rule written
 * for an account or a family group belongs to that client. `add(value)` binds a parameter. This is the CRUD
 * `scope.where` of the constraint-rules resource and the filter of listRules.
 */
export const ruleScope = (vis, add, alias = 't') => `(${alias}.scope_kind in ('firm', 'strategy')
  or (${alias}.scope_kind = 'account' and ${alias}.scope_id = any(${add(vis.accountIds)}::bigint[]))
  or (${alias}.scope_kind = 'family_group' and ${alias}.scope_id = any(${add(vis.familyGroupIds)}::bigint[])))`;

/**
 * A user limited to some clients may write rules for those clients only: 403 for a firm or strategy rule (it
 * reaches accounts they do not cover) and for an account or family group outside their coverage.
 */
export async function assertRuleWritable(db, user, rule) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const allowed = { account: vis.accountIds, family_group: vis.familyGroupIds };
  if (!own(allowed, rule.scope_kind) || !allowed[rule.scope_kind].includes(Number(rule.scope_id))) {
    throw forbidden('This rule reaches clients outside your coverage');
  }
}

/**
 * Every rule with `scope_label`, `target_label` and `sentence`. Filters: kind, scope_kind, scope_id, active,
 * approval_status. `vis` (from visibility()) leaves out the rules of clients the user may not see.
 */
export async function listRules(db, filters = {}, vis = null) {
  const where = [];
  const params = [];
  for (const k of ['kind', 'scope_kind', 'scope_id', 'active', 'approval_status', 'severity']) {
    const value = single(filters[k]);
    if (value === undefined || value === null || value === '') continue;
    params.push(value);
    where.push(`r.${k} = $${params.length}`);
  }
  if (vis?.restricted) where.push(ruleScope(vis, (v) => { params.push(v); return `$${params.length}`; }, 'r'));
  const rows = await many(db, `${RULE_SQL} ${where.length ? `where ${where.join(' and ')}` : ''} order by r.scope_kind, r.kind, r.id`, params);
  return rows.map(withSentence);
}

/** Rules in force on a date: active, approved and inside their validity dates (all scopes). */
export async function loadRules(db, asOf) {
  const rows = await many(db, `${RULE_SQL}
    where r.active and r.approval_status = 'approved' and (r.valid_from is null or r.valid_from <= $1) and (r.valid_to is null or r.valid_to >= $1)
    order by r.id`, [asOf]);
  return rows.map(withSentence);
}

/**
 * Classification of securities for the evaluator.
 * @returns Map(security_id -> { security_id, security_code, security_name, sector, asset_class_id, asset_class,
 *   security_type_id, security_family, issuer_id, issuer_name, multiplier, lot_size, active, approval_status })
 */
export async function securityMeta(db, securityIds) {
  const ids = [...new Set(securityIds.map(Number))].filter(Boolean);
  if (!ids.length) return new Map();
  const rows = await many(db, `
    select s.id as security_id, s.code as security_code, s.name as security_name, s.sector, s.issuer_id, i.name as issuer_name,
      s.security_type_id, st.family as security_family, ac.id as asset_class_id, ac.name as asset_class,
      case when st.family in ('future','option') and coalesce(s.multiplier, 0) > 0 then s.multiplier else 1 end as multiplier,
      s.lot_size, s.active, s.approval_status
    from security s join security_type st on st.id = s.security_type_id join asset_class ac on ac.id = st.asset_class_id
    left join issuer i on i.id = s.issuer_id where s.id = any($1)`, [ids]);
  return new Map(rows.map((r) => [r.security_id, r]));
}

/**
 * Everything needed to evaluate a set of accounts on a date.
 * @returns Map(account_id -> { account: { id, code, name, status, family_group_id, strategy_id }, portfolio, rules })
 *          `portfolio` is the evaluator's shape; `rules` are the ones that apply to that account.
 */
export async function accountContexts(db, accountIds, asOf) {
  const out = new Map();
  if (!accountIds.length) return out;
  const accounts = await many(db, `
    select a.id, a.code, a.name, a.status, a.strategy_id, o.family_group_id
    from account a join owner o on o.id = a.owner_id where a.id = any($1) order by a.id`, [accountIds]);
  const rules = await loadRules(db, asOf);
  const cashClass = await one(db, "select id from asset_class where code = 'CASH'");
  const { holdings, accounts: values } = await valuationAsOf(db, accounts.map((a) => a.id), asOf);
  const meta = await securityMeta(db, holdings.map((h) => h.security_id));
  const valueOf = new Map(values.map((v) => [v.account_id, v]));
  for (const a of accounts) {
    const v = valueOf.get(a.id);
    out.set(a.id, {
      account: a,
      rules: applicableRules(rules, a, asOf),
      portfolio: { account_id: a.id, net_value: v?.net_value ?? '0', cash: v?.cash ?? '0', cash_asset_class_id: cashClass?.id ?? null, positions: [] },
    });
  }
  for (const h of holdings) {
    const m = meta.get(h.security_id) ?? {};
    out.get(h.account_id).portfolio.positions.push({
      security_id: h.security_id, security_code: h.security_code, security_name: h.security_name, quantity: h.quantity, price: h.price,
      market_value: h.market_value, sector: h.sector, asset_class_id: h.asset_class_id, asset_class: h.asset_class,
      security_type_id: m.security_type_id ?? null, security_family: h.security_family, issuer_id: m.issuer_id ?? null, issuer_name: m.issuer_name ?? null,
      multiplier: h.multiplier, lot_size: m.lot_size ?? '1',
    });
  }
  return out;
}

/**
 * Give proposed trades the classification and price the evaluator needs. Only `security_id`, `side`, `quantity`,
 * `price` and `value` are read from a trade: the classification (sector, asset class, issuer, type, multiplier,
 * name) always comes from the security master, so a trade cannot describe itself out of a rule.
 * Anything malformed, and unknown securities, throw 400.
 */
export async function enrichTrades(db, trades, asOf) {
  if (trades === undefined || trades === null) return [];
  if (!Array.isArray(trades)) throw badRequest('Proposed trades must be a list', [{ path: 'trades', message: 'Must be a list' }]);
  if (trades.length > MAX_TRADES) throw badRequest(`Check at most ${MAX_TRADES} trades at a time`, [{ path: 'trades', message: `At most ${MAX_TRADES}` }]);
  if (!trades.length) return [];
  const fail = (i, field, message) => badRequest(`Proposed trade ${i + 1}: ${message}`, [{ path: `trades.${i}.${field}`, message }]);
  const given = (v) => v !== undefined && v !== null && v !== '';
  const clean = trades.map((t, i) => {
    if (t === null || typeof t !== 'object' || Array.isArray(t)) throw fail(i, 'security_id', 'Must be a trade');
    const id = typeof t.security_id === 'string' || typeof t.security_id === 'number' ? Number(t.security_id) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) throw fail(i, 'security_id', 'Unknown security');
    if (t.side !== 'buy' && t.side !== 'sell') throw fail(i, 'side', 'Must be buy or sell');
    const out = { security_id: id, side: t.side };
    for (const k of ['quantity', 'price', 'value']) {
      if (!given(t[k])) continue;
      if (!isDecimal(t[k]) || D(t[k]).lt(0)) throw fail(i, k, 'Must be a number, zero or more');
      out[k] = String(t[k]).trim();
    }
    if (out.quantity === undefined && out.value === undefined) throw fail(i, 'quantity', 'Give a quantity or a value');
    return out;
  });
  const meta = await securityMeta(db, clean.map((t) => t.security_id));
  const prices = await getPrices(db, [...meta.keys()], asOf);
  return clean.map((t, i) => {
    const m = meta.get(t.security_id);
    if (!m) throw badRequest('A proposed trade names an unknown security', [{ path: `trades.${i}.security_id`, message: 'Unknown security' }]);
    const price = t.price ?? prices.get(m.security_id)?.close ?? null;
    if (price === null && t.value === undefined) throw businessRule(`${m.security_name} has no price, so the trade cannot be valued`);
    return { ...m, side: t.side, quantity: t.quantity, value: t.value, price };
  });
}

const publicViolation = ({ rule, ...v }) => ({ ...v, sentence: rule.sentence ?? ruleSentence(rule), scope_kind: rule.scope_kind, scope_label: rule.scope_label ?? null });

/**
 * Check one account against the rules that apply to it.
 * @param proposedTrades optional [{ security_id, side, quantity?, price?, value? }]; the portfolio after them is
 *        simulated at current prices and only what the trades would cause is reported
 * @returns { account_id, as_of, net_value, cash, rules, violations: [{ rule_id, kind, severity, actual, limit,
 *            limit_unit, message, subject_name, security_id, sentence, scope_kind, scope_label }], limits: [...] }
 *          `limits` is every rule with its current utilisation (see utilisation in evaluator.js).
 */
export async function checkAccount(db, accountId, asOf, proposedTrades = []) {
  const ctx = (await accountContexts(db, [Number(accountId)], asOf)).get(Number(accountId));
  if (!ctx) throw notFound('Account');
  const trades = await enrichTrades(db, proposedTrades, asOf);
  return {
    account_id: ctx.account.id, account_code: ctx.account.code, account_name: ctx.account.name, as_of: asOf,
    net_value: ctx.portfolio.net_value, cash: ctx.portfolio.cash, rules: ctx.rules.length,
    violations: evaluate(ctx.rules, ctx.portfolio, trades).map(publicViolation),
    limits: utilisation(ctx.rules, ctx.portfolio).map(publicViolation),
  };
}

/** Worst violation per rule (largest distance past the limit), with all messages kept. */
function byRule(violations) {
  const out = new Map();
  for (const v of violations) {
    const gap = D(v.actual).minus(D(v.limit)).abs();
    const cur = out.get(v.rule_id);
    if (!cur) out.set(v.rule_id, { ...v, gap, messages: [v.message] });
    else {
      cur.messages.push(v.message);
      if (gap.gt(cur.gap)) Object.assign(cur, { actual: v.actual, limit: v.limit, message: v.message, subject_name: v.subject_name, security_id: v.security_id, gap });
    }
  }
  return out;
}

/**
 * Batch review: evaluate every active account on `date` and keep `constraint_breach` in step.
 * One live (open or approved) post-trade breach per rule and account: a new violation opens one, a continuing one
 * has its figures refreshed (an approved exception stays approved), and a breach that no longer applies is resolved.
 * Records a `job_run` named `constraint_review`. Safe to run again for the same date.
 * @returns { job_run_id, date, accounts, rules, violations, opened, updated, resolved }
 */
export async function reviewAll(db, date, user = null) {
  const job = await insert(db, 'job_run', { job: 'constraint_review', business_date: date, params: JSON.stringify({ date }), created_by: user?.id ?? null });
  try {
    const accountIds = (await many(db, "select id from account where status = 'active' and approval_status = 'approved' order by id")).map((r) => r.id);
    const summary = { date, accounts: accountIds.length, rules: 0, violations: 0, opened: 0, updated: 0, resolved: 0 };
    const live = await many(db, "select id, rule_id, account_id from constraint_breach where context = 'post_trade' and status in ('open','approved')");
    const liveKey = new Map(live.map((b) => [`${b.rule_id}:${b.account_id}`, b.id]));
    const seen = new Set();
    for (let i = 0; i < accountIds.length; i += 50) {
      const contexts = await accountContexts(db, accountIds.slice(i, i + 50), date);
      for (const ctx of contexts.values()) {
        summary.rules += ctx.rules.length;
        const found = byRule(evaluate(ctx.rules, ctx.portfolio));
        for (const v of found.values()) {
          summary.violations += 1;
          const key = `${v.rule_id}:${ctx.account.id}`;
          const detail = JSON.stringify({ message: v.message, messages: v.messages, subject_name: v.subject_name, security_id: v.security_id, severity: v.severity });
          seen.add(key);
          if (liveKey.has(key)) {
            await db.query('update constraint_breach set date = $2, actual = $3, limit_value = $4, detail = $5, updated_at = now(), updated_by = $6 where id = $1',
              [liveKey.get(key), date, v.actual, v.limit, detail, user?.id ?? null]);
            summary.updated += 1;
          } else {
            await insert(db, 'constraint_breach', { rule_id: v.rule_id, account_id: ctx.account.id, date, context: 'post_trade', actual: v.actual, limit_value: v.limit, detail, created_by: user?.id ?? null });
            summary.opened += 1;
          }
        }
      }
    }
    const reviewed = new Set(accountIds);
    for (const b of live) {
      if (seen.has(`${b.rule_id}:${b.account_id}`) || !reviewed.has(b.account_id)) continue;
      await db.query(`update constraint_breach set status = 'resolved', resolved_at = now(), updated_at = now(), updated_by = $2,
        note = concat_ws(' | ', note, $3::text) where id = $1`, [b.id, user?.id ?? null, `No longer in breach on ${date}`]);
      summary.resolved += 1;
    }
    await db.query("update job_run set status = 'done', finished_at = now(), summary = $2 where id = $1", [job.id, JSON.stringify(summary)]);
    await audit(db, user, 'job_run', job.id, 'constraint_review', null, summary);
    return { job_run_id: job.id, ...summary };
  } catch (err) {
    await db.query("update job_run set status = 'failed', finished_at = now(), error = $2 where id = $1", [job.id, String(err.message)]).catch(() => {});
    throw err;
  }
}

/** Record an exception granted before a trade (an order allowed through a constraint). Returns the breach row. */
export async function recordPreTradeException(db, { rule_id, account_id, date, actual, limit, detail = {}, note }, user) {
  return insert(db, 'constraint_breach', {
    rule_id, account_id, date, context: 'pre_trade', actual, limit_value: limit, detail: JSON.stringify(detail), status: 'approved',
    approved_by: user?.id ?? null, approved_at: new Date(), note, created_by: user?.id ?? null,
  });
}

const BREACH_SQL = `
  select b.*, a.code as account_code, a.name as account_name, r.kind, r.severity, r.scope_kind, u.name as approved_by_name,
    b.detail->>'message' as message
  from constraint_breach b join account a on a.id = b.account_id join constraint_rule r on r.id = b.rule_id
  left join app_user u on u.id = b.approved_by`;

/** Breaches for a set of accounts. Filters: status, context, account_id, rule_id, from, to, page, pageSize. */
export async function listBreaches(db, accountIds, rawFilters = {}) {
  const filters = Object.fromEntries(Object.entries(rawFilters ?? {}).map(([k, v]) => [k, single(v)]));
  const where = ['b.account_id = any($1)'];
  const params = [accountIds];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (filters.status) add('b.status = ?', filters.status);
  if (filters.context) add('b.context = ?', filters.context);
  if (filters.account_id) add('b.account_id = ?', Number(filters.account_id));
  if (filters.rule_id) add('b.rule_id = ?', Number(filters.rule_id));
  if (filters.from) add('b.date >= ?', filters.from);
  if (filters.to) add('b.date <= ?', filters.to);
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
  const w = `where ${where.join(' and ')}`;
  const total = (await one(db, `select count(*)::int as n from constraint_breach b ${w}`, params)).n;
  const rows = await many(db, `${BREACH_SQL} ${w} order by (b.status = 'open') desc, b.date desc, b.id desc limit ${pageSize} offset ${(page - 1) * pageSize}`, params);
  const rules = new Map((await listRules(db)).map((r) => [r.id, r.sentence]));
  return { rows: rows.map((r) => ({ ...r, sentence: rules.get(r.rule_id) ?? null })), total, page, pageSize };
}

/** Approve an open breach as an exception, or mark a live one resolved. A note is required. */
export async function decideBreach(db, breachId, action, note, user) {
  if (!['approve', 'resolve'].includes(action)) throw badRequest('Unknown decision');
  if (typeof note !== 'string' || !note.trim()) throw badRequest('Write a note explaining the decision', [{ path: 'note', message: 'Required' }]);
  if (note.length > MAX_NOTE) throw badRequest('The note is too long', [{ path: 'note', message: `At most ${MAX_NOTE} characters` }]);
  const b = await one(db, 'select * from constraint_breach where id = $1 for update', [breachId]);
  if (!b) throw notFound('Breach');
  if (action === 'approve' && b.status !== 'open') throw businessRule('Only an open breach can be approved as an exception');
  if (action === 'resolve' && b.status === 'resolved') throw businessRule('This breach is already resolved');
  const row = action === 'approve'
    ? await one(db, "update constraint_breach set status = 'approved', approved_by = $2, approved_at = now(), note = $3, updated_at = now(), updated_by = $2 where id = $1 returning *", [breachId, user?.id ?? null, note.trim()])
    : await one(db, "update constraint_breach set status = 'resolved', resolved_at = now(), note = concat_ws(' | ', note, $3::text), updated_at = now(), updated_by = $2 where id = $1 returning *", [breachId, user?.id ?? null, note.trim()]);
  await audit(db, user, 'constraint_breach', breachId, action, b, row);
  return row;
}

const SCOPE_TABLES = { account: 'account', family_group: 'family_group', strategy: 'strategy' };
const TARGET_TABLES = { security: 'security', asset_class: 'asset_class', security_type: 'security_type', issuer: 'issuer' };

/** Validate a rule being saved (the CRUD beforeSave hook). Fills `limit_unit`, clears fields the kind does not use. */
export async function normalizeRule(db, data, existing = null) {
  const r = { scope_kind: 'firm', target_kind: 'none', ...(existing ?? {}), ...data };
  const errors = [];
  const fail = (path, msg) => errors.push({ path, message: msg });
  // Kinds, scopes and targets are looked up as own keys of fixed lists: a name such as "constructor" is just unknown.
  const def = own(RULE_KINDS, r.kind) ? RULE_KINDS[r.kind] : null;
  if (!def) throw badRequest('Choose what the rule limits', [{ path: 'kind', message: 'Unknown rule kind' }]);

  if (r.scope_kind === 'firm') data.scope_id = null;
  else if (!own(SCOPE_TABLES, r.scope_kind)) throw badRequest('Choose what the rule applies to', [{ path: 'scope_kind', message: 'Must be firm, strategy, family_group or account' }]);
  else if (!r.scope_id) fail('scope_id', 'Choose which one the rule applies to');
  else if (!(await one(db, `select id from ${SCOPE_TABLES[r.scope_kind]} where id = $1`, [r.scope_id]))) fail('scope_id', 'Not found');

  let targetKind = r.target_kind || 'none';
  if (!def.targets.includes(targetKind)) {
    if (def.targets.length === 1) targetKind = def.targets[0];
    else fail('target_kind', `Must be one of: ${def.targets.join(', ')}`);
  }
  data.target_kind = targetKind;
  if (targetKind === 'none') { data.target_id = null; data.target_text = null; }
  else if (targetKind === 'sector') {
    data.target_id = null;
    if (!r.target_text || !String(r.target_text).trim()) fail('target_text', 'Enter the sector');
    else data.target_text = String(r.target_text).trim();
  } else {
    data.target_text = null;
    if (!own(TARGET_TABLES, targetKind)) throw badRequest('Some fields are not valid', [{ path: 'target_kind', message: `Must be one of: ${def.targets.join(', ')}` }]);
    if (!r.target_id) fail('target_id', 'Choose the target');
    else if (!(await one(db, `select id from ${TARGET_TABLES[targetKind]} where id = $1`, [r.target_id]))) fail('target_id', 'Not found');
  }

  if (def.unit === null) { data.limit_value = null; data.limit_unit = null; }
  else {
    data.limit_unit = def.unit;
    if (r.limit_value === null || r.limit_value === undefined || r.limit_value === '') fail('limit_value', 'Required');
    else if (!isDecimal(r.limit_value)) fail('limit_value', 'Must be a number');
    else if (D(r.limit_value).lt(0)) fail('limit_value', 'Cannot be negative');
    else if (def.unit === 'pct' && D(r.limit_value).gt(100)) fail('limit_value', 'A percentage cannot be more than 100');
    else if (r.kind === 'max_positions' && !D(r.limit_value).isInteger()) fail('limit_value', 'Must be a whole number');
  }
  if (r.valid_from && r.valid_to && r.valid_from > r.valid_to) fail('valid_to', 'Must not be before the start date');
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  return data;
}

/** A date from a request, else the firm's processing date, else today. Throws 400 on a malformed date. */
export async function businessDate(db, value, path = 'as_of') {
  if (value) {
    if (!isDate(value)) throw badRequest(`${path} must be a date (YYYY-MM-DD)`, [{ path, message: 'Not a date' }]);
    return value;
  }
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}
