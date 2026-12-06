// Rebalancing against real accounts: preview runs, proposals, order creation, drift and the cash and swap tools.

import { insert, many, one, update } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { D, Decimal, ZERO } from '../../lib/money.js';
import { getParam } from '../../lib/params.js';
import { frozenQuantity, plain, restriction, simulate } from '../constraints/evaluator.js';
import { accountContexts, securityMeta } from '../constraints/service.js';
import { OPEN_STATUSES, createOrders, openOrderTrades } from '../orders/service.js';
import { getPrices } from '../securities/prices.js';
import { holdingRule, longTermOn, termOf } from '../transactions/engine.js';
import { HOLDING_COLS, termThresholds } from '../transactions/service.js';
import { CASH_MODES, DEFAULT_OPTIONS, RESTRICTED_WEIGHT_MODES, raiseCashPlan, rebalance } from './engine.js';
import { modelsForAccounts, preferencesForAccounts } from './service.js';

const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const REASON = { rebalance: 'REBALANCE', raise_cash: 'CASH_RAISE', swap: 'MODEL_CHANGE', deploy_cash: 'DEPLOY' };

/** Clean rebalance options from a request. Unknown keys are dropped; bad values throw 400. */
export function normalizeOptions(raw = {}) {
  const errors = [];
  const out = {};
  // Only own, named keys are read: nothing inherited, and nothing the request did not literally contain.
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const input = {};
  for (const k of ['cash', 'not_in_model', 'cash_pct', 'drift_threshold', 'drift_threshold_rel', 'min_trade_value', 'min_trade_pct', 'min_trade_units', 'min_cash_amount', 'restricted_weight', 'include_accounts_with_open_orders', 'avoid_short_term_gains']) {
    if (Object.prototype.hasOwnProperty.call(source, k)) input[k] = source[k];
  }
  const number = (key, { max = null } = {}) => {
    const v = input[key];
    if (v === undefined || v === null || v === '') return;
    if (!isAmount(v) || (max !== null && D(v).gt(max))) errors.push({ path: `options.${key}`, message: max === null ? 'Must be zero or more' : `Must be between 0 and ${max}` });
    else out[key] = String(v).trim();
  };
  if (input.cash !== undefined && input.cash !== null && input.cash !== '') {
    if (!CASH_MODES.includes(input.cash)) errors.push({ path: 'options.cash', message: `Must be one of: ${CASH_MODES.join(', ')}` });
    else out.cash = input.cash;
  }
  if (input.not_in_model !== undefined && input.not_in_model !== null && input.not_in_model !== '') {
    if (!['sell', 'hold'].includes(input.not_in_model)) errors.push({ path: 'options.not_in_model', message: 'Must be sell or hold' });
    else out.not_in_model = input.not_in_model;
  }
  number('cash_pct', { max: 100 });
  number('drift_threshold', { max: 100 });
  number('min_trade_value');
  number('min_trade_pct', { max: 100 });
  number('drift_threshold_rel', { max: 100 });
  number('min_trade_units');
  number('min_cash_amount');
  if (input.restricted_weight !== undefined && input.restricted_weight !== null && input.restricted_weight !== '') {
    if (!RESTRICTED_WEIGHT_MODES.includes(input.restricted_weight)) errors.push({ path: 'options.restricted_weight', message: `Must be one of: ${RESTRICTED_WEIGHT_MODES.join(', ')}` });
    else out.restricted_weight = input.restricted_weight;
  }
  if (out.cash === 'specified_pct' && out.cash_pct === undefined) errors.push({ path: 'options.cash_pct', message: 'Say what percentage to keep in cash' });
  if (input.include_accounts_with_open_orders !== undefined) out.include_accounts_with_open_orders = input.include_accounts_with_open_orders === true || input.include_accounts_with_open_orders === 'true';
  if (input.avoid_short_term_gains !== undefined) out.avoid_short_term_gains = input.avoid_short_term_gains === true || input.avoid_short_term_gains === 'true';
  if (errors.length) throw badRequest('Some options are not valid', errors);
  return out;
}

/** The id of every account a run names: those with proposals, those in its summary, and those it skipped. */
function runAccountIds(run, proposalAccountIds) {
  const summary = run.summary ?? {};
  const skipped = Array.isArray(summary.skipped_accounts) ? summary.skipped_accounts.map((a) => a?.account_id) : [];
  const summarised = summary.accounts && typeof summary.accounts === 'object' ? Object.keys(summary.accounts) : [];
  return [...new Set([...proposalAccountIds, ...skipped, ...summarised].map(Number))];
}

/**
 * A run belongs to every account it names. A user limited to some clients gets it only when all of them are inside
 * their coverage (a run that names no account at all: only when they made it). Anything else is a 404, the same
 * answer as a run that does not exist.
 */
