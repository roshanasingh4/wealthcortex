// The history in date order: the account simulation runs up to each event (a corporate action, a maturity,
// a quarter-end fee run), the event is applied through its own module, and the simulation picks up the new
// cash and holdings from the books before carrying on.

import { withTx } from '../db.js';
import { addDays } from '../lib/dates.js';
import { changeAccountStatus } from '../modules/clients/accounts.js';
import { applyCorporateAction } from '../modules/corporate-actions/service.js';
import { approveFeeRun, createFeeRun, postFeeRun } from '../modules/fees/service.js';
import { assignTemplate, decideTemplate, saveTemplate } from '../modules/fees/templates.js';
import { accrueInterest } from '../modules/processing/accruals.js';
import { postTransaction } from '../modules/transactions/service.js';
import { planAccount, postRange, refreshState } from './activity.js';
import { fundEvents } from './funds.js';
import { ROLES } from './masters.js';

// ---- fee templates ----

export async function seedFeeTemplates(S) {
  const { ops, checker } = S.users;
  const slab = (component, from_value, to_value, rate_pct, distributor_share_pct = null) => ({ component, asset_class_id: null, from_value, to_value, rate_pct, distributor_share_pct });
  const common = { valid_from: '2000-01-01', valuation_basis: 'average_daily', rate_level: 'portfolio', frequency: 'quarterly', charge_at: 'end', slab_mode: 'stepped', tax_rate_pct: '18', day_basis: '365', active: true };
  const defs = [
    {
      key: 'standard', strategies: ['NCE', 'NMA'],
      body: { ...common, name: 'Standard PMS 1.50% tiered', description: 'Management fee on average daily assets: 1.50% up to 5 crore, 1.25% above', min_annual: '0', fixed_annual: '0',
        slabs: [slab('management', '0', '50000000', '1.5', '30'), slab('management', '50000000', null, '1.25', '25')], performance_terms: null },
    },
    {
      key: 'emerging', strategies: ['NEO'],
      body: { ...common, name: 'Emerging Opportunities 2.00%', description: 'Flat 2.00% management fee with a minimum of 75,000 a year', slab_mode: 'flat', min_annual: '75000', fixed_annual: '0',
        slabs: [slab('management', '0', null, '2', '30')], performance_terms: null },
    },
    {
      key: 'fund', strategies: ['NSSF', 'NIOF'], performance: true,
      body: { ...common, name: 'Fund 1.50% + 15% over 6%', description: 'Management fee 1.50% plus 15% of gains above a 6% annual hurdle, with a high-water mark, charged each 31 March', min_annual: '0', fixed_annual: '0',
        slabs: [slab('management', '0', null, '1.5'), slab('performance', '0', null, '15')],
        performance_terms: { hurdle_rate_pct: '6', hurdle_type: 'fixed', benchmark_id: null, high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'annual', catch_up: false, before_expenses: false, first_charge_after_months: 0, partial_withdrawal: 'crystallize_proportionally' } },
    },
  ];
  S.fees = { templates: {} };
  for (const def of defs) {
    const t = await withTx((tx) => saveTemplate(tx, null, def.body, ops));
    await withTx((tx) => decideTemplate(tx, t.id, 'approved', null, checker));
    S.fees.templates[def.key] = t.id;
    const accounts = S.clients.accounts.filter((a) => a.state === 'active' && def.strategies.includes(a.strategyCode));
    for (const a of accounts) { a.feeTemplate = def.key; a.performanceFee = !!def.performance; }
    const plain = accounts.filter((a) => !a.feeFrom);
    if (plain.length) await withTx((tx) => assignTemplate(tx, { account_ids: plain.map((a) => a.id), fee_template_id: t.id, valid_from: '2000-01-01' }, ops));
    // a fund is charged from the day after its first NAV: before that it holds subscription money that has no units yet
    for (const a of accounts.filter((x) => x.feeFrom)) await withTx((tx) => assignTemplate(tx, { account_ids: [a.id], fee_template_id: t.id, valid_from: a.feeFrom }, ops));
  }
  // one more template waiting for a checker
  await withTx((tx) => saveTemplate(tx, null, {
    ...common, name: 'Family office advisory 0.75%', description: 'Proposed advisory-only schedule, billed half-yearly', frequency: 'half_yearly', valuation_basis: 'period_end',
    min_annual: '200000', fixed_annual: '0', slabs: [slab('management', '0', null, '0.75')], performance_terms: null,
  }, ops));
  S.log(`fees… ${defs.length} templates approved and assigned, 1 awaiting approval`);
}

