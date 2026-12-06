// Builders for the regulatory and compliance working reports. Each takes a set of accounts and a period
// (`from` is the first day, `to` the last) and returns { key, title, tables: [{ title, columns, rows, totals }], notes }.
// They only read. They are internal working reports prepared to assist regulatory filing, not official formats.

import { many, one } from '../../db.js';
import { badRequest } from '../../http.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { getParam } from '../../lib/params.js';
import { formatDate } from '../reports/format.js';
import { computeReturns, ensureDaily, periodTable, resolveBenchmark } from '../performance/service.js';
import { benchmarkReturn } from '../securities/index.js';
import { valuationAsOf } from '../valuation/service.js';

export const WORKING_NOTE = 'Internal working report prepared to assist regulatory filing. It is not an official format; check the figures against the regulator\'s current requirements before filing.';

const f2 = (v) => D(v).toFixed(2);
const col = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
const money = (key, label, extra) => col(key, label, 'money', extra);
const percent = (key, label, extra) => col(key, label, 'percent', extra);
const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key] ?? 0)), ZERO);
const ratioPct = (part, whole, dp = 2) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(dp) : null);
const NO_STRATEGY = 'No strategy';

/**
 * Percent shares of a total, 2 dp, that add up to exactly 100.00: each share is rounded and the largest takes
 * the rounding difference. Null for every row when the total is not positive.
 */
export function shares(values) {
  const total = values.reduce((s, v) => s.plus(D(v)), ZERO);
  if (total.lte(0)) return values.map(() => null);
  const out = values.map((v) => D(v).times(100).div(total).toDecimalPlaces(2));
  const diff = D(100).minus(out.reduce((s, v) => s.plus(v), ZERO));
  if (!diff.isZero()) {
    let big = 0;
    values.forEach((v, i) => { if (D(v).gt(D(values[big]))) big = i; });
    out[big] = out[big].plus(diff);
  }
  return out.map((v) => v.toFixed(2));
}

/** Portfolio turnover: the lesser of purchases and sales divided by average assets, as a percent (2 dp). Null without assets. */
export function turnoverPct(purchases, sales, averageAssets) {
  if (D(averageAssets).lte(0)) return null;
  const lesser = D(purchases).lt(D(sales)) ? D(purchases) : D(sales);
  return lesser.times(100).div(D(averageAssets)).toFixed(2);
}

/** Client category from the owner's kind and the account's residency. */
export function clientCategory(ownerKind, residency) {
  if (residency && residency !== 'resident') return 'Non-resident';
  return ['individual', 'huf'].includes(ownerKind) ? 'Resident individual' : 'Corporate and other non-individual';
}
export const CLIENT_CATEGORIES = ['Resident individual', 'Non-resident', 'Corporate and other non-individual'];

const SERVICE_LABELS = { discretionary: 'Discretionary', non_discretionary: 'Non-discretionary', advisory: 'Advisory' };
const SERVICE_ORDER = ['Discretionary', 'Non-discretionary', 'Advisory', 'Other services'];
export const serviceLabel = (serviceType) => SERVICE_LABELS[serviceType] ?? 'Other services';

export const INVESTMENT_CATEGORIES = [
  'Listed equity', 'Unlisted equity', 'Debt: government securities', 'Debt: corporate bonds and debentures', 'Debt: money market instruments',
  'Debt: deposits', 'Mutual funds', 'Derivatives', 'Cash and equivalents', 'Others',
];

/** Investment category of a holding from its security family and subtype. */
export function investmentCategory({ security_family: family, security_subtype_code: subtype }) {
  switch (family) {
    case 'equity': return subtype === 'EQ_UNLISTED' ? 'Unlisted equity' : 'Listed equity';
    case 'fund': return 'Mutual funds';
    case 'debt': return subtype === 'BOND_GSEC' ? 'Debt: government securities' : 'Debt: corporate bonds and debentures';
    case 'discounted': return subtype === 'MMD_TBILL' ? 'Debt: government securities' : 'Debt: money market instruments';
    case 'deposit': return 'Debt: deposits';
    case 'future': case 'option': return 'Derivatives';
    case 'cash': return 'Cash and equivalents';
    default: return 'Others';
  }
}

/** Days from received to resolved, or to `asOf` while open. */
export const daysOpen = (complaint, asOf) => daysBetween(complaint.received_date, complaint.resolved_date && complaint.resolved_date <= asOf ? complaint.resolved_date : asOf);
export function ageBucket(days) {
  if (days <= 7) return '0-7 days';
  if (days <= 21) return '8-21 days';
  if (days <= 30) return '22-30 days';
  return 'Over 30 days';
}

// ---- shared reads ----

/** Accounts of the selection (optionally one strategy) with what the builders group by. */
export async function scopeAccounts(db, accountIds, strategyId = null) {
  if (!accountIds?.length) return [];
  return many(db, `
    select a.id, a.code, a.name, a.service_type, a.residency, a.strategy_id, a.owner_id, a.inception_date, a.closed_date, a.status,
      o.kind as owner_kind, o.name as owner_name, coalesce(s.name, $3) as strategy_name, s.approach, s.benchmark_id
    from account a join owner o on o.id = a.owner_id left join strategy s on s.id = a.strategy_id
    where a.id = any($1) and ($2::bigint is null or a.strategy_id = $2) order by a.code`, [accountIds, strategyId ?? null, NO_STRATEGY]);
}

const liveOn = (a, date) => a.inception_date && a.inception_date <= date && (!a.closed_date || a.closed_date > date);

async function valuesOn(db, ids, date) {
  if (!ids.length) return { holdings: [], byAccount: new Map() };
  const { holdings, accounts } = await valuationAsOf(db, ids, date);
  return { holdings, byAccount: new Map(accounts.map((a) => [a.account_id, a])) };
}

/** Average of the daily net value of each account over the period: Map account id -> Decimal. */
export async function averageAssets(db, ids, from, to) {
  const out = new Map(ids.map((id) => [id, ZERO]));
  if (!ids.length) return out;
  await ensureDaily(db, ids, addDays(from, -1), to);
  const days = daysBetween(from, to) + 1;
  const rows = await many(db, 'select account_id, sum(net_value) as total from account_value_daily where account_id = any($1) and date between $2 and $3 group by 1', [ids, from, to]);
  for (const r of rows) out.set(r.account_id, D(r.total).div(days));
  return out;
}

