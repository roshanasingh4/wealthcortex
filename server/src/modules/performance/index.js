// Performance routes and composite resources. Calculations are in returns.js (pure) and service.js.

import { stringify } from 'csv-stringify/sync';
import { requireRole } from '../../auth.js';
import { one } from '../../db.js';
import { asyncHandler, badRequest, notFound, rule } from '../../http.js';
import { assertScopeVisible, requireUnrestricted, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { accountsFromRequest, coverageSchema, resolveAccounts } from '../../lib/coverage.js';
import { addDays, addYears, daysBetween, fyStart, isDate } from '../../lib/dates.js';
import { downloadHeaders, safeRows } from '../../lib/safeCell.js';
import { AUDIT_COLUMNS } from './reports.js';
import {
  COMPOSITE_WEIGHTINGS, COMPOSITE_YEARS, DEVIATIONS, FREQUENCIES, METHOD_LABELS, METHODS, RISK_FREQUENCIES, SEGMENT_LEVELS, assertCompositeVisible, attribution,
  bySegment, chartSeries, compositeAnnual, compositeMonthly, computeReturns, contribution, dailyAudit, defaultMethod, ensurePerformanceParams, inceptionOpen,
  periodHistory, periodTable, processingDate, readSeries, riskSummary, runPerformanceBatch,
} from './service.js';

export * from './service.js';
export * as returns from './returns.js';

const MAX_DAYS = 3660;
const MAX_WEIGHTS = 200;
const CLIENT_SCOPES = ['account', 'owner', 'family_group'];
const truthy = (v) => ['true', '1'].includes(String(v));
const dateOr = (value, name) => {
  if (value === undefined || value === null || value === '') return null;
  if (!isDate(value)) throw badRequest(`${name} must be a date (YYYY-MM-DD)`, [{ path: name, message: 'Not a date' }]);
  return value;
};

/** Coverage, dates and options common to every read route. `from` is the opening valuation date. */
async function context(req, source = req.query) {
  const accountIds = await accountsFromRequest(req.db, req, source);
  const asOf = dateOr(source.as_of, 'as_of');
  const to = dateOr(source.to, 'to') ?? asOf ?? await processingDate(req.db);
  const from = dateOr(source.from, 'from') ?? addDays(fyStart(to), -1);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  if (daysBetween(from, to) > MAX_DAYS) throw badRequest('Choose a period of at most ten years', [{ path: 'from', message: 'Range too long' }]);
  if (source.method && !METHODS.includes(source.method)) throw badRequest(`method must be one of ${METHODS.join(', ')}`, [{ path: 'method', message: 'Unknown return method' }]);
  return { accountIds, asOf: asOf ?? to, from, to, method: source.method || undefined, beforeExpenses: truthy(source.before_expenses) };
}

const money = (key, label) => ({ key, label, type: 'money' });
const percent = (key, label) => ({ key, label, type: 'percent' });
const SEGMENT_COLUMNS = [
  { key: 'label', label: 'Segment' }, money('begin_value', 'Opening value'), money('net_flow', 'Net purchases'), money('end_value', 'Closing value'),
  money('gain', 'Gain'), percent('return_pct', 'Return %'), percent('avg_weight_pct', 'Average weight %'), percent('contribution_pct', 'Contribution %'),
];

const text = (name, label, extra = {}) => ({ name, label, type: 'text', ...extra });

async function checkMember(db, data, { existing, user }) {
  const row = { ...(existing || {}), ...data };
  // A user limited to some clients may only work on a composite that is theirs (see COMPOSITE_SCOPE).
  if (row.composite_id) await assertCompositeVisible(db, user, row.composite_id, { orOwnEmpty: true });
  if (row.exit_date && row.exit_date < row.entry_date) {
    throw badRequest('The exit date must not be before the entry date', [{ path: 'exit_date', message: 'Before the entry date' }]);
  }
  const clash = await one(db, `
    select id from composite_member
    where composite_id = $1 and account_id = $2 and id <> $3
      and entry_date <= coalesce($5::date, 'infinity'::date) and coalesce(exit_date, 'infinity'::date) >= $4::date limit 1`,
  [row.composite_id, row.account_id, existing?.id ?? 0, row.entry_date, row.exit_date ?? null]);
  if (clash) throw rule('This account is already a member of the composite for part of that time', [{ path: 'entry_date', message: 'Overlaps another membership' }]);
}

// Per-client isolation (lib/crud.js `scope`). A composite is a set of client accounts reported as one return, so a
// user limited to some clients sees a composite only when every member account is theirs (or it is an empty one
// they created themselves). Members are isolated by their account_id, which lib/crud.js works out by itself.
const COMPOSITE_SCOPE = {
  where: (vis, add, alias) => {
    const accounts = add(vis.accountIds);
    const member = `select 1 from composite_member cm where cm.composite_id = ${alias}.id`;
    return `((exists (${member}) and not exists (${member} and not (cm.account_id = any(${accounts}::bigint[]))))
      or (${alias}.created_by = ${add(vis.userId)} and not exists (${member})))`;
  },
};

/** One of a fixed list, or 400 with the list. */
function oneOf(value, list, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!list.includes(value)) throw badRequest(`${name} must be one of ${list.join(', ')}`, [{ path: name, message: 'Not one of the choices' }]);
  return value;
}