// ---- corporate actions ----

/** Create as operations, approve as the checker (through the routes, so the maker-checker rules apply), apply through the service. */
export async function corporateAction(S, body, { apply = true, approve = true } = {}) {
  const created = await S.api.as(S.users.ops).post('/corporate-actions', body);
  S.counts.corporateActions += 1;
  if (!approve) return created;
  await S.api.as(S.users.checker).post(`/corporate-actions/${created.id}/approve`, {});
  if (!apply) return created;
  const res = await applyCorporateAction(S.db, created.id, S.users.ops);
  if (res.failed) {
    const first = res.results.find((r) => r.error);
    S.problems.push(`corporate action ${created.id} (${body.kind}): ${res.failed} account(s) failed, e.g. account ${first?.account_id}: ${first?.error}`);
  }
  S.counts.corporateActionAccounts += res.applied;
  return { ...created, result: res };
}

function quarterEnds(from, to) {
  const out = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y += 1) {
    for (const md of ['03-31', '06-30', '09-30', '12-31']) {
      const q = `${y}-${md}`;
      if (q > from && q < to) out.push(q);
    }
  }
  return out;
}
const quarterStart = (q) => `${q.slice(0, 4)}-${{ '03': '01', '06': '04', '09': '07', 12: '10' }[q.slice(5, 7)]}-01`;