function byStrategy(accounts) {
  const map = new Map();
  for (const a of accounts) {
    const key = a.strategy_id ?? 0;
    if (!map.has(key)) map.set(key, { strategy_id: a.strategy_id, strategy: a.strategy_name, accounts: [] });
    map.get(key).accounts.push(a);
  }
  return [...map.values()].sort((x, y) => x.strategy.localeCompare(y.strategy));
}

// ---- 1. clients and assets ----

export async function clientAssetsSummary(db, { accountIds, from, to, strategy_id: strategyId = null }) {
  const accounts = await scopeAccounts(db, accountIds, strategyId);
  const ids = accounts.map((a) => a.id);
  const openDate = addDays(from, -1);
  const closing = await valuesOn(db, ids, to);
  const opening = await valuesOn(db, ids, openDate);
  const flows = new Map((ids.length ? await many(db, `
    select f.account_id, sum(case when f.amount > 0 then f.amount else 0 end) as inflow, sum(case when f.amount < 0 then -f.amount else 0 end) as outflow
    from capital_flow f left join txn t on t.id = f.txn_id
    where f.account_id = any($1) and f.date between $2 and $3 and (t.id is null or t.status = 'posted') group by 1`, [ids, from, to]) : []).map((r) => [r.account_id, r]));
  const net = (map, id) => D(map.get(id)?.net_value ?? 0);

  const tally = (labels, labelOf) => {
    const rows = labels.map((label) => ({ label, owners: new Set(), accounts: 0, assets: ZERO }));
    const allOwners = new Set();
    for (const a of accounts.filter((x) => liveOn(x, to))) {
      const row = rows.find((r) => r.label === labelOf(a));
      row.owners.add(a.owner_id);
      allOwners.add(a.owner_id);
      row.accounts += 1;
      row.assets = row.assets.plus(net(closing.byAccount, a.id));
    }
    const pcts = shares(rows.map((r) => r.assets));
    const out = rows.map((r, i) => ({ category: r.label, clients: r.owners.size, accounts: r.accounts, assets: f2(r.assets), pct: pcts[i] }));
    const total = sumOf(out, 'assets');
    return { rows: out, totals: { clients: allOwners.size, accounts: out.reduce((n, r) => n + r.accounts, 0), assets: f2(total), pct: total.gt(0) ? '100.00' : null } };
  };
  const columns = (first) => [col('category', first), col('clients', 'Clients', 'integer'), col('accounts', 'Accounts', 'integer'), money('assets', 'Assets'), percent('pct', '% of assets')];
  const byCategory = tally(CLIENT_CATEGORIES, (a) => clientCategory(a.owner_kind, a.residency));
  const byService = tally(SERVICE_ORDER, (a) => serviceLabel(a.service_type));

  const recon = SERVICE_ORDER.map((label) => ({ category: label, opening: ZERO, inflows: ZERO, outflows: ZERO, closing: ZERO }));
  for (const a of accounts) {
    const row = recon.find((r) => r.category === serviceLabel(a.service_type));
    row.opening = row.opening.plus(net(opening.byAccount, a.id));
    row.closing = row.closing.plus(net(closing.byAccount, a.id));
    row.inflows = row.inflows.plus(D(flows.get(a.id)?.inflow ?? 0));
    row.outflows = row.outflows.plus(D(flows.get(a.id)?.outflow ?? 0));
  }
  const reconRows = recon.map((r) => ({
    category: r.category, opening: f2(r.opening), inflows: f2(r.inflows), outflows: f2(r.outflows),
    movement: f2(r.closing.minus(r.opening).minus(r.inflows).plus(r.outflows)), closing: f2(r.closing),
  }));
  const reconTotals = Object.fromEntries(['opening', 'inflows', 'outflows', 'movement', 'closing'].map((k) => [k, f2(sumOf(reconRows, k))]));
  return {
    key: 'client-assets', title: 'Clients and assets',
    tables: [
      { title: `Clients and assets by client category, ${formatDate(to)}`, columns: columns('Client category'), ...byCategory },
      { title: `Clients and assets by service type, ${formatDate(to)}`, columns: columns('Service type'), ...byService },
      {
        title: `Assets reconciliation, ${formatDate(from)} to ${formatDate(to)}`,
        columns: [col('category', 'Service type'), money('opening', 'Opening assets'), money('inflows', 'Inflows'), money('outflows', 'Outflows'), money('movement', 'Market movement', { signed: true }), money('closing', 'Closing assets')],
        rows: reconRows, totals: reconTotals,
      },
    ],
    notes: [
      'A client is an owner with at least one account open on the closing date; an owner with accounts in two categories is counted in each and once in the total.',
      'Opening assets + inflows - outflows + market movement = closing assets. Market movement is the balancing figure: income and gains less fees and expenses.',
      `Opening assets are those at the close of ${openDate}. Inflows and outflows are capital added and withdrawn by clients, including securities transferred in or out at their transfer value.`,
    ],
  };
}

// ---- 2. assets by investment category ----

export async function assetsByCategory(db, { accountIds, to, strategy_id: strategyId = null }) {
  const accounts = await scopeAccounts(db, accountIds, strategyId);
  const { holdings, byAccount } = await valuesOn(db, accounts.map((a) => a.id), to);
  const totals = new Map(INVESTMENT_CATEGORIES.map((c) => [c, { value: ZERO, positions: 0 }]));
  for (const h of holdings) {
    const t = totals.get(investmentCategory(h));
    t.value = t.value.plus(D(h.market_value)).plus(D(h.accrued_income ?? 0));
    t.positions += 1;
  }
  let net = ZERO;
  for (const a of byAccount.values()) {
    net = net.plus(D(a.net_value));
    totals.get('Cash and equivalents').value = totals.get('Cash and equivalents').value.plus(D(a.cash));
  }
  // What is left (margin and application money, accrued income not tied to a holding, less payables) goes to Others.
  const allocated = [...totals.values()].reduce((s, t) => s.plus(t.value), ZERO);
  totals.get('Others').value = totals.get('Others').value.plus(net.minus(allocated));
  const pcts = shares(INVESTMENT_CATEGORIES.map((c) => totals.get(c).value));
  const rows = INVESTMENT_CATEGORIES.map((c, i) => ({ category: c, positions: totals.get(c).positions, value: f2(totals.get(c).value), pct: pcts[i] }));
  return {
    key: 'assets-by-category', title: 'Assets by investment category',
    tables: [{
      title: `Assets by investment category, ${formatDate(to)}`,
      columns: [col('category', 'Investment category'), col('positions', 'Positions', 'integer'), money('value', 'Value'), percent('pct', '% of total')],
      rows, totals: { value: f2(net), pct: net.gt(0) ? '100.00' : null },
    }],
    notes: ['Values are market value plus accrued income. Others includes margin and application money, less expenses payable. Percentages are rounded so that they add up to 100.'],
  };
}