async function checkComposite(db, data) {
  if (data.minimum_assets !== undefined && data.minimum_assets !== null && Number(data.minimum_assets) < 0) {
    throw badRequest('The minimum account size cannot be negative', [{ path: 'minimum_assets', message: 'Enter zero or more, or leave it empty' }]);
  }
  if (data.dispersion_min_accounts !== undefined && data.dispersion_min_accounts !== null && Number(data.dispersion_min_accounts) < 2) {
    throw badRequest('Dispersion needs at least two accounts', [{ path: 'dispersion_min_accounts', message: 'Enter 2 or more' }]);
  }
}

const resources = [
  {
    name: 'composites', table: 'composite', label: 'Composite', group: 'Portfolio', hidden: true, searchFields: ['code', 'name'], defaultSort: 'code',
    writeRoles: ['admin', 'operations', 'fund_manager'], scope: COMPOSITE_SCOPE, beforeSave: checkComposite,
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies' },
      { name: 'benchmark_id', label: 'Benchmark', type: 'ref', resource: 'benchmarks' },
      { name: 'inception_date', label: 'Inception date', type: 'date', help: 'Leave empty to start at the first entry date' },
      {
        name: 'membership_rule', label: 'Accounts count', type: 'select', default: 'daily', list: false,
        options: [{ value: 'daily', label: 'From the entry date to the exit date' }, { value: 'full_months', label: 'For full calendar months only' }],
      },
      { name: 'minimum_assets', label: 'Minimum account size', type: 'decimal', list: false, help: 'An account below this at the start of a month is left out for that month' },
      { name: 'dispersion_min_accounts', label: 'Accounts needed to show dispersion', type: 'integer', default: 6, list: false },
      { name: 'description', label: 'Description', type: 'textarea', list: false },
      { name: 'active', label: 'Active', type: 'boolean', default: true },
    ],
  },
  {
    name: 'composite-members', table: 'composite_member', label: 'Composite member', group: 'Portfolio', hidden: true, labelField: 'entry_date', defaultSort: 'entry_date',
    writeRoles: ['admin', 'operations', 'fund_manager'], beforeSave: checkMember,
    fields: [
      { name: 'composite_id', label: 'Composite', type: 'ref', resource: 'composites', required: true },
      { name: 'account_id', label: 'Account', type: 'ref', resource: 'accounts', required: true },
      { name: 'entry_date', label: 'Entry date', type: 'date', required: true },
      { name: 'exit_date', label: 'Exit date', type: 'date', help: 'Last day the account counts towards the composite' },
    ],
  },
];