export async function assertRunVisible(db, user, runId) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const run = await one(db, 'select id, summary, created_by from rebalance_run where id = $1', [runId]);
  if (!run) throw notFound('Rebalance run');
  const proposals = await many(db, 'select distinct account_id from rebalance_proposal where run_id = $1', [runId]);
  const ids = runAccountIds(run, proposals.map((p) => p.account_id));
  const allowed = ids.length ? ids.every((id) => vis.accountSet.has(id)) : Number(run.created_by) === Number(user.id);
  if (!allowed) throw notFound('Rebalance run');
}

// The same rule as assertRunVisible, as SQL for the list: $a = the visible account ids, $u = the user.
const RUN_INSIDE = (a, u) => `(
  not exists (select 1 from rebalance_proposal p where p.run_id = r.id and p.account_id <> all(${a}::bigint[]))
  and not exists (select 1 from jsonb_array_elements(case when jsonb_typeof(r.summary->'skipped_accounts') = 'array' then r.summary->'skipped_accounts' else '[]'::jsonb end) e
    where not ((e->>'account_id') ~ '^[0-9]{1,18}$' and (e->>'account_id')::bigint = any(${a}::bigint[])))
  and not exists (select 1 from jsonb_object_keys(case when jsonb_typeof(r.summary->'accounts') = 'object' then r.summary->'accounts' else '{}'::jsonb end) k
    where not (k ~ '^[0-9]{1,18}$' and k::bigint = any(${a}::bigint[])))
  and (r.created_by = ${u}
    or exists (select 1 from rebalance_proposal p where p.run_id = r.id)
    or jsonb_typeof(r.summary->'skipped_accounts') = 'array' and jsonb_array_length(r.summary->'skipped_accounts') > 0
    or jsonb_typeof(r.summary->'accounts') = 'object' and r.summary->'accounts' <> '{}'::jsonb))`;

/** A non-negative decimal given as a string or a number (never an array or an object that merely prints like one). */
const isAmount = (v) => (typeof v === 'string' || typeof v === 'number') && /^\d{1,18}(\.\d{1,10})?$/.test(String(v).trim());

const chargesPct = async (db) => String(await getParam(db, 'order_est_charges_pct', '0.25'));

/** Active accounts of a coverage that the user may see. */
async function activeAccounts(db, user, coverage = {}) {
  const ids = await resolveAccounts(db, user, coverage.scope_kind || 'firm', coverage.scope_id ?? null);
  return (await many(db, "select id from account where id = any($1) and status = 'active' order by id", [ids])).map((r) => r.id);
}

async function openOrderAccounts(db, accountIds) {
  return new Set((await many(db, 'select distinct account_id from trade_order where account_id = any($1) and status = any($2)', [accountIds, OPEN_STATUSES])).map((r) => r.account_id));
}

/**
 * Open long lots of the accounts as of a date, with the term each has on that date and the date it turns long term,
 * for the engine's gain estimates and its short-term-gain limit. Exact for a past date: closures after it are ignored.
 * Derivatives are left out (their lots are not capital gains in the same way).
 * @returns { lots: Map(account_id -> Map(security_id -> [lot])), methods: Map(account_id -> lot_method) }
 */
export async function lotsForEngine(db, accountIds, asOf) {
  const lots = new Map();
  const methods = new Map((await many(db, 'select id, lot_method from account where id = any($1)', [accountIds])).map((a) => [a.id, a.lot_method || 'fifo']));
  if (!accountIds.length) return { lots, methods };
  const rows = await many(db, `
    select l.account_id, l.security_id, l.acquired_date, l.open_date, l.open_txn_id,
      (l.quantity_open - coalesce(c.quantity, 0))::numeric(24,6)::text as quantity,
      (l.cost_total - coalesce(c.cost, 0))::numeric(20,4)::text as cost, ${HOLDING_COLS}
    from tax_lot l
    join security s on s.id = l.security_id join security_type st on st.id = s.security_type_id
    left join security_subtype ss on ss.id = s.security_subtype_id
    left join lateral (select sum(c.quantity) as quantity, sum(c.cost) as cost from lot_closure c where c.tax_lot_id = l.id and c.close_date <= $2) c on true
    where l.account_id = any($1) and l.side = 'long' and l.open_date <= $2 and l.quantity_open - coalesce(c.quantity, 0) > 0
      and st.family not in ('future','option')
    order by l.account_id, l.security_id, l.acquired_date, l.open_date, l.open_txn_id, l.id`, [accountIds, asOf]);
  const thresholds = await termThresholds(db);
  for (const r of rows) {
    const rule_ = holdingRule(r, thresholds);
    if (!lots.has(r.account_id)) lots.set(r.account_id, new Map());
    const bySecurity = lots.get(r.account_id);
    if (!bySecurity.has(r.security_id)) bySecurity.set(r.security_id, []);
    bySecurity.get(r.security_id).push({
      acquired_date: r.acquired_date, open_date: r.open_date, open_txn_id: r.open_txn_id, quantity: r.quantity, cost: r.cost,
      term: termOf(r.acquired_date, asOf, rule_), long_term_on: longTermOn(r.acquired_date, rule_),
    });
  }
  return { lots, methods };
}