// ---- 3. performance by strategy ----

const PERIOD_KEYS = ['1m', '3m', '6m', '1y', '3y', '5y', 'si'];
const PERIOD_LABELS = { '1m': '1 month', '3m': '3 months', '6m': '6 months', '1y': '1 year', '3y': '3 years', '5y': '5 years', si: 'Since inception' };
const pct4 = (fraction) => (fraction === null || fraction === undefined ? null : D(fraction).times(100).toFixed(2));

export async function performanceByStrategy(db, { accountIds, from, to, strategy_id: strategyId = null }) {
  const accounts = (await scopeAccounts(db, accountIds, strategyId)).filter((a) => a.inception_date && a.inception_date <= to && !['fund_investor', 'held_away'].includes(a.service_type));
  const rows = [];
  for (const g of byStrategy(accounts)) {
    const ids = g.accounts.map((a) => a.id);
    const table = await periodTable(db, ids, to, { method: 'twr_daily' });
    const openDate = addDays(from, -1);
    const period = (await computeReturns(db, ids, { from: openDate, to, method: 'twr_daily', totalOnly: true })).total;
    const benchmark = await resolveBenchmark(db, ids, to);
    const bmPeriod = benchmark ? await benchmarkReturn(db, benchmark.id, openDate, to).catch(() => null) : null;
    const by = new Map(table.periods.map((p) => [p.key, p]));
    const line = (measure, pick, periodValue) => ({
      strategy: g.strategy, measure, period: periodValue,
      ...Object.fromEntries(PERIOD_KEYS.map((k) => [k, by.get(k)?.available ? (pick(by.get(k)) === null || pick(by.get(k)) === undefined ? null : D(pick(by.get(k))).toFixed(2)) : null])),
    });
    const p = pct4(period.return);
    const b = pct4(bmPeriod);
    rows.push({ strategy: g.strategy, measure: `${ids.length} account${ids.length === 1 ? '' : 's'}`, _style: 'heading' });
    rows.push(line('Portfolio, after fees', (x) => x.return_pct, p));
    rows.push(line(benchmark ? `Benchmark: ${benchmark.name}` : 'Benchmark: none set', (x) => x.benchmark_return_pct, b));
    rows.push(line('Excess over benchmark', (x) => x.excess_return_pct, p !== null && b !== null ? D(p).minus(D(b)).toFixed(2) : null));
  }
  return {
    key: 'performance', title: 'Performance by investment approach',
    tables: [{
      title: `Performance by strategy against its benchmark, to ${formatDate(to)}`,
      columns: [col('strategy', 'Strategy'), col('measure', 'Measure'), percent('period', `${from} to ${to}`, { signed: true }), ...PERIOD_KEYS.map((k) => percent(k, PERIOD_LABELS[k], { signed: true }))],
      rows,
    }],
    notes: [
      'Returns are time-weighted (daily valuation, linked), after all fees and expenses, on the combined values and flows of the accounts of each strategy.',
      'Periods longer than a year are annualized; the reporting period and shorter periods are not. A blank means the strategy has no history for the period or no benchmark value.',
    ],
  };
}

// ---- 4. turnover ----

export async function portfolioTurnover(db, { accountIds, from, to, strategy_id: strategyId = null }) {
  const accounts = (await scopeAccounts(db, accountIds, strategyId)).filter((a) => a.inception_date && a.inception_date <= to);
  const ids = accounts.map((a) => a.id);
  const trades = new Map((ids.length ? await many(db, `
    select t.account_id,
      sum(case when tt.code in ('BUY', 'SWITCH_IN') then t.gross_amount else 0 end) as purchases,
      sum(case when tt.code in ('SELL', 'SWITCH_OUT', 'BUYBACK') then t.gross_amount else 0 end) as sales
    from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 group by 1`, [ids, from, to]) : []).map((r) => [r.account_id, r]));
  const avg = await averageAssets(db, ids, from, to);
  const accountRows = accounts.map((a) => {
    const p = D(trades.get(a.id)?.purchases ?? 0);
    const s = D(trades.get(a.id)?.sales ?? 0);
    return { strategy_id: a.strategy_id ?? 0, strategy: a.strategy_name, account_code: a.code, account_name: a.name, purchases: f2(p), sales: f2(s), average_assets: f2(avg.get(a.id)), turnover_pct: turnoverPct(p, s, avg.get(a.id)) };
  }).filter((r) => !D(r.average_assets).isZero() || !D(r.purchases).isZero() || !D(r.sales).isZero());
  const strategyRows = byStrategy(accounts).map((g) => {
    const mine = accountRows.filter((r) => r.strategy_id === (g.strategy_id ?? 0));
    const p = sumOf(mine, 'purchases');
    const s = sumOf(mine, 'sales');
    const a = g.accounts.reduce((t, x) => t.plus(avg.get(x.id)), ZERO);
    return { strategy: g.strategy, accounts: mine.length, purchases: f2(p), sales: f2(s), average_assets: f2(a), turnover_pct: turnoverPct(p, s, a) };
  }).filter((r) => r.accounts > 0);
  const totalsOf = (rows) => {
    const p = sumOf(rows, 'purchases'); const s = sumOf(rows, 'sales'); const a = sumOf(rows, 'average_assets');
    return { purchases: f2(p), sales: f2(s), average_assets: f2(a), turnover_pct: turnoverPct(p, s, a) };
  };
  const figures = [money('purchases', 'Purchases'), money('sales', 'Sales'), money('average_assets', 'Average assets'), percent('turnover_pct', 'Turnover')];
  return {
    key: 'turnover', title: 'Portfolio turnover',
    tables: [
      { title: `Turnover by strategy, ${formatDate(from)} to ${formatDate(to)}`, columns: [col('strategy', 'Strategy'), col('accounts', 'Accounts', 'integer'), ...figures], rows: strategyRows, totals: totalsOf(strategyRows) },
      { title: `Turnover by account, ${formatDate(from)} to ${formatDate(to)}`, columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('strategy', 'Strategy'), ...figures], rows: accountRows.map(({ strategy_id: _s, ...r }) => r), totals: totalsOf(accountRows) },
    ],
    notes: [
      'Turnover = the lesser of purchases and sales in the period / average assets, shown as a percent. It is not annualized.',
      'Purchases and sales are the gross value of buys and sells of securities and fund switches, before charges. Deposits placed and matured, redemptions at maturity, derivatives and corporate actions are left out.',
      'Average assets are the average of the daily net value over the period.',
    ],
  };
}