function parseWeights(value) {
  if (value === undefined || value === null || value === '') return null;
  let list = value;
  if (typeof value === 'string') {
    try { list = JSON.parse(value); } catch { throw badRequest('benchmark_weights must be a JSON list', [{ path: 'benchmark_weights', message: 'Not valid JSON' }]); }
  }
  if (!Array.isArray(list)) throw badRequest('benchmark_weights must be a list', [{ path: 'benchmark_weights', message: 'Not a list' }]);
  if (list.length > MAX_WEIGHTS) throw badRequest(`Give at most ${MAX_WEIGHTS} benchmark weights`, [{ path: 'benchmark_weights', message: 'Too many' }]);
  const number = (v, re) => (typeof v === 'string' || typeof v === 'number') && re.test(String(v));
  const blank = (v) => v === undefined || v === null || v === '';
  // Only the known fields of each entry are passed on, as short text and bounded numbers.
  return list.map((w) => {
    if (!w || typeof w !== 'object' || typeof w.asset_class_code !== 'string' || !/^[\w.-]{1,40}$/.test(w.asset_class_code) || !number(w.weight, /^\d{1,9}(\.\d{1,10})?$/)) {
      throw badRequest('Each benchmark weight needs an asset_class_code and a weight', [{ path: 'benchmark_weights', message: 'Needs asset_class_code and weight' }]);
    }
    if (!blank(w.return) && !number(w.return, /^-?\d{1,6}(\.\d{1,12})?$/)) {
      throw badRequest('A benchmark return must be a number (a fraction, 0.05 = 5%)', [{ path: 'benchmark_weights', message: 'Bad return' }]);
    }
    if (!blank(w.benchmark_id) && !number(w.benchmark_id, /^\d{1,15}$/)) {
      throw badRequest('benchmark_id is not valid', [{ path: 'benchmark_weights', message: 'Bad benchmark_id' }]);
    }
    return {
      asset_class_code: w.asset_class_code, weight: String(w.weight),
      ...(blank(w.return) ? {} : { return: String(w.return) }), ...(blank(w.benchmark_id) ? {} : { benchmark_id: Number(w.benchmark_id) }),
    };
  });
}

