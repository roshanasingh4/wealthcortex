// What happens after the history is in the books: work queues, imports, reconciliation, daily processing,
// alerts and reports.

import { withTx } from '../db.js';
import { addDays, addMonths, fyStart } from '../lib/dates.js';
import { evaluateAlerts } from '../modules/alerts/evaluate.js';
import { accrueFees } from '../modules/fees/service.js';
import { approveBatch, createBatch, postBatch, rejectBatch, submitBatch } from '../modules/imports/service.js';
import { runPerformanceBatch } from '../modules/performance/service.js';
import { accrueInterest } from '../modules/processing/accruals.js';
import { runRange } from '../modules/processing/service.js';
import { runRecon, setBreakStatus } from '../modules/reconciliation/service.js';
import { generatePackRuns, generateRun, savePack } from '../modules/reports/store.js';
import { cashBalance, holdingsAsOf } from '../modules/valuation/service.js';
import { ROLES } from './masters.js';
import { corporateAction } from './story.js';
import { optional } from './util.js';

const csv = (rows) => Buffer.from(rows.map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(',')).join('\n') + '\n', 'utf8');

/** Corporate actions that are still in the queue: one draft, one approved and due next week. */
export async function seedPendingCorporateActions(S) {
  const { days, n, asOf, sec } = S;
  const held = sec.byCode.get(ROLES.dividends[0]);
  const ex = days[n - 3];
  await corporateAction(S, {
    security_id: held.id, kind: 'dividend', ex_date: ex, record_date: ex, payment_date: addDays(asOf, 7), rate: Math.max(1, Math.round(held.prices[n - 3] * 0.01)).toFixed(2), tds_rate: '10',
    notes: 'Interim dividend, payable next week',
  }, { apply: false });
  const other = sec.byCode.get(ROLES.mergerInto);
  await corporateAction(S, {
    security_id: other.id, kind: 'bonus', ex_date: addDays(asOf, 16), effective_date: addDays(asOf, 16), ratio_old: '2', ratio_new: '1', notes: 'Bonus 1:2 announced; record date to be confirmed',
  }, { approve: false });
}

/**
 * A dividend keyed with the wrong rate, applied and then reversed: the register shows a reversed action and the
 * accounts show the reversed pairs. Everything nets to zero, so no value on any date changes.
 */
export async function seedReversedCorporateAction(S) {
  const { days, plan, n } = S;
  const exIdx = Math.max(2, plan.processingFromIdx - 6);
  const { rows: [held] } = await S.db.query(`
    select l.security_id, count(distinct l.account_id)::int as accounts from tax_lot l join security s on s.id = l.security_id
    where l.quantity_remaining > 0 and l.open_date < $1 and s.code = any($2) group by 1 order by 2 desc, 1 limit 1`,
  [days[exIdx], S.sec.of('equity').filter((e) => !e.stale && !e.ipo && !e.demerged && e.endIdx === n - 1 && !ROLES.dividends.includes(e.code)).map((e) => e.code)]);
  if (!held) { S.log('reversed corporate action… skipped, nothing suitable is held'); return; }
  const sec = S.sec.byId.get(held.security_id);
  const rate = Math.max(1, Math.round(sec.prices[exIdx] * 0.012));
  const ca = await corporateAction(S, {
    security_id: sec.id, kind: 'dividend', ex_date: days[exIdx], record_date: days[exIdx], payment_date: days[exIdx + 3], rate: (rate * 10).toFixed(2), tds_rate: '10', notes: 'Interim dividend',
  });
  await S.api.as(S.users.ops).post(`/corporate-actions/${ca.id}/reverse`, { reason: `Rate keyed as ${(rate * 10).toFixed(2)} a share instead of ${rate.toFixed(2)}; to be entered again once the company confirms the record date` });
  S.log(`reversed corporate action… dividend on ${sec.code}, applied to ${ca.result?.applied ?? 0} accounts and reversed`);
}