/** Each position of a portfolio with its lots (positions with open trades counted in lose them: they no longer match). */
function withLots(portfolio, lots, changed = new Set()) {
  if (!lots) return portfolio;
  return { ...portfolio, positions: portfolio.positions.map((p) => (changed.has(Number(p.security_id)) || !lots.get(Number(p.security_id)) ? p : { ...p, lots: lots.get(Number(p.security_id)) })) };
}

/** Everything the engine needs for a set of accounts: contexts, models, prices and classification of model securities. */
async function loadForEngine(db, accountIds, asOf, forceModelId = null) {
  const contexts = await accountContexts(db, accountIds, asOf);
  const models = await modelsForAccounts(db, accountIds, asOf, forceModelId);
  const modelSecurities = [...new Set([...models.values()].flatMap((m) => m.lines.flatMap((l) => [l.security_id, l.substitute_security_id]).filter(Boolean)))];
  const meta = await securityMeta(db, modelSecurities);
  const prices = await getPrices(db, modelSecurities, asOf);
  // A substitute is offered to the engine only while it is an active, approved security.
  const usable = (id) => { const m = meta.get(id); return m && m.active && m.approval_status === 'approved' ? m : null; };
  for (const m of models.values()) {
    m.lines = m.lines.map((l) => (l.security_id ? { ...l, ...meta.get(l.security_id), substitute: l.substitute_security_id ? usable(l.substitute_security_id) : null } : l));
  }
  return { contexts, models, prices: new Map([...prices].map(([id, p]) => [id, p.close])) };
}

async function storeRun(db, { kind, params, coverage, asOf, summary, accounts }, user) {
  const run = await insert(db, 'rebalance_run', {
    kind, params: JSON.stringify(params), scope_kind: coverage?.scope_kind || 'firm', scope_id: coverage?.scope_id ?? null, as_of: asOf,
    summary: JSON.stringify(summary), created_by: user?.id ?? null, updated_by: user?.id ?? null,
  });
  for (const a of accounts) {
    for (const l of a.lines) {
      await insert(db, 'rebalance_proposal', {
        run_id: run.id, account_id: a.account_id, security_id: l.security_id, label: l.label ?? null, current_qty: l.current_qty, current_value: l.current_value,
        current_pct: l.current_pct, target_pct: l.target_pct, target_value: l.target_value, drift_pct: l.drift_pct, price: l.price, trade_side: l.trade_side,
        trade_qty: l.trade_qty, trade_value: l.trade_value, post_pct: l.post_pct, note: l.note, skipped_reason: l.skipped_reason,
        est_gain_short: l.est_gain_short ?? null, est_gain_long: l.est_gain_long ?? null, created_by: user?.id ?? null,
      });
    }
  }
  await audit(db, user, 'rebalance_run', run.id, 'create', null, { kind, as_of: asOf, scope_kind: run.scope_kind, scope_id: run.scope_id, accounts: accounts.length, totals: summary?.totals ?? null });
  return getRun(db, run.id);
}

const sumOf = (accounts, key) => f4(accounts.reduce((s, a) => s.plus(D(a.totals?.[key])), ZERO));
const runSummary = (accounts, skipped) => {
  const total = accounts.reduce((s, a) => s.plus(D(a.totals.total_value)), ZERO);
  const traded = accounts.reduce((s, a) => s.plus(D(a.totals.sell_value)).plus(D(a.totals.buy_value)), ZERO);
  return {
    accounts: Object.fromEntries(accounts.map((a) => [a.account_id, { model_id: a.model_id ?? null, model_name: a.model_name ?? null, effective_date: a.effective_date ?? null, cash: a.cash, totals: a.totals }])),
    skipped_accounts: skipped,
    totals: {
      accounts: accounts.length, total_value: f4(total), sell_value: sumOf(accounts, 'sell_value'), buy_value: sumOf(accounts, 'buy_value'), est_charges: sumOf(accounts, 'est_charges'),
      cash_before: sumOf(accounts, 'cash_before'), cash_after: sumOf(accounts, 'cash_after'), turnover_pct: total.gt(0) ? f4(traded.times(100).div(total)) : f4(0),
      trades: accounts.reduce((n, a) => n + a.totals.trades, 0), skipped: accounts.reduce((n, a) => n + a.totals.skipped, 0),
      est_gain_short: sumOf(accounts, 'est_gain_short'), est_gain_long: sumOf(accounts, 'est_gain_long'),
    },
  };
};

