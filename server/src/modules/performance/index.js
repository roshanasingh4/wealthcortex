// Performance routes and composite resources. Calculations are in returns.js (pure) and service.js.

import { stringify } from 'csv-stringify/sync';
import { requireRole } from '../../auth.js';
import { one } from '../../db.js';
import { asyncHandler, badRequest, rule } from '../../http.js';
import { accountsFromRequest, coverageSchema } from '../../lib/coverage.js';
import { addDays, addYears, daysBetween, fyStart, isDate } from '../../lib/dates.js';
import { AUDIT_COLUMNS } from './reports.js';
import {
  METHOD_LABELS, METHODS, SEGMENT_LEVELS, attribution, bySegment, chartSeries, compositeMonthly, computeReturns, contribution, dailyAudit,
  defaultMethod, ensurePerformanceParams, periodHistory, periodTable, processingDate, readSeries, riskSummary, runPerformanceBatch,
} from './service.js';

export * from './service.js';
export * as returns from './returns.js';

const MAX_DAYS = 3660;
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

async function checkMember(db, data, { existing }) {
  const row = { ...(existing || {}), ...data };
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

const resources = [
  {
    name: 'composites', table: 'composite', label: 'Composite', group: 'Portfolio', hidden: true, searchFields: ['code', 'name'], defaultSort: 'code',
    writeRoles: ['admin', 'operations', 'fund_manager'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies' },
      { name: 'benchmark_id', label: 'Benchmark', type: 'ref', resource: 'benchmarks' },
      { name: 'inception_date', label: 'Inception date', type: 'date', help: 'Leave empty to start at the first entry date' },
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
  for (const w of list) {
    if (!w || typeof w.asset_class_code !== 'string' || !/^\d+(\.\d+)?$/.test(String(w.weight ?? ''))) {
      throw badRequest('Each benchmark weight needs an asset_class_code and a weight', [{ path: 'benchmark_weights', message: 'Needs asset_class_code and weight' }]);
    }
    if (w.return !== undefined && w.return !== null && w.return !== '' && !/^-?\d+(\.\d+)?$/.test(String(w.return))) {
      throw badRequest('A benchmark return must be a number (a fraction, 0.05 = 5%)', [{ path: 'benchmark_weights', message: 'Bad return' }]);
    }
  }
  return list;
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
      const chart = await chartSeries(req.db, c.accountIds, chartFrom, chartTo, { beforeExpenses: c.beforeExpenses, benchmarkId: table.benchmark?.id });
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
          percent('return_pct', 'Return %'),
        ],
      });
    }));

    router.get('/performance/history', asyncHandler(async (req, res) => {
      const c = await context(req);
      res.json(await periodHistory(req.db, c.accountIds, c.from, c.to, { ...c, frequency: req.query.frequency || 'monthly' }));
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

    router.get('/performance/risk', asyncHandler(async (req, res) => {
      const c = await context(req);
      res.json(await riskSummary(req.db, c.accountIds, c.from, c.to, c));
    }));

    // Stored daily series for the scope (written by the batch); computed on the fly when nothing is stored.
    router.get('/performance/series', asyncHandler(async (req, res) => {
      const c = await context(req);
      const scope = coverageSchema.parse(req.query);
      let rows = await readSeries(req.db, scope.scope_kind, scope.scope_id ?? 0, c.from, c.to, c);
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
        const csv = stringify(audit.rows.map((r) => AUDIT_COLUMNS.map((col) => r[col.key] ?? '')), { header: true, columns: AUDIT_COLUMNS.map((col) => col.label) });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="performance-audit-${c.from}-to-${c.to}.csv"`);
        return res.send(csv);
      }
      return res.json({ ...audit, columns: AUDIT_COLUMNS });
    }));

    router.get('/performance/composites/:id/returns', asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw badRequest('Not a composite id');
      const to = dateOr(req.query.to, 'to') ?? dateOr(req.query.as_of, 'as_of') ?? await processingDate(req.db);
      res.json(await compositeMonthly(req.db, id, dateOr(req.query.from, 'from'), to));
    }));

    router.post('/performance/batch', requireRole('admin', 'operations'), asyncHandler(async (req, res) => {
      const body = req.body || {};
      const to = dateOr(body.to, 'to') ?? await processingDate(req.db);
      const from = dateOr(body.from, 'from') ?? addDays(fyStart(to), -1);
      if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
      if (daysBetween(from, to) > MAX_DAYS) throw badRequest('Run at most ten years at a time', [{ path: 'from', message: 'Range too long' }]);
      res.json(await runPerformanceBatch(req.db, { from, to, user: req.user }));
    }));
  },
};
