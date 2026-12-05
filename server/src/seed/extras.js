// Smaller pieces that give the remaining screens something to show: performance composites, exchange rates,
// a fee credit note, and a few failed sign-ins in the security log.

import { addMonths } from '../lib/dates.js';
import { askAndApprove, insertAll } from './util.js';

/** Two composites, one per equity strategy; an account joins at the start of its first full month. */
export async function seedComposites(S) {
  const fm = S.api.as(S.users.fm);
  const { days, n } = S;
  const defs = [
    ['CMP-CORE', 'Core Equity composite', 'NCE', 'NLC50', 'All discretionary Core Equity portfolios, from the first full month under management'],
    ['CMP-EMERGE', 'Emerging Opportunities composite', 'NEO', 'NBM500', 'All Emerging Opportunities portfolios, from the first full month under management'],
  ];
  let members = 0;
  for (const [code, name, strategyCode, benchmark, description] of defs) {
    const strategy = S.org.strategies.find((s) => s.code === strategyCode);
    const list = S.clients.accounts.filter((a) => a.strategyCode === strategyCode && a.state !== 'pending' && !a.fund && a.incIdx < n - 25);
    if (!list.length) continue;
    const entry = (a) => (days[a.incIdx].endsWith('-01') ? days[a.incIdx] : addMonths(`${days[a.incIdx].slice(0, 7)}-01`, 1));
    const composite = await fm.post('/composites', {
      code, name, strategy_id: strategy.id, benchmark_id: S.org.benchmarkId[benchmark], inception_date: list.map(entry).sort()[0], description, active: true,
    });
    for (const a of list) {
      await fm.post('/composite-members', { composite_id: composite.id, account_id: a.id, entry_date: entry(a), exit_date: a.state === 'closed' ? (a.closedOn ?? days[a.endIdx]) : null });
      members += 1;
    }
    (S.composites ??= []).push({ id: composite.id, code });
  }
  S.log(`composites… ${S.composites?.length ?? 0} with ${members} member accounts`);
}

/** Month-end exchange rates into the base currency for the last months (reference data: nothing in the demo is held in another currency). */
export async function seedFxRates(S) {
  const { days, n, asOf } = S;
  const rng = S.rng.child('fx');
  const dates = [];
  for (let d = n - 2; d >= 0 && dates.length < 6; d -= 1) if (days[d].slice(0, 7) !== days[d + 1].slice(0, 7)) dates.unshift(days[d]);
  if (dates[dates.length - 1] !== asOf) dates.push(asOf);
  const rows = [];
  for (const [ccy, start] of [['USD', 83.4], ['EUR', 90.2], ['GBP', 105.6], ['SGD', 62.1]]) {
    let rate = start;
    for (const date of dates) {
      rate *= 1 + rng.range(-0.008, 0.012);
      rows.push({ from_ccy: ccy, to_ccy: 'INR', date, rate: rate.toFixed(4), created_by: S.users.ops.id, updated_by: S.users.ops.id });
    }
  }
  await insertAll(S.db, 'fx_rate', rows);
  S.log(`exchange rates… ${rows.length} (${dates.length} dates, 4 currencies)`);
}

/** A goodwill credit against one posted fee invoice, asked for by operations and approved by the checker through the routes. Runs before daily processing. */
export async function seedCreditNote(S) {
  const pms = S.clients.accounts.filter((a) => !a.fund && a.state === 'active' && !a.negativeCash).map((a) => a.id);
  const { rows: [invoice] } = await S.db.query("select id, number, subtotal from invoice where status = 'posted' and account_id = any($1) and subtotal > 1000 order by invoice_date desc, id limit 1", [pms]);
  if (!invoice) { S.log('credit note… skipped, no posted invoice'); return; }
  const amount = (Math.round(Number(invoice.subtotal) * 0.1 / 100) * 100 || 100).toFixed(2);
  await askAndApprove(S, S.users.ops, S.users.checker, `/fees/invoices/${invoice.id}/credit-notes`, { amount, reason: 'Goodwill credit agreed at the review meeting: two quarterly statements reached the client late', date: S.days[S.n - 2] });
  S.log(`credit note… ${amount} against invoice ${invoice.number}`);
}

/**
 * Failed sign-ins for the security log, through the real login route: three wrong passwords for one demo user
 * (five lock a user) and one for a login that does not exist. A correct sign-in afterwards clears the count.
 */
export async function seedSecurityEvents(S) {
  const target = S.users.viewer;
  const before = (await S.db.query('select count(*)::int as n from security_event')).rows[0].n;
  const attempts = [[target.login, 'Summer-holiday-2019'], [target.login, 'summer-holiday-2019'], ['auditor', 'let-me-in-please-1'], [target.login, 'Summer-Holiday-2019!']];
  for (const [login, password] of attempts) {
    const status = await S.api.login(login, password);
    if (status !== 401) throw new Error(`a wrong password for ${login} answered ${status}, expected 401`);
  }
  const ok = await S.api.login(target.login, S.password);
  // The events are written without holding up the response: wait until all four are there.
  for (let k = 0; k < 100; k += 1) {
    if ((await S.db.query('select count(*)::int as n from security_event')).rows[0].n >= before + attempts.length) break;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  const { rows: [u] } = await S.db.query('select failed_logins, locked_until from app_user where id = $1', [target.id]);
  if (ok !== 200 || u.failed_logins !== 0 || u.locked_until) {
    await S.db.query('update app_user set failed_logins = 0, locked_until = null where id = $1', [target.id]);
    if (ok !== 200) throw new Error(`the demo password did not sign ${target.login} in afterwards (status ${ok}); the failed-attempt count was cleared directly`);
  }
  S.log(`security log… ${attempts.length} failed sign-ins recorded, nobody locked out`);
}