/**
 * Work out a rebalance for every active account in a coverage and store it as a draft run with its proposals.
 * Nothing is ordered until createOrdersFromRun.
 *
 * Each account uses the model assigned to it (see modelsForAccounts) unless `modelId` forces one. Holdings, cash and
 * prices are as of `as_of`; the account's no-buy, no-sell and freeze rules and the estimated charges parameter are
 * applied. Accounts without a model, and (unless `options.include_accounts_with_open_orders`) accounts that still
 * have open orders, are left out and listed in `summary.skipped_accounts` with the reason.
 *
 * @param input { coverage: { scope_kind, scope_id }, as_of, modelId?, options?: { cash: 'to_model' | 'keep_current' |
 *   'fully_invest' | 'specified_pct', cash_pct, drift_threshold, min_trade_value, min_trade_pct, not_in_model: 'sell' | 'hold',
 *   include_accounts_with_open_orders } }
 * @returns the run from getRun(): { id, kind, status: 'draft', as_of, params, summary: { totals, skipped_accounts },
 *   accounts: [{ account_id, account_code, account_name, model_id, model_name, cash, totals, lines: [proposal rows] }] }
 */
export async function previewRebalance(db, { coverage = {}, as_of, modelId = null, options = {} } = {}, user) {
  if (!as_of) throw badRequest('Give the date to rebalance as of', [{ path: 'as_of', message: 'Required' }]);
  const opts = normalizeOptions(options);
  if (modelId) {
    const m = await one(db, 'select id, active, approval_status from model where id = $1', [modelId]);
    if (!m) throw badRequest('Choose a model', [{ path: 'model_id', message: 'Not found' }]);
    if (!m.active || m.approval_status !== 'approved') throw rule('This model is not approved and active, so it cannot be used to rebalance');
  }
  const accountIds = await activeAccounts(db, user, coverage);
  const { contexts, models, prices } = await loadForEngine(db, accountIds, as_of, modelId);
  const busy = opts.include_accounts_with_open_orders ? new Set() : await openOrderAccounts(db, accountIds);
  const charges = await chargesPct(db);
  const pending = opts.include_accounts_with_open_orders ? await openOrderTrades(db, accountIds) : new Map();
  const { lots, methods } = await lotsForEngine(db, accountIds, as_of);
  const accounts = [];
  const skipped = [];
  for (const id of accountIds) {
    const ctx = contexts.get(id);
    const model = models.get(id);
    const who = { account_id: id, account_code: ctx.account.code, account_name: ctx.account.name };
    if (!model) { skipped.push({ ...who, reason: 'No approved model is assigned to this account' }); continue; }
    if (busy.has(id)) { skipped.push({ ...who, reason: 'The account has open orders. Finish or cancel them first' }); continue; }
    // Open orders are counted as if they had been dealt, so the plan tops up what is still missing instead of
    // proposing the same trades a second time.
    const open = pending.get(id) ?? [];
    const simulated = open.length ? simulate(ctx.portfolio, open) : ctx.portfolio;
    const portfolio = withLots(simulated, lots.get(id), new Set(open.map((t) => Number(t.security_id))));
    const result = rebalance(portfolio, model, prices, { ...opts, charges_pct: charges, rules: ctx.rules, lot_method: methods.get(id) ?? 'fifo' });
    if (open.length) result.totals.open_orders = open.length;
    accounts.push({ account_id: id, model_id: model.model_id, model_name: model.model_name, effective_date: model.effective_date, ...result });
  }
  return storeRun(db, { kind: 'rebalance', params: { options: { ...DEFAULT_OPTIONS, ...opts, rules: undefined, lot_method: undefined, charges_pct: charges }, model_id: modelId }, coverage, asOf: as_of, summary: runSummary(accounts, skipped), accounts }, user);
}

const RUN_SQL = 'select r.*, u.name as created_by_name from rebalance_run r left join app_user u on u.id = r.created_by';

/**
 * Runs, newest first. Filters: status, kind. With `user`, a user limited to some clients gets only the runs whose
 * every account is inside their coverage (see assertRunVisible).
 */
export async function listRuns(db, filters = {}, user = null) {
  const where = [];
  const params = [];
  const single = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
  for (const k of ['status', 'kind']) if (filters[k]) { params.push(String(single(filters[k]))); where.push(`r.${k} = $${params.length}`); }
  const vis = await visibility(db, user);
  if (vis.restricted) {
    params.push(vis.accountIds, user.id);
    where.push(RUN_INSIDE(`$${params.length - 1}`, `$${params.length}`));
  }
  const rows = await many(db, `${RUN_SQL} ${where.length ? `where ${where.join(' and ')}` : ''} order by r.id desc limit 200`, params);
  return { rows: rows.map(({ summary, ...r }) => ({ ...r, totals: summary?.totals ?? null, skipped_accounts: (summary?.skipped_accounts ?? []).length })), total: rows.length, page: 1, pageSize: rows.length };
}

