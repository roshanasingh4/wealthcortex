// Portfolio manager formats: the monthly report to the regulator, the disclosure document tables and the
// quarterly report to a client. Values come from the valuation service, returns from the performance service.

import { many, one } from '../../../../db.js';
import { addDays, addYears } from '../../../../lib/dates.js';
import { D, ZERO } from '../../../../lib/money.js';
import { valuationAsOf } from '../../../valuation/service.js';
import { realizedGains } from '../../../accounting/index.js';
import { complaintTally, financialYear, footing, toUnit, turnoverRatio } from '../calc.js';
import { PMS_CATEGORY_KEYS, derivePmsBucket, strategyLabel } from '../classify.js';
import {
  PMS_SERVICES, SERVICE_NAMES, benchmarkPeriods, capitalFlows, complaintsFor, dailyTotals, firmAccounts, liveOn, pmsCategoryOf, relatedSecurities, securityFacts, sumBy, tradedValue, twrrPeriods,
} from './common.js';

const BUCKETS = ['equity_listed', 'equity_unlisted', 'plain_debt_listed', 'plain_debt_unlisted', 'structured_debt_listed', 'structured_debt_unlisted', 'derivatives_equity', 'derivatives_commodity', 'derivatives_others', 'mutual_funds', 'others'];
const PERIOD_KEYS = ['1m', '3m', '6m', '1y', '2y', '3y', '4y', '5y', 'si'];
const valueOf = (h) => D(h.market_value).plus(D(h.accrued_income ?? 0));
const pctOf = (part, whole) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(2) : null);
const check = (name, expected, reported, tolerance = '1') => {
  const difference = D(reported).minus(D(expected));
  return { check: name, expected: D(expected).toFixed(2), reported: D(reported).toFixed(2), difference: difference.toFixed(2), ok: difference.abs().lte(D(tolerance)) };
};
const groupByApproach = (accounts) => {
  const map = new Map();
  for (const a of accounts) {
    if (!map.has(a.strategy_id ?? 0)) map.set(a.strategy_id ?? 0, { strategy_id: a.strategy_id, approach: a.approach_name ?? 'No investment approach', sebi_strategy: a.sebi_strategy, benchmark_id: a.benchmark_id, benchmark_name: a.benchmark_name, accounts: [] });
    map.get(a.strategy_id ?? 0).accounts.push(a);
  }
  return [...map.values()].sort((x, y) => x.approach.localeCompare(y.approach));
};

async function valued(db, accounts, date) {
  const ids = accounts.map((a) => a.id);
  const { holdings, accounts: values } = ids.length ? await valuationAsOf(db, ids, date) : { holdings: [], accounts: [] };
  const facts = await securityFacts(db, [...new Set(holdings.map((h) => h.security_id))]);
  return { holdings, facts, net: new Map(values.map((v) => [v.account_id, D(v.net_value)])), cash: new Map(values.map((v) => [v.account_id, D(v.cash)])) };
}
const bucketOf = (h, facts) => facts.get(h.security_id)?.pms_asset_bucket ?? derivePmsBucket(h, facts.get(h.security_id)?.listed);

/** Assets of a set of accounts by the asset columns of the monthly report. Whatever is not a holding (cash, accruals less payables) is under Others, so the row adds up to the assets under management. */
function assetRow(accounts, v) {
  const ids = new Set(accounts.map((a) => a.id));
  const row = Object.fromEntries(BUCKETS.map((b) => [b, ZERO]));
  for (const h of v.holdings) if (ids.has(h.account_id)) { const b = bucketOf(h, v.facts); row[b] = row[b].plus(valueOf(h)); }
  const total = sumBy(accounts, (a) => v.net.get(a.id));
  row.others = row.others.plus(total.minus(BUCKETS.reduce((s, b) => s.plus(row[b]), ZERO)));
  return { ...row, total };
}
const addRows = (rows, keys) => Object.fromEntries(keys.map((k) => [k, sumBy(rows, (r) => r[k])]));

