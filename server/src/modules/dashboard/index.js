// Dashboard routes and management reports. Figures are worked out in service.js.

import { asyncHandler, badRequest } from '../../http.js';
import { isDate } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { registerReport } from '../../lib/reports.js';
import {
  allocation, attention, aumSeries, bestWorst, flows, intParam, loadContext, makeContext, newAccounts, overview, recentActivity, summary,
  topClients, topHoldings,
} from './service.js';
import { roleHome } from './roleHome.js';

export * from './service.js';
export * from './roleHome.js';

function minValue(value) {
  if (value === undefined || value === '') return 0;
  if (typeof value !== 'string' || !/^\d{1,15}(\.\d{1,6})?$/.test(value)) throw badRequest('min_value must be a positive number', [{ path: 'min_value', message: 'Not a number' }]);
  return value;
}

registerReport({
  code: 'top-holdings-with-gains',
  name: 'Top holdings with cost and gain',
  category: 'Management',
  description: 'The largest positions across the coverage with their weight and unrealized gain',
  params: [
    { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' },
    { name: 'limit', label: 'How many', type: 'integer', default: 25 },
  ],
  async run(db, { accountIds, params, user }) {
    const ctx = makeContext(db, user, accountIds, params.as_of);
    const { rows } = await topHoldings(ctx, intParam(params.limit, 25, 1, 500));
    return {
      title: 'Top holdings with cost and gain',
      subtitle: `As of ${params.as_of}`,
      columns: [
        { key: 'security_code', label: 'Code', type: 'text' }, { key: 'security_name', label: 'Security', type: 'text' },
        { key: 'asset_class', label: 'Asset class', type: 'text' }, { key: 'accounts', label: 'Accounts', type: 'integer' },
        { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'cost', label: 'Cost', type: 'money' },
        { key: 'market_value', label: 'Market value', type: 'money' }, { key: 'unrealized_gain', label: 'Unrealized gain', type: 'money' },
        { key: 'gain_pct', label: 'Gain %', type: 'percent' }, { key: 'weight_pct', label: 'Weight %', type: 'percent' },
      ],
      rows,
      totals: { security_name: 'Total shown', weight_pct: rows.every((r) => r.weight_pct !== null) ? rows.reduce((t, r) => t.plus(D(r.weight_pct)), D(0)).toFixed(4) : null },
    };
  },
});

registerReport({
  code: 'capital-flows-by-month',
  name: 'Capital flows by month',
  category: 'Management',
  description: 'Capital brought in and taken out each month across the coverage',
  params: [
    { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' },
    { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
  ],
  async run(db, { accountIds, params, user }) {
    if (!isDate(params.from) || !isDate(params.to) || params.from > params.to) throw badRequest('Give a from date that is not after the to date');
    const months = (Number(params.to.slice(0, 4)) - Number(params.from.slice(0, 4))) * 12 + Number(params.to.slice(5, 7)) - Number(params.from.slice(5, 7)) + 1;
    if (months > 600) throw badRequest('Choose a period of at most fifty years', [{ path: 'from', message: 'Range too long' }]);
    // flows() counts whole months back from the end date; the first month is trimmed to `from` below.
    const ctx = makeContext(db, user, accountIds, params.to);
    const result = await flows(ctx, months, params.from);
    return {
      title: 'Capital flows by month',
      subtitle: `${params.from} to ${params.to}`,
      columns: [
        { key: 'month', label: 'Month', type: 'text' }, { key: 'inflow', label: 'Capital in', type: 'money' },
        { key: 'outflow', label: 'Capital out', type: 'money' }, { key: 'net', label: 'Net flow', type: 'money' },
      ],
      rows: result.rows,
      totals: { month: 'Total', ...result.totals },
    };
  },
});

export default {
  name: 'dashboard',
  register(router) {
    const route = (path, fn) => router.get(`/dashboard/${path}`, asyncHandler(async (req, res) => {
      const ctx = await loadContext(req.db, req.user, req.query);
      res.json({ as_of: ctx.asOf, ...(await fn(ctx, req.query)) });
    }));

    route('summary', (ctx) => summary(ctx));
    route('allocation', (ctx) => allocation(ctx));
    route('top-holdings', (ctx, q) => topHoldings(ctx, intParam(q.limit, 10, 1, 200)));
    route('top-clients', (ctx, q) => topClients(ctx, intParam(q.limit, 10, 1, 200), q.by === undefined || q.by === '' ? 'family_group' : q.by));
    route('best-worst', (ctx, q) => bestWorst(ctx, intParam(q.limit, 5, 1, 100), minValue(q.min_value)));
    route('recent-activity', (ctx, q) => recentActivity(ctx, intParam(q.limit, 10, 1, 200)));
    route('flows', (ctx, q) => flows(ctx, intParam(q.months, 12, 1, 120)));
    route('new-accounts', (ctx, q) => newAccounts(ctx, intParam(q.days, 90, 1, 3660)));
    route('attention', (ctx) => attention(ctx));
    route('aum-series', (ctx, q) => aumSeries(ctx, intParam(q.months, 24, 1, 240)));
    route('overview', (ctx, q) => overview(ctx, { limit: intParam(q.limit, 10, 1, 50) }));
    // The figures for what the user does (operations, fund manager, relationship manager, compliance): roleHome.js.
    route('role-home', (ctx, q) => roleHome(ctx, q.role));
  },
};
