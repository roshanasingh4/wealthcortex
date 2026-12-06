// Holdings and valuation routes. Calculations live in service.js.

import { requireRole } from '../../auth.js';
import { one, withTx } from '../../db.js';
import { asyncHandler, badRequest } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { daysBetween, isDate, today } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { closeChecks } from '../clients/accounts.js';
import { closeCheck } from './closeCheck.js';
import { rebuildDaily, valuationAsOf, valueSeries } from './service.js';

export * from './service.js';
export * from './closeCheck.js';

const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const pct = (part, whole) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(4) : null);
const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);

/** as_of from the query, else the firm's processing date, else today. */
async function asOfDate(db, value) {
  if (value) {
    if (!isDate(value)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
    return value;
  }
  const firm = await one(db, 'select processing_date from firm where processing_date is not null order by id limit 1');
  return firm?.processing_date ?? today();
}

const MAX_DAYS = 3660;

function dateRange(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const { from, to } = source;
  const details = ['from', 'to'].filter((k) => !isDate(source[k])).map((k) => ({ path: k, message: 'Required date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give a from and a to date', details);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  if (daysBetween(from, to) > MAX_DAYS) throw badRequest('Choose a period of at most ten years', [{ path: 'to', message: 'Range too long' }]);
  return { from, to };
}

const GROUPS = {
  asset_class: (r) => [r.asset_class_code, r.asset_class],
  security_type: (r) => [r.security_type_code, r.security_type],
  sector: (r) => [r.sector || 'Unclassified', r.sector || 'Unclassified'],
  account: (r) => [r.account_id === null ? 'ALL' : String(r.account_id), r.account_id === null ? 'All accounts' : `${r.account_code} - ${r.account_name}`],
  none: () => ['ALL', 'All holdings'],
};

const HOLDING_COLUMNS = [
  { key: 'account_code', label: 'Account' }, { key: 'security_code', label: 'Code' }, { key: 'security_name', label: 'Security' },
  { key: 'isin', label: 'ISIN' }, { key: 'asset_class', label: 'Asset class' }, { key: 'security_type', label: 'Type' },
  { key: 'security_subtype', label: 'Subtype' }, { key: 'sector', label: 'Sector' },
  { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'avg_cost', label: 'Average cost', type: 'price' },
  { key: 'cost', label: 'Cost', type: 'money' }, { key: 'price', label: 'Price', type: 'price' }, { key: 'price_date', label: 'Price date', type: 'date' },
  { key: 'market_value', label: 'Market value', type: 'money' }, { key: 'unrealized_gain', label: 'Unrealized gain', type: 'money' },
  { key: 'gain_pct', label: 'Gain %', type: 'percent' },
  { key: 'accrued_income', label: 'Accrued income', type: 'money' }, { key: 'weight_pct', label: 'Weight %', type: 'percent' },
  { key: 'weight_of_total_pct', label: 'Weight of total %', type: 'percent' },
];

/** Unrealized gain as a percent of cost; null without a positive cost (and for cash lines). */
const gainPct = (gain, cost) => (D(cost).gt(0) ? D(gain).times(100).div(D(cost)).toFixed(4) : null);

/** A cash-like line (cash, or margin and application money) shaped like a holding row. */
const syntheticRow = (account, code, name, amount) => ({
  account_id: account?.account_id ?? null, account_code: account?.account_code ?? null, account_name: account?.account_name ?? null,
  security_id: null, security_code: code, security_name: name, isin: null, sector: null,
  security_family: 'cash', security_type_code: 'CASH', security_type: 'Cash', security_subtype_code: null, security_subtype: null,
  asset_class_id: null, asset_class_code: 'CASH', asset_class: 'Cash and equivalents', asset_class_order: 70,
  quantity: null, cost: f4(amount), avg_cost: null, price: null, price_date: null, priced: true,
  market_value: f4(amount), unrealized_gain: f4(0), accrued_income: f4(0), synthetic: true,
});

/**
 * Shape a valuation for the holdings screen.
 * @param core        result of valuationAsOf
 * @param groupBy     asset_class | security_type | sector | account | none
 * @param consolidate merge the same security across accounts (weights are then of the whole coverage)
 * @returns { columns, rows, groups, totals }
 *   rows:   holdings plus the synthetic cash lines. `weight_pct` is of the row's own account (of the whole coverage
 *           when consolidated); `weight_of_total_pct` is always of the whole coverage; `gain_pct` = unrealized gain
 *           / cost, null for cash lines, unpriced holdings and a cost that is not positive.
 *   groups: subtotals with `gain_pct` over the group's holdings (cash lines carry no cost for this purpose).
 *   totals: `cost`, `unrealized_gain` and `gain_pct` are of the holdings only, like `market_value`; cash is in
 *           `cash` and `net_value`, never in `cost`.
 */
export function holdingsView(core, { groupBy = 'asset_class', consolidate = false } = {}) {
  const totalNet = sumOf(core.accounts, 'net_value');
  let rows;
  if (consolidate) {
    const merged = new Map();
    for (const h of core.holdings) {
      const m = merged.get(h.security_id);
      if (!m) merged.set(h.security_id, { ...h, account_id: null, account_code: null, account_name: null, accounts: 1 });
      else {
        m.accounts += 1;
        for (const k of ['cost', 'market_value', 'unrealized_gain', 'accrued_income']) m[k] = f4(D(m[k]).plus(D(h[k])));
        m.quantity = f6(D(m.quantity).plus(D(h.quantity)));
      }
    }
    rows = [...merged.values()].map((m) => ({
      ...m, avg_cost: D(m.quantity).isZero() ? null : D(m.cost).div(D(m.quantity)).div(D(m.multiplier)).toFixed(6),
    }));
    rows.sort((a, b) => a.asset_class_order - b.asset_class_order || a.security_name.localeCompare(b.security_name));
    const cash = sumOf(core.accounts, 'cash');
    const other = sumOf(core.accounts, 'other_assets');
    rows.push(syntheticRow(null, 'CASH', 'Cash', cash));
    if (!other.isZero()) rows.push(syntheticRow(null, 'OTHER_ASSETS', 'Margin and application money', other));
    for (const r of rows) r.weight_pct = pct(D(r.market_value).plus(D(r.accrued_income)), totalNet);
  } else {
    rows = [];
    const holdingsOf = new Map(); // by account, in one pass
    for (const h of core.holdings) (holdingsOf.get(h.account_id) ?? holdingsOf.set(h.account_id, []).get(h.account_id)).push(h);
    for (const acc of core.accounts) {
      rows.push(...(holdingsOf.get(acc.account_id) ?? []));
      const extra = [syntheticRow(acc, 'CASH', 'Cash', acc.cash)];
      if (!D(acc.other_assets).isZero()) extra.push(syntheticRow(acc, 'OTHER_ASSETS', 'Margin and application money', acc.other_assets));
      for (const r of extra) r.weight_pct = pct(r.market_value, acc.net_value);
      rows.push(...extra);
    }
  }

  const keyOf = typeof groupBy === 'string' && Object.prototype.hasOwnProperty.call(GROUPS, groupBy) ? GROUPS[groupBy] : GROUPS.asset_class;
  const groups = new Map();
  for (const r of rows) {
    const [key, label] = keyOf(r);
    r.group = key;
    r.gain_pct = r.synthetic || r.priced === false ? null : gainPct(r.unrealized_gain, r.cost);
    r.weight_of_total_pct = pct(D(r.market_value).plus(D(r.accrued_income)), totalNet);
    if (!groups.has(key)) groups.set(key, { key, label, count: 0, cost: ZERO, market_value: ZERO, unrealized_gain: ZERO, accrued_income: ZERO, held_cost: ZERO, held_gain: ZERO });
    const g = groups.get(key);
    g.count += 1;
    for (const k of ['cost', 'market_value', 'unrealized_gain', 'accrued_income']) g[k] = g[k].plus(D(r[k]));
    if (!r.synthetic) {
      g.held_cost = g.held_cost.plus(D(r.cost));
      g.held_gain = g.held_gain.plus(D(r.unrealized_gain));
    }
  }
  const money = ({ held_cost: heldCost, held_gain: heldGain, ...o }) => ({
    ...o, cost: f4(o.cost), market_value: f4(o.market_value), unrealized_gain: f4(o.unrealized_gain), accrued_income: f4(o.accrued_income), gain_pct: gainPct(heldGain, heldCost),
  });
  // Cost and gain of what is held. Cash is not a cost: it is reported under `cash` and in `net_value`.
  const held = rows.filter((r) => !r.synthetic);
  const heldCost = sumOf(held, 'cost');
  const heldGain = sumOf(held, 'unrealized_gain');
  return {
    columns: HOLDING_COLUMNS,
    rows,
    groups: [...groups.values()].map((g) => ({ ...money(g), weight_pct: pct(g.market_value.plus(g.accrued_income), totalNet) })),
    totals: {
      cost: f4(heldCost), market_value: f4(sumOf(core.accounts, 'market_value')), unrealized_gain: f4(heldGain), gain_pct: gainPct(heldGain, heldCost),
      cash: f4(sumOf(core.accounts, 'cash')), accrued: f4(sumOf(core.accounts, 'accrued')), other_assets: f4(sumOf(core.accounts, 'other_assets')),
      payables: f4(sumOf(core.accounts, 'payables')), net_value: f4(totalNet),
    },
  };
}

/** Totals by asset class, with cash, for the summary tiles. */
export function summaryView(core) {
  const view = holdingsView(core, { groupBy: 'asset_class', consolidate: true });
  return {
    columns: [
      { key: 'label', label: 'Asset class' }, { key: 'cost', label: 'Cost', type: 'money' }, { key: 'market_value', label: 'Market value', type: 'money' },
      { key: 'unrealized_gain', label: 'Unrealized gain', type: 'money' }, { key: 'weight_pct', label: 'Weight %', type: 'percent' },
    ],
    rows: view.groups,
    totals: view.totals,
  };
}

export default {
  name: 'valuation',
  register(router) {
    // An account with holdings, cash, open orders or unposted invoices cannot be closed (registered once per process).
    if (!closeChecks.includes(closeCheck)) closeChecks.push(closeCheck);

    router.get('/valuation/holdings', asyncHandler(async (req, res) => {
      const groupBy = req.query.group_by || 'asset_class';
      if (typeof groupBy !== 'string' || !Object.prototype.hasOwnProperty.call(GROUPS, groupBy)) throw badRequest(`group_by must be one of ${Object.keys(GROUPS).join(', ')}`, [{ path: 'group_by', message: 'Unknown grouping' }]);
      const accountIds = await accountsFromRequest(req.db, req);
      const asOf = await asOfDate(req.db, req.query.as_of);
      const core = await valuationAsOf(req.db, accountIds, asOf);
      res.json({ as_of: asOf, ...holdingsView(core, { groupBy, consolidate: ['true', '1'].includes(String(req.query.consolidate)) }) });
    }));

    router.get('/valuation/summary', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const asOf = await asOfDate(req.db, req.query.as_of);
      res.json({ as_of: asOf, accounts: accountIds.length, ...summaryView(await valuationAsOf(req.db, accountIds, asOf)) });
    }));

    router.get('/valuation/accounts', asyncHandler(async (req, res) => {
      const accountIds = await accountsFromRequest(req.db, req);
      const asOf = await asOfDate(req.db, req.query.as_of);
      const rows = (await valuationAsOf(req.db, accountIds, asOf)).accounts;
      const keys = ['market_value', 'cost', 'cash', 'accrued', 'other_assets', 'payables', 'net_value'];
      res.json({
        as_of: asOf,
        columns: [{ key: 'account_code', label: 'Account' }, { key: 'account_name', label: 'Name' },
          ...keys.map((k) => ({ key: k, label: k.replace('_', ' ').replace(/^./, (c) => c.toUpperCase()), type: 'money' }))],
        rows,
        totals: Object.fromEntries(keys.map((k) => [k, f4(sumOf(rows, k))])),
      });
    }));

    router.post('/valuation/rebuild', requireRole('admin', 'operations'), asyncHandler(async (req, res) => {
      // Administrators and operations; the coverage is cut down to the accounts the user may see, so a user limited
      // to some clients rebuilds only those. The rebuild and its audit row are one transaction.
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const { from, to } = dateRange(body);
      const accountIds = await accountsFromRequest(req.db, req, body);
      res.json({ from, to, ...(await withTx(async (tx) => {
        const result = await rebuildDaily(tx, accountIds, from, to);
        await audit(tx, req.user, 'valuation', null, 'rebuild', null,
          { from, to, scope_kind: typeof body.scope_kind === 'string' ? body.scope_kind : 'firm', scope_id: Number(body.scope_id) || null, accounts: accountIds.length });
        return result;
      })) });
    }));

    router.get('/valuation/series', asyncHandler(async (req, res) => {
      const { from, to } = dateRange(req.query);
      const accountIds = await accountsFromRequest(req.db, req);
      const rows = await valueSeries(req.db, accountIds, from, to);
      res.json({
        from, to,
        columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'net_value', label: 'Net value', type: 'money' },
          { key: 'market_value', label: 'Market value', type: 'money' }, { key: 'cash', label: 'Cash', type: 'money' },
          { key: 'net_flow', label: 'Net capital flow', type: 'money' }, { key: 'expenses', label: 'Expenses', type: 'money' }],
        rows,
        totals: { net_flow: f4(sumOf(rows, 'net_flow')), expenses: f4(sumOf(rows, 'expenses')) },
      });
    }));
  },
};
