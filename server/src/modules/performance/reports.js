// Performance reports. Each `run` only shapes what service.js computes.

import { badRequest } from '../../http.js';
import { addDays, daysBetween, fyStart, isDate } from '../../lib/dates.js';
import { registerReport } from '../../lib/reports.js';
import { visibility } from '../../lib/access.js';
import {
  METHOD_LABELS, METHODS, assertCompositeVisible, attribution, bySecurity, compositeAnnual, compositeMonthly, contribution, dailyAudit, inceptionOpen,
  periodHistory, periodTable, processingDate, riskSummary,
} from './service.js';

const CATEGORY = 'Performance';
export const AUDIT_COLUMNS = [
  { key: 'date', label: 'Date', type: 'date' }, { key: 'opening_value', label: 'Opening value', type: 'money' },
  { key: 'flow', label: 'Capital flow', type: 'money' }, { key: 'expenses', label: 'Expenses', type: 'money' },
  { key: 'closing_value', label: 'Closing value', type: 'money' }, { key: 'daily_return_pct', label: 'Daily return %', type: 'percent' },
  { key: 'linked_index', label: 'Linked index', type: 'quantity' },
];

const methodParam = {
  name: 'method', label: 'Return method', type: 'select', help: 'Leave empty to use the default return method',
  options: METHODS.map((value) => ({ value, label: METHOD_LABELS[value] })),
};
const expensesParam = { name: 'before_expenses', label: 'Before expenses', type: 'boolean', default: false };
const asOfParam = { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' };
const fromParam = { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' };
const toParam = { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' };

const truthy = (v) => v === true || v === 'true' || v === '1' || v === 1;
const opts = (params) => ({ method: params.method || undefined, beforeExpenses: truthy(params.before_expenses) });

/**
 * Report dates: `from` is the first day of the period, as a reader expects ("1 April to 31 March").
 * The service measures from the close of the day before, so that is what `open` holds.
 */
async function range(db, params) {
  const to = params.to || params.as_of || await processingDate(db);
  const from = params.from || fyStart(to);
  if (!isDate(from) || !isDate(to)) throw badRequest('Give a from and a to date');
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  // The same limit as the screens: these reports work day by day over the whole period.
  if (daysBetween(from, to) > 3660) throw badRequest('Choose a period of at most ten years', [{ path: 'from', message: 'Range too long' }]);
  return { from, to, open: addDays(from, -1) };
}
const asOf = async (db, params) => params.as_of || processingDate(db);
const basis = (r) => `${METHOD_LABELS[r.method] ?? r.method}, ${r.before_expenses ? 'before' : 'after'} expenses`;

const periodColumns = (withBenchmark) => [
  { key: 'label', label: 'Period', type: 'text' }, { key: 'from', label: 'From', type: 'date' }, { key: 'to', label: 'To', type: 'date' },
  { key: 'begin_value', label: 'Opening value', type: 'money' }, { key: 'net_flow', label: 'Net capital flow', type: 'money' },
  { key: 'end_value', label: 'Closing value', type: 'money' }, { key: 'gain', label: 'Gain', type: 'money' },
  { key: 'return_pct', label: 'Return %', type: 'percent' }, { key: 'net_return_pct', label: 'After expenses %', type: 'percent' },
  { key: 'gross_return_pct', label: 'Before expenses %', type: 'percent' }, { key: 'basis', label: 'Basis', type: 'text' },
  ...(withBenchmark ? [{ key: 'benchmark_return_pct', label: 'Benchmark %', type: 'percent' }, { key: 'excess_return_pct', label: 'Excess %', type: 'percent' }] : []),
];

async function periodReport(db, { accountIds, params }, withBenchmark) {
  const date = await asOf(db, params);
  const t = await periodTable(db, accountIds, date, opts(params));
  return {
    title: withBenchmark ? 'Performance with benchmark' : 'Portfolio performance',
    subtitle: `As of ${date}. ${basis(t)}${withBenchmark && t.benchmark ? `. Benchmark: ${t.benchmark.name}` : ''}`,
    columns: periodColumns(withBenchmark),
    rows: t.periods.map((p) => ({ ...p, from: p.from ? addDays(p.from, 1) : null, basis: !p.available ? 'Not available' : p.annualized ? 'Annualized' : 'Period' })),
    notes: [
      `Return % is ${t.before_expenses ? 'before' : 'after'} expenses, as chosen; the two columns after it show both.${withBenchmark ? ' The excess is Return % less the benchmark.' : ''}`,
      ...t.notes, ...(withBenchmark && !t.benchmark ? ['No benchmark is set for these accounts.'] : []),
    ],
  };
}

registerReport({
  code: 'portfolio-performance', name: 'Portfolio performance', category: CATEGORY,
  description: 'Returns for the standard periods up to a date: 1, 3 and 6 months, 1, 3 and 5 years, financial year to date and since inception',
  params: [asOfParam, methodParam, expensesParam],
  run: (db, ctx) => periodReport(db, ctx, false),
});

registerReport({
  code: 'performance-with-benchmark', name: 'Performance with benchmark', category: CATEGORY,
  description: 'The standard period returns with the benchmark return and the excess over it',
  params: [asOfParam, methodParam, expensesParam],
  run: (db, ctx) => periodReport(db, ctx, true),
});

registerReport({
  code: 'performance-history', name: 'Performance history by period', category: CATEGORY,
  description: 'Return for each month, quarter, financial year or calendar year in a range or since inception, after and before expenses, with the benchmark',
  params: [fromParam, toParam, {
    name: 'frequency', label: 'Rows', type: 'select', default: 'monthly',
    options: [
      { value: 'monthly', label: 'Monthly' }, { value: 'quarterly', label: 'Quarterly' }, { value: 'yearly', label: 'Financial year' },
      { value: 'calendar_yearly', label: 'Calendar year' },
    ],
  }, { name: 'since_inception', label: 'Since inception', type: 'boolean', default: false, help: 'Start at the first day of the accounts instead of the from date' }, methodParam, expensesParam],
  async run(db, { accountIds, params }) {
    let { from, to, open } = await range(db, params);
    if (truthy(params.since_inception)) {
      const first = await inceptionOpen(db, accountIds);
      if (first && first < to) {
        if (daysBetween(first, to) > 3660) throw badRequest('The accounts go back more than ten years: give a from date instead of since inception', [{ path: 'since_inception', message: 'Range too long' }]);
        [from, open] = [addDays(first, 1), first];
      }
    }
    const h = await periodHistory(db, accountIds, open, to, { ...opts(params), frequency: params.frequency || 'monthly' });
    const t = h.totals;
    return {
      title: 'Performance history by period', subtitle: `${from} to ${to}. ${basis(h)}${h.benchmark ? `. Benchmark: ${h.benchmark.name}` : ''}`,
      columns: [
        { key: 'label', label: 'Period', type: 'text' }, { key: 'from', label: 'From', type: 'date' }, { key: 'to', label: 'To', type: 'date' },
        { key: 'begin_value', label: 'Opening value', type: 'money' }, { key: 'net_flow', label: 'Net capital flow', type: 'money' },
        { key: 'expenses', label: 'Expenses', type: 'money' }, { key: 'end_value', label: 'Closing value', type: 'money' }, { key: 'gain', label: 'Gain', type: 'money' },
        { key: 'return_pct', label: 'Return %', type: 'percent' }, { key: 'net_return_pct', label: 'After expenses %', type: 'percent' },
        { key: 'gross_return_pct', label: 'Before expenses %', type: 'percent' }, { key: 'cumulative_return_pct', label: 'Cumulative %', type: 'percent' },
        { key: 'benchmark_return_pct', label: 'Benchmark %', type: 'percent' }, { key: 'excess_return_pct', label: 'Excess %', type: 'percent' },
      ],
      rows: h.rows.map((r) => ({ ...r, from: addDays(r.measured_from, 1), to: r.measured_to })), totals: t,
      notes: [
        ...h.notes,
        ...(t.annualized_return_pct !== null ? [`Whole period, annualized: ${t.annualized_return_pct}%${t.benchmark_annualized_return_pct !== null ? ` against ${t.benchmark_annualized_return_pct}% for the benchmark` : ''}.`] : []),
      ],
    };
  },
});

const segmentColumns = [
  { key: 'code', label: 'Code', type: 'text' }, { key: 'label', label: 'Security', type: 'text' }, { key: 'asset_class', label: 'Asset class', type: 'text' },
  { key: 'begin_value', label: 'Opening value', type: 'money' }, { key: 'net_flow', label: 'Net purchases', type: 'money' },
  { key: 'end_value', label: 'Closing value', type: 'money' }, { key: 'gain', label: 'Gain', type: 'money' },
  { key: 'return_pct', label: 'Return %', type: 'percent' }, { key: 'avg_weight_pct', label: 'Average weight %', type: 'percent' },
  { key: 'contribution_pct', label: 'Contribution %', type: 'percent' },
];
const SEGMENT_NOTE = 'Modified Dietz per security: value is market value plus accrued income, flows are purchases less sales and income received. Cash and other net assets bears the expenses.';

registerReport({
  code: 'performance-by-security', name: 'Performance by security', category: CATEGORY,
  description: 'Opening and closing value, net purchases, gain and return of each security over a period',
  params: [fromParam, toParam, expensesParam],
  async run(db, { accountIds, params }) {
    const { from, to, open } = await range(db, params);
    const s = await bySecurity(db, accountIds, open, to, opts(params));
    return { title: 'Performance by security', subtitle: `${from} to ${to}`, columns: segmentColumns, rows: s.rows, totals: { label: 'Portfolio', ...s.totals }, notes: [SEGMENT_NOTE] };
  },
});

registerReport({
  code: 'contribution-analysis', name: 'Contribution analysis', category: CATEGORY,
  description: 'How much each security added to or took from the portfolio return',
  params: [fromParam, toParam, methodParam, expensesParam],
  async run(db, { accountIds, params }) {
    const { from, to, open } = await range(db, params);
    const c = await contribution(db, accountIds, open, to, opts(params));
    const rows = [...c.rows].sort((a, b) => Number(b.contribution ?? 0) - Number(a.contribution ?? 0));
    return {
      title: 'Contribution analysis', subtitle: `${from} to ${to}. ${basis(c)}`,
      columns: segmentColumns.filter((col) => !['begin_value', 'net_flow', 'end_value'].includes(col.key)),
      rows, totals: { label: 'Sum of contributions', contribution_pct: c.totals.contribution_sum_pct },
      notes: [
        `Portfolio return (${METHOD_LABELS[c.method]}): ${c.totals.portfolio_return_pct ?? 'n/a'}%. Sum of contributions: ${c.totals.contribution_sum_pct}%. Residual: ${c.totals.residual_pct ?? 'n/a'}%.`,
        'Contribution = average weight x modified Dietz return; the contributions add up to the modified Dietz return of the portfolio.',
      ],
    };
  },
});

registerReport({
  code: 'performance-attribution', name: 'Attribution', category: CATEGORY,
  description: 'Allocation, selection and interaction by asset class against benchmark asset-class weights',
  params: [fromParam, toParam, methodParam, expensesParam, {
    name: 'benchmark_weights', label: 'Benchmark weights', type: 'json',
    help: 'A list such as [{"asset_class_code":"EQ","weight":60,"benchmark_id":1},{"asset_class_code":"FI","weight":40,"return":0.02}]',
  }],
  async run(db, { accountIds, params }) {
    const { from, to, open } = await range(db, params);
    let weights = params.benchmark_weights ?? null;
    if (typeof weights === 'string' && weights.trim()) {
      try { weights = JSON.parse(weights); } catch { throw badRequest('Benchmark weights must be a JSON list', [{ path: 'benchmark_weights', message: 'Not valid JSON' }]); }
    }
    const a = await attribution(db, accountIds, Array.isArray(weights) ? weights : null, open, to, opts(params));
    return {
      title: 'Attribution', subtitle: `${from} to ${to}`,
      columns: [
        { key: 'asset_class', label: 'Asset class', type: 'text' },
        { key: 'portfolio_weight_pct', label: 'Portfolio weight %', type: 'percent' }, { key: 'benchmark_weight_pct', label: 'Benchmark weight %', type: 'percent' },
        { key: 'portfolio_return_pct', label: 'Portfolio return %', type: 'percent' }, { key: 'benchmark_return_pct', label: 'Benchmark return %', type: 'percent' },
        { key: 'allocation_pct', label: 'Allocation %', type: 'percent' }, { key: 'selection_pct', label: 'Selection %', type: 'percent' },
        { key: 'interaction_pct', label: 'Interaction %', type: 'percent' }, { key: 'total_effect_pct', label: 'Total effect %', type: 'percent' },
      ],
      rows: [
        ...a.rows,
        // The gap between what the effects explain and the active return shown elsewhere, on its own line.
        ...(a.reconciliation.residual_pct !== null ? [
          { asset_class: 'Residual (not explained by the effects)', total_effect_pct: a.reconciliation.residual_pct },
          {
            asset_class: 'Actual active return', portfolio_return_pct: a.reconciliation.actual_portfolio_return_pct,
            benchmark_return_pct: a.reconciliation.actual_benchmark_return_pct, total_effect_pct: a.reconciliation.actual_active_return_pct,
          },
        ] : []),
      ],
      totals: { asset_class: 'Total of the effects', ...a.totals }, notes: a.notes,
    };
  },
});

registerReport({
  code: 'risk-adjusted-performance', name: 'Risk-adjusted performance', category: CATEGORY,
  description: 'Volatility, drawdown, Sharpe, Sortino and Treynor ratios, beta, alpha, tracking error, information ratio and capture, from daily or monthly returns',
  params: [fromParam, toParam, {
    name: 'frequency', label: 'Returns used', type: 'select', default: 'daily',
    options: [{ value: 'daily', label: 'Daily' }, { value: 'monthly', label: 'Monthly (full calendar months)' }],
  }, {
    name: 'deviation', label: 'Standard deviation', type: 'select', default: 'sample',
    options: [{ value: 'sample', label: 'Sample (n - 1)' }, { value: 'population', label: 'Population (n)' }],
  }, expensesParam],
  async run(db, { accountIds, params }) {
    const { from, to, open } = await range(db, params);
    const r = await riskSummary(db, accountIds, open, to, { ...opts(params), frequency: params.frequency || 'daily', deviation: params.deviation || 'sample' });
    const row = (measure, portfolio, benchmark = null, unit = '%') => ({ measure, unit, portfolio, benchmark });
    return {
      title: 'Risk-adjusted performance', subtitle: `${from} to ${to}${r.benchmark ? `. Benchmark: ${r.benchmark.name}` : ''}`,
      columns: [{ key: 'measure', label: 'Measure', type: 'text' }, { key: 'unit', label: 'Unit', type: 'text' }, { key: 'portfolio', label: 'Portfolio', type: 'quantity' }, { key: 'benchmark', label: 'Benchmark', type: 'quantity' }],
      rows: [
        row('Return', r.portfolio.return_pct, r.benchmark_stats?.return_pct),
        row('Annualized return', r.portfolio.annualized_return_pct),
        row('Volatility (annualized)', r.portfolio.volatility_pct, r.benchmark_stats?.volatility_pct),
        row('Downside deviation (annualized)', r.portfolio.downside_deviation_pct),
        row('Maximum drawdown', r.portfolio.max_drawdown_pct, r.benchmark_stats?.max_drawdown_pct),
        row('Sharpe ratio', r.portfolio.sharpe, null, 'ratio'),
        row('Sortino ratio', r.portfolio.sortino, null, 'ratio'),
        row('Excess return over benchmark', r.relative?.excess_return_pct ?? null),
        row('Beta', r.relative?.beta ?? null, null, 'ratio'),
        row('Jensen\'s alpha (annualized)', r.relative?.jensen_alpha_pct ?? null),
        row('Treynor ratio', r.relative?.treynor ?? null, null, 'ratio'),
        row('Tracking error (annualized)', r.relative?.tracking_error_pct ?? null),
        row('Information ratio', r.relative?.information_ratio ?? null, null, 'ratio'),
        row('Upside capture', r.relative?.up_capture ?? null, null, 'ratio'),
        row('Downside capture', r.relative?.down_capture ?? null, null, 'ratio'),
      ],
      notes: [
        `Risk-free rate ${r.risk_free_rate_pct}% a year. ${r.observations} ${r.frequency} returns.`, ...r.notes,
        `Annualization: ${r.conventions.annualization.toLowerCase()}. Capture: ${r.conventions.capture.toLowerCase()}. Alpha: ${r.conventions.alpha}.`,
      ],
    };
  },
});

registerReport({
  code: 'performance-audit', name: 'Performance audit (daily valuation)', category: CATEGORY,
  description: 'Opening value, capital flow, closing value, daily return and linked index for every day, to verify a time-weighted return by hand',
  params: [fromParam, toParam, expensesParam],
  async run(db, { accountIds, params }) {
    const { from, to, open } = await range(db, params);
    const a = await dailyAudit(db, accountIds, open, to, opts(params));
    return {
      title: 'Performance audit (daily valuation)', subtitle: `${from} to ${to}, ${a.before_expenses ? 'before' : 'after'} expenses`,
      columns: AUDIT_COLUMNS, rows: a.rows,
      totals: { date: 'Total', flow: a.totals.net_flow, expenses: a.totals.expenses, daily_return_pct: a.totals.return_pct, linked_index: a.totals.linked_index },
      notes: [
        'The first row is the opening valuation at the close of the day before the period.',
        'Daily return = closing value / (opening value + capital flow) - 1. Flows count from the start of their day.',
        'Linked index = previous index x (1 + daily return), starting at 100. The period return is the last index / 100 - 1.',
        ...(a.before_expenses ? ['Before expenses: the expenses of the day are added back to the closing value.'] : []),
      ],
    };
  },
});

const compositeParam = { name: 'composite_id', label: 'Composite', type: 'ref', resource: 'composites', required: true };
const weightingParam = {
  name: 'weighting', label: 'Weighting', type: 'select', default: 'asset',
  options: [{ value: 'asset', label: 'Asset-weighted' }, { value: 'equal', label: 'Equal-weighted' }],
};

/** The composite of a report, checked: it must be made of accounts the user may see (these reports have no coverage of their own). */
async function compositeOf(db, params, user) {
  if (!/^\d{1,15}$/.test(String(params.composite_id ?? ''))) throw badRequest('Choose a composite', [{ path: 'composite_id', message: 'Required' }]);
  await assertCompositeVisible(db, user, Number(params.composite_id));
  const to = params.to || await processingDate(db);
  if (!isDate(to) || (params.from && !isDate(params.from))) throw badRequest('Give dates as YYYY-MM-DD');
  if (params.weighting && !['asset', 'equal'].includes(params.weighting)) throw badRequest('Weighting must be asset or equal', [{ path: 'weighting', message: 'Unknown weighting' }]);
  return { id: Number(params.composite_id), to, from: params.from ? addDays(params.from, -1) : null, weighting: params.weighting || 'asset' };
}

registerReport({
  code: 'composite-performance', name: 'Composite performance', category: CATEGORY, coverage: false, selfScoped: true,
  description: 'Monthly return of a composite after and before expenses, with the number of accounts and composite assets',
  params: [compositeParam, { name: 'from', label: 'From', type: 'date', help: 'Leave empty to start at the composite inception' }, toParam, weightingParam],
  async run(db, { params, user }) {
    const q = await compositeOf(db, params, user);
    const c = await compositeMonthly(db, q.id, q.from, q.to, { weighting: q.weighting });
    return {
      title: `Composite performance: ${c.composite.name}`, subtitle: c.from ? `${addDays(c.from, 1)} to ${q.to}` : `Up to ${q.to}`,
      columns: [
        { key: 'label', label: 'Month', type: 'text' }, { key: 'return_pct', label: 'Composite return %', type: 'percent' },
        { key: 'gross_return_pct', label: 'Before expenses %', type: 'percent' },
        { key: 'benchmark_return_pct', label: 'Benchmark %', type: 'percent' }, { key: 'excess_return_pct', label: 'Excess %', type: 'percent' },
        { key: 'cumulative_return_pct', label: 'Cumulative %', type: 'percent' },
        { key: 'accounts', label: 'Accounts', type: 'integer' }, { key: 'assets', label: 'Composite assets', type: 'money' },
      ],
      rows: c.rows,
      totals: c.total ? { label: c.total.annualized ? 'Whole period (annualized)' : 'Whole period', return_pct: c.total.return_pct, gross_return_pct: c.total.gross_return_pct, benchmark_return_pct: c.total.benchmark_return_pct, excess_return_pct: c.total.excess_return_pct, accounts: c.total.accounts, assets: c.total.assets } : undefined,
      notes: [
        'Composite return % is after expenses. The excess is that return less the benchmark.', ...c.notes,
        ...(c.rows.length ? [] : ['The composite has no members in this period.']),
      ],
    };
  },
});

registerReport({
  code: 'composite-annual-performance', name: 'Composite performance by year', category: CATEGORY, coverage: false, selfScoped: true,
  description: 'Yearly composite returns after and before expenses with the benchmark, accounts, assets, share of firm assets, internal dispersion and three-year standard deviation',
  params: [compositeParam, { name: 'from', label: 'From', type: 'date', help: 'Leave empty to start at the composite inception' }, toParam, {
    name: 'year', label: 'Years', type: 'select', default: 'financial',
    options: [{ value: 'financial', label: 'Financial years (to 31 March)' }, { value: 'calendar', label: 'Calendar years' }],
  }, weightingParam],
  async run(db, { params, user }) {
    const q = await compositeOf(db, params, user);
    if (params.year && !['financial', 'calendar'].includes(params.year)) throw badRequest('Years must be financial or calendar', [{ path: 'year', message: 'Unknown kind of year' }]);
    // Firm assets are a firm-wide figure: left out for a user whose access is limited to some clients.
    const firmAssets = !(await visibility(db, user)).restricted;
    const c = await compositeAnnual(db, q.id, q.to, { from: q.from, year: params.year || 'financial', weighting: q.weighting, firmAssets });
    return {
      title: `Composite performance by year: ${c.composite.name}`, subtitle: c.from ? `${addDays(c.from, 1)} to ${q.to}` : `Up to ${q.to}`,
      columns: [
        { key: 'label', label: 'Year', type: 'text' }, { key: 'from', label: 'From', type: 'date' }, { key: 'to', label: 'To', type: 'date' },
        { key: 'gross_return_pct', label: 'Before expenses %', type: 'percent' }, { key: 'net_return_pct', label: 'After expenses %', type: 'percent' },
        { key: 'benchmark_return_pct', label: 'Benchmark %', type: 'percent' },
        { key: 'accounts', label: 'Accounts', type: 'integer' }, { key: 'assets', label: 'Composite assets', type: 'money' },
        ...(firmAssets ? [{ key: 'firm_assets', label: 'Firm assets', type: 'money' }, { key: 'pct_of_firm_assets', label: '% of firm assets', type: 'percent' }] : []),
        { key: 'dispersion_asset_weighted_pct', label: 'Dispersion, asset-weighted %', type: 'percent' },
        { key: 'dispersion_equal_weighted_pct', label: 'Dispersion, equal-weighted %', type: 'percent' },
        { key: 'three_year_sd_pct', label: '3-year standard deviation %', type: 'percent' },
        { key: 'benchmark_three_year_sd_pct', label: 'Benchmark 3-year standard deviation %', type: 'percent' },
      ],
      rows: c.rows.map((r) => ({ ...r, from: addDays(r.from, 1) })),
      notes: [...c.notes, ...(c.rows.length ? [] : ['The composite has no members in this period.'])],
    };
  },
});