export async function pmsMonthly(db, { from, to, user, f }) {
  const all = (await firmAccounts(db, user, PMS_SERVICES)).filter((a) => a.inception_date && a.inception_date <= to);
  const live = all.filter((a) => liveOn(a, to));
  const v = await valued(db, live, to);
  const fy = financialYear(to);
  const of = (service, list) => list.filter((a) => a.service_type === service);
  const checks = [];
  if (!all.length) f.warning('no_accounts', 'There are no portfolio management accounts on or before this date, so the report is empty.');
  for (const h of v.holdings) {
    if (!h.priced) f.warning('unpriced', `${h.security_name} has no price on or before the last day of the month in account ${h.account_code}; it is valued at zero.`, { security_id: h.security_id });
    if (h.security_family === 'debt' && !v.facts.get(h.security_id)?.pms_asset_bucket) f.info('debt_listing_derived', `${h.security_name} is shown as ${v.facts.get(h.security_id)?.listed ? 'listed' : 'unlisted'} debt because of the exchange on the security. Set its reporting class to change this.`, { security_id: h.security_id });
  }

  const clientTable = (service, categoryOf = (c) => c, keys = PMS_CATEGORY_KEYS) => {
    const cols = Object.fromEntries(keys.map((k) => [k, { owners: new Set(), aum: ZERO }]));
    const owners = new Set(); let total = ZERO;
    for (const a of of(service, live)) {
      const category = pmsCategoryOf(a, f);
      const value = v.net.get(a.id) ?? ZERO;
      owners.add(a.owner_id); total = total.plus(value);
      if (!category) continue;
      const c = cols[categoryOf(category)];
      c.owners.add(a.owner_id); c.aum = c.aum.plus(value);
    }
    return {
      clients: { ...Object.fromEntries(keys.map((k) => [k, cols[k].owners.size])), total: owners.size },
      aum: { ...Object.fromEntries(keys.map((k) => [k, cols[k].aum])), total },
    };
  };
  const flowRow = async (accounts) => {
    const ids = accounts.map((a) => a.id);
    const month = await capitalFlows(db, ids, from, to); const year = await capitalFlows(db, ids, fy.from, to);
    const s = (map, key) => sumBy([...map.values()], (x) => x[key]);
    const row = { inflow_month: s(month, 'inflow'), outflow_month: s(month, 'outflow'), inflow_fy: s(year, 'inflow'), outflow_fy: s(year, 'outflow') };
    return { ...row, net_month: row.inflow_month.minus(row.outflow_month), net_fy: row.inflow_fy.minus(row.outflow_fy) };
  };
  const turnover = async (accounts, start) => {
    const ids = accounts.map((a) => a.id);
    const traded = await tradedValue(db, ids, start, to);
    const daily = await dailyTotals(db, ids, start, to);
    const average = daily.days > 0 ? daily.value_sum.div(daily.days) : ZERO;
    return { ...traded, average, ratio: turnoverRatio(traded.purchases, traded.sales, average) };
  };
  const yearStart = addDays(addYears(to, -1), 1);

  // I. Discretionary
  const disc = of('discretionary', all); const discLive = of('discretionary', live);
  for (const a of discLive) if (!a.strategy_id) f.error('approach_missing', `Account ${a.code} has no strategy, so it has no investment approach to be reported under. Set the strategy on the account.`, { account_id: a.id });
  const dClients = clientTable('discretionary');
  const dAssetRows = groupByApproach(discLive).map((g) => ({ approach: g.approach, ...assetRow(g.accounts, v) }));
  const dAssets = { rows: dAssetRows, total: addRows(dAssetRows, [...BUCKETS, 'total']) };
  const dFlowRows = [];
  for (const g of groupByApproach(disc)) {
    const row = await flowRow(g.accounts);
    if (g.accounts.some((a) => liveOn(a, to)) || !row.inflow_fy.isZero() || !row.outflow_fy.isZero()) dFlowRows.push({ approach: g.approach, ...row });
  }
  const flowKeys = ['inflow_month', 'outflow_month', 'net_month', 'inflow_fy', 'outflow_fy', 'net_fy'];
  const dTurn = await turnover(disc, from);
  const dPerformance = [];
  for (const g of groupByApproach(disc)) {
    const liveHere = g.accounts.filter((a) => liveOn(a, to));
    if (!liveHere.length || !g.strategy_id) continue;
    if (!g.sebi_strategy) f.error('strategy_missing', `The investment approach "${g.approach}" is not tagged as Equity, Debt, Hybrid or Multi Asset. Set it under Compliance, strategy classifications.`, { strategy_id: g.strategy_id });
    if (!g.benchmark_id) f.error('benchmark_missing', `The investment approach "${g.approach}" has no benchmark. Set one on the strategy or under Compliance, strategy classifications.`, { strategy_id: g.strategy_id });
    const returns = await twrrPeriods(db, g.accounts, to, PERIOD_KEYS);
    const bench = await benchmarkPeriods(db, g.benchmark_id, g.accounts, to, PERIOD_KEYS);
    if (g.benchmark_id && PERIOD_KEYS.some((k) => returns[k] !== null && bench[k] === null)) f.warning('benchmark_values_missing', `The benchmark of "${g.approach}" (${g.benchmark_name}) has no values for some periods; those cells show NA. Load its values up to the month end.`, { strategy_id: g.strategy_id });
    dPerformance.push({ strategy: strategyLabel(g.sebi_strategy) ?? 'Not tagged', approach: g.approach, aum: sumBy(liveHere, (a) => v.net.get(a.id)), ...returns, _noSerial: true });
    dPerformance.push({ strategy: '', approach: `Benchmark: ${g.benchmark_name ?? 'none set'}`, aum: null, ...bench, _noSerial: true });
  }

  // II. Non-discretionary
  const nd = of('non_discretionary', all); const ndLive = of('non_discretionary', live);
  const nClients = clientTable('non_discretionary');
  const nAssets = assetRow(ndLive, v);
  const nFlows = await flowRow(nd);
  const nTurn = await turnover(nd, from); const nTurnYear = await turnover(nd, yearStart);
  const nReturns = await twrrPeriods(db, nd, to, ['1m', '1y']);

  // III. Advisory, IV. Co-investment
  const aClients = clientTable('advisory');
  const coKeys = ['corporate', 'non_corporate', 'non_resident', 'foreign_other'];
  const cClients = clientTable('co_investment', (c) => ({ pf_epfo: 'non_corporate', fpi: 'foreign_other' }[c] ?? c), coKeys);
  const co = of('co_investment', all); const coLive = of('co_investment', live);
  const coAssets = assetRow(coLive, v); const coFlows = await flowRow(co);
  if (coLive.length) f.warning('co_investment_foreign_corporates', 'The co-investment table asks for foreign corporates separately; they are counted under foreign others. Move them by hand if there are any.');

  // V. Complaints by type of client
  const complaints = await complaintsFor(db, 'pms', f);
  const complaintRows = Object.fromEntries(PMS_CATEGORY_KEYS.map((k) => [k, []]));
  for (const c of complaints) {
    const category = c.investor_category ?? c.account_category ?? (c.account_id ? pmsCategoryOf({ code: c.account_code, id: c.account_id, owner_kind: c.owner_kind, residency: c.residency }, f) : null);
    if (category) complaintRows[category].push(c);
    else if (!c.account_id) f.error('complaint_category_missing', `The complaint received on ${c.received_date} (number ${c.id}) is not linked to an account and has no type of client. Edit the complaint and set it.`, { complaint_id: c.id });
  }
  const tallyOf = (list) => { const t = complaintTally(list, from, to); return { opening: t.opening, received: t.received, resolved: t.resolved, closing: t.closing }; };
  const complaintData = { ...Object.fromEntries(PMS_CATEGORY_KEYS.map((k) => [k, tallyOf(complaintRows[k])])), total: tallyOf(complaints) };

  // Cross-checks against the valuation service's daily record, and footing.
  for (const [label, list, listAll, clients, flows] of [['Discretionary', discLive, disc, dClients, dFlowRows.length ? addRows(dFlowRows, flowKeys) : null], ['Non-discretionary', ndLive, nd, nClients, nFlows]]) {
    if (!listAll.length) continue;
    const daily = await dailyTotals(db, list.map((a) => a.id), to, to);
    checks.push(check(`${label}: assets under management agree with the daily valuation record for ${to}`, daily.closing, clients.aum.total));
    const fyDaily = await dailyTotals(db, listAll.map((a) => a.id), fy.from, to);
    if (flows) checks.push(check(`${label}: net inflow for the financial year agrees with the daily valuation record`, fyDaily.net_flow, flows.net_fy));
    const cells = PMS_CATEGORY_KEYS.map((k) => toUnit(clients.aum[k], 'crore'));
    const foot = footing(cells, toUnit(clients.aum.total, 'crore'));
    checks.push({ check: `${label}: the rounded investor columns add up to the rounded total (Rs. crore)`, expected: foot.total, reported: foot.sum, difference: foot.difference, ok: D(foot.difference).abs().lte('0.03'), rounding: true });
  }
  if (dAssetRows.length) checks.push(check('Discretionary: assets by investment approach agree with assets by investor category', dClients.aum.total, dAssets.total.total));
  const ct = complaintData.total;
  checks.push({ check: 'Complaints: pending at the start + received - resolved = pending at the end', expected: String(ct.opening + ct.received - ct.resolved), reported: String(ct.closing), difference: String(ct.closing - (ct.opening + ct.received - ct.resolved)), ok: ct.opening + ct.received - ct.resolved === ct.closing });
  const byType = PMS_CATEGORY_KEYS.reduce((n, k) => n + complaintData[k].closing, 0);
  checks.push({ check: 'Complaints: pending by type of client adds up to the total', expected: String(ct.closing), reported: String(byType), difference: String(byType - ct.closing), ok: byType === ct.closing });

  const offered = (service) => (of(service, live).length ? 'Yes' : 'No');
  return {
    data: {
      services: Object.fromEntries(PMS_SERVICES.map((s) => [s, { offered: offered(s) }])),
      d_clients: dClients, d_assets: dAssets, d_flows: { rows: dFlowRows, total: dFlowRows.length ? addRows(dFlowRows, flowKeys) : null },
      d_transactions: { sales: dTurn.sales, purchases: dTurn.purchases, turnover: dTurn.ratio }, d_performance: { rows: dPerformance },
      n_clients: nClients, n_assets: { rows: ndLive.length ? [nAssets] : [] }, n_flows: { rows: nd.length ? [nFlows] : [] },
      n_transactions: { sales: nTurn.sales, purchases: nTurn.purchases, turnover: nTurn.ratio },
      n_performance: { rows: ndLive.length ? [{ aum: nAssets.total, return_1m: nReturns['1m'], return_1y: nReturns['1y'], turnover_1m: nTurn.ratio, turnover_1y: nTurnYear.ratio }] : [] },
      a_clients: aClients, c_clients: cClients,
      c_assets: { rows: coLive.length ? [{ inflow: coFlows.inflow_month, outflow: coFlows.outflow_month, equity: coAssets.equity_listed.plus(coAssets.equity_unlisted), plain_debt: coAssets.plain_debt_listed.plus(coAssets.plain_debt_unlisted),
        structured_debt: coAssets.structured_debt_listed.plus(coAssets.structured_debt_unlisted), others: coAssets.derivatives_equity.plus(coAssets.derivatives_commodity).plus(coAssets.derivatives_others).plus(coAssets.mutual_funds).plus(coAssets.others), total: coAssets.total }] : [] },
      complaints: complaintData,
    },
    vars: { registration_param: 'regulatory_pms_registration_no' }, checks,
    figures: { discretionary_aum: dClients.aum.total.toFixed(2), non_discretionary_aum: nClients.aum.total.toFixed(2), discretionary_turnover: dTurn.ratio, discretionary_average_aum: dTurn.average.toFixed(2) },
  };
}