/** A run with its proposals grouped by account. */
export async function getRun(db, id) {
  const run = await one(db, `${RUN_SQL} where r.id = $1`, [id]);
  if (!run) throw notFound('Rebalance run');
  const proposals = await many(db, `
    select p.*, s.code as security_code, s.name as security_name, a.code as account_code, a.name as account_name
    from rebalance_proposal p join account a on a.id = p.account_id left join security s on s.id = p.security_id
    where p.run_id = $1 order by a.code, p.id`, [id]);
  const accounts = new Map();
  for (const p of proposals) {
    if (!accounts.has(p.account_id)) {
      accounts.set(p.account_id, { account_id: p.account_id, account_code: p.account_code, account_name: p.account_name, ...(run.summary?.accounts?.[p.account_id] ?? {}), lines: [] });
    }
    accounts.get(p.account_id).lines.push(p);
  }
  const { accounts: _perAccount, ...summary } = run.summary ?? {};
  return { ...run, summary, accounts: [...accounts.values()] };
}

/**
 * Turn a draft run's proposals into orders: one createOrders call, one batch, source 'rebalance', source_ref = the
 * run id, reason by the kind of run. `proposalIds` limits it to the lines the user kept; lines without a trade are
 * ignored. The orders get their normal pre-trade checks and start as drafts. The run becomes `orders_created`.
 * @returns { run, orders, batch_id }
 */
export async function createOrdersFromRun(db, runId, user, { proposalIds = null } = {}) {
  const run = await one(db, 'select * from rebalance_run where id = $1 for update', [runId]);
  if (!run) throw notFound('Rebalance run');
  if (run.status !== 'draft') throw rule(run.status === 'discarded' ? 'This run was discarded' : 'Orders were already created from this run');
  const wanted = proposalIds ? new Set(proposalIds.map(Number)) : null;
  if (wanted) {
    // Every line asked for must be a line of this run: an id from another run is refused, not quietly dropped.
    const own = new Set((await many(db, 'select id from rebalance_proposal where run_id = $1', [runId])).map((p) => p.id));
    if ([...wanted].some((id) => !own.has(id))) throw badRequest('Some of these lines are not part of this run', [{ path: 'proposal_ids', message: 'Not a line of this run' }]);
  }
  const proposals = (await many(db, 'select * from rebalance_proposal where run_id = $1 and trade_side is not null and trade_qty > 0 order by id', [runId]))
    .filter((p) => !wanted || wanted.has(p.id));
  if (!proposals.length) throw rule('There are no trades to turn into orders');
  const orders = await createOrders(db, proposals.map((p) => ({
    account_id: p.account_id, security_id: p.security_id, side: p.trade_side, quantity: p.trade_qty, reason: REASON[run.kind], source: 'rebalance', source_ref: String(run.id),
    note: `${run.kind === 'rebalance' ? 'Rebalance' : run.kind.replace('_', ' ')} run ${run.id}`,
  })), user);
  const batchId = orders[0].batch_id ?? null;
  for (let i = 0; i < proposals.length; i += 1) await db.query('update rebalance_proposal set order_id = $2 where id = $1', [proposals[i].id, orders[i].id]);
  await update(db, 'rebalance_run', runId, { status: 'orders_created', batch_id: batchId, updated_by: user?.id ?? null });
  await audit(db, user, 'rebalance_run', runId, 'create_orders', { status: 'draft' }, { status: 'orders_created', batch_id: batchId, orders: orders.length });
  return { run: await getRun(db, runId), orders, batch_id: batchId };
}

export async function discardRun(db, runId, user) {
  const run = await one(db, 'select * from rebalance_run where id = $1 for update', [runId]);
  if (!run) throw notFound('Rebalance run');
  if (run.status !== 'draft') throw rule('Only a draft run can be discarded');
  await update(db, 'rebalance_run', runId, { status: 'discarded', updated_by: user?.id ?? null });
  await audit(db, user, 'rebalance_run', runId, 'discard', { status: 'draft' }, { status: 'discarded' });
  return getRun(db, runId);
}

/**
 * How far each account is from its model, furthest first.
 * @returns [{ account_id, account_code, account_name, model_id, model_name, effective_date, net_value,
 *   total_abs_drift_pct (sum of |current % - target %| over every security and cash), max_drift_pct, max_drift_name,
 *   cash_pct, target_cash_pct, lines }]  Accounts without a model come last with model_id null.
 */