// ---- 5. fees and expenses ----

const FEE_COLUMNS = [['management_fee', 'Management fee'], ['performance_fee', 'Performance fee'], ['custody', 'Custody'], ['brokerage', 'Brokerage'], ['transaction_charges', 'Transaction charges'], ['other', 'Other expenses']];

export async function feesAndExpenses(db, { accountIds, from, to, strategy_id: strategyId = null }) {
  const accounts = (await scopeAccounts(db, accountIds, strategyId)).filter((a) => a.inception_date && a.inception_date <= to);
  const ids = accounts.map((a) => a.id);
  const expense = ids.length ? await many(db, `
    select t.account_id, tt.expense_kind as kind, sum(-t.net_amount) as amount
    from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 and tt.expense_kind is not null and tt.expense_kind <> 'tax' group by 1, 2`, [ids, from, to]) : [];
  const trade = ids.length ? await many(db, `
    select t.account_id, sum(t.brokerage) as brokerage, sum(t.taxes + t.other_charges) as charges
    from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 and tt.lot_action <> 'none' group by 1`, [ids, from, to]) : [];
  const avg = await averageAssets(db, ids, from, to);
  const strategyOf = new Map(accounts.map((a) => [a.id, a.strategy_id ?? 0]));
  const groups = byStrategy(accounts).map((g) => ({ ...g, average_assets: g.accounts.reduce((t, x) => t.plus(avg.get(x.id)), ZERO), ...Object.fromEntries(FEE_COLUMNS.map(([k]) => [k, ZERO])) }));
  const groupOf = (accountId) => groups.find((g) => (g.strategy_id ?? 0) === strategyOf.get(accountId));
  for (const e of expense) {
    const g = groupOf(e.account_id);
    const key = ['management_fee', 'performance_fee', 'custody', 'brokerage'].includes(e.kind) ? e.kind : 'other';
    g[key] = g[key].plus(D(e.amount));
  }
  for (const t of trade) {
    const g = groupOf(t.account_id);
    g.brokerage = g.brokerage.plus(D(t.brokerage));
    g.transaction_charges = g.transaction_charges.plus(D(t.charges));
  }
  const amountRows = groups.map((g) => {
    const row = { strategy: g.strategy, average_assets: f2(g.average_assets), ...Object.fromEntries(FEE_COLUMNS.map(([k]) => [k, f2(g[k])])) };
    row.total = f2(FEE_COLUMNS.reduce((s, [k]) => s.plus(g[k]), ZERO));
    return row;
  });
  const keys = [...FEE_COLUMNS.map(([k]) => k), 'total'];
  const amountTotals = Object.fromEntries(['average_assets', ...keys].map((k) => [k, f2(sumOf(amountRows, k))]));
  const pctRow = (r) => ({ strategy: r.strategy, average_assets: r.average_assets, ...Object.fromEntries(keys.map((k) => [k, ratioPct(r[k], r.average_assets, 4)])) });
  const labels = [...FEE_COLUMNS, ['total', 'Total']];
  return {
    key: 'fees-expenses', title: 'Fees and expenses charged',
    tables: [
      { title: `Fees and expenses by strategy, ${formatDate(from)} to ${formatDate(to)}`, columns: [col('strategy', 'Strategy'), money('average_assets', 'Average assets'), ...labels.map(([k, l]) => money(k, l))], rows: amountRows, totals: amountTotals },
      { title: 'As a percent of average assets', columns: [col('strategy', 'Strategy'), money('average_assets', 'Average assets'), ...labels.map(([k, l]) => percent(k, l))], rows: amountRows.map(pctRow), totals: pctRow({ strategy: '', ...amountTotals }) },
    ],
    notes: [
      'Fees are the amounts charged to the accounts in the period, including any tax posted on the same transaction. Tax on fees posted separately, loads and sundry expenses are under other expenses.',
      'Brokerage and transaction charges are those on purchases and sales (they are part of cost or reduce proceeds). Percentages are of the average daily net value for the period and are not annualized.',
    ],
  };
}

// ---- 6. related parties and brokers ----