/** A posted batch of client deposits and a validated batch of trades that nobody has submitted yet. */
export async function seedImports(S) {
  const { ops, checker } = S.users;
  const { asOf, days, n } = S;
  const live = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash && !a.fund);
  const depositors = live.filter((a, k) => k % 3 === 0).slice(0, 4);
  const flows = [['Account code', 'Date', 'Amount in', 'Amount out', 'Reference', 'Narration']];
  depositors.forEach((a, k) => flows.push([a.code, days[n - 2], String(300000 + k * 250000), '', `UTR-ZIMP-${a.code}`, 'Top-up received by bank transfer']));
  const posted = await withTx((tx) => createBatch(tx, { template_code: 'capital_flows', file_name: `bank-credits-${days[n - 2]}.csv`, buffer: csv(flows) }, ops));
  await withTx((tx) => submitBatch(tx, posted.id, ops));
  await withTx((tx) => approveBatch(tx, posted.id, checker));
  const done = await postBatch(posted.id, ops);
  S.counts.importedTransactions = done.posted_rows ?? depositors.length;

  const buyers = live.filter((a) => a.flavour !== 'multi').slice(0, 3);
  const names = S.sec.of('equity').filter((s) => !s.stale && Number.isFinite(s.prices[n - 1]) && s.endIdx === n - 1).slice(0, 4);
  const trades = [['Account code', 'Transaction type', 'Security code or ISIN', 'Trade date', 'Quantity', 'Price', 'Brokerage', 'Taxes', 'Broker code', 'External reference', 'Narration']];
  let line = 0;
  for (const a of buyers) {
    for (const s of names.slice(0, 2)) {
      line += 1;
      const qty = 10 + line * 5;
      const gross = qty * s.prices[n - 1];
      trades.push([a.code, 'BUY', line % 2 ? s.code : s.isin ?? s.code, asOf, String(qty), s.prices[n - 1].toFixed(2), (gross * 0.001).toFixed(2), (gross * 0.0012).toFixed(2), S.org.brokers[0].code, `CN-Z${asOf.replace(/-/g, '')}-${line}`, 'Contract note upload']);
    }
  }
  // one row that cannot be matched, so the batch shows a row error to correct
  trades.push([buyers[0].code, 'BUY', 'NOSUCHCODE', asOf, '25', '100.00', '2.50', '3.00', S.org.brokers[0].code, `CN-Z${asOf.replace(/-/g, '')}-X`, 'Contract note upload']);
  await withTx((tx) => createBatch(tx, { template_code: 'transactions', file_name: `contract-notes-${asOf}.csv`, buffer: csv(trades) }, ops));

  // submitted and waiting for the checker: withdrawals requested for the coming week
  const payers = live.filter((a, k) => k % 3 === 1).slice(0, 3);
  const payouts = [flows[0], ...payers.map((a, k) => [a.code, asOf, '', String(150000 + k * 100000), `PAY-ZIMP-${a.code}`, 'Withdrawal requested by the client'])];
  const waiting = await withTx((tx) => createBatch(tx, { template_code: 'capital_flows', file_name: `withdrawal-requests-${asOf}.csv`, buffer: csv(payouts) }, ops));
  await withTx((tx) => submitBatch(tx, waiting.id, ops));
  // rejected by the checker: the bank's file was uploaded a second time under another name
  const again = [flows[0], ...depositors.map((a, k) => [a.code, days[n - 2], String(300000 + k * 250000), '', `UTR-ZIMP-${a.code}-R`, 'Top-up received by bank transfer (re-sent file)'])];
  const duplicate = await withTx((tx) => createBatch(tx, { template_code: 'capital_flows', file_name: `bank-credits-${days[n - 2]}-resent.csv`, buffer: csv(again) }, ops));
  await withTx((tx) => submitBatch(tx, duplicate.id, ops));
  await withTx((tx) => rejectBatch(tx, duplicate.id, `Same credits as ${posted.file_name ?? 'the bank credits file'}, which is already posted`, checker));
  S.log(`imports… 1 batch posted (${depositors.length} deposits), 1 validated batch waiting (${trades.length - 1} rows, 1 with an error), 1 awaiting approval, 1 rejected`);
}