export async function driftReport(db, accountIds, asOf) {
  const { contexts, models, prices } = await loadForEngine(db, accountIds, asOf);
  const rows = [];
  for (const id of accountIds) {
    const ctx = contexts.get(id);
    if (!ctx) continue;
    const model = models.get(id);
    const base = { account_id: id, account_code: ctx.account.code, account_name: ctx.account.name, net_value: ctx.portfolio.net_value };
    if (!model) { rows.push({ ...base, model_id: null, model_name: null, effective_date: null, total_abs_drift_pct: null, max_drift_pct: null, max_drift_name: null, cash_pct: null, target_cash_pct: null, lines: [] }); continue; }
    const r = rebalance(ctx.portfolio, model, prices, {});
    const worst = r.lines.reduce((w, l) => (!w || D(l.drift_pct).abs().gt(D(w.drift_pct).abs()) ? l : w), null);
    rows.push({
      ...base, model_id: model.model_id, model_name: model.model_name, effective_date: model.effective_date, total_abs_drift_pct: r.totals.total_abs_drift_pct,
      max_drift_pct: worst ? worst.drift_pct : f4(0), max_drift_name: worst ? worst.security_name ?? worst.label : null,
      cash_pct: r.cash.current_pct, target_cash_pct: r.cash.target_pct, cash_drift_pct: f4(D(r.cash.current_pct).minus(D(r.cash.target_pct))),
      lines: r.lines.map(({ trade_side, trade_qty, trade_value, post_qty, post_value, post_pct, note, skipped_reason, ...l }) => l),
    });
  }
  return rows.sort((a, b) => (a.model_id === null) - (b.model_id === null) || D(b.total_abs_drift_pct).cmp(D(a.total_abs_drift_pct)) || a.account_id - b.account_id);
}

/** Actual asset allocation of each account against its allocation preference: one row per account and asset class. */
export async function allocationVsPreference(db, accountIds, asOf) {
  const contexts = await accountContexts(db, accountIds, asOf);
  const prefs = await preferencesForAccounts(db, accountIds, asOf);
  const classes = await many(db, 'select id, code, name from asset_class order by sort_order, id');
  const rows = [];
  for (const id of accountIds) {
    const ctx = contexts.get(id);
    if (!ctx) continue;
    const pref = prefs.get(id);
    const net = D(ctx.portfolio.net_value);
    const value = new Map();
    for (const p of ctx.portfolio.positions) value.set(p.asset_class_id, (value.get(p.asset_class_id) ?? ZERO).plus(D(p.market_value)));
    for (const c of classes) {
      const line = pref?.lines.find((l) => l.asset_class_id === c.id);
      const v = (value.get(c.id) ?? ZERO).plus(c.code === 'CASH' ? D(ctx.portfolio.cash) : ZERO);
      if (v.isZero() && !line) continue;
      const actual = net.gt(0) ? v.times(100).div(net) : null;
      let state = line ? 'Within range' : 'No target';
      if (line && actual) {
        if (line.min_pct !== null && actual.lt(D(line.min_pct))) state = 'Below minimum';
        else if (line.max_pct !== null && actual.gt(D(line.max_pct))) state = 'Above maximum';
      }
      rows.push({
        account_id: id, account_code: ctx.account.code, account_name: ctx.account.name, preference: pref?.name ?? null, asset_class: c.name, value: f4(v),
        actual_pct: actual ? f4(actual) : null, target_pct: line?.target_pct ?? null, min_pct: line?.min_pct ?? null, max_pct: line?.max_pct ?? null,
        difference_pct: line && actual ? f4(actual.minus(D(line.target_pct))) : null, state,
      });
    }
  }
  return rows;
}

// ---- tools ----

/**
 * Suggest sells that raise `amount` of cash in one account and store them as a draft run (kind 'raise_cash').
 * @param options { method: 'pro_rata' | 'overweight_first' (against the account's model), as_of }
 * @returns the run (see getRun); `accounts[0].totals` has requested, raised and shortfall
 */
export async function raiseCash(db, accountId, amount, options = {}, user = null) {
  if (!isAmount(amount) || !D(amount).gt(0)) throw badRequest('Give the amount to raise', [{ path: 'amount', message: 'Must be more than zero' }]);
  const method = options.method === undefined || options.method === null || options.method === '' ? 'pro_rata' : options.method;
  if (!['pro_rata', 'overweight_first'].includes(method)) throw badRequest('Choose how to pick what to sell', [{ path: 'method', message: 'Must be pro_rata or overweight_first' }]);
  const asOf = options.as_of;
  const { contexts, models } = await loadForEngine(db, [Number(accountId)], asOf);
  const ctx = contexts.get(Number(accountId));
  if (!ctx) throw notFound('Account');
  const targets = new Map();
  const model = models.get(ctx.account.id);
  if (method === 'overweight_first') {
    if (!model) throw rule('This account has no approved model, so overweight positions cannot be worked out. Use the pro-rata method');
    for (const l of rebalance(ctx.portfolio, model, {}, {}).lines) if (l.security_id) targets.set(l.security_id, l.target_value);
  }
  const plan = raiseCashPlan(ctx.portfolio, amount, {}, { method, targets, rules: ctx.rules, charges_pct: await chargesPct(db) });
  const accounts = [{ account_id: ctx.account.id, model_id: model?.model_id ?? null, model_name: model?.model_name ?? null, ...plan }];
  return storeRun(db, { kind: 'raise_cash', params: { amount: f4(amount), method }, coverage: { scope_kind: 'account', scope_id: ctx.account.id }, asOf, summary: runSummary(accounts, []), accounts }, user);
}

