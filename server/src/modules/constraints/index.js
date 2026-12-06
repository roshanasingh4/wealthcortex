// Constraints and compliance: rules, checks, the batch review and breaches. Evaluation is in evaluator.js (pure).

import { requireRole } from '../../auth.js';
import { many, one, withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { assertAccountVisible, requireUnrestricted, visibility } from '../../lib/access.js';
import { accountsFromRequest, resolveAccounts } from '../../lib/coverage.js';
import { registerReport } from '../../lib/reports.js';
import { RULE_KINDS, ruleSentence, utilisation } from './evaluator.js';
import {
  BREACH_REASONS, accountContexts, assertRuleWritable, breachAgeing, breachHistory, businessDate, checkAccount, decideBreach, listBreaches, listRules, normalizeRule, reviewAll, ruleScope,
} from './service.js';

export * from './service.js';

const opt = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));

// The label in pickers and the approvals inbox: "Maximum per security, every account" or "No buy, <strategy name>".
// The rule is given by its name, never the stored code or the row's number.
const sqlText = (v) => `'${String(v).replaceAll("'", "''")}'`;
const LABEL_SQL = `(case t.kind ${Object.entries(RULE_KINDS).map(([kind, k]) => `when ${sqlText(kind)} then ${sqlText(k.label)}`).join(' ')} else t.kind end)`
  + " || coalesce(', ' || case t.scope_kind when 'firm' then 'every account'"
  + " when 'strategy' then (select sc.name from strategy sc where sc.id = t.scope_id)"
  + " when 'family_group' then (select sc.name from family_group sc where sc.id = t.scope_id)"
  + " when 'account' then (select sc.name from account sc where sc.id = t.scope_id) end, '')";

const resources = [{
  name: 'constraint-rules', table: 'constraint_rule', label: 'Constraint rule', group: 'Compliance', hidden: true, approval: true,
  labelSql: LABEL_SQL, defaultSort: 'id', searchFields: ['kind', 'note', 'target_text'], writeRoles: ['admin', 'compliance'],
  fields: [
    { name: 'scope_kind', label: 'Applies to', type: 'select', required: true, default: 'firm', options: opt({ firm: 'Every account', strategy: 'A strategy', family_group: 'A family group', account: 'One account' }) },
    { name: 'scope_id', label: 'Which one', type: 'integer' },
    { name: 'kind', label: 'Rule', type: 'select', required: true, options: Object.entries(RULE_KINDS).map(([value, k]) => ({ value, label: k.label })) },
    { name: 'target_kind', label: 'Target', type: 'select', default: 'none', options: opt({ none: 'None', security: 'Security', sector: 'Sector', asset_class: 'Asset class', security_type: 'Security type', issuer: 'Issuer' }) },
    { name: 'target_id', label: 'Target record', type: 'integer' },
    { name: 'target_text', label: 'Sector', type: 'text' },
    { name: 'limit_value', label: 'Limit', type: 'decimal' },
    { name: 'limit_unit', label: 'Unit', type: 'select', readOnly: true, options: opt({ pct: 'Percent', amount: 'Amount', count: 'Count' }) },
    { name: 'severity', label: 'Severity', type: 'select', default: 'error', options: opt({ error: 'Error (blocks)', warning: 'Warning' }) },
    { name: 'cure_days', label: 'Days to cure a breach', type: 'integer', list: false, help: 'How long an account may stay outside this limit before the breach counts as overdue. Leave empty for no period' },
    { name: 'valid_from', label: 'Valid from', type: 'date' },
    { name: 'valid_to', label: 'Valid to', type: 'date' },
    { name: 'note', label: 'Note', type: 'textarea', list: false },
    { name: 'active', label: 'Active', type: 'boolean', default: true },
  ],
  // A rule is polymorphic (scope_kind, scope_id): rules of other clients are hidden, firm and strategy rules are readable.
  scope: { where: ruleScope },
  // ...and a user limited to some clients may neither change a rule that reaches beyond them nor point one elsewhere.
  async beforeSave(db, data, { user, existing }) {
    if (existing) await assertRuleWritable(db, user, existing);
    await normalizeRule(db, data, existing);
    await assertRuleWritable(db, user, { scope_kind: 'firm', ...(existing ?? {}), ...data });
    return data;
  },
  beforeDelete: (db, row, { user }) => assertRuleWritable(db, user, row),
  beforeDecide: (db, row, { user }) => assertRuleWritable(db, user, row),
}];