// ---- disclosure document tables ----

export async function pmsDisclosure(db, { to, user, f }) {
  const all = (await firmAccounts(db, user, ['discretionary', 'non_discretionary'])).filter((a) => a.inception_date && a.inception_date <= to);
  const fy = financialYear(to);
  const fyEnds = [1, 2, 3].map((n) => `${Number(fy.from.slice(0, 4)) - n + 1}-03-31`).reverse();
  const clientRows = [];
  const checks = [];
  for (const date of [...fyEnds, to].filter((d, i, list) => list.indexOf(d) === i)) {
    const live = all.filter((a) => liveOn(a, date));
    const v = await valued(db, live, date);
    clientRows.push({ category: `As on ${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`, _style: 'total' });
    for (const [label, associate] of [['Associates / group companies', true], ['Others', false]]) {
      for (const service of ['discretionary', 'non_discretionary']) {
        const mine = live.filter((a) => a.is_associate === associate && a.service_type === service);
        if (mine.length) clientRows.push({ category: label, clients: new Set(mine.map((a) => a.owner_id)).size, funds: sumBy(mine, (a) => v.net.get(a.id)), service: SERVICE_NAMES[service] });
      }
    }
    const total = sumBy(live, (a) => v.net.get(a.id));
    clientRows.push({ category: 'Total', clients: new Set(live.map((a) => a.owner_id)).size, funds: total, service: '' });
    if (live.length) checks.push(check(`Funds managed on ${date} agree with the daily valuation record`, (await dailyTotals(db, live.map((a) => a.id), date, date)).closing, total));
  }
  if (!all.some((a) => a.is_associate)) f.info('no_associates', 'No account is marked as an associate or group company, so every client is counted under Others. Mark them under Compliance, account classifications.');

  // Performance of each investment approach: the current financial year to date and the three before it, each on its own.
  const years = [1, 2, 3].map((n) => financialYear(addDays(`${Number(fy.from.slice(0, 4)) - n + 1}-04-01`, -1)));
  const performance = [];
  const disc = all.filter((a) => a.service_type === 'discretionary' && a.strategy_id);
  for (const g of groupByApproach(disc)) {
    if (!g.benchmark_id) f.error('benchmark_missing', `The investment approach "${g.approach}" has no benchmark. Set one on the strategy or under Compliance, strategy classifications.`, { strategy_id: g.strategy_id });
    const keys = ['current', 'y1', 'y2', 'y3'];
    const starts = { current: () => addDays(fy.from, -1) };
    const row = {}; const bench = {};
    Object.assign(row, await twrrPeriods(db, g.accounts, to, ['current'], { annualised: false, starts }));
    Object.assign(bench, await benchmarkPeriods(db, g.benchmark_id, g.accounts, to, ['current'], { annualised: false, starts }));
    for (const [i, y] of years.entries()) {
      const started = g.accounts.filter((a) => a.start_date && a.start_date <= y.to);
      const one = { [keys[i + 1]]: () => addDays(y.from, -1) };
      Object.assign(row, await twrrPeriods(db, started, y.to, [keys[i + 1]], { annualised: false, starts: one }));
      Object.assign(bench, await benchmarkPeriods(db, g.benchmark_id, started, y.to, [keys[i + 1]], { annualised: false, starts: one }));
    }
    performance.push({ approach: g.approach, label: 'Portfolio Performance (%), Net of all fees and charges levied by the portfolio manager.', ...row });
    performance.push({ approach: '', label: `Benchmark Performance % (${g.benchmark_name ?? 'no benchmark set'})`, ...bench });
  }

  // Investments in the securities of related parties on the last day of the quarter.
  const live = all.filter((a) => liveOn(a, to));
  const v = await valued(db, live, to);
  const related = await relatedSecurities(db, to, to);
  const totalAum = sumBy(live, (a) => v.net.get(a.id));
  const approachOf = new Map(live.map((a) => [a.id, a.approach_name ?? 'No investment approach']));
  const grouped = new Map();
  for (const h of v.holdings) {
    const party = related.get(h.security_id);
    if (!party) continue;
    const key = `${approachOf.get(h.account_id)}|${party.party}`;
    const g = grouped.get(key) ?? { approach: approachOf.get(h.account_id), party: party.party, cost: ZERO, value: ZERO };
    g.cost = g.cost.plus(D(h.cost)); g.value = g.value.plus(valueOf(h));
    grouped.set(key, g);
  }
  const relatedRows = [...grouped.values()].sort((x, y) => x.approach.localeCompare(y.approach) || x.party.localeCompare(y.party)).map((g) => ({ ...g, pct: pctOf(g.value, totalAum) }));
  if (!(await one(db, 'select 1 as yes from related_party limit 1'))) f.warning('no_related_parties', 'The related-party register is empty, so the related-party table is empty. Confirm that the firm has no associates or related parties whose securities may be held.');
  return {
    data: { clients: { rows: clientRows }, performance: { rows: performance }, related: { rows: relatedRows } },
    vars: { registration_param: 'regulatory_pms_registration_no', fy1: years[0].label, fy2: years[1].label, fy3: years[2].label }, checks, figures: { total_aum: totalAum.toFixed(2) },
  };
}