/**
 * Propose replacing one security with another in every account of the coverage that holds the first: sell `pct`
 * percent of the holding and buy the other with the proceeds after estimated charges. Stored as a draft run (kind 'swap').
 * A no-sell rule on the first or a no-buy rule on the second leaves that account's lines with a reason; frozen
 * quantity is kept.
 * @param input { coverage, from_security_id, to_security_id, pct (1-100, default 100), as_of }
 */
export async function swapSecurity(db, { coverage = {}, from_security_id, to_security_id, pct = 100, as_of } = {}, user = null) {
  const errors = [];
  if (!from_security_id) errors.push({ path: 'from_security_id', message: 'Choose the security to sell' });
  if (!to_security_id) errors.push({ path: 'to_security_id', message: 'Choose the security to buy' });
  if (from_security_id && Number(from_security_id) === Number(to_security_id)) errors.push({ path: 'to_security_id', message: 'Must be a different security' });
  if (!isAmount(pct) || !D(pct).gt(0) || D(pct).gt(100)) errors.push({ path: 'pct', message: 'Must be more than 0 and at most 100' });
  for (const [path, v] of [['from_security_id', from_security_id], ['to_security_id', to_security_id]]) {
    if (v && (!Number.isSafeInteger(Number(v)) || Number(v) <= 0 || typeof v === 'object')) errors.push({ path, message: 'Not found' });
  }
  if (errors.length) throw badRequest('Some fields are not valid', errors);
  const meta = await securityMeta(db, [from_security_id, to_security_id]);
  const from = meta.get(Number(from_security_id));
  const to = meta.get(Number(to_security_id));
  if (!from || !to) throw badRequest('Choose both securities', [{ path: from ? 'to_security_id' : 'from_security_id', message: 'Not found' }]);
  const toPrice = (await getPrices(db, [to.security_id], as_of)).get(to.security_id)?.close ?? null;
  const accountIds = await activeAccounts(db, user, coverage);
  const contexts = await accountContexts(db, accountIds, as_of);
  const charges = D(await chargesPct(db)).div(100);
  const step = (m) => (m.security_family === 'fund' ? new Decimal('0.001') : Decimal.max(D(m.lot_size), 1));
  const down = (q, s) => q.div(s).toDecimalPlaces(10).floor().times(s);
  const accounts = [];
  for (const ctx of contexts.values()) {
    const held = ctx.portfolio.positions.find((p) => p.security_id === from.security_id);
    if (!held || !D(held.quantity).gt(0)) continue;
    const total = ctx.portfolio.positions.reduce((s, p) => s.plus(D(p.market_value)), D(ctx.portfolio.cash));
    const share = (v) => (total.gt(0) ? f4(D(v).times(100).div(total)) : f4(0));
    const other = ctx.portfolio.positions.find((p) => p.security_id === to.security_id);
    const qty = D(held.quantity);
    const unit = held.price === null ? null : D(held.price).times(D(held.multiplier));
    const sell = { side: null, qty: ZERO, value: ZERO, reason: null, note: null };
    const buy = { side: null, qty: ZERO, value: ZERO, reason: null, note: null };
    const noSell = restriction(ctx.rules, held, 'sell');
    const noBuy = restriction(ctx.rules, to, 'buy');
    if (noSell) sell.reason = `On the no-sell list${noSell.note ? ` (${noSell.note})` : ''}`;
    else if (noBuy) sell.reason = `${to.security_name} is on the no-buy list, so nothing is sold`;
    else if (!unit) sell.reason = 'No price, so no trade can be sized';
    else if (!toPrice) sell.reason = `${to.security_name} has no price, so nothing is sold`;
    else {
      const frozen = frozenQuantity(ctx.rules, from.security_id);
      const want = D(pct).eq(100) ? qty : down(qty.times(D(pct)).div(100), step(from));
      const can = Decimal.max(ZERO, qty.minus(frozen));
      sell.qty = want.gt(can) ? down(can, step(from)) : want;
      if (want.gt(can)) sell.note = `Limited to ${plain(sell.qty, 6)}: ${plain(frozen, 6)} are frozen`;
      if (!sell.qty.gt(0)) sell.reason = frozen.gt(0) ? `${plain(frozen, 6)} are frozen and may not be sold` : 'Smaller than one unit';
      else { sell.side = 'sell'; sell.value = sell.qty.times(unit); }
    }
    if (noBuy) buy.reason = `On the no-buy list${noBuy.note ? ` (${noBuy.note})` : ''}`;
    else if (!sell.side) buy.reason = 'Nothing is sold, so nothing is bought';
    else {
      const toUnit = D(toPrice).times(D(to.multiplier));
      buy.qty = down(sell.value.times(D(1).minus(charges)).div(charges.plus(1)).div(toUnit), step(to));
      if (!buy.qty.gt(0)) buy.reason = 'The proceeds do not buy one unit';
      else { buy.side = 'buy'; buy.value = buy.qty.times(toUnit); }
    }
    const row = (m, pos, t, sign, price) => {
      const value = D(pos?.market_value);
      return {
        security_id: m.security_id, label: null, current_qty: f6(pos?.quantity), price: price === null ? null : f6(price), current_value: f4(value), current_pct: share(value),
        target_pct: null, target_value: null, drift_pct: null, trade_side: t.side, trade_qty: t.side ? f6(t.qty) : null, trade_value: t.side ? f4(t.value) : null,
        post_pct: share(value.plus(t.value.times(sign))), note: t.note, skipped_reason: t.reason,
      };
    };
    const estCharges = sell.value.plus(buy.value).times(charges);
    const cashAfter = D(ctx.portfolio.cash).plus(sell.value).minus(buy.value).minus(estCharges);
    accounts.push({
      account_id: ctx.account.id, lines: [row(from, held, sell, -1, held.price), row(to, other, buy, 1, toPrice)],
      cash: { current_value: f4(ctx.portfolio.cash), current_pct: share(ctx.portfolio.cash), target_pct: null, target_value: null, post_value: f4(cashAfter), post_pct: share(cashAfter) },
      totals: {
        total_value: f4(total), sell_value: f4(sell.value), buy_value: f4(buy.value), est_charges: f4(estCharges), turnover_pct: share(sell.value.plus(buy.value)),
        cash_before: f4(ctx.portfolio.cash), cash_after: f4(cashAfter), cash_before_pct: share(ctx.portfolio.cash), cash_after_pct: share(cashAfter), target_cash_pct: null,
        trades: (sell.side ? 1 : 0) + (buy.side ? 1 : 0), skipped: (sell.reason ? 1 : 0) + (buy.reason ? 1 : 0),
      },
    });
  }
  return storeRun(db, { kind: 'swap', params: { from_security_id: from.security_id, from_name: from.security_name, to_security_id: to.security_id, to_name: to.security_name, pct: String(pct) }, coverage, asOf: as_of, summary: runSummary(accounts, []), accounts }, user);
}