export async function relatedParties(db, { accountIds, from, to, strategy_id: strategyId = null }) {
  const accounts = await scopeAccounts(db, accountIds, strategyId);
  const ids = accounts.map((a) => a.id);
  const parties = await many(db, `
    select s.id as security_id, s.name as security_name, rp.relationship, rp.note
    from related_party rp join security s on s.id = rp.security_id or (rp.issuer_id is not null and s.issuer_id = rp.issuer_id)
    where rp.valid_from <= $2 and (rp.valid_to is null or rp.valid_to >= $1)`, [from, to]);
  const relation = new Map(parties.map((p) => [p.security_id, p.relationship]));
  const { holdings, byAccount } = await valuesOn(db, ids, to);
  const holdingRows = holdings.filter((h) => relation.has(h.security_id)).map((h) => {
    const value = D(h.market_value).plus(D(h.accrued_income ?? 0));
    return { account_code: h.account_code, account_name: h.account_name, security_name: h.security_name, relationship: relation.get(h.security_id), quantity: h.quantity, value: f2(value), pct_of_portfolio: ratioPct(value, byAccount.get(h.account_id)?.net_value ?? 0) };
  });
  const securityIds = [...relation.keys()];
  const txns = ids.length && securityIds.length ? await many(db, `
    select t.trade_date, a.code as account_code, a.name as account_name, s.id as security_id, s.name as security_name, tt.name as type_name, t.quantity, t.gross_amount
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id join security s on s.id = t.security_id
    where t.account_id = any($1) and t.security_id = any($2) and t.status = 'posted' and t.trade_date between $3 and $4 order by t.trade_date, t.id`, [ids, securityIds, from, to]) : [];
  const brokers = ids.length ? await many(db, `
    select coalesce(b.name, 'No broker recorded') as broker, count(*)::int as trades, sum(t.gross_amount) as traded_value, sum(t.brokerage) as brokerage
    from txn t join txn_type tt on tt.id = t.txn_type_id left join broker b on b.id = t.broker_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 and tt.lot_action <> 'none' and tt.cash_effect <> 0
    group by 1 order by sum(t.brokerage) desc, 1`, [ids, from, to]) : [];
  const brokerPcts = shares(brokers.map((b) => b.brokerage));
  const totalAssets = [...byAccount.values()].reduce((s, a) => s.plus(D(a.net_value)), ZERO);
  return {
    key: 'related-parties', title: 'Related parties and brokers',
    tables: [
      {
        title: `Holdings in related-party securities, ${formatDate(to)}`,
        columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('security_name', 'Security'), col('relationship', 'Relationship'), col('quantity', 'Quantity', 'quantity'), money('value', 'Value'), percent('pct_of_portfolio', '% of portfolio')],
        rows: holdingRows, totals: { value: f2(sumOf(holdingRows, 'value')), pct_of_portfolio: ratioPct(sumOf(holdingRows, 'value'), totalAssets) },
      },
      {
        title: `Transactions in related-party securities, ${formatDate(from)} to ${formatDate(to)}`,
        columns: [col('trade_date', 'Date', 'date'), col('account_code', 'Account'), col('security_name', 'Security'), col('relationship', 'Relationship'), col('type_name', 'Transaction'), col('quantity', 'Quantity', 'quantity'), money('gross_amount', 'Amount')],
        rows: txns.map((t) => ({ ...t, relationship: relation.get(t.security_id), gross_amount: f2(t.gross_amount) })), totals: { gross_amount: f2(sumOf(txns, 'gross_amount')) },
      },
      {
        title: `Brokerage paid by broker, ${formatDate(from)} to ${formatDate(to)}`,
        columns: [col('broker', 'Broker'), col('trades', 'Trades', 'integer'), money('traded_value', 'Value traded'), money('brokerage', 'Brokerage'), percent('pct', '% of brokerage')],
        rows: brokers.map((b, i) => ({ ...b, traded_value: f2(b.traded_value), brokerage: f2(b.brokerage), pct: brokerPcts[i] })),
        totals: { trades: brokers.reduce((n, b) => n + b.trades, 0), traded_value: f2(sumOf(brokers, 'traded_value')), brokerage: f2(sumOf(brokers, 'brokerage')), pct: sumOf(brokers, 'brokerage').gt(0) ? '100.00' : null },
      },
    ],
    notes: [
      'Related parties are the securities and issuers recorded in the related-party register that were in force during the period.',
      'The total percent of the first table is of all assets in the selection; each line is a percent of that account\'s own portfolio.',
    ],
  };
}

// ---- 7. complaints ----

const COMPLAINT_LABELS = { service: 'Service', reporting: 'Reporting and statements', fees: 'Fees and charges', performance: 'Performance', transactions: 'Transactions', mis_selling: 'Suitability and selling', other: 'Other' };

// `visibleAccountIds` (null = no limit) is set for a user limited to some clients: only complaints of those accounts,
// and complaints recorded against no account, are counted.
export async function complaintsSummary(db, { from, to, strategy_id: strategyId = null, visibleAccountIds = null }) {
  const all = await many(db, `
    select c.*, a.code as account_code from complaint c left join account a on a.id = c.account_id
    where c.received_date <= $1 and ($2::bigint is null or a.strategy_id = $2)
      and ($3::bigint[] is null or c.account_id is null or c.account_id = any($3::bigint[])) order by c.received_date, c.id`, [to, strategyId ?? null, visibleAccountIds]);
  const rows = Object.entries(COMPLAINT_LABELS).map(([key, label]) => ({ key, category: label, opening: 0, received: 0, resolved: 0, closing: 0, days: 0 }));
  for (const c of all) {
    const r = rows.find((x) => x.key === c.category) ?? rows[rows.length - 1];
    const resolved = c.resolved_date && c.resolved_date <= to ? c.resolved_date : null;
    if (c.received_date < from && (!resolved || resolved >= from)) r.opening += 1;
    if (c.received_date >= from) r.received += 1;
    if (resolved && resolved >= from) { r.resolved += 1; r.days += daysBetween(c.received_date, resolved); }
    if (!resolved) r.closing += 1;
  }
  const avgDays = (days, n) => (n ? D(days).div(n).toFixed(1) : null);
  const shown = rows.filter((r) => r.opening || r.received || r.resolved || r.closing).map(({ key: _k, days, ...r }) => ({ ...r, average_days: avgDays(days, r.resolved) }));
  const t = rows.reduce((s, r) => ({ opening: s.opening + r.opening, received: s.received + r.received, resolved: s.resolved + r.resolved, closing: s.closing + r.closing, days: s.days + r.days }), { opening: 0, received: 0, resolved: 0, closing: 0, days: 0 });
  const pending = all.filter((c) => !(c.resolved_date && c.resolved_date <= to)).map((c) => {
    const days = daysOpen(c, to);
    return { received_date: c.received_date, complainant_name: c.complainant_name, account_code: c.account_code, category: COMPLAINT_LABELS[c.category] ?? c.category, days_open: days, age: ageBucket(days) };
  });
  return {
    key: 'complaints', title: 'Complaints',
    tables: [
      {
        title: `Complaints register summary, ${formatDate(from)} to ${formatDate(to)}`,
        columns: [col('category', 'Category'), col('opening', 'Pending at start', 'integer'), col('received', 'Received', 'integer'), col('resolved', 'Resolved', 'integer'), col('closing', 'Pending at end', 'integer'), col('average_days', 'Average days to resolve', 'quantity')],
        rows: shown, totals: { opening: t.opening, received: t.received, resolved: t.resolved, closing: t.closing, average_days: avgDays(t.days, t.resolved) },
      },
      {
        title: `Complaints pending on ${formatDate(to)}`,
        columns: [col('received_date', 'Received', 'date'), col('complainant_name', 'Complainant'), col('account_code', 'Account'), col('category', 'Category'), col('days_open', 'Days open', 'integer'), col('age', 'Age')],
        rows: pending,
      },
    ],
    notes: ['Pending at start + received - resolved = pending at end. Average days to resolve covers complaints resolved in the period, from the day received to the day resolved.'],
  };
}

