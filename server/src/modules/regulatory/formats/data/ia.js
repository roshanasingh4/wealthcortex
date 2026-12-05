// Investment adviser half-yearly periodic report: complaints, clients, fees and assets under advice.

import { many } from '../../../../db.js';
import { addDays, eachDay } from '../../../../lib/dates.js';
import { D, ZERO } from '../../../../lib/money.js';
import { valuationAsOf } from '../../../valuation/service.js';
import { complaintAgeing, complaintTally } from '../calc.js';
import { IA_CLIENT_CATEGORIES, derivePmsBucket } from '../classify.js';
import { complaintsFor, dailyTotals, firmAccounts, iaCategoryOf, liveOn, securityFacts, sumBy } from './common.js';

const KEYS = IA_CLIENT_CATEGORIES.map((c) => c.value);
const AUA = { equity_listed: 'aua_equity', equity_unlisted: 'aua_equity', plain_debt_listed: 'aua_debt', plain_debt_unlisted: 'aua_debt', structured_debt_listed: 'aua_debt', structured_debt_unlisted: 'aua_debt',
  derivatives_equity: 'aua_derivatives', derivatives_commodity: 'aua_other', derivatives_others: 'aua_other', mutual_funds: 'aua_mutual_funds', others: 'aua_other' };

export async function iaPeriodic(db, { from, to, user, f }) {
  const accounts = (await firmAccounts(db, user, ['advisory'])).filter((a) => a.inception_date && a.inception_date <= to);
  if (!accounts.length) f.warning('no_accounts', 'There are no advisory accounts on or before this date, so the client table is empty.');
  const category = new Map(accounts.map((a) => [a.id, iaCategoryOf(a, f)]));
  const openDate = addDays(from, -1);
  const row = (pick) => {
    const out = Object.fromEntries(KEYS.map((k) => [k, pick(accounts.filter((a) => category.get(a.id) === k))]));
    return { ...out, total: pick(accounts) };
  };
  const count = (test) => row((list) => list.filter(test).length);
  const opening = count((a) => liveOn(a, openDate));
  const entered = count((a) => a.inception_date >= from);
  const ended = count((a) => a.closed_date && a.closed_date > openDate && a.closed_date <= to);
  const closing = count((a) => liveOn(a, to));
  const days = eachDay(from, to);
  const maxDay = row((list) => days.reduce((m, d) => Math.max(m, list.filter((a) => liveOn(a, d)).length), 0));

  const ids = accounts.map((a) => a.id);
  const fees = new Map((ids.length ? await many(db, `
    select t.account_id, sum(-t.net_amount) as amount from txn t join txn_type tt on tt.id = t.txn_type_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 and tt.expense_kind in ('management_fee', 'performance_fee') group by 1`, [ids, from, to]) : []).map((r) => [r.account_id, D(r.amount)]));
  const live = accounts.filter((a) => liveOn(a, to));
  const { holdings, accounts: values } = live.length ? await valuationAsOf(db, live.map((a) => a.id), to) : { holdings: [], accounts: [] };
  const facts = await securityFacts(db, [...new Set(holdings.map((h) => h.security_id))]);
  const net = new Map(values.map((v) => [v.account_id, D(v.net_value)]));
  const aua = new Map(live.map((a) => [a.id, { aua_equity: ZERO, aua_debt: ZERO, aua_derivatives: ZERO, aua_mutual_funds: ZERO, aua_other: ZERO }]));
  for (const h of holdings) {
    const key = AUA[facts.get(h.security_id)?.pms_asset_bucket ?? derivePmsBucket(h, facts.get(h.security_id)?.listed)];
    const mine = aua.get(h.account_id);
    mine[key] = mine[key].plus(D(h.market_value)).plus(D(h.accrued_income ?? 0));
  }
  for (const a of live) { const mine = aua.get(a.id); mine.aua_other = mine.aua_other.plus((net.get(a.id) ?? ZERO).minus(Object.values(mine).reduce((s, x) => s.plus(x), ZERO))); }
  const money = (pick) => row((list) => sumBy(list, pick));
  const clients = {
    opening, entered, ended, closing, max_day: maxDay,
    fees_fixed: {}, fees_aua: {}, fees_accredited: {}, fees_total: money((a) => fees.get(a.id)),
    ...Object.fromEntries(['aua_equity', 'aua_debt', 'aua_derivatives', 'aua_mutual_funds', 'aua_other'].map((k) => [k, money((a) => aua.get(a.id)?.[k])])),
    aua_total: money((a) => (liveOn(a, to) ? net.get(a.id) : null)),
  };

  const complaints = (await complaintsFor(db, 'ia', f)).filter((c) => !c.impersonation);
  const column = (list) => { const t = complaintTally(list, from, to); const age = complaintAgeing(list, to); return { opening: t.opening, received: t.received, resolved: t.resolved, closing: t.closing, up_to_21: age.up_to_21, d22_90: age.d22_90, over_90: age.over_90, average_days: t.average_days }; };
  const cols = { scores: column(complaints.filter((c) => c.source === 'scores')), other: column(complaints.filter((c) => c.source !== 'scores')), total: column(complaints) };
  const complaintData = Object.fromEntries(Object.keys(cols.total).map((k) => [k, { scores: cols.scores[k], other: cols.other[k], total: cols.total[k] }]));

  const checks = [];
  const int = (name, expected, reported) => checks.push({ check: name, expected: String(expected), reported: String(reported), difference: String(reported - expected), ok: expected === reported });
  int('Clients at the start + agreements entered - agreements ended = clients at the end', opening.total + entered.total - ended.total, closing.total);
  int('Clients by category add up to the total', closing.total, KEYS.reduce((n, k) => n + closing[k], 0));
  int('Complaints: pending at the start + received - resolved = pending at the end', cols.total.opening + cols.total.received - cols.total.resolved, cols.total.closing);
  int('Complaints: the ageing bands add up to the complaints pending', cols.total.closing, cols.total.up_to_21 + cols.total.d22_90 + cols.total.over_90);
  if (live.length) {
    const daily = (await dailyTotals(db, live.map((a) => a.id), to, to)).closing;
    const d = clients.aua_total.total.minus(daily);
    checks.push({ check: `Assets under advice agree with the daily valuation record for ${to}`, expected: daily.toFixed(2), reported: clients.aua_total.total.toFixed(2), difference: d.toFixed(2), ok: d.abs().lte(1) });
  }
  return { data: { complaints: complaintData, clients }, vars: { registration_param: 'regulatory_ia_registration_no' }, checks, figures: { aua: clients.aua_total.total.toFixed(2) } };
}