/**
 * Invest idle cash according to each account's model: buys only, sized to the cash above the model's cash weight.
 * An account is included when that spare cash is more than `threshold_amount` and more than `threshold_pct` of its
 * value. Stored as a draft run (kind 'deploy_cash'). Accounts without a model or with open orders are listed as skipped.
 * @param input { coverage, as_of, threshold_amount = 0, threshold_pct = 0, min_trade_value = 0 }
 */
export async function deployCash(db, { coverage = {}, as_of, threshold_amount = 0, threshold_pct = 0, min_trade_value = 0 } = {}, user = null) {
  for (const [k, v] of Object.entries({ threshold_amount, threshold_pct, min_trade_value })) {
    if (!isAmount(v)) throw badRequest('Some fields are not valid', [{ path: k, message: 'Must be zero or more' }]);
  }
  const accountIds = await activeAccounts(db, user, coverage);
  const { contexts, models, prices } = await loadForEngine(db, accountIds, as_of);
  const busy = await openOrderAccounts(db, accountIds);
  const charges = await chargesPct(db);
  const accounts = [];
  const skipped = [];
  for (const id of accountIds) {
    const ctx = contexts.get(id);
    const model = models.get(id);
    const who = { account_id: id, account_code: ctx.account.code, account_name: ctx.account.name };
    if (!model) { skipped.push({ ...who, reason: 'No approved model is assigned to this account' }); continue; }
    if (busy.has(id)) { skipped.push({ ...who, reason: 'The account has open orders. Finish or cancel them first' }); continue; }
    const result = rebalance(ctx.portfolio, model, prices, { sides: 'buys_only', not_in_model: 'hold', min_trade_value, charges_pct: charges, rules: ctx.rules });
    const spare = D(result.cash.current_value).minus(D(result.cash.target_value));
    const sparePct = D(result.cash.current_pct).minus(D(result.cash.target_pct));
    if (!spare.gt(D(threshold_amount)) || !sparePct.gt(D(threshold_pct))) continue;
    accounts.push({ account_id: id, model_id: model.model_id, model_name: model.model_name, effective_date: model.effective_date, ...result });
  }
  return storeRun(db, { kind: 'deploy_cash', params: { threshold_amount: String(threshold_amount), threshold_pct: String(threshold_pct), min_trade_value: String(min_trade_value) }, coverage, asOf: as_of, summary: runSummary(accounts, skipped), accounts }, user);
}
