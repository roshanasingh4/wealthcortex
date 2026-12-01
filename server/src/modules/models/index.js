// Model portfolios and rebalancing routes. Logic: engine.js (pure), service.js (models), rebalance.js (runs and tools).

import { hasRole, requireRole } from '../../auth.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound } from '../../http.js';
import { assertUnrestricted, requireUnrestricted, visibility } from '../../lib/access.js';
import { accountsFromRequest, resolveAccounts } from '../../lib/coverage.js';
import { registerReport } from '../../lib/reports.js';
import { businessDate } from '../constraints/service.js';
import {
  allocationVsPreference, assertRunVisible, createOrdersFromRun, deployCash, discardRun, driftReport, getRun, listRuns, previewRebalance, raiseCash, swapSecurity,
} from './rebalance.js';
import {
  assignmentBeforeSave, assignmentScope, cloneVersion, decideModel, deleteModel, deletePreference, getModel, getPreference, listAssignments, listModels, listPreferences,
  modelsForAccounts, saveModel, savePreference,
} from './service.js';

export * from './service.js';
export * from './rebalance.js';
export { CASH_MODES, DEFAULT_OPTIONS, raiseCashPlan, rebalance, validateLines } from './engine.js';

const MODEL_ROLES = ['fund_manager', 'operations'];
const REBALANCE_ROLES = ['fund_manager', 'operations', 'dealer', 'relationship_manager'];
const opt = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));
const scopeFields = [
  { name: 'scope_kind', label: 'Assigned to', type: 'select', required: true, options: opt({ account: 'Account', strategy: 'Strategy', family_group: 'Family group' }) },
  { name: 'scope_id', label: 'Which one', type: 'integer', required: true },
  { name: 'valid_from', label: 'From', type: 'date', required: true },
];

// A model is firm-wide: every account assigned to it follows it. Users limited to some clients read models but
// cannot create, change, delete or decide on them.
const FIRM_MODEL = 'Models apply across clients, and your access is limited to some of them';
const firmWideOnly = (db, user) => assertUnrestricted(db, user, FIRM_MODEL);
const firmWide = Object.assign((req, res, next) => firmWideOnly(req.db, req.user).then(() => next(), next), { unrestrictedOnly: true });

