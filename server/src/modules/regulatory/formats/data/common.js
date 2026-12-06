// Reads shared by the format builders. Everything here only reads.

import { many } from '../../../../db.js';
import { addDays, addMonths, addYears, daysBetween } from '../../../../lib/dates.js';
import { D, ZERO } from '../../../../lib/money.js';
import { resolveAccounts } from '../../../../lib/coverage.js';
import { computeReturns, ensureDaily } from '../../../performance/service.js';
import { benchmarkReturn } from '../../../securities/index.js';
import { annualise, pct2 } from '../calc.js';
import { deriveAifCategory, deriveIaCategory, derivePmsCategory } from '../classify.js';

export const PMS_SERVICES = ['discretionary', 'non_discretionary', 'advisory', 'co_investment'];
export const SERVICE_NAMES = { discretionary: 'Discretionary', non_discretionary: 'Non-Discretionary', advisory: 'Advisory', co_investment: 'Co-investment' };
export const sumBy = (rows, pick) => rows.reduce((s, r) => s.plus(D(pick(r) ?? 0)), ZERO);
export const liveOn = (a, date) => !!a.inception_date && a.inception_date <= date && (!a.closed_date || a.closed_date > date);

/** Collects validation findings: { level: 'error' | 'warning' | 'info', code, message, ref }. Errors stop generation. */
export function findings() {
  const list = [];
  const seen = new Set();
  const add = (level) => (code, message, ref = null) => {
    const key = `${level}|${code}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ level, code, message, ref });
  };
  return { list, error: add('error'), warning: add('warning'), info: add('info') };
}

/** Every account of the firm the user may see, with owner, strategy and the regulatory classifications. */
export async function firmAccounts(db, user, serviceTypes) {
  const ids = await resolveAccounts(db, user, 'firm', null);
  if (!ids.length) return [];
  return many(db, `
    select a.id, a.code, a.name, a.service_type, a.residency, a.strategy_id, a.owner_id, a.inception_date, a.closed_date,
      coalesce(a.performance_start_date, a.inception_date) as start_date, o.kind as owner_kind, o.name as owner_name,
      s.name as strategy_name, coalesce(nullif(sc.approach_name, ''), s.name) as approach_name, sc.sebi_strategy, coalesce(sc.benchmark_id, s.benchmark_id) as benchmark_id, b.name as benchmark_name,
      ac.investor_category, ac.aif_investor_category, ac.ia_client_category, coalesce(ac.is_associate, false) as is_associate
    from account a join owner o on o.id = a.owner_id left join strategy s on s.id = a.strategy_id
      left join regulatory_strategy_class sc on sc.strategy_id = s.id left join benchmark b on b.id = coalesce(sc.benchmark_id, s.benchmark_id)
      left join regulatory_account_class ac on ac.account_id = a.id
    where a.id = any($1) and a.service_type = any($2) order by a.code`, [ids, serviceTypes]);
}

const classifier = (field, derive, what, code) => (a, f) => {
  if (a[field]) return a[field];
  const derived = derive(a.owner_kind, a.residency);
  if (derived) { f.warning(`${code}_derived`, `Account ${a.code} has no ${what} set; it is counted from the owner's type and residency. Confirm it under Compliance, account classifications.`, { account_id: a.id }); return derived; }
  f.error(`${code}_missing`, `Account ${a.code} has no ${what} and it cannot be told from the owner's type and residency. Set it under Compliance, account classifications.`, { account_id: a.id });
  return null;
};
export const pmsCategoryOf = classifier('investor_category', derivePmsCategory, 'investor category', 'investor_category');
export const aifCategoryOf = classifier('aif_investor_category', deriveAifCategory, 'fund investor category', 'aif_investor_category');
export const iaCategoryOf = classifier('ia_client_category', deriveIaCategory, 'adviser client category', 'ia_client_category');

/** Inflows and outflows of capital per account in a period, from posted transactions: Map id -> { inflow, outflow }. */
export async function capitalFlows(db, ids, from, to) {
  const out = new Map(ids.map((id) => [id, { inflow: ZERO, outflow: ZERO }]));
  if (!ids.length) return out;
  const rows = await many(db, `
    select f.account_id, sum(case when f.amount > 0 then f.amount else 0 end) as inflow, sum(case when f.amount < 0 then -f.amount else 0 end) as outflow
    from capital_flow f left join txn t on t.id = f.txn_id
    where f.account_id = any($1) and f.date between $2 and $3 and (t.id is null or t.status = 'posted') group by 1`, [ids, from, to]);
  for (const r of rows) out.set(r.account_id, { inflow: D(r.inflow), outflow: D(r.outflow) });
  return out;
}

/** Gross purchases and sales of securities in a period (buys, sells, switches and buybacks; before charges). */
export async function tradedValue(db, ids, from, to) {
  if (!ids.length) return { purchases: ZERO, sales: ZERO };
  const [r] = await many(db, `
    select coalesce(sum(case when tt.code in ('BUY', 'SWITCH_IN') then t.gross_amount else 0 end), 0) as purchases,
      coalesce(sum(case when tt.code in ('SELL', 'SWITCH_OUT', 'BUYBACK') then t.gross_amount else 0 end), 0) as sales
    from txn t join txn_type tt on tt.id = t.txn_type_id where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3`, [ids, from, to]);
  return { purchases: D(r.purchases), sales: D(r.sales) };
}

/** The valuation service's daily record for a set of accounts: sum of the daily net values and of the daily net flows. */
export async function dailyTotals(db, ids, from, to) {
  if (!ids.length) return { value_sum: ZERO, net_flow: ZERO, closing: ZERO, days: daysBetween(from, to) + 1 };
  await ensureDaily(db, ids, addDays(from, -1), to);
  const [r] = await many(db, `
    select coalesce(sum(net_value), 0) as value_sum, coalesce(sum(net_flow), 0) as net_flow, coalesce(sum(net_value) filter (where date = $3), 0) as closing
    from account_value_daily where account_id = any($1) and date between $2 and $3`, [ids, from, to]);
  return { value_sum: D(r.value_sum), net_flow: D(r.net_flow), closing: D(r.closing), days: daysBetween(from, to) + 1 };
}

export const PERIOD_STARTS = {
  '1m': (to) => addMonths(to, -1), '3m': (to) => addMonths(to, -3), '6m': (to) => addMonths(to, -6), '1y': (to) => addYears(to, -1), '2y': (to) => addYears(to, -2), '3y': (to) => addYears(to, -3),
  '4y': (to) => addYears(to, -4), '5y': (to) => addYears(to, -5), '10y': (to) => addYears(to, -10), si: (to, inception) => (inception ? addDays(inception, -1) : null),
};
export const inceptionOf = (accounts) => accounts.map((a) => a.start_date).filter(Boolean).sort()[0] ?? null;

/**
 * Time-weighted return, after all fees and expenses and with cash included, of a set of accounts taken together,
 * for each period key, in percent (2 dp). A period that starts before the accounts existed is null. Returns over
 * one year are annualised unless `annualised` is false. The daily linking is the performance service's.
 */
export async function twrrPeriods(db, accounts, to, keys, { annualised = true, starts = PERIOD_STARTS } = {}) {
  const ids = accounts.map((a) => a.id);
  const inception = inceptionOf(accounts);
  const first = inception ? addDays(inception, -1) : null;
  const out = {};
  for (const key of keys) {
    const from = starts[key](to, inception);
    out[key] = null;
    if (!ids.length || !from || !first || from < first || from >= to) continue;
    const total = (await computeReturns(db, ids, { from, to, method: 'twr_daily', totalOnly: true })).total;
    out[key] = pct2(annualised ? annualise(total.return, daysBetween(from, to)) : total.return);
  }
  return out;
}

/** Benchmark returns for the same periods, annualised the same way; null where the benchmark has no values. */
export async function benchmarkPeriods(db, benchmarkId, accounts, to, keys, { annualised = true, starts = PERIOD_STARTS } = {}) {
  const inception = inceptionOf(accounts);
  const first = inception ? addDays(inception, -1) : null;
  const out = {};
  for (const key of keys) {
    const from = starts[key](to, inception);
    out[key] = null;
    if (!benchmarkId || !from || !first || from < first || from >= to) continue;
    const r = await benchmarkReturn(db, benchmarkId, from, to).catch(() => null);
    out[key] = r === null ? null : pct2(annualised ? annualise(r, daysBetween(from, to)) : r);
  }
  return out;
}

/** Listing and regulatory classification of securities: Map id -> { listed, pms_asset_bucket, aif_*, temporary_investment, issuer_name }. */
export async function securityFacts(db, securityIds) {
  if (!securityIds.length) return new Map();
  const rows = await many(db, `
    select s.id, s.exchange_id is not null as listed, i.name as issuer_name, c.pms_asset_bucket, c.aif_investee_type, c.aif_security_type, c.aif_sector, c.temporary_investment
    from security s left join issuer i on i.id = s.issuer_id left join regulatory_security_class c on c.security_id = s.id where s.id = any($1)`, [securityIds]);
  return new Map(rows.map((r) => [r.id, r]));
}

/** Securities of the related-party register in force in a period: Map security id -> { relationship, party }. */
export async function relatedSecurities(db, from, to) {
  const rows = await many(db, `
    select s.id as security_id, rp.relationship, coalesce(i.name, s.name) as party
    from related_party rp join security s on s.id = rp.security_id or (rp.issuer_id is not null and s.issuer_id = rp.issuer_id) left join issuer i on i.id = s.issuer_id
    where rp.valid_from <= $2 and (rp.valid_to is null or rp.valid_to >= $1)`, [from, to]);
  return new Map(rows.map((r) => [r.security_id, r]));
}

/**
 * Complaints about one registered activity. A complaint's activity is the one set on it; otherwise a complaint of a
 * fund account or fund investor is about the fund and one of any other account is about portfolio management.
 * A complaint with neither is reported as an error by every complaints format.
 */
export async function complaintsFor(db, activity, f) {
  const rows = await many(db, `
    select c.id, c.received_date, c.resolved_date, c.source, c.activity, c.investor_category, c.impersonation, c.account_id, a.service_type, a.code as account_code,
      a.residency, o.kind as owner_kind, ac.investor_category as account_category
    from complaint c left join account a on a.id = c.account_id left join owner o on o.id = a.owner_id left join regulatory_account_class ac on ac.account_id = a.id
    order by c.received_date, c.id`);
  const out = [];
  for (const c of rows) {
    const of = c.activity ?? (c.account_id ? (['fund_account', 'fund_investor'].includes(c.service_type) ? 'aif' : 'pms') : null);
    if (!of) f.error('complaint_activity_missing', `The complaint received on ${c.received_date} (number ${c.id}) is not linked to an account and has no activity. Edit the complaint and say whether it is about portfolio management, the fund or investment advice.`, { complaint_id: c.id });
    else if (of === activity) out.push(c);
  }
  return out;
}