// ---- 9. large holdings ----

export async function largeHoldings(db, { accountIds, to, strategy_id: strategyId = null, security_limit_pct: x = null, issuer_limit_pct: y = null }) {
  const limitX = D(x ?? await getParam(db, 'regulatory_security_limit_pct', '10'));
  const limitY = D(y ?? await getParam(db, 'regulatory_issuer_limit_pct', '15'));
  const accounts = await scopeAccounts(db, accountIds, strategyId);
  const { holdings, byAccount } = await valuesOn(db, accounts.map((a) => a.id), to);
  const total = [...byAccount.values()].reduce((s, a) => s.plus(D(a.net_value)), ZERO);
  const valueOf = (h) => D(h.market_value).plus(D(h.accrued_income ?? 0));
  const big = holdings.map((h) => ({ h, pct: ratioPct(valueOf(h), byAccount.get(h.account_id)?.net_value ?? 0) }))
    .filter((r) => r.pct !== null && D(r.pct).gt(limitX))
    .map(({ h, pct }) => ({ account_code: h.account_code, account_name: h.account_name, security_name: h.security_name, value: f2(valueOf(h)), pct_of_portfolio: pct }))
    .sort((a, b) => D(b.pct_of_portfolio).cmp(D(a.pct_of_portfolio)) || a.account_code.localeCompare(b.account_code));
  const securityIds = [...new Set(holdings.map((h) => h.security_id))];
  const issuers = new Map((securityIds.length ? await many(db, 'select s.id, i.id as issuer_id, i.name from security s join issuer i on i.id = s.issuer_id where s.id = any($1)', [securityIds]) : []).map((r) => [r.id, r]));
  const groups = new Map();
  for (const h of holdings) {
    const issuer = issuers.get(h.security_id);
    const key = issuer ? `i${issuer.issuer_id}` : `s${h.security_id}`;
    const g = groups.get(key) ?? { issuer: issuer ? issuer.name : `${h.security_name} (no issuer recorded)`, securities: new Set(), accounts: new Set(), value: ZERO };
    g.securities.add(h.security_id);
    g.accounts.add(h.account_id);
    g.value = g.value.plus(valueOf(h));
    groups.set(key, g);
  }
  const issuerRows = [...groups.values()].map((g) => ({ issuer: g.issuer, securities: g.securities.size, accounts: g.accounts.size, value: f2(g.value), pct_of_assets: ratioPct(g.value, total) }))
    .filter((r) => r.pct_of_assets !== null && D(r.pct_of_assets).gt(limitY)).sort((a, b) => D(b.value).cmp(D(a.value)));
  return {
    key: 'large-holdings', title: 'Large holdings and concentration',
    tables: [
      { title: `Securities above ${limitX.toFixed(2)}% of a portfolio, ${formatDate(to)}`, columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('security_name', 'Security'), money('value', 'Value'), percent('pct_of_portfolio', '% of portfolio')], rows: big },
      { title: `Issuers above ${limitY.toFixed(2)}% of all assets, ${formatDate(to)}`, columns: [col('issuer', 'Issuer'), col('securities', 'Securities', 'integer'), col('accounts', 'Accounts', 'integer'), money('value', 'Value'), percent('pct_of_assets', '% of all assets')], rows: issuerRows },
    ],
    notes: [`A portfolio is one account; all assets are the net value of every account in the selection (${f2(total)}). A security with no issuer recorded is treated as its own issuer.`],
  };
}

// ---- 10. alternative fund summary ----

