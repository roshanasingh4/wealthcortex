// Alternative investment fund quarterly activity report, from the funds module's tables and the valuation service.

import { many, one } from '../../../../db.js';
import { D, ZERO } from '../../../../lib/money.js';
import { valuationAsOf } from '../../../valuation/service.js';
import { AIF_CATEGORY_KEYS, AIF_SECTORS, deriveAifSecurityType, deriveTemporary } from '../classify.js';
import { aifCategoryOf, dailyTotals, firmAccounts, securityFacts, sumBy } from './common.js';

const valueOf = (h) => D(h.market_value).plus(D(h.accrued_income ?? 0));
const sectorOf = (name) => AIF_SECTORS.find((s) => s.toLowerCase() === String(name ?? '').trim().toLowerCase()) ?? null;

export async function aifQuarterly(db, { to, user, f }) {
  const vars = { registration_param: 'regulatory_aif_registration_no', entity_param: 'regulatory_aif_name' };
  const general = {};
  for (const [key, param, what] of [['name', 'regulatory_aif_name', 'name of the fund as registered'], ['registration_no', 'regulatory_aif_registration_no', 'fund registration number'], ['category', 'regulatory_aif_category', 'category and sub-category of the fund']]) {
    const row = await one(db, 'select value from parameter where key = $1', [param]);
    general[key] = { value: row?.value ?? '' };
    if (!row?.value) f.error(`${key}_missing`, `The ${what} is not set. Enter it under Administration, parameters (${param}).`);
  }
  if (to.slice(5) === '03-31') f.warning('march_quarter', 'No quarterly report is filed for the quarter ending March: the annual activity report covers it, and this system does not produce the annual report.');
  const installed = (await one(db, "select to_regclass('public.fund') as t")).t;
  const funds = installed ? await many(db, 'select f.id, f.name, f.strategy_id, f.fund_account_id from fund f where f.launch_date is null or f.launch_date <= $1 order by f.name', [to]) : [];
  if (!funds.length) f.warning('no_funds', 'No fund is set up on or before this date, so the scheme tables are empty.');
  const investors = funds.length ? await firmAccounts(db, user, ['fund_investor']) : [];
  const capital = []; const holdings = []; const numbers = []; const commitments = []; const raised = []; const checks = [];
  const check = (name, expected, reported) => { const d = D(reported).minus(D(expected)); checks.push({ check: name, expected: D(expected).toFixed(2), reported: D(reported).toFixed(2), difference: d.toFixed(2), ok: d.abs().lte(1) }); };

  for (const fund of funds) {
    const money = new Map((await many(db, `
      select a.id,
        coalesce((select sum(c.amount) from commitment c where c.account_id = a.id and c.date <= $3), 0) as committed,
        coalesce((select sum(p.amount_paid) from drawdown_payment p join drawdown d on d.id = p.drawdown_id where p.account_id = a.id and coalesce(p.paid_date, d.date) <= $3), 0)
          + coalesce((select sum(t.amount) from fund_unit_txn t where t.fund_id = $1 and t.investor_account_id = a.id and t.kind = 'subscription' and t.status = 'allotted' and t.drawdown_payment_id is null and t.date <= $3), 0) as raised,
        coalesce((select sum(case when t.kind in ('subscription','transfer_in','distribution_reinvest') then t.units else -t.units end) from fund_unit_txn t
                  where t.fund_id = $1 and t.investor_account_id = a.id and t.status = 'allotted' and t.date <= $3), 0) as units
      from account a where (a.service_type = 'fund_investor' and a.strategy_id = $2) or a.id in (select investor_account_id from fund_unit_txn where fund_id = $1)`, [fund.id, fund.strategy_id, to])).map((r) => [r.id, r]));
    const counted = investors.filter((a) => money.has(a.id) && (D(money.get(a.id).units).gt(0) || D(money.get(a.id).committed).gt(0)));
    const byCategory = Object.fromEntries(AIF_CATEGORY_KEYS.map((k) => [k, { n: 0, committed: ZERO, raised: ZERO }]));
    for (const a of counted) {
      const category = aifCategoryOf(a, f);
      if (!category) continue;
      if (!byCategory[category]) { f.error('aif_investor_category_unknown', `Account ${a.code} has a fund investor category that is not in the report's list. Choose one from the list under Compliance, account classifications.`, { account_id: a.id }); continue; }
      const c = byCategory[category]; const m = money.get(a.id);
      c.n += 1; c.committed = c.committed.plus(D(m.committed)); c.raised = c.raised.plus(D(m.raised));
    }
    const all = [...money.values()];
    const corpus = sumBy(all, (m) => m.committed); const fundsRaised = sumBy(all, (m) => m.raised);
    if (corpus.isZero() && fundsRaised.gt(0)) f.warning('no_commitments', `${fund.name} has no commitments recorded, so its corpus shows as zero while funds have been raised. Record the commitments, or enter the corpus by hand.`, { fund_id: fund.id });
    const row = (pick) => ({ scheme: fund.name, ...Object.fromEntries(AIF_CATEGORY_KEYS.map((k) => [k, pick(byCategory[k])])) });
    numbers.push({ ...row((c) => c.n), total: counted.length });
    commitments.push({ ...row((c) => c.committed), total: corpus });
    raised.push({ ...row((c) => c.raised), total: fundsRaised });
    check(`${fund.name}: commitments by investor category add up to the corpus`, corpus, AIF_CATEGORY_KEYS.reduce((s, k) => s.plus(byCategory[k].committed), ZERO));
    check(`${fund.name}: funds raised by investor category add up to gross funds raised`, fundsRaised, AIF_CATEGORY_KEYS.reduce((s, k) => s.plus(byCategory[k].raised), ZERO));

    // Holdings of the fund's own account, and what it has bought and sold since the start.
    const { holdings: held, accounts: values } = await valuationAsOf(db, [fund.fund_account_id], to);
    const traded = await many(db, `
      select t.security_id, st.family as security_family, ss.code as security_subtype_code,
        sum(case when tt.code in ('BUY', 'SWITCH_IN') then t.gross_amount else 0 end) as bought
      from txn t join txn_type tt on tt.id = t.txn_type_id join security s on s.id = t.security_id join security_type st on st.id = s.security_type_id left join security_subtype ss on ss.id = s.security_subtype_id
      where t.account_id = $1 and t.status = 'posted' and t.trade_date <= $2 group by 1, 2, 3`, [fund.fund_account_id, to]);
    const sold = await many(db, `
      select c.security_id, st.family as security_family, ss.code as security_subtype_code, sum(c.cost) as cost
      from lot_closure c join security s on s.id = c.security_id join security_type st on st.id = s.security_type_id left join security_subtype ss on ss.id = s.security_subtype_id
      where c.account_id = $1 and c.close_date <= $2 group by 1, 2, 3`, [fund.fund_account_id, to]);
    const facts = await securityFacts(db, [...new Set([...held, ...traded, ...sold].map((r) => r.security_id))]);
    const temporary = (r) => facts.get(r.security_id)?.temporary_investment ?? deriveTemporary(r);
    const distributed = D((await one(db, "select coalesce(sum(total_gross), 0) as v from fund_distribution where fund_id = $1 and kind = 'capital' and status = 'paid' and payment_date <= $2", [fund.id, to])).v);
    capital.push({ scheme: fund.name, corpus, funds_raised: fundsRaised, reinvestment: ZERO, investments: sumBy(traded.filter((r) => !temporary(r)), (r) => r.bought), divestments: sumBy(sold.filter((r) => !temporary(r)), (r) => r.cost), distributions: distributed });

    const groups = new Map();
    let shown = ZERO; let temp = ZERO;
    for (const h of held) {
      if (temporary(h)) { temp = temp.plus(valueOf(h)); continue; }
      const fact = facts.get(h.security_id) ?? {};
      const securityType = fact.aif_security_type ?? deriveAifSecurityType(h, fact.listed);
      if (!securityType) { f.error('aif_security_type_missing', `${h.security_name} has no type of security for the fund report and none can be told from its kind. Set it under Compliance, security classifications.`, { security_id: h.security_id }); continue; }
      const investee = fact.aif_investee_type ?? (h.security_family === 'fund' ? 'Mutual Fund (MF)' : 'Company');
      if (!fact.aif_investee_type) f.info('aif_investee_derived', `${h.security_name} is shown with investee type "${investee}". Set its reporting class if that is not right.`, { security_id: h.security_id });
      let sector = sectorOf(fact.aif_sector) ?? sectorOf(h.sector);
      if (!sector) { sector = 'Others'; f.warning('aif_sector_missing', `${h.security_name} has no sector from the report's sector list; it is shown under Others. Set it under Compliance, security classifications.`, { security_id: h.security_id }); }
      const key = `${investee}|${securityType}|${sector}`;
      const g = groups.get(key) ?? { scheme: fund.name, investee_type: investee, security_type: securityType, sector, cost: ZERO, value: ZERO };
      g.cost = g.cost.plus(D(h.cost)); g.value = g.value.plus(valueOf(h)); shown = shown.plus(valueOf(h));
      if (!h.priced) f.warning('unpriced', `${h.security_name} has no price or valuation on or before the quarter end; it is valued at zero.`, { security_id: h.security_id });
      groups.set(key, g);
    }
    holdings.push(...[...groups.values()].sort((a, b) => b.value.cmp(a.value)));
    const account = values[0];
    if (account) {
      const others = D(account.cash).plus(D(account.accrued)).plus(D(account.other_assets)).minus(D(account.payables)).minus(held.reduce((s, h) => s.plus(D(h.accrued_income ?? 0)), ZERO));
      check(`${fund.name}: holdings, temporary investments, cash and other net assets agree with the daily valuation record of the fund account`, (await dailyTotals(db, [fund.fund_account_id], to, to)).closing, shown.plus(temp).plus(others));
    }
  }
  return {
    data: { general, capital: { rows: capital }, holdings: { rows: holdings }, investor_numbers: { rows: numbers }, investor_commitments: { rows: commitments }, investor_funds: { rows: raised }, sectors: {} },
    vars, checks, figures: { corpus: sumBy(capital, (c) => c.corpus).toFixed(2), funds_raised: sumBy(capital, (c) => c.funds_raised).toFixed(2) },
  };
}