/** Fee accruals for the current quarter, interest accruals up to the processing window, then the batch and the daily runs. */
export async function runProcessing(S) {
  const { ops } = S.users;
  const { days, n, asOf, plan } = S;
  const active = S.clients.accounts.filter((a) => a.state !== 'pending').map((a) => a.id);
  const windowStart = days[plan.processingFromIdx];
  const before = addDays(windowStart, -1);

  if (before > S.accruedThrough) await withTx((tx) => accrueInterest(tx, active, addDays(S.accruedThrough, 1), before));
  const month = Number(asOf.slice(5, 7));
  const quarterStart = `${asOf.slice(0, 4)}-${String(month - ((month - 1) % 3)).padStart(2, '0')}-01`;
  const billed = S.clients.accounts.filter((a) => a.state === 'active' && a.feeTemplate).map((a) => a.id);
  await optional(S, 'fee accruals', async () => {
    const res = await accrueFees(S.db, billed, quarterStart > days[0] ? quarterStart : days[0], asOf, ops);
    S.log(`fee accruals… ${res.rows} daily rows for ${res.accounts} accounts`);
  });

  await S.db.query('update firm set processing_date = $1', [days[plan.processingFromIdx - 1]]);
  let t = Date.now();
  const batch = await runPerformanceBatch(S.db, { from: addDays(days[0], -1), to: before, user: ops });
  S.log(`valuation and performance… ${batch.accounts} accounts, ${batch.series_rows?.toLocaleString('en-US')} return rows${batch.failed?.length ? `, ${batch.failed.length} failed` : ''} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  if (batch.failed?.length) S.problems.push(`performance batch: ${JSON.stringify(batch.failed).slice(0, 300)}`);

  t = Date.now();
  const range = await runRange(S.db, windowStart, asOf, ops);
  if (range.status !== 'done') {
    const bad = range.days.find((d) => d.status !== 'done');
    S.problems.push(`daily processing stopped on ${bad?.date} at ${bad?.failed_step}: ${bad?.error}`);
  }
  await S.db.query('update firm set processing_date = $1 where processing_date is distinct from $1', [asOf]);
  S.log(`daily processing… ${range.days.length} business days ${windowStart} to ${asOf}: ${range.status} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
}

export async function seedAlerts(S) {
  const { compliance, fm, rm } = S.users;
  const firm = { scope_kind: 'firm', scope_id: null };
  const g0 = S.clients.groups[0];
  const nce = S.org.strategies.find((s) => s.code === 'NCE');
  const rules = [
    [compliance, { name: 'Overdrawn accounts', kind: 'portfolio', ...firm, condition: { type: 'cash_negative' }, frequency: 'daily', keep_open: true, notify_email: 'operations@example.com' }],
    [compliance, { name: 'Single holding above 12% of the portfolio', kind: 'portfolio', ...firm, condition: { type: 'position_weight_above', pct: '12' }, frequency: 'daily', keep_open: true, notify_email: 'compliance@example.com' }],
    [fm, { name: 'Idle cash above 10%', kind: 'portfolio', ...firm, condition: { type: 'cash_pct_above', pct: '10' }, frequency: 'weekly', keep_open: true }],
    [fm, { name: 'Price moved more than 6% in a week', kind: 'market', ...firm, condition: { type: 'price_change_pct', days: 7, pct: '6', direction: 'either' }, frequency: 'daily', keep_open: false }],
    [compliance, { name: 'Debt maturing within 30 days', kind: 'account', ...firm, condition: { type: 'maturity_within_days', days: 30 }, frequency: 'weekly', keep_open: true, notify_email: 'operations@example.com' }],
    [compliance, { name: 'KYC expired', kind: 'account', ...firm, condition: { type: 'kyc_status_is', status: 'expired' }, frequency: 'monthly', keep_open: true, notify_email: 'compliance@example.com' }],
    [fm, { name: 'Lots turning long term in 30 days (Core Equity)', kind: 'account', scope_kind: 'strategy', scope_id: nce.id, condition: { type: 'lots_turning_long_term_within_days', days: 30 }, frequency: 'weekly', keep_open: true }],
    [rm, { name: `${g0.name}: portfolio down 5% in a month`, kind: 'portfolio', scope_kind: 'family_group', scope_id: g0.id, condition: { type: 'value_change_pct', days: 30, pct: '5', direction: 'down', level: 'coverage' }, frequency: 'daily', keep_open: true }],
    [compliance, { name: 'Account anniversaries this month', kind: 'account', ...firm, condition: { type: 'inception_anniversary_within_days', days: 30 }, frequency: 'monthly', keep_open: false, active: S.profile.name !== 'tiny' }],
  ];
  for (const [user, body] of rules) await S.api.as(user).post('/alert-rules', { active: true, ...body });
  // two earlier evaluations, already dealt with, so the history is not empty
  const { days, n } = S;
  const tiny = S.profile.name === 'tiny';
  let history = 0;
  for (const [k, date] of [days[n - (tiny ? 4 : 11)], days[n - (tiny ? 2 : 6)]].entries()) {
    const past = await evaluateAlerts(S.db, date, compliance, { force: true });
    history += past.events_created;
    const ids = (await S.db.query("select id from alert_event where status = 'open' order by id")).rows.map((r) => r.id);
    const ack = ids.filter((_, i) => i % 3 === k);
    const rest = ids.filter((_, i) => i % 3 !== k);
    if (ack.length) await S.api.as(compliance).post('/alerts/acknowledge', { ids: ack, note: k ? 'Seen; no action needed before the month end' : 'Raised at the weekly risk meeting' });
    for (const id of rest.concat(k ? [] : ack)) await S.api.as(compliance).post(`/alerts/${id}/close`, { note: k ? 'Checked with operations: resolved' : 'Reviewed at the weekly risk meeting; position within the mandate' });
  }
  const res = await evaluateAlerts(S.db, S.asOf, compliance, { force: true });
  // a few have been looked at already
  const open = (await S.db.query("select id from alert_event where status = 'open' order by id")).rows.map((r) => r.id);
  if (open.length > 6) {
    await S.api.as(compliance).post('/alerts/acknowledge', { ids: [open[1], open[4]], note: 'Reviewed with the fund manager' });
    await S.api.as(compliance).post(`/alerts/${open[2]}/close`, { note: 'Expected: position is being reduced' });
  }
  if (res.rules_failed) S.problems.push(`alerts: ${res.rules_failed} rule(s) failed to evaluate: ${res.rules.filter((r) => r.error).map((r) => r.error).join('; ')}`);
  S.log(`alerts… ${rules.length} rules, ${res.events_created} events raised on the as-of date, ${history} earlier ones acknowledged or closed`);
}

/** A custodian holdings statement that disagrees with the books in a few places, and a reconciliation run on it. */
export async function seedReconciliation(S) {
  const { ops } = S.users;
  const accounts = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash && !a.fund).slice(1, 3);
  const holdings = (await holdingsAsOf(S.db, accounts.map((a) => a.id), S.asOf)).filter((h) => ['equity', 'fund', 'debt'].includes(h.security_family) && h.isin);
  const rows = [['Client ID', 'ISIN', 'Quantity', 'Statement date']];
  const clientId = new Map(accounts.map((a) => [a.id, a.custodyClientId]));
  holdings.forEach((h, k) => {
    if (k === 2) return; // a holding the custodian does not report
    const qty = k === 0 ? Number(h.quantity) - 50 : k === 5 ? Number(h.quantity) + 10 : Number(h.quantity);
    rows.push([k % 2 ? h.account_code : clientId.get(h.account_id), h.isin, String(qty), S.asOf]);
  });
  const notHeld = S.sec.of('equity').find((s) => !holdings.some((h) => h.security_id === s.id && h.account_id === accounts[0].id) && s.endIdx === S.n - 1);
  if (notHeld) rows.push([accounts[0].code, notHeld.isin, '120', S.asOf]);
  const batch = await withTx((tx) => createBatch(tx, { template_code: 'custodian_holdings', file_name: `custody-holdings-${S.asOf}.csv`, buffer: csv(rows) }, ops));
  const run = await withTx((tx) => runRecon(tx, { kind: 'holdings', batchId: batch.id, tolerance: '0' }, ops));
  const breaks = (await S.db.query('select id, break_type from recon_break where recon_run_id = $1 order by id', [run.id])).rows;
  if (breaks.length > 2) await withTx((tx) => setBreakStatus(tx, [breaks[breaks.length - 1].id], { status: 'explained', note: 'Bonus shares credited by the custodian a day late' }, ops));

  // a bank balances statement: three accounts differ, one difference is explained and one resolved
  const banked = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash).slice(0, 7);
  const balances = new Map((await cashBalance(S.db, banked.map((a) => a.id), S.asOf)).map((b) => [b.account_id, Number(b.balance)]));
  const lines = [['Account', 'Balance date', 'Closing balance']];
  banked.forEach((a, k) => lines.push([a.code, S.asOf, ((balances.get(a.id) ?? 0) + ({ 0: -1180, 1: 250000, 3: -42.5 }[k] ?? 0)).toFixed(2)]));
  const bank = await withTx((tx) => createBatch(tx, { template_code: 'bank_balances', file_name: `bank-balances-${S.asOf}.csv`, buffer: csv(lines) }, ops));
  const cashRun = await withTx((tx) => runRecon(tx, { kind: 'cash', batchId: bank.id, tolerance: '1' }, ops));
  const cashBreaks = (await S.db.query('select id, account_id from recon_break where recon_run_id = $1 order by id', [cashRun.id])).rows;
  const of = (a) => cashBreaks.find((b) => b.account_id === a?.id);
  if (of(banked[0])) await withTx((tx) => setBreakStatus(tx, [of(banked[0]).id], { status: 'explained', note: 'Bank charges and tax for the quarter debited by the bank; to be booked from the bank advice' }, ops));
  if (of(banked[1])) await withTx((tx) => setBreakStatus(tx, [of(banked[1]).id], { status: 'resolved', note: 'Client top-up credited by the bank today; deposit booked with tomorrow\'s value date' }, ops));
  S.log(`reconciliation… holdings statement with ${rows.length - 1} lines, ${breaks.length} breaks; bank balances for ${banked.length} accounts, ${cashBreaks.length} breaks (1 explained, 1 resolved)`);
}