export default {
  name: 'performance',
  resources,
  async register(router, ctx) {
    await ensurePerformanceParams(ctx.db);

    // Period table plus the chart of portfolio index against benchmark index (both 100 at chart_from).
    router.get('/performance/summary', asyncHandler(async (req, res) => {
      const c = await context(req);
      const table = await periodTable(req.db, c.accountIds, c.asOf, c);
      let chartFrom = dateOr(req.query.chart_from, 'chart_from');
      const chartTo = dateOr(req.query.chart_to, 'chart_to') ?? c.asOf;
      if (!chartFrom) {
        chartFrom = addYears(chartTo, -1);
        const first = table.inception_date ? addDays(table.inception_date, -1) : null;
        if (first && first > chartFrom && first < chartTo) chartFrom = first;
      }
      if (chartFrom > chartTo) throw badRequest('chart_from must not be after chart_to', [{ path: 'chart_from', message: 'After chart_to' }]);
      if (daysBetween(chartFrom, chartTo) > MAX_DAYS) throw badRequest('Choose a chart period of at most ten years', [{ path: 'chart_from', message: 'Range too long' }]);
      // Without a benchmark id the chart follows the accounts' benchmark, chained where it changed (as the table does).
      const chart = await chartSeries(req.db, c.accountIds, chartFrom, chartTo, { beforeExpenses: c.beforeExpenses });
      res.json({
        ...table, accounts: c.accountIds.length, default_method: await defaultMethod(req.db),
        methods: METHODS.map((value) => ({ value, label: METHOD_LABELS[value] })),
        chart: { from: chart.from, to: chart.to, rows: chart.rows },
      });
    }));

    router.get('/performance/returns', asyncHandler(async (req, res) => {
      const c = await context(req);
      const r = await computeReturns(req.db, c.accountIds, c);
      res.json({
        ...r,
        columns: [
          { key: 'account_code', label: 'Account' }, { key: 'account_name', label: 'Name' }, money('begin_value', 'Opening value'),
          money('net_flow', 'Net capital flow'), money('expenses', 'Expenses'), money('end_value', 'Closing value'), money('gain', 'Gain'),
          percent('return_pct', 'Return %'), percent('net_return_pct', 'After expenses %'), percent('gross_return_pct', 'Before expenses %'),
        ],
      });
    }));

    // ?frequency=monthly (default) | quarterly | yearly (financial years) | calendar_yearly; ?since_inception=true
    // starts at the close before the accounts' first day instead of `from`.
    router.get('/performance/history', asyncHandler(async (req, res) => {
      const c = await context(req);
      const frequency = oneOf(req.query.frequency, FREQUENCIES, 'frequency', 'monthly');
      let from = c.from;
      if (truthy(req.query.since_inception)) {
        const open = await inceptionOpen(req.db, c.accountIds);
        if (open && open < c.to) from = open;
        if (daysBetween(from, c.to) > MAX_DAYS) from = addYears(c.to, -10);
      }
      res.json(await periodHistory(req.db, c.accountIds, from, c.to, { ...c, frequency }));
    }));

    const segmentRoute = (path, fixedLevel) => router.get(path, asyncHandler(async (req, res) => {
      const c = await context(req);
      const level = fixedLevel ?? req.query.level ?? 'asset_class';
      if (!SEGMENT_LEVELS.includes(level)) throw badRequest(`level must be one of ${SEGMENT_LEVELS.join(', ')}`, [{ path: 'level', message: 'Unknown level' }]);
      res.json({ ...(await bySegment(req.db, c.accountIds, c.from, c.to, { level, beforeExpenses: c.beforeExpenses })), columns: SEGMENT_COLUMNS });
    }));
    segmentRoute('/performance/by-asset-class'); // ?level=asset_class (default) | security_type | sector
    segmentRoute('/performance/by-security', 'security');

    router.get('/performance/contribution', asyncHandler(async (req, res) => {
      const c = await context(req);
      res.json({ ...(await contribution(req.db, c.accountIds, c.from, c.to, c)), columns: SEGMENT_COLUMNS });
    }));

    router.get('/performance/attribution', asyncHandler(async (req, res) => {
      const c = await context(req);
      res.json(await attribution(req.db, c.accountIds, parseWeights(req.query.benchmark_weights), c.from, c.to, c));
    }));

    // ?frequency=daily (default) | monthly; ?deviation=sample (default) | population
    router.get('/performance/risk', asyncHandler(async (req, res) => {
      const c = await context(req);
      res.json(await riskSummary(req.db, c.accountIds, c.from, c.to, {
        beforeExpenses: c.beforeExpenses, frequency: oneOf(req.query.frequency, RISK_FREQUENCIES, 'frequency', 'daily'), deviation: oneOf(req.query.deviation, DEVIATIONS, 'deviation', 'sample'),
      }));
    }));

    // Stored daily series for the scope (written by the batch); computed on the fly when nothing is stored.
    router.get('/performance/series', asyncHandler(async (req, res) => {
      const c = await context(req);
      const scope = coverageSchema.parse(req.query);
      // What is stored belongs to the scope as a whole. A user limited to some clients reads it only when the whole
      // scope is theirs: another client's account, owner or family is a 404, and for anything wider (the firm, a
      // strategy...) the series is worked out from the accounts they may see instead.
      const vis = await visibility(req.db, req.user);
      let whole = true;
      if (vis.restricted) {
        whole = false;
        if (CLIENT_SCOPES.includes(scope.scope_kind)) {
          await assertScopeVisible(req.db, req.user, scope.scope_kind, scope.scope_id, 'Coverage');
          whole = (await resolveAccounts(req.db, null, scope.scope_kind, scope.scope_id)).every((id) => vis.accountSet.has(id));
        }
      }
      let rows = whole ? await readSeries(req.db, scope.scope_kind, scope.scope_id ?? 0, c.from, c.to, c) : [];
      const stored = rows.length > 0;
      if (!stored) {
        rows = (await dailyAudit(req.db, c.accountIds, c.from, c.to, c)).rows
          .map((r) => ({ date: r.date, period_return: r.daily_return ?? '0.0000000000', linked_index: r.linked_index }));
      }
      res.json({ from: c.from, to: c.to, method: 'twr_daily', before_expenses: c.beforeExpenses, stored, rows });
    }));

    // Daily valuation audit; ?format=csv downloads it.
    router.get('/performance/audit', asyncHandler(async (req, res) => {
      const c = await context(req);
      const audit = await dailyAudit(req.db, c.accountIds, c.from, c.to, c);
      if (req.query.format === 'csv') {
        // Every cell goes through safeCell (text that would start a formula is neutralised; numbers are left alone).
        const csv = stringify(safeRows(audit.rows.map((r) => AUDIT_COLUMNS.map((col) => r[col.key] ?? ''))), { header: true, columns: AUDIT_COLUMNS.map((col) => col.label) });
        res.set(downloadHeaders(`performance-audit-${c.from}-to-${c.to}.csv`, 'text/csv; charset=utf-8'));
        return res.send(csv);
      }
      return res.json({ ...audit, columns: AUDIT_COLUMNS });
    }));

    router.get('/performance/composites/:id/returns', asyncHandler(async (req, res) => {
      if (!/^\d{1,15}$/.test(req.params.id) || Number(req.params.id) <= 0) throw notFound('Composite');
      const id = Number(req.params.id);
      // Every member account must be inside the user's coverage, or the composite answers 404.
      await assertCompositeVisible(req.db, req.user, id);
      const to = dateOr(req.query.to, 'to') ?? dateOr(req.query.as_of, 'as_of') ?? await processingDate(req.db);
      res.json(await compositeMonthly(req.db, id, dateOr(req.query.from, 'from'), to, { weighting: oneOf(req.query.weighting, COMPOSITE_WEIGHTINGS, 'weighting', 'asset') }));
    }));

    // Year by year: returns after and before expenses, accounts, assets, share of firm assets, dispersion and
    // three-year risk. ?year=financial (default) | calendar; ?weighting=asset (default) | equal.
    router.get('/performance/composites/:id/annual', asyncHandler(async (req, res) => {
      if (!/^\d{1,15}$/.test(req.params.id) || Number(req.params.id) <= 0) throw notFound('Composite');
      const id = Number(req.params.id);
      await assertCompositeVisible(req.db, req.user, id);
      const to = dateOr(req.query.to, 'to') ?? dateOr(req.query.as_of, 'as_of') ?? await processingDate(req.db);
      // Firm assets are a firm-wide figure: not shown to a user whose access is limited to some clients.
      const vis = await visibility(req.db, req.user);
      res.json(await compositeAnnual(req.db, id, to, {
        from: dateOr(req.query.from, 'from'), year: oneOf(req.query.year, COMPOSITE_YEARS, 'year', 'financial'),
        weighting: oneOf(req.query.weighting, COMPOSITE_WEIGHTINGS, 'weighting', 'asset'), firmAssets: !vis.restricted,
      }));
    }));

    // Rebuilds and stores the series of every active account of the firm: administrators and operations only, and
    // never a user whose access is limited to some clients.
    router.post('/performance/batch', requireRole('admin', 'operations'), requireUnrestricted, asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const to = dateOr(body.to, 'to') ?? await processingDate(req.db);
      const from = dateOr(body.from, 'from') ?? addDays(fyStart(to), -1);
      if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
      if (daysBetween(from, to) > MAX_DAYS) throw badRequest('Run at most ten years at a time', [{ path: 'from', message: 'Range too long' }]);
      const result = await runPerformanceBatch(req.db, { from, to, user: req.user });
      await audit(req.db, req.user, 'job_run', result.job_run_id, 'performance_batch', null, { from, to, status: result.status, accounts: result.accounts });
      res.json(result);
    }));
  },
};