const resources = [
  {
    // The model header as a maker-checker resource, so pending models show in the approvals inbox.
    // Versions and lines are saved through /api/models.
    name: 'model-headers', table: 'model', label: 'Model portfolio', group: 'Trading', hidden: true, approval: true, searchFields: ['code', 'name'], writeRoles: ['admin', ...MODEL_ROLES],
    scope: false, // reference data: no client in it
    beforeSave: async (db, data, { user }) => { await firmWideOnly(db, user); return data; },
    beforeDelete: (db, row, { user }) => firmWideOnly(db, user),
    beforeDecide: (db, row, { user }) => firmWideOnly(db, user),
    fields: [
      { name: 'code', label: 'Code', type: 'text', required: true, unique: true }, { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies' },
      { name: 'kind', label: 'Kind', type: 'select', default: 'static', options: opt({ static: 'By security', dynamic: 'By classification' }) },
      { name: 'benchmark_id', label: 'Benchmark', type: 'ref', resource: 'benchmarks' }, { name: 'notes', label: 'Notes', type: 'textarea', list: false },
      { name: 'active', label: 'Active', type: 'boolean', default: true },
    ],
  },
  {
    name: 'model-assignments', table: 'model_assignment', label: 'Model assignment', group: 'Trading', hidden: true, labelField: 'valid_from', defaultSort: 'valid_from', writeRoles: ['admin', ...MODEL_ROLES],
    fields: [{ name: 'model_id', label: 'Model', type: 'ref', resource: 'model-headers', required: true }, ...scopeFields],
    scope: { where: assignmentScope },
    beforeSave: assignmentBeforeSave,
  },
  {
    name: 'allocation-preference-assignments', table: 'allocation_preference_assignment', label: 'Allocation preference assignment', group: 'Trading', hidden: true, labelField: 'valid_from',
    defaultSort: 'valid_from', writeRoles: ['admin', ...MODEL_ROLES, 'relationship_manager'],
    fields: [{ name: 'allocation_preference_id', label: 'Allocation preference', type: 'integer', required: true }, ...scopeFields],
    scope: { where: assignmentScope },
    beforeSave: assignmentBeforeSave,
  },
];

const asOfParam = [{ name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' }];

registerReport({
  code: 'model-drift', name: 'Model vs actual (drift)', category: 'Allocation', params: asOfParam,
  description: 'Each account against its model: current and target weight and drift per security',
  async run(db, { accountIds, params }) {
    const asOf = await businessDate(db, params?.as_of);
    const rows = [];
    for (const a of await driftReport(db, accountIds, asOf)) {
      if (!a.model_id) { rows.push({ account_code: a.account_code, account_name: a.account_name, model_name: 'No model assigned' }); continue; }
      for (const l of a.lines) {
        rows.push({
          account_code: a.account_code, account_name: a.account_name, model_name: a.model_name, security: l.security_name ?? l.label, in_model: l.in_model ? 'Yes' : 'No',
          current_value: l.current_value, current_pct: l.current_pct, target_pct: l.target_pct, drift_pct: l.drift_pct,
        });
      }
      rows.push({ account_code: a.account_code, account_name: a.account_name, model_name: a.model_name, security: 'Cash', in_model: 'Yes', current_pct: a.cash_pct, target_pct: a.target_cash_pct, drift_pct: a.cash_drift_pct });
    }
    return {
      title: 'Model vs actual', subtitle: `As of ${asOf}`,
      columns: [
        { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' }, { key: 'model_name', label: 'Model', type: 'text' },
        { key: 'security', label: 'Security', type: 'text' }, { key: 'in_model', label: 'In model', type: 'text' }, { key: 'current_value', label: 'Value', type: 'money' },
        { key: 'current_pct', label: 'Current %', type: 'percent' }, { key: 'target_pct', label: 'Target %', type: 'percent' }, { key: 'drift_pct', label: 'Drift', type: 'percent' },
      ],
      rows,
    };
  },
});

registerReport({
  code: 'model-composition', name: 'Model composition', category: 'Allocation', coverage: false, params: asOfParam,
  description: 'The lines of every active model in the version in force on the date',
  async run(db, { params }) {
    const asOf = await businessDate(db, params?.as_of);
    const rows = [];
    for (const m of (await listModels(db, { active: true })).rows) {
      const full = await getModel(db, m.id);
      const version = full.versions.find((v) => v.effective_date <= asOf);
      if (!version) continue;
      for (const l of version.lines) {
        rows.push({
          model_code: m.code, model_name: m.name, strategy: m.strategy_name, approval_status: m.approval_status, effective_date: version.effective_date,
          line: l.line_kind === 'cash' ? 'Cash' : l.line_kind === 'security' ? l.security_name : l.line_kind === 'asset_class' ? l.asset_class : `${l.sector} sector`,
          code: l.security_code, weight_pct: l.weight_pct, min_pct: l.min_pct, max_pct: l.max_pct,
        });
      }
    }
    return {
      title: 'Model composition', subtitle: `As of ${asOf}`,
      columns: [
        { key: 'model_code', label: 'Model', type: 'text' }, { key: 'model_name', label: 'Name', type: 'text' }, { key: 'strategy', label: 'Strategy', type: 'text' },
        { key: 'approval_status', label: 'Approval', type: 'text' }, { key: 'effective_date', label: 'Version', type: 'date' }, { key: 'code', label: 'Code', type: 'text' },
        { key: 'line', label: 'Line', type: 'text' }, { key: 'weight_pct', label: 'Weight %', type: 'percent' }, { key: 'min_pct', label: 'Min %', type: 'percent' }, { key: 'max_pct', label: 'Max %', type: 'percent' },
      ],
      rows,
    };
  },
});

registerReport({
  code: 'allocation-vs-preference', name: 'Asset allocation vs preference', category: 'Allocation', params: asOfParam,
  description: 'Actual asset class weights of each account against its allocation preference',
  async run(db, { accountIds, params }) {
    const asOf = await businessDate(db, params?.as_of);
    return {
      title: 'Asset allocation vs preference', subtitle: `As of ${asOf}`,
      columns: [
        { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' }, { key: 'preference', label: 'Preference', type: 'text' },
        { key: 'asset_class', label: 'Asset class', type: 'text' }, { key: 'value', label: 'Value', type: 'money' }, { key: 'actual_pct', label: 'Actual %', type: 'percent' },
        { key: 'target_pct', label: 'Target %', type: 'percent' }, { key: 'min_pct', label: 'Min %', type: 'percent' }, { key: 'max_pct', label: 'Max %', type: 'percent' },
        { key: 'difference_pct', label: 'Difference', type: 'percent' }, { key: 'state', label: 'State', type: 'text' },
      ],
      rows: await allocationVsPreference(db, accountIds, asOf),
    };
  },
});

const idOf = (req, key = 'id') => Number(req.params[key]) || 0;
const numeric = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : next('route'));
const coverageOf = (body) => ({ scope_kind: body?.scope_kind || body?.coverage?.scope_kind || 'firm', scope_id: Number(body?.scope_id ?? body?.coverage?.scope_id) || null });

const MAX_PROPOSALS = 5000;
const runGuard = asyncHandler(async (req, res, next) => { await assertRunVisible(req.db, req.user, idOf(req)); next(); });
const checkerOnly = Object.assign((req, res, next) => (hasRole(req.user, 'checker') ? next() : next(forbidden('Only a checker can approve or reject'))), { roles: ['admin', 'checker'] });

function register(router) {
  // ---- allocation preferences ----
  router.get('/models/preferences', asyncHandler(async (req, res) => res.json(await listPreferences(req.db, await visibility(req.db, req.user)))));
  router.post('/models/preferences', requireRole(...MODEL_ROLES, 'relationship_manager'), asyncHandler(async (req, res) => {
    res.status(201).json(await withTx((tx) => savePreference(tx, null, req.body, req.user)));
  }));
  router.get('/models/preferences/allocation', asyncHandler(async (req, res) => {
    const asOf = await businessDate(req.db, req.query.as_of);
    res.json({ as_of: asOf, rows: await allocationVsPreference(req.db, await accountsFromRequest(req.db, req), asOf) });
  }));
  router.get('/models/preferences/:id', numeric, asyncHandler(async (req, res) => res.json(await getPreference(req.db, idOf(req), await visibility(req.db, req.user)))));
  // savePreference and deletePreference refuse (403) a preference used by clients outside the user's coverage.
  router.put('/models/preferences/:id', numeric, requireRole(...MODEL_ROLES, 'relationship_manager'), asyncHandler(async (req, res) => {
    const saved = await withTx((tx) => savePreference(tx, idOf(req), req.body, req.user));
    res.json(await getPreference(req.db, saved.id, await visibility(req.db, req.user)));
  }));
  router.delete('/models/preferences/:id', numeric, requireRole(...MODEL_ROLES), asyncHandler(async (req, res) => {
    await withTx((tx) => deletePreference(tx, idOf(req), req.user));
    res.status(204).end();
  }));

  // ---- models ----
  router.get('/models/assignments', asyncHandler(async (req, res) => {
    const rows = await listAssignments(req.db, req.query, await visibility(req.db, req.user));
    res.json({ rows, total: rows.length, page: 1, pageSize: rows.length });
  }));
  // The model an account follows and where it stands against it (the account page tab).
  router.get('/models/for-account/:id', numeric, asyncHandler(async (req, res) => {
    if (!(await resolveAccounts(req.db, req.user, 'account', idOf(req))).length) throw notFound('Account');
    const asOf = await businessDate(req.db, req.query.as_of);
    const [row] = await driftReport(req.db, [idOf(req)], asOf);
    if (!row) throw notFound('Account');
    const model = (await modelsForAccounts(req.db, [idOf(req)], asOf)).get(idOf(req));
    res.json({ as_of: asOf, ...row, assigned_via: model?.assigned_via ?? null });
  }));
  router.get('/models', asyncHandler(async (req, res) => {
    const list = await listModels(req.db, req.query, await visibility(req.db, req.user));
    res.json(req.query.lookup ? list.rows.map((m) => ({ id: m.id, label: `${m.code} - ${m.name}` })) : list);
  }));
  router.post('/models', requireRole(...MODEL_ROLES), firmWide, asyncHandler(async (req, res) => {
    res.status(201).json(await withTx((tx) => saveModel(tx, null, req.body, req.user)));
  }));
  router.get('/models/:id', numeric, asyncHandler(async (req, res) => res.json(await getModel(req.db, idOf(req), await visibility(req.db, req.user)))));
  router.put('/models/:id', numeric, requireRole(...MODEL_ROLES), firmWide, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => saveModel(tx, idOf(req), req.body, req.user)));
  }));
  router.delete('/models/:id', numeric, requireRole(...MODEL_ROLES), firmWide, asyncHandler(async (req, res) => {
    await withTx((tx) => deleteModel(tx, idOf(req), req.user));
    res.status(204).end();
  }));
  router.post('/models/:id/versions/:versionId/clone', numeric, requireRole(...MODEL_ROLES), firmWide, asyncHandler(async (req, res) => {
    const body = req.body || {};
    res.status(201).json(await withTx((tx) => cloneVersion(tx, idOf(req), idOf(req, 'versionId'), { effective_date: body.effective_date, note: body.note }, req.user)));
  }));
  for (const [action, decision] of [['approve', 'approved'], ['reject', 'rejected']]) {
    router.post(`/models/:id/${action}`, numeric, checkerOnly, firmWide, asyncHandler(async (req, res) => {
      res.json(await withTx((tx) => decideModel(tx, idOf(req), decision, req.body?.reason, req.user)));
    }));
  }

  // ---- rebalancing ----
  // Every rebalance works on the accounts of a coverage the user may see (resolveAccounts), never on more.
  router.post('/rebalance/preview', requireRole(...REBALANCE_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const asOf = await businessDate(req.db, body.as_of);
    res.status(201).json(await withTx((tx) => previewRebalance(tx, { coverage: coverageOf(body), as_of: asOf, modelId: body.model_id ? Number(body.model_id) : null, options: body.options || {} }, req.user)));
  }));
  router.get('/rebalance/runs', asyncHandler(async (req, res) => res.json(await listRuns(req.db, req.query, req.user))));
  router.get('/rebalance/runs/:id', numeric, runGuard, asyncHandler(async (req, res) => res.json(await getRun(req.db, idOf(req)))));
  router.post('/rebalance/runs/:id/create-orders', numeric, requireRole(...REBALANCE_ROLES), runGuard, asyncHandler(async (req, res) => {
    const ids = req.body?.proposal_ids;
    if (ids !== undefined && ids !== null) {
      if (!Array.isArray(ids)) throw badRequest('proposal_ids must be a list', [{ path: 'proposal_ids', message: 'Must be a list of ids' }]);
      if (ids.length > MAX_PROPOSALS) throw badRequest(`Choose at most ${MAX_PROPOSALS} lines at a time`, [{ path: 'proposal_ids', message: `At most ${MAX_PROPOSALS}` }]);
      if (ids.some((n) => !Number.isSafeInteger(Number(n)) || Number(n) <= 0 || typeof n === 'object')) throw badRequest('proposal_ids must be a list of ids', [{ path: 'proposal_ids', message: 'Not valid' }]);
    }
    res.status(201).json(await withTx((tx) => createOrdersFromRun(tx, idOf(req), req.user, { proposalIds: ids ?? null })));
  }));
  router.post('/rebalance/runs/:id/discard', numeric, requireRole(...REBALANCE_ROLES), runGuard, asyncHandler(async (req, res) => {
    res.json(await withTx((tx) => discardRun(tx, idOf(req), req.user)));
  }));
  router.get('/rebalance/drift', asyncHandler(async (req, res) => {
    const asOf = await businessDate(req.db, req.query.as_of);
    const accountIds = await accountsFromRequest(req.db, req);
    const rows = (await driftReport(req.db, accountIds, asOf)).map(({ lines, ...r }) => (req.query.lines ? { ...r, lines } : r));
    res.json({ as_of: asOf, rows, total: rows.length });
  }));

  router.post('/rebalance/tools/raise-cash', requireRole(...REBALANCE_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const accountId = Number(body.account_id);
    if (!accountId) throw badRequest('Choose an account', [{ path: 'account_id', message: 'Required' }]);
    if (!(await resolveAccounts(req.db, req.user, 'account', accountId)).length) throw notFound('Account');
    const asOf = await businessDate(req.db, body.as_of);
    res.status(201).json(await withTx((tx) => raiseCash(tx, accountId, body.amount, { method: body.method, as_of: asOf }, req.user)));
  }));
  router.post('/rebalance/tools/swap', requireRole(...REBALANCE_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const asOf = await businessDate(req.db, body.as_of);
    res.status(201).json(await withTx((tx) => swapSecurity(tx, { coverage: coverageOf(body), from_security_id: body.from_security_id, to_security_id: body.to_security_id, pct: body.pct ?? 100, as_of: asOf }, req.user)));
  }));
  router.post('/rebalance/tools/deploy-cash', requireRole(...REBALANCE_ROLES), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const asOf = await businessDate(req.db, body.as_of);
    res.status(201).json(await withTx((tx) => deployCash(tx, {
      coverage: coverageOf(body), as_of: asOf, threshold_amount: body.threshold_amount || 0, threshold_pct: body.threshold_pct || 0, min_trade_value: body.min_trade_value || 0,
    }, req.user)));
  }));
}

export default { name: 'models', resources, register };