function buildEvents(S) {
  const { plan, days, sec, asOf } = S;
  const { byCode } = sec;
  const events = [];
  const ca = (idx, label, body, after = null) => events.push({ idx, through: idx - 1, rank: 1, label, run: async () => { const r = await corporateAction(S, body()); if (after) await after(r); } });
  const price = (code, idx) => byCode.get(code).prices[idx];

  ROLES.dividends.slice(0, plan.dividendIdx.length).forEach((code, k) => {
    const pay = plan.dividendIdx[k];
    const s = byCode.get(code);
    if (!s) return;
    const ex = Math.max(1, pay - 4);
    ca(pay, `dividend ${code}`, () => ({
      security_id: s.id, kind: 'dividend', ex_date: days[ex], record_date: days[ex], payment_date: days[pay], rate: Math.max(1, Math.round(price(code, ex) * 0.012 * 2) / 2).toFixed(2),
      tds_rate: '10', notes: k % 2 ? 'Final dividend' : 'Interim dividend',
    }));
  });
  const payoutFund = sec.of('fund').find((f) => f.option === 'payout');
  if (payoutFund) {
    const pay = plan.fundDividendIdx;
    ca(pay, 'fund dividend', () => ({
      security_id: payoutFund.id, kind: 'fund_dividend', ex_date: days[pay - 2], record_date: days[pay - 2], payment_date: days[pay], rate: (payoutFund.prices[pay - 2] * 0.02).toFixed(4),
      payout_option: 'payout', tds_rate: '10', notes: 'Income distribution',
    }));
  }
  ca(plan.bonusIdx, 'bonus', () => ({ security_id: byCode.get(ROLES.bonus).id, kind: 'bonus', ex_date: days[plan.bonusIdx], effective_date: days[plan.bonusIdx], ratio_old: '1', ratio_new: '1', notes: 'Bonus issue 1:1' }));
  ca(plan.splitIdx, 'split', () => ({ security_id: byCode.get(ROLES.split).id, kind: 'split', ex_date: days[plan.splitIdx], effective_date: days[plan.splitIdx], ratio_old: '1', ratio_new: '5', notes: 'Sub-division of face value from 10 to 2' }));
  {
    const from = byCode.get(ROLES.mergerFrom);
    const into = byCode.get(ROLES.mergerInto);
    const idx = plan.mergerIdx;
    // the swap ratio that is closest to the two prices on the last day of trading
    const want = from.prices[idx - 1] / into.prices[idx - 1];
    let best = [1, 1, Infinity];
    for (let o = 1; o <= 20; o += 1) for (let nw = 1; nw <= 40; nw += 1) { const err = Math.abs(nw / o - want); if (err < best[2] - 1e-9) best = [o, nw, err]; }
    ca(idx, 'merger', () => ({
      security_id: from.id, kind: 'merger', new_security_id: into.id, ex_date: days[idx], effective_date: days[idx], ratio_old: String(best[0]), ratio_new: String(best[1]),
      fraction_handling: 'cash', fraction_rate: into.prices[idx - 1].toFixed(2), notes: `Scheme of amalgamation: ${best[1]} share(s) of ${into.name} for every ${best[0]} of ${from.name}`,
    }), async () => { await S.db.query('update security set active = false, updated_at = now() where id = $1', [from.id]); });
  }
  {
    const parent = byCode.get(ROLES.demerger);
    const child = sec.all.find((s) => s.demerged);
    ca(plan.demergerIdx, 'demerger', () => ({
      security_id: parent.id, kind: 'demerger', new_security_id: child.id, ex_date: days[plan.demergerIdx], effective_date: days[plan.demergerIdx], ratio_old: '1', ratio_new: '1',
      cost_split_pct: '25', notes: 'Demerger of the renewable energy undertaking, one share for each share held',
    }));
  }
  const matured = sec.of('bond').find((b) => b.role === 'matured');
  if (matured) {
    const idx = plan.maturedIdx;
    events.push({
      idx, through: idx - 1, rank: 1, accrueThrough: days[idx], label: 'redemption',
      run: () => corporateAction(S, { security_id: matured.id, kind: 'redemption', record_date: days[idx - 1], payment_date: days[idx], effective_date: days[idx], include_accrued: true, notes: 'Redemption at maturity with the final coupon' }),
    });
  }
  // quarter-end fee runs
  const quarters = quarterEnds(days[0], asOf);
  quarters.forEach((q, k) => {
    const idx = days.findLastIndex((d) => d <= q);
    events.push({ idx, through: idx, rank: 2, accrueThrough: q, label: `fees ${q}`, run: () => feeRuns(S, q, k === quarters.length - 1) });
  });
  // the funds: drawdowns and subscriptions (rank 0, before the day's trading), fee accruals (1.5) and NAVs (3, after the fee run)
  events.push(...fundEvents(S));
  return events.sort((a, b) => a.idx - b.idx || a.rank - b.rank);
}

async function feeRuns(S, quarterEnd, latest) {
  const { ops, checker } = S.users;
  const from = quarterStart(quarterEnd);
  const eligible = S.clients.accounts.filter((a) => a.state === 'active' && a.feeTemplate && (a.feeFrom ?? S.days[a.incIdx]) <= quarterEnd);
  // The latest quarter is billed strategy by strategy, and two of the runs are still in the queue.
  const groups = latest
    ? [['post', eligible.filter((a) => ['NCE', 'NEO'].includes(a.strategyCode)), 'Equity strategies'], ['approve', eligible.filter((a) => a.strategyCode === 'NMA'), 'Northfield Multi-Asset'], ['draft', eligible.filter((a) => a.fund), 'Fund accounts']]
    : [['post', eligible, 'All clients']];
  // The performance fee is annual: on 31 March it is billed on its own for the whole financial year.
  const yearEnd = quarterEnd.endsWith('-03-31');
  const carried = eligible.filter((a) => a.performanceFee);
  if (yearEnd && carried.length) {
    groups.push(['post', carried, `Performance fee, financial year ${Number(quarterEnd.slice(0, 4)) - 1}-${quarterEnd.slice(2, 4)}`, { from: `${Number(quarterEnd.slice(0, 4)) - 1}-04-01`, components: ['performance'] }]);
  }
  for (const [upTo, accounts, label, extra = {}] of groups) {
    if (!accounts.length) continue;
    let run;
    try {
      run = await createFeeRun(S.db, { accountIds: accounts.map((a) => a.id), from, to: quarterEnd, components: ['management'], scope_kind: 'firm', scope_id: null, scope_label: label, ...extra }, ops);
    } catch (err) {
      if (err.status === 422) { S.log(`  fee run ${quarterEnd} (${label}): ${err.message}`); continue; }
      throw err;
    }
    S.counts.feeRuns += 1;
    if (upTo === 'draft') continue;
    await approveFeeRun(S.db, run.id, checker);
    if (upTo === 'approve') continue;
    const posted = await postFeeRun(S.db, run.id, ops);
    S.counts.feeRunsPosted += 1;
    S.counts.invoices += posted.invoices?.length ?? 0;
  }
}