registerReport({
  code: 'constraint-open-breaches', name: 'Open constraint breaches', category: 'Compliance',
  description: 'Breaches found by the constraint review that are still open or running as approved exceptions',
  params: [{ name: 'include_approved', label: 'Include approved exceptions', type: 'boolean', default: true }],
  async run(db, { accountIds, params }) {
    const statuses = params?.include_approved === false || params?.include_approved === 'false' ? ['open'] : ['open', 'approved'];
    const { rows } = await db.query(`
      select b.id, b.date, a.code as account_code, a.name as account_name, b.rule_id, b.actual, b.limit_value, b.status, b.context,
        b.detail->>'message' as message, b.note
      from constraint_breach b join account a on a.id = b.account_id
      where b.account_id = any($1) and b.status = any($2) order by b.date desc, a.code, b.id`, [accountIds, statuses]);
    const sentences = new Map((await listRules(db)).map((r) => [r.id, r.sentence]));
    return {
      title: 'Open constraint breaches',
      columns: [
        { key: 'date', label: 'Date', type: 'date' }, { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' },
        { key: 'rule', label: 'Rule', type: 'text' }, { key: 'message', label: 'What was found', type: 'text' },
        { key: 'actual', label: 'Actual', type: 'quantity' }, { key: 'limit_value', label: 'Limit', type: 'quantity' },
        { key: 'status', label: 'Status', type: 'text' }, { key: 'note', label: 'Note', type: 'text' },
      ],
      rows: rows.map((r) => ({ ...r, rule: sentences.get(r.rule_id) ?? '' })),
    };
  },
});

registerReport({
  code: 'constraint-limit-monitoring', name: 'Limit monitoring', category: 'Compliance',
  description: 'Every rule that applies to each account with how much of the limit is used',
  params: [{ name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' }],
  async run(db, { accountIds, params }) {
    const asOf = await businessDate(db, params?.as_of);
    const rows = [];
    for (let i = 0; i < accountIds.length; i += 50) {
      for (const ctx of (await accountContexts(db, accountIds.slice(i, i + 50), asOf)).values()) {
        for (const u of utilisation(ctx.rules, ctx.portfolio)) {
          rows.push({
            account_code: ctx.account.code, account_name: ctx.account.name, rule: u.rule.sentence ?? ruleSentence(u.rule), subject: u.subject_name,
            actual: u.actual, limit: u.limit, unit: u.limit_unit, utilisation_pct: u.utilisation_pct,
            state: u.breached ? 'Outside the limit' : u.actual === null ? 'Checked on each trade' : 'Within the limit',
          });
        }
      }
    }
    return {
      title: 'Limit monitoring', subtitle: `As of ${asOf}`,
      columns: [
        { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' }, { key: 'rule', label: 'Rule', type: 'text' },
        { key: 'subject', label: 'Measured on', type: 'text' }, { key: 'actual', label: 'Actual', type: 'quantity' }, { key: 'limit', label: 'Limit', type: 'quantity' },
        { key: 'unit', label: 'Unit', type: 'text' }, { key: 'utilisation_pct', label: 'Used %', type: 'percent' }, { key: 'state', label: 'State', type: 'text' },
      ],
      rows,
    };
  },
});

registerReport({
  code: 'constraint-restricted-list', name: 'Restricted list', category: 'Compliance', coverage: false, selfScoped: true,
  description: 'No-buy and no-sell lists and frozen quantities in force',
  params: [{ name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' }],
  async run(db, { params, user }) {
    const asOf = await businessDate(db, params?.as_of);
    const rules = (await listRules(db, { active: true, approval_status: 'approved' }, await visibility(db, user)))
      .filter((r) => ['no_buy', 'no_sell', 'freeze_quantity'].includes(r.kind))
      .filter((r) => (!r.valid_from || r.valid_from <= asOf) && (!r.valid_to || r.valid_to >= asOf));
    return {
      title: 'Restricted list', subtitle: `As of ${asOf}`,
      columns: [
        { key: 'restriction', label: 'Restriction', type: 'text' }, { key: 'target', label: 'Applies to', type: 'text' }, { key: 'target_kind', label: 'Target type', type: 'text' },
        { key: 'scope', label: 'Accounts', type: 'text' }, { key: 'quantity', label: 'Frozen quantity', type: 'quantity' },
        { key: 'valid_from', label: 'From', type: 'date' }, { key: 'valid_to', label: 'To', type: 'date' }, { key: 'note', label: 'Note', type: 'text' },
      ],
      rows: rules.map((r) => ({
        restriction: RULE_KINDS[r.kind].label, target: r.target_label, target_kind: r.target_kind.replace('_', ' '), scope: r.scope_label,
        quantity: r.kind === 'freeze_quantity' ? r.limit_value : null, valid_from: r.valid_from, valid_to: r.valid_to, note: r.note,
      })),
    };
  },
});

function register(router) {
  router.get('/constraints/kinds', (req, res) => res.json(Object.entries(RULE_KINDS).map(([kind, k]) => ({ kind, ...k }))));

  router.get('/constraints/rules', asyncHandler(async (req, res) => {
    const rows = await listRules(req.db, req.query, await visibility(req.db, req.user));
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));

  router.get('/constraints/check', asyncHandler(async (req, res) => {
    const accountId = Number(req.query.account_id);
    if (!accountId) throw badRequest('Choose an account to check', [{ path: 'account_id', message: 'Required' }]);
    if (!(await resolveAccounts(req.db, req.user, 'account', accountId)).length) throw notFound('Account');
    res.json(await checkAccount(req.db, accountId, await businessDate(req.db, req.query.as_of)));
  }));

  // A what-if: writes nothing, open to every signed-in user for the accounts they cover.
  router.post('/constraints/check', asyncHandler(async (req, res) => {
    const accountId = Number(req.body?.account_id);
    if (!accountId) throw badRequest('Choose an account to check', [{ path: 'account_id', message: 'Required' }]);
    if (!(await resolveAccounts(req.db, req.user, 'account', accountId)).length) throw notFound('Account');
    res.json(await checkAccount(req.db, accountId, await businessDate(req.db, req.body.as_of), req.body.trades ?? []));
  }));

  // Every active account of the firm: not for users limited to some clients.
  router.post('/constraints/review', requireRole('compliance', 'operations'), requireUnrestricted, asyncHandler(async (req, res) => {
    const date = await businessDate(req.db, req.body?.date, 'date');
    res.json(await withTx((tx) => reviewAll(tx, date, req.user)));
  }));

  router.get('/constraints/breaches', asyncHandler(async (req, res) => {
    const accountIds = await accountsFromRequest(req.db, req);
    res.json(await listBreaches(req.db, accountIds, req.query));
  }));

  router.get('/constraints/breaches/summary', asyncHandler(async (req, res) => {
    const accountIds = await accountsFromRequest(req.db, req);
    const rows = await many(req.db, 'select status, count(*)::int as n from constraint_breach where account_id = any($1) group by status', [accountIds]);
    res.json(Object.fromEntries(['open', 'approved', 'resolved'].map((s) => [s, rows.find((r) => r.status === s)?.n ?? 0])));
  }));

  for (const action of ['approve', 'resolve']) {
    router.post(`/constraints/breaches/:id/${action}`, requireRole('compliance'), asyncHandler(async (req, res) => {
      const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
      const breach = await one(req.db, 'select account_id from constraint_breach where id = $1', [id]);
      if (!breach) throw notFound('Breach');
      await assertAccountVisible(req.db, req.user, breach.account_id, 'Breach');
      const extra = { reason_code: req.body?.reason_code, approved_until: req.body?.approved_until };
      res.json(await withTx((tx) => decideBreach(tx, id, action, req.body?.note, req.user, extra)));
    }));
  }

  router.get('/constraints/breaches/reasons', (req, res) => res.json(Object.entries(BREACH_REASONS).map(([code, name]) => ({ code, name }))));

  router.get('/constraints/breaches/ageing', asyncHandler(async (req, res) => {
    res.json(await breachAgeing(req.db, await accountsFromRequest(req.db, req)));
  }));

  // The steps a breach went through. A breach belongs to its account: outside the user's coverage it is a 404.
  router.get('/constraints/breaches/:id/history', asyncHandler(async (req, res) => {
    const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
    const breach = await one(req.db, 'select account_id from constraint_breach where id = $1', [id]);
    if (!breach) throw notFound('Breach');
    await assertAccountVisible(req.db, req.user, breach.account_id, 'Breach');
    res.json(await breachHistory(req.db, id));
  }));
}

export default { name: 'constraints', resources, register };