export async function seedReports(S) {
  const { ops, rm, fm, compliance } = S.users;
  const { asOf, days } = S;
  const g0 = S.clients.groups[0];
  const pack = await withTx((tx) => savePack(tx, null, {
    name: 'Quarterly client pack', description: 'Holdings, appraisal, performance against the benchmark and capital gains for the review meeting', active: true,
    items: [{ report_code: 'holdings', params: {} }, { report_code: 'portfolio-appraisal', params: { group_by: 'asset_class' } }, { report_code: 'performance-with-benchmark', params: {} }, { report_code: 'capital-gains', params: {} }],
  }, rm));
  const ssf = S.funds?.ssf;
  const schedules = [
    { name: 'Month-end assets under management', report_code: 'aum', params: { by: 'strategy' }, scope_kind: 'firm', frequency: 'monthly', run_day: 1, format: 'xlsx', output: 'merged', active: true },
    { name: 'Quarterly client packs', report_pack_id: pack.id, params: {}, scope_kind: 'firm', frequency: 'quarterly', run_day: 5, format: 'pdf', output: 'per_account', active: true },
  ];
  if (ssf) schedules.push({ name: 'Monthly unit holder register', report_code: 'fund-unit-holder-register', params: { fund_id: ssf.id }, scope_kind: 'firm', frequency: 'monthly', run_day: 3, format: 'pdf', output: 'merged', active: true });
  let scheduled = 0;
  for (const body of schedules) await optional(S, `report schedule: ${body.name}`, async () => { await S.api.as(ops).post('/report-schedules', body); scheduled += 1; });

  // the library: different reports, formats and people
  const monthStart = `${asOf.slice(0, 7)}-01`;
  const yearStart = fyStart(asOf) > days[0] ? fyStart(asOf) : days[0];
  const firm = { scope_kind: 'firm' };
  const first = S.clients.accounts[0];
  const runs = [
    ['holdings', { scope_kind: 'family_group', scope_id: g0.id, as_of: asOf }, 'pdf', rm],
    ['aum', { ...firm, as_of: asOf, by: 'strategy' }, 'xlsx', ops],
    ['capital-gains', { ...firm, from: yearStart, to: asOf }, 'csv', fm],
    ['performance-with-benchmark', { scope_kind: 'account', scope_id: first.id, from: days[first.incIdx], to: asOf }, 'pdf', rm],
    ['fee-register', { ...firm, from: yearStart, to: asOf }, 'xlsx', ops],
    ['missing-prices', { ...firm, as_of: asOf }, 'csv', ops],
    ['reg-complaints-summary', { ...firm, from: yearStart, to: asOf }, 'pdf', compliance],
  ];
  if (ssf) {
    runs.push(['fund-nav-history', { fund_id: ssf.id, from: ssf.launch, to: asOf }, 'pdf', fm]);
    runs.push(['fund-unit-holder-register', { fund_id: ssf.id, as_of: days[S.funds.T.lastNav] }, 'xlsx', ops]);
  }
  const halfYearAgo = addMonths(monthStart, -6) > days[0] ? addMonths(monthStart, -6) : days[0];
  if (S.composites?.length) runs.push(['composite-performance', { composite_id: S.composites[0].id, from: halfYearAgo, to: asOf }, 'xlsx', fm]);
  let stored = 0;
  for (const [code, params, format, user] of runs) await optional(S, `report: ${code}`, async () => { await generateRun(S.db, code, params, format, user); stored += 1; });
  await optional(S, 'report pack', async () => { stored += (await generatePackRuns(S.db, pack.id, { scope_kind: 'family_group', scope_id: g0.id, output: 'merged' }, ops)).length; });
  // one run that failed, as the scheduler stores it: a composite that has since been deleted
  let failed = 0;
  try {
    await generateRun(S.db, 'composite-performance', { composite_id: 999999, from: monthStart, to: asOf }, 'pdf', ops, { recordFailure: true });
  } catch (err) {
    if (!err.status) throw err;
    failed = 1;
  }
  S.log(`reports… 1 pack, ${scheduled} schedules, ${stored} stored runs and ${failed} failed`);
}