export async function runStory(S) {
  const { days, n } = S;
  const accounts = S.clients.accounts.filter((a) => a.state !== 'pending');
  const negative = accounts.filter((a) => a.state === 'active' && a.flavour === 'large' && a.i > 0)[S.profile.name === 'tiny' ? 0 : 2] ?? accounts.find((a) => a.state === 'active' && a.i > 0 && a.flavour !== 'multi') ?? accounts.find((a) => a.state === 'active' && a.i > 0);
  if (negative) negative.negativeCash = true;
  S.negativeCashAccount = negative ?? null;
  for (const a of accounts) planAccount(S, a);

  const events = buildEvents(S);
  const ids = accounts.map((a) => a.id);
  let cursor = 0;
  let accrued = addDays(days[0], -1);
  const accrueTo = async (date) => {
    if (date <= accrued) return;
    await withTx((tx) => accrueInterest(tx, ids, addDays(accrued, 1), date));
    accrued = date;
  };
  let lastLog = Date.now();
  for (const ev of events) {
    await postRange(S, accounts, cursor, ev.through);
    cursor = Math.max(cursor, ev.through + 1);
    await accrueTo(ev.accrueThrough ?? days[Math.max(0, ev.through)]);
    await ev.run();
    await refreshState(S, accounts, ev.idx);
    if (Date.now() - lastLog > 5000) { S.log(`  … ${days[ev.idx]} (${ev.label}), ${S.counts.transactions.toLocaleString('en-US')} transactions so far`); lastLog = Date.now(); }
  }
  await postRange(S, accounts, cursor, n - 1);
  S.accruedThrough = accrued;
  S.log(`transactions… ${S.counts.transactions.toLocaleString('en-US')} posted by the simulation, ${S.counts.corporateActions} corporate actions applied to ${S.counts.corporateActionAccounts} account holdings, ${S.counts.feeRunsPosted} fee runs posted`);
}

/** Close the account that was wound down: pay out anything that arrived after the liquidation, then close it. */
export async function closeAndSuspend(S) {
  const { ops } = S.users;
  for (const a of S.clients.accounts.filter((x) => x.state === 'closed')) {
    const { rows: [r] } = await S.db.query("select coalesce(sum(net_amount), 0)::text as cash, max(trade_date) as last from txn where account_id = $1 and status = 'posted'", [a.id]);
    const on = r.last > S.days[a.endIdx] ? r.last : S.days[a.endIdx];
    await withTx(async (tx) => {
      if (Number(r.cash) > 0) await postTransaction(tx, { account_id: a.id, type: 'WITHDRAWAL', trade_date: on, gross_amount: r.cash, narration: 'Residual balance paid out on closure' }, ops);
      await changeAccountStatus(tx, a.id, 'close', { effective_date: on, reason: 'Client moved the portfolio to a family office' }, ops);
    });
    a.closedOn = on;
  }
  const suspend = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash && a.i > 0)[8];
  if (suspend && S.profile.name !== 'tiny') {
    await withTx((tx) => changeAccountStatus(tx, suspend.id, 'suspend', { effective_date: S.asOf, reason: 'KYC documents expired; trading on hold until refreshed' }, ops));
    await S.db.query("update account set kyc_status = 'expired' where id = $1", [suspend.id]);
    suspend.suspended = true;
    S.suspendedAccount = suspend;
  }
}
