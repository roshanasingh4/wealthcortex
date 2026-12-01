// What happens after the history is in the books: work queues, imports, reconciliation, daily processing,
// alerts and reports.

import { withTx } from '../db.js';
import { addDays, fyStart } from '../lib/dates.js';
import { evaluateAlerts } from '../modules/alerts/evaluate.js';
import { accrueFees } from '../modules/fees/service.js';
import { approveBatch, createBatch, postBatch, submitBatch } from '../modules/imports/service.js';
import { runPerformanceBatch } from '../modules/performance/service.js';
import { accrueInterest } from '../modules/processing/accruals.js';
import { runRange } from '../modules/processing/service.js';
import { runRecon, setBreakStatus } from '../modules/reconciliation/service.js';
import { generatePackRuns, generateRun, savePack } from '../modules/reports/store.js';
import { holdingsAsOf } from '../modules/valuation/service.js';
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

/** A posted batch of client deposits and a validated batch of trades that nobody has submitted yet. */
export async function seedImports(S) {
  const { ops, checker } = S.users;
  const { asOf, days, n } = S;
  const live = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash);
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
  S.log(`imports… 1 batch posted (${depositors.length} deposits), 1 validated batch waiting (${trades.length - 1} rows, 1 with an error)`);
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
  const res = await evaluateAlerts(S.db, S.asOf, compliance, { force: true });
  // a few have been looked at already
  const open = (await S.db.query("select id from alert_event where status = 'open' order by id")).rows.map((r) => r.id);
  if (open.length > 6) {
    await S.api.as(compliance).post('/alerts/acknowledge', { ids: [open[1], open[4]], note: 'Reviewed with the fund manager' });
    await S.api.as(compliance).post(`/alerts/${open[2]}/close`, { note: 'Expected: position is being reduced' });
  }
  if (res.rules_failed) S.problems.push(`alerts: ${res.rules_failed} rule(s) failed to evaluate: ${res.rules.filter((r) => r.error).map((r) => r.error).join('; ')}`);
  S.log(`alerts… ${rules.length} rules, ${res.events_created} events raised`);
}

/** A custodian holdings statement that disagrees with the books in a few places, and a reconciliation run on it. */
export async function seedReconciliation(S) {
  const { ops } = S.users;
  const accounts = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash).slice(1, 3);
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
  S.log(`reconciliation… holdings statement with ${rows.length - 1} lines, ${breaks.length} breaks`);
}

export async function seedReports(S) {
  const { ops, rm, fm } = S.users;
  const g0 = S.clients.groups[0];
  const pack = await withTx((tx) => savePack(tx, null, {
    name: 'Quarterly client pack', description: 'Holdings, appraisal, performance against the benchmark and capital gains for the review meeting', active: true,
    items: [{ report_code: 'holdings', params: {} }, { report_code: 'portfolio-appraisal', params: { group_by: 'asset_class' } }, { report_code: 'performance-with-benchmark', params: {} }, { report_code: 'capital-gains', params: {} }],
  }, rm));
  await S.api.as(ops).post('/report-schedules', { name: 'Month-end assets under management', report_code: 'aum', params: { by: 'strategy' }, scope_kind: 'firm', frequency: 'monthly', run_day: 1, format: 'xlsx', output: 'merged', active: true });
  await S.api.as(ops).post('/report-schedules', { name: 'Quarterly client packs', report_pack_id: pack.id, params: {}, scope_kind: 'firm', frequency: 'quarterly', run_day: 5, format: 'pdf', output: 'per_account', active: true });
  let runs = 0;
  await optional(S, 'report: holdings', async () => { await generateRun(S.db, 'holdings', { scope_kind: 'family_group', scope_id: g0.id, as_of: S.asOf }, 'pdf', rm); runs += 1; });
  await optional(S, 'report: aum', async () => { await generateRun(S.db, 'aum', { scope_kind: 'firm', as_of: S.asOf, by: 'strategy' }, 'xlsx', ops); runs += 1; });
  await optional(S, 'report: capital gains', async () => { await generateRun(S.db, 'capital-gains', { scope_kind: 'firm', from: fyStart(S.asOf) > S.days[0] ? fyStart(S.asOf) : S.days[0], to: S.asOf }, 'csv', fm); runs += 1; });
  await optional(S, 'report pack', async () => { runs += (await generatePackRuns(S.db, pack.id, { scope_kind: 'family_group', scope_id: g0.id, output: 'merged' }, ops)).length; });
  S.log(`reports… 1 pack, 2 schedules, ${runs} stored runs`);
}