// ---- quarterly report to a client ----

const ALLOCATION = { equity_listed: 'equity', equity_unlisted: 'equity', plain_debt_listed: 'plain_debt', plain_debt_unlisted: 'plain_debt', structured_debt_listed: 'structured_debt', structured_debt_unlisted: 'structured_debt',
  derivatives_equity: 'equity_derivatives', derivatives_commodity: 'commodity_derivatives', derivatives_others: 'other', mutual_funds: 'mutual_funds', others: 'other' };

export async function pmsClientQuarterly(db, { from, to, user, f, subject_id: accountId }) {
  const firm = await firmAccounts(db, user, PMS_SERVICES);
  const account = firm.find((a) => String(a.id) === String(accountId));
  if (!account) { f.error('account_missing', 'Choose a portfolio management account for the client report.'); return { data: {}, vars: {}, checks: [] }; }
  if (!account.inception_date || account.inception_date > to) f.error('account_not_started', `Account ${account.code} was not open in this quarter.`);
  if (!account.strategy_id) f.error('approach_missing', `Account ${account.code} has no strategy, so there is no investment approach to report. Set the strategy on the account.`);
  if (account.strategy_id && !account.benchmark_id) f.error('benchmark_missing', `The investment approach "${account.approach_name}" has no benchmark. Set one on the strategy or under Compliance, strategy classifications.`);
  const openDate = addDays(from, -1);
  const v = await valued(db, [account], to);
  const opening = await valued(db, [account], openDate);
  const net = v.net.get(account.id) ?? ZERO; const cash = v.cash.get(account.id) ?? ZERO;
  for (const h of v.holdings) if (!h.priced) f.warning('unpriced', `${h.security_name} has no price on or before the quarter end; it is valued at zero.`, { security_id: h.security_id });

  // Client's assets across all approaches, for the share of this approach.
  const siblings = firm.filter((a) => a.owner_id === account.owner_id && liveOn(a, to));
  const sv = await valued(db, siblings, to);
  const clientTotal = sumBy(siblings, (a) => sv.net.get(a.id));

  const allocation = Object.fromEntries(['equity', 'plain_debt', 'structured_debt', 'equity_derivatives', 'commodity_derivatives', 'goods', 'mutual_funds', 'cash', 'other'].map((k) => [k, { cost: ZERO, value: ZERO }]));
  for (const h of v.holdings) { const row = allocation[ALLOCATION[bucketOf(h, v.facts)]]; row.cost = row.cost.plus(D(h.cost)); row.value = row.value.plus(valueOf(h)); }
  allocation.cash = { cost: cash, value: cash };
  const rest = net.minus(Object.values(allocation).reduce((s, r) => s.plus(r.value), ZERO));
  allocation.other = { cost: allocation.other.cost.plus(rest), value: allocation.other.value.plus(rest) };
  for (const r of Object.values(allocation)) r.pct = pctOf(r.value, net);
  allocation.total = { cost: Object.values(allocation).reduce((s, r) => s.plus(r.cost), ZERO), value: net, pct: net.gt(0) ? '100.00' : null };

  const txns = await many(db, `
    select t.id, t.trade_date, tt.code, tt.income_kind, tt.expense_kind, tt.lot_action, tt.cash_effect, s.id as security_id, s.name as security_name, s.isin, st.name as security_type, t.quantity, t.price, t.gross_amount, t.brokerage, t.taxes, t.other_charges, t.net_amount
    from txn t join txn_type tt on tt.id = t.txn_type_id left join security s on s.id = t.security_id left join security_type st on st.id = s.security_type_id
    where t.account_id = $1 and t.status = 'posted' and t.trade_date between $2 and $3 order by t.trade_date, t.id`, [account.id, from, to]);
  const flows = (await capitalFlows(db, [account.id], from, to)).get(account.id);
  const income = (kind) => sumBy(txns.filter((t) => t.income_kind === kind), (t) => t.gross_amount);
  const expense = (kinds) => sumBy(txns.filter((t) => kinds.includes(t.expense_kind)), (t) => D(t.net_amount).neg());
  const trades = txns.filter((t) => t.lot_action !== 'none' && t.security_id && !D(t.quantity).isZero());
  const realized = D((await realizedGains(db, [account.id], from, to)).totals.gain);
  const openingValue = opening.net.get(account.id) ?? ZERO;
  const summary = {
    opening: openingValue, closing: net, inflow: flows.inflow, outflow: flows.outflow, interest: income('interest'), dividend: income('dividend'), other_income: income('other'),
    management_fee: expense(['management_fee']), performance_fee: expense(['performance_fee']), expenses_actual: expense(['custody', 'brokerage', 'tax']), other_expenses: expense(['other']), realized,
    commission: null, brokerage: sumBy(trades, (t) => t.brokerage),
  };
  summary.unrealized = net.minus(openingValue).minus(summary.inflow).plus(summary.outflow).minus(summary.interest).minus(summary.dividend).minus(summary.other_income)
    .plus(summary.management_fee).plus(summary.performance_fee).plus(summary.expenses_actual).plus(summary.other_expenses).minus(realized);

  const keys = ['1y', '3y', '5y', '10y', 'si'];
  const started = account.inception_date && account.inception_date <= to;
  const approachAccounts = firm.filter((a) => a.strategy_id && a.strategy_id === account.strategy_id && a.inception_date && a.inception_date <= to);
  const performance = {
    client: started ? await twrrPeriods(db, [account], to, keys) : {},
    approach: started ? await twrrPeriods(db, approachAccounts, to, keys) : {},
    benchmark: started ? await benchmarkPeriods(db, account.benchmark_id, [account], to, keys) : {},
  };

  const capital = await many(db, `
    select f.date, sum(case when f.amount > 0 then f.amount else 0 end) as inflow, sum(case when f.amount < 0 then -f.amount else 0 end) as outflow
    from capital_flow f left join txn t on t.id = f.txn_id where f.account_id = $1 and f.date <= $2 and (t.id is null or t.status = 'posted') group by f.date order by f.date`, [account.id, to]);
  const capitalRows = capital.map((c) => ({ date: c.date, inflow: D(c.inflow), outflow: D(c.outflow), total: D(c.inflow).minus(D(c.outflow)) }));
  const investments = trades.map((t) => {
    const netValue = D(t.net_amount).abs().isZero() ? D(t.gross_amount) : D(t.net_amount).abs();
    return { security: t.security_name, date: t.trade_date, side: Number(t.cash_effect) < 0 ? 'Buy' : 'Sell', quantity: D(t.quantity).abs(), gross_rate: t.price, net_rate: netValue.div(D(t.quantity).abs()), net_value: netValue };
  });
  const holdingRows = v.holdings.map((h) => ({ security: h.security_name, quantity: h.quantity, average_cost: h.avg_cost, market_rate: h.price, cost: D(h.cost), value: valueOf(h), pct: pctOf(valueOf(h), net) }));
  holdingRows.push({ security: 'Cash & Cash Equivalent', cost: cash, value: cash, pct: pctOf(cash, net) });
  const holdRest = net.minus(sumBy(holdingRows, (r) => r.value));
  if (!holdRest.isZero()) holdingRows.push({ security: 'Other Assets (less payables)', cost: holdRest, value: holdRest, pct: pctOf(holdRest, net) });

  const related = await relatedSecurities(db, from, to);
  const pmsLive = firm.filter((a) => liveOn(a, to) && ['discretionary', 'non_discretionary'].includes(a.service_type));
  const firmTotal = pmsLive.length ? (await dailyTotals(db, pmsLive.map((a) => a.id), to, to)).closing : ZERO;
  const relatedTxns = trades.filter((t) => related.has(t.security_id)).map((t) => ({ issuer: related.get(t.security_id).party, security_type: t.security_type, isin: t.isin, date: t.trade_date, side: Number(t.cash_effect) < 0 ? 'Buy' : 'Sell', quantity: D(t.quantity).abs(), gross: D(t.gross_amount), net: D(t.net_amount).abs() }));
  const relatedHoldings = v.holdings.filter((h) => related.has(h.security_id)).map((h) => ({ issuer: related.get(h.security_id).party, security_type: h.security_type, isin: h.isin, cost: D(h.cost), value: valueOf(h), pct_client: pctOf(valueOf(h), net), pct_firm: pctOf(valueOf(h), firmTotal) }));

  const daily = await dailyTotals(db, [account.id], from, to);
  const checks = [
    check(`Portfolio value on ${to} agrees with the daily valuation record`, daily.closing, net),
    check('Capital inflow less outflow for the quarter agrees with the daily valuation record', daily.net_flow, summary.inflow.minus(summary.outflow)),
    check('Holding report adds up to the portfolio value', net, sumBy(holdingRows, (r) => r.value)),
    check('Portfolio allocation adds up to the portfolio value', net, Object.entries(allocation).filter(([k]) => k !== 'total').reduce((s, [, r]) => s.plus(r.value), ZERO)),
  ];
  return {
    data: {
      overview: { name: account.owner_name, client_code: account.code, activation: account.inception_date ? `${account.inception_date.slice(8, 10)}/${account.inception_date.slice(5, 7)}/${account.inception_date.slice(0, 4)}` : '', service: SERVICE_NAMES[account.service_type],
        approach: account.approach_name ?? '', benchmark: account.benchmark_name ?? '', amount: net.toFixed(2), share: pctOf(net, clientTotal) ?? '' },
      allocation, summary, performance,
      capital: { rows: capitalRows, total: { inflow: sumBy(capitalRows, (r) => r.inflow), outflow: sumBy(capitalRows, (r) => r.outflow), total: sumBy(capitalRows, (r) => r.total) } },
      investments: { rows: investments }, holdings: { rows: holdingRows, total: { cost: sumBy(holdingRows, (r) => r.cost), value: net, pct: net.gt(0) ? '100.00' : null } },
      related_transactions: { rows: relatedTxns }, related_holdings: { rows: relatedHoldings },
    },
    vars: { registration_param: 'regulatory_pms_registration_no', subject: `${account.code} ${account.name}` }, checks, subject_label: `${account.code} ${account.name}`,
    figures: { closing: net.toFixed(2), unrealized: summary.unrealized.toFixed(2) },
  };
}