// A fund summary is about every investor of each fund, so a user limited to some clients (`visibleAccountIds` set) gets none.
export async function aifFundSummary(db, { to, strategy_id: strategyId = null, visibleAccountIds = null }) {
  const installed = (await one(db, "select to_regclass('public.fund') as t")).t;
  if (!installed) return { key: 'aif-summary', title: 'Alternative fund summary', tables: [], notes: ['The funds module is not installed, so there is nothing to show.'] };
  if (visibleAccountIds) return { key: 'aif-summary', title: 'Alternative fund summary', tables: [], notes: ['This summary covers every investor of each fund, and your access is limited to some clients.'] };
  const funds = await many(db, 'select f.*, s.name as strategy_name from fund f join strategy s on s.id = f.strategy_id where ($1::bigint is null or f.strategy_id = $1) order by f.name', [strategyId ?? null]);
  const summary = []; const categories = []; const byType = []; const bySector = [];
  for (const f of funds) {
    const investors = await many(db, `
      select a.id, a.residency, o.kind as owner_kind,
        coalesce((select sum(case when t.kind in ('subscription','transfer_in','distribution_reinvest') then t.units else -t.units end) from fund_unit_txn t
                  where t.fund_id = $1 and t.investor_account_id = a.id and t.status = 'allotted' and t.nav_date <= $3), 0) as units,
        coalesce((select sum(c.amount) from commitment c where c.account_id = a.id and c.date <= $3), 0) as committed,
        coalesce((select sum(p.amount_due) from drawdown_payment p join drawdown d on d.id = p.drawdown_id where p.account_id = a.id and d.date <= $3), 0) as called,
        coalesce((select sum(p.amount_paid) from drawdown_payment p join drawdown d on d.id = p.drawdown_id where p.account_id = a.id and d.date <= $3), 0) as received
      from account a join owner o on o.id = a.owner_id
      where (a.service_type = 'fund_investor' and a.strategy_id = $2) or a.id in (select investor_account_id from fund_unit_txn where fund_id = $1 and status = 'allotted')`, [f.id, f.strategy_id, to]);
    const counted = investors.filter((i) => D(i.units).gt(0) || D(i.committed).gt(0));
    const { holdings, byAccount } = await valuesOn(db, [f.fund_account_id], to);
    const value = byAccount.get(f.fund_account_id) ?? { net_value: '0', cash: '0' };
    const nav = await one(db, "select date, nav_per_unit from fund_nav where fund_id = $1 and status = 'published' and fund_class_id is null and date <= $2 order by date desc limit 1", [f.id, to]);
    const committed = sumOf(investors, 'committed'); const called = sumOf(investors, 'called');
    summary.push({
      fund: f.name, corpus: f2(committed), drawn: f2(called), received: f2(sumOf(investors, 'received')), undrawn: f2(committed.minus(called)), investments: f2(sumOf(holdings, 'market_value')),
      net_assets: f2(value.net_value), units: sumOf(investors, 'units').toFixed(4), nav_date: nav?.date ?? null, nav_per_unit: nav ? D(nav.nav_per_unit).toFixed(4) : null, investors: counted.length,
    });
    const units = sumOf(counted, 'units');
    for (const label of CLIENT_CATEGORIES) {
      const mine = counted.filter((i) => clientCategory(i.owner_kind, i.residency) === label);
      categories.push({ fund: f.name, category: label, investors: mine.length, committed: f2(sumOf(mine, 'committed')), units: sumOf(mine, 'units').toFixed(4), pct_of_units: ratioPct(sumOf(mine, 'units'), units) });
    }
    const group = (keyOf, target) => {
      const m = new Map();
      for (const h of holdings) m.set(keyOf(h), (m.get(keyOf(h)) ?? ZERO).plus(D(h.market_value)));
      const entries = [...m.entries()].sort((a, b) => b[1].cmp(a[1]));
      const pcts = shares(entries.map(([, v]) => v));
      entries.forEach(([label, v], i) => target.push({ fund: f.name, label, value: f2(v), pct: pcts[i] }));
    };
    group((h) => h.security_type ?? 'Other', byType);
    group((h) => h.sector || 'No sector recorded', bySector);
  }
  const split = (title, first, rows) => ({ title, columns: [col('fund', 'Fund'), col('label', first), money('value', 'Market value'), percent('pct', '% of investments')], rows });
  return {
    key: 'aif-summary', title: 'Alternative fund summary',
    tables: [
      {
        title: `Corpus, commitments and net assets, ${formatDate(to)}`,
        columns: [col('fund', 'Fund'), money('corpus', 'Corpus (commitments)'), money('drawn', 'Drawn'), money('received', 'Received'), money('undrawn', 'Undrawn'), money('investments', 'Investments'), money('net_assets', 'Net assets'),
          col('units', 'Units', 'quantity'), col('nav_per_unit', 'NAV per unit', 'price'), col('nav_date', 'NAV date', 'date'), col('investors', 'Investors', 'integer')],
        rows: summary,
      },
      { title: 'Investors by category', columns: [col('fund', 'Fund'), col('category', 'Investor category'), col('investors', 'Investors', 'integer'), money('committed', 'Committed'), col('units', 'Units', 'quantity'), percent('pct_of_units', '% of units')], rows: categories },
      split('Investments by type', 'Security type', byType),
      split('Investments by sector', 'Sector', bySector),
    ],
    notes: ['Corpus is the total committed by investors up to the date; drawn is the total of drawdown notices issued. The NAV is the latest published on or before the date (funds with unit classes show none here).'],
  };
}

// ---- 8. client-wise disclosure statement ----

export async function disclosureStatement(db, { accountId, from, to, disclaimer = null }) {
  const account = (await scopeAccounts(db, [accountId]))[0];
  if (!account) throw badRequest('Choose an account', [{ path: 'scope_id', message: 'Not found' }]);
  const openDate = addDays(from, -1);
  const closing = await valuesOn(db, [account.id], to);
  const opening = await valuesOn(db, [account.id], openDate);
  const end = closing.byAccount.get(account.id) ?? { net_value: '0', cash: '0', accrued: '0', other_assets: '0', payables: '0' };
  const start = opening.byAccount.get(account.id) ?? { net_value: '0' };
  const txns = await many(db, `
    select t.id, t.trade_date, tt.code, tt.name as type_name, tt.income_kind, tt.expense_kind, tt.lot_action, s.name as security_name, t.quantity, t.price, t.gross_amount,
      t.brokerage, t.taxes, t.other_charges, t.net_amount, t.narration
    from txn t join txn_type tt on tt.id = t.txn_type_id left join security s on s.id = t.security_id
    where t.account_id = $1 and t.status = 'posted' and t.trade_date between $2 and $3 order by t.trade_date, t.id`, [account.id, from, to]);
  const flow = await one(db, `
    select coalesce(sum(case when f.amount > 0 then f.amount else 0 end), 0) as inflow, coalesce(sum(case when f.amount < 0 then -f.amount else 0 end), 0) as outflow
    from capital_flow f left join txn t on t.id = f.txn_id where f.account_id = $1 and f.date between $2 and $3 and (t.id is null or t.status = 'posted')`, [account.id, from, to]);
  const income = txns.filter((t) => t.income_kind).map((t) => ({ date: t.trade_date, type_name: t.type_name, security_name: t.security_name, gross: f2(t.gross_amount), tax: f2(t.taxes), net: f2(t.net_amount) }));
  const feeRows = txns.filter((t) => t.expense_kind && t.expense_kind !== 'tax').map((t) => ({ date: t.trade_date, charge: t.type_name, details: t.narration, amount: f2(D(t.net_amount).neg()) }));
  const trades = txns.filter((t) => t.lot_action !== 'none');
  const brokerage = sumOf(trades, 'brokerage'); const charges = sumOf(trades, 'taxes').plus(sumOf(trades, 'other_charges'));
  if (brokerage.gt(0)) feeRows.push({ date: null, charge: 'Brokerage on purchases and sales', details: `${trades.length} trade${trades.length === 1 ? '' : 's'}`, amount: f2(brokerage) });
  if (charges.gt(0)) feeRows.push({ date: null, charge: 'Taxes and other charges on purchases and sales', details: null, amount: f2(charges) });
  const net = D(end.net_value);
  const holdingRows = closing.holdings.map((h) => {
    const value = D(h.market_value).plus(D(h.accrued_income ?? 0));
    return { security_name: h.security_name, asset_class: h.asset_class, quantity: h.quantity, cost: f2(h.cost), price: h.price, value: f2(value), weight_pct: ratioPct(value, net) };
  });
  holdingRows.push({ security_name: 'Cash and bank', asset_class: 'Cash and equivalents', value: f2(end.cash), weight_pct: ratioPct(end.cash, net) });
  const rest = net.minus(sumOf(holdingRows, 'value'));
  if (!rest.isZero()) holdingRows.push({ security_name: 'Other assets less payables', asset_class: 'Other', value: f2(rest), weight_pct: ratioPct(rest, net) });
  const incomeTotal = sumOf(income, 'gross'); const feeTotal = sumOf(feeRows, 'amount');
  const movement = net.minus(D(start.net_value)).minus(D(flow.inflow)).plus(D(flow.outflow));

  const started = account.inception_date && account.inception_date <= to;
  const period = started ? (await computeReturns(db, [account.id], { from: openDate, to, method: 'twr_daily' })).total : null;
  const table = started ? await periodTable(db, [account.id], to, { method: 'twr_daily' }) : null;
  const si = table?.periods.find((p) => p.key === 'si');
  const benchmark = started ? await resolveBenchmark(db, [account.id], to) : null;
  const bm = benchmark ? await benchmarkReturn(db, benchmark.id, openDate, to).catch(() => null) : null;
  const p = pct4(period?.return); const b = pct4(bm);
  const two = (v) => (v === null || v === undefined ? null : D(v).toFixed(2));
  const text = disclaimer || await getParam(db, 'regulatory_disclosure_disclaimer', '');
  return {
    key: 'disclosure', title: `Investor disclosure statement: ${account.code} ${account.name}`, account,
    tables: [
      {
        title: 'Account details', columns: [col('item', 'Item'), col('detail', 'Detail')],
        rows: [
          { item: 'Account', detail: `${account.code} ${account.name}` }, { item: 'Client', detail: account.owner_name },
          { item: 'Investment approach', detail: [account.strategy_name === NO_STRATEGY ? null : account.strategy_name, account.approach].filter(Boolean).join(': ') || 'Not assigned' },
          { item: 'Service', detail: serviceLabel(account.service_type) }, { item: 'Account opened', detail: account.inception_date ?? 'Not yet active' },
          { item: 'Benchmark', detail: benchmark?.name ?? 'None set' }, { item: 'Statement period', detail: `${from} to ${to}` },
        ],
      },
      {
        title: 'Portfolio value', columns: [col('item', 'Item'), money('amount', 'Amount')],
        rows: [
          { item: `Opening value, ${openDate}`, amount: f2(start.net_value) }, { item: 'Capital added', amount: f2(flow.inflow) }, { item: 'Capital withdrawn', amount: f2(D(flow.outflow).neg()) },
          { item: 'Income, gains and losses, less fees and charges', amount: f2(movement) }, { item: `Closing value, ${to}`, amount: f2(net), _style: 'subtotal' },
        ],
      },
      {
        title: `Holdings on ${formatDate(to)}`,
        columns: [col('security_name', 'Security'), col('asset_class', 'Asset class'), col('quantity', 'Quantity', 'quantity'), money('cost', 'Cost'), col('price', 'Price', 'price'), money('value', 'Value'), percent('weight_pct', 'Weight')],
        rows: holdingRows, totals: { cost: f2(sumOf(holdingRows, 'cost')), value: f2(net), weight_pct: net.gt(0) ? '100.00' : null },
      },
      {
        title: 'Transactions in the period',
        columns: [col('trade_date', 'Date', 'date'), col('type_name', 'Transaction'), col('security_name', 'Security'), col('quantity', 'Quantity', 'quantity'), col('price', 'Price', 'price'), money('charges', 'Charges'), money('net_amount', 'Net amount', { signed: true })],
        rows: txns.map((t) => ({ trade_date: t.trade_date, type_name: t.type_name, security_name: t.security_name, quantity: D(t.quantity).isZero() ? null : t.quantity, price: D(t.price).isZero() ? null : t.price, charges: f2(D(t.brokerage).plus(D(t.taxes)).plus(D(t.other_charges))), net_amount: f2(t.net_amount) })),
      },
      {
        title: 'Income received',
        columns: [col('date', 'Date', 'date'), col('type_name', 'Income'), col('security_name', 'Security'), money('gross', 'Gross'), money('tax', 'Tax deducted'), money('net', 'Net received')],
        rows: income, totals: { gross: f2(incomeTotal), tax: f2(sumOf(income, 'tax')), net: f2(sumOf(income, 'net')) },
      },
      {
        title: 'Fees and charges', columns: [col('date', 'Date', 'date'), col('charge', 'Charge'), col('details', 'Details'), money('amount', 'Amount')],
        rows: feeRows, totals: { amount: f2(feeTotal) },
      },
      {
        title: 'Performance against benchmark',
        columns: [col('period', 'Period'), percent('portfolio', 'Portfolio, after fees', { signed: true }), percent('benchmark', benchmark ? benchmark.name : 'Benchmark', { signed: true }), percent('excess', 'Excess', { signed: true })],
        rows: [
          { period: `${from} to ${to}`, portfolio: p, benchmark: b, excess: p !== null && b !== null ? D(p).minus(D(b)).toFixed(2) : null },
          { period: si?.available ? `Since inception, ${table.inception_date}${si.annualized ? ' (annualized)' : ''}` : 'Since inception', portfolio: two(si?.return_pct), benchmark: two(si?.benchmark_return_pct), excess: two(si?.excess_return_pct) },
        ],
      },
    ],
    summary: { opening: f2(start.net_value), inflows: f2(flow.inflow), outflows: f2(flow.outflow), movement: f2(movement), closing: f2(net), income: f2(incomeTotal), fees: f2(feeTotal) },
    notes: [
      'Returns are time-weighted and after all fees and expenses. The statement period is not annualized; since inception is annualized when longer than a year.',
      'Brokerage and transaction charges on purchases and sales are part of cost or reduce sale proceeds; they are listed under fees and charges for information.',
      ...(text ? [text] : []),
    ],
  };
}

/** Builders that make up a filing pack, in order, by filing kind. */
export const PACK_SECTIONS = {
  portfolio_manager: [clientAssetsSummary, assetsByCategory, performanceByStrategy, portfolioTurnover, feesAndExpenses, relatedParties, complaintsSummary, largeHoldings],
  alternative_fund: [aifFundSummary, assetsByCategory, feesAndExpenses, relatedParties, complaintsSummary, largeHoldings],
};
