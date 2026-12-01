// End-to-end test of the demo seeder on the tiny profile. It loads every module and every migration:
//   WC_TEST_DB=wealthcortex_test_seed npx vitest run src/seed
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../db.js';
import { D } from '../lib/money.js';
import { trialBalance } from '../modules/accounting/books.js';
import { fundNetAssets, getFund, unitRegister } from '../modules/funds/service.js';
import { accountValue, cashBalance, holdingsAsOf } from '../modules/valuation/service.js';
import { rowCounts, runSeed, SeedRefused, stopApi, totalAum } from './index.js';
import { filingPeriods } from './regulatory.js';

const AS_OF = '2026-11-27';
const options = { profile: 'tiny', asOf: AS_OF, password: 'seed-test-password', log: () => {} };
let first;
let accountIds;
let investorIds;

beforeAll(async () => {
  first = await runSeed({ ...options, reset: true });
  const accounts = (await pool.query('select id, service_type from account order by id')).rows;
  accountIds = accounts.map((r) => r.id);
  // fund investors hold units, not securities: they have no transactions and no books of their own
  investorIds = new Set(accounts.filter((r) => r.service_type === 'fund_investor').map((r) => r.id));
}, 180000);

const statuses = async (table, column = 'status') => (await pool.query(`select distinct ${column} as s from ${table} order by 1`)).rows.map((r) => r.s);

afterAll(async () => {
  await stopApi();
  await pool.end();
});

describe('demo seeder, tiny profile', () => {
  it('completes without skipping any part', () => {
    expect(first.problems).toEqual([]);
    expect(first.as_of).toBe(AS_OF);
    // three client portfolios, two fund accounts and five fund investors
    expect(first.counts.account).toBe(10);
    expect(investorIds.size).toBe(5);
    expect(first.counts.txn).toBeGreaterThan(100);
    expect(first.counts.price).toBeGreaterThan(500);
    expect(first.logins.map((u) => u.login)).toEqual(['admin', 'ops', 'checker', 'fm', 'rm', 'compliance', 'compliance2', 'viewer']);
    // every part of the story left something behind
    for (const table of ['corporate_action_application', 'invoice', 'fee_accrual', 'income_accrual', 'account_value_daily', 'return_series', 'processing_step_run',
      'import_batch', 'recon_break', 'alert_event', 'report_run', 'note', 'task', 'commitment', 'drawdown_payment', 'lot_closure',
      'fund', 'fund_class', 'fund_nav', 'fund_unit_txn', 'fund_distribution', 'fund_distribution_payout', 'complaint', 'related_party', 'regulatory_filing',
      'composite', 'composite_member', 'fx_rate', 'credit_note', 'security_event', 'systematic_plan', 'rebalance_run', 'security_rating', 'client_list', 'held_away_asset']) {
      expect(first.counts[table], table).toBeGreaterThan(0);
    }
  });

  it('leaves the firm processed up to the as-of date with every daily step done', async () => {
    const { rows: [firm] } = await pool.query('select processing_date from firm');
    expect(firm.processing_date).toBe(AS_OF);
    const { rows } = await pool.query("select count(*)::int as n from processing_step_run where status not in ('done', 'skipped')");
    expect(rows[0].n).toBe(0);
    const failed = await pool.query("select count(*)::int as n from corporate_action_application where status = 'failed'");
    expect(failed.rows[0].n).toBe(0);
  });

  it('balances the trial balance of every account', async () => {
    for (const id of accountIds) {
      const tb = await trialBalance(pool, [id], AS_OF);
      expect(D(tb.totals.difference).isZero(), `account ${id}`).toBe(true);
      expect(D(tb.totals.debit).eq(D(tb.totals.credit)), `account ${id}`).toBe(true);
      expect(D(tb.totals.debit).gt(0), `account ${id}`).toBe(!investorIds.has(id));
    }
  });

  it('never holds a negative quantity', async () => {
    const holdings = await holdingsAsOf(pool, accountIds, AS_OF);
    expect(holdings.length).toBeGreaterThan(15);
    expect(holdings.some((h) => investorIds.has(h.account_id))).toBe(false);
    for (const h of holdings) expect(D(h.quantity).gte(0), `${h.account_code} ${h.security_code}`).toBe(true);
    const lots = await pool.query('select count(*)::int as n from tax_lot where quantity_remaining < 0');
    expect(lots.rows[0].n).toBe(0);
  });

  it('keeps cash at or above zero, except in the account left overdrawn on purpose', async () => {
    const balances = await cashBalance(pool, accountIds, AS_OF);
    expect(first.negative_cash_account_id).toBeTruthy();
    for (const b of balances) {
      if (b.account_id === first.negative_cash_account_id) expect(D(b.balance).lt(0)).toBe(true);
      else expect(D(b.balance).gte(0), `account ${b.account_id}: ${b.balance}`).toBe(true);
    }
  });

  it('runs a fund end to end: published NAVs that still agree with the books, and units that add up to the net assets', async () => {
    const { rows: funds } = await pool.query('select * from fund order by id');
    expect(funds).toHaveLength(2);
    const fund = await getFund(pool, funds[0].id);
    const { rows: navs } = await pool.query(`
      select n.*, m.roles as maker_roles, p.roles as publisher_roles from fund_nav n join app_user m on m.id = n.created_by left join app_user p on p.id = n.published_by
      where n.fund_id = $1 order by n.date`, [fund.id]);
    const published = navs.filter((x) => x.status === 'published');
    expect(published.length).toBeGreaterThanOrEqual(3);
    for (const nav of published) {
      // maker-checker: published by someone else, who is a checker or a fund manager
      expect(nav.published_by, nav.date).not.toBe(nav.created_by);
      expect(nav.publisher_roles.some((r) => ['checker', 'fund_manager'].includes(r)), nav.date).toBe(true);
      // nothing was posted behind a published NAV: the books still give the same net assets for that date
      expect((await fundNetAssets(pool, fund, nav.date)).net_assets, nav.date).toBe(nav.net_assets);
    }
    expect(D(published[0].nav_per_unit).eq(10)).toBe(true);
    expect(published.some((x) => !D(x.nav_per_unit).eq(10))).toBe(true);
    expect(navs.filter((x) => x.status === 'draft').map((x) => x.date)).toEqual([AS_OF]);

    // the value of every investor's units at the last NAV is what the fund account is worth after that day's dealing
    const last = published[published.length - 1];
    const register = await unitRegister(pool, fund.id, last.date);
    const after = await fundNetAssets(pool, fund, last.date, { afterDealing: true });
    expect(register.rows.length).toBe(3);
    expect(D(register.totals.units).gt(0)).toBe(true);
    const rounding = D(register.totals.units).times('0.00005').plus('0.01'); // half of the NAV's last decimal on every unit
    expect(D(register.totals.value).minus(after.net_assets).abs().lte(rounding), `${register.totals.value} against ${after.net_assets}`).toBe(true);
    // and the fund account, valued like any account, is those net assets plus the subscription money still waiting for units
    const [value] = await accountValue(pool, [fund.fund_account_id], last.date);
    expect(D(value.net_value).minus(after.subscriptions_awaiting_units).toFixed(4)).toBe(after.net_assets);

    const { rows: txns } = await pool.query('select kind, status, date, drawdown_payment_id, nav_date from fund_unit_txn where fund_id = $1 order by id', [fund.id]);
    const pending = txns.filter((t) => t.status === 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe('subscription');
    expect(pending[0].date > last.date).toBe(true);
    for (const kind of ['subscription', 'redemption', 'transfer_in', 'transfer_out']) expect(txns.some((t) => t.kind === kind && t.status === 'allotted'), kind).toBe(true);
    expect(txns.filter((t) => t.kind === 'subscription').every((t) => t.drawdown_payment_id)).toBe(true);
    expect(await statuses('fund_distribution')).toEqual(['declared', 'paid']);
    // money received on the drawdowns is money subscribed
    const { rows: [money] } = await pool.query(`
      select (select coalesce(sum(p.amount_paid), 0) from drawdown_payment p join drawdown d on d.id = p.drawdown_id where d.purpose = 'investment') as received,
             (select coalesce(sum(amount), 0) from fund_unit_txn where kind = 'subscription' and status <> 'cancelled' and fund_id = $1) as subscribed`, [fund.id]);
    expect(D(money.received).gt(0)).toBe(true);
    expect(D(money.received).eq(money.subscribed)).toBe(true);

    // the second fund has only just launched: two unit classes, one NAV each, two investors
    const { rows: early } = await pool.query("select status, fund_class_id from fund_nav where fund_id = $1", [funds[1].id]);
    expect(early.map((x) => x.status)).toEqual(['published', 'published']);
    expect(new Set(early.map((x) => x.fund_class_id)).size).toBe(2);
    expect((await unitRegister(pool, funds[1].id, last.date)).rows).toHaveLength(2);
  });

  it('fills the registers and work queues in every state', async () => {
    expect(await statuses('trade_order')).toEqual(['blocked', 'cancelled', 'draft', 'filled', 'part_filled', 'sent', 'verified']);
    expect(await statuses('import_batch')).toEqual(['pending_approval', 'posted', 'rejected', 'validated']);
    expect(await statuses('constraint_breach')).toEqual(['approved', 'open', 'resolved']);
    expect(await statuses('recon_break')).toEqual(['explained', 'open', 'resolved']);
    expect(await statuses('recon_run', 'kind')).toEqual(['cash', 'holdings']);
    expect(await statuses('alert_event')).toEqual(['acknowledged', 'closed', 'open']);
    expect(await statuses('report_run')).toEqual(['done', 'failed']);
    expect(await statuses('complaint')).toEqual(['open', 'resolved']);
    expect(await statuses('corporate_action')).toEqual(expect.arrayContaining(['applied', 'approved', 'draft', 'reversed']));
    expect(first.counts.report_run).toBeGreaterThanOrEqual(8);

    // filings: one per state, each reviewed by a compliance user other than the one who prepared it
    const { rows: filings } = await pool.query(`
      select f.kind, f.status, f.period_from, f.period_to, f.prepared_by, f.reviewed_by, f.filed_on, r.roles as reviewer_roles, jsonb_array_length(f.snapshot->'sections') as sections
      from regulatory_filing f left join app_user r on r.id = f.reviewed_by order by f.id`);
    expect(filings.map((f) => `${f.kind}:${f.status}`)).toEqual(['portfolio_manager:filed', 'alternative_fund:filed', 'portfolio_manager:reviewed', 'portfolio_manager:draft']);
    const periods = filingPeriods(AS_OF);
    expect(periods).toEqual({ current: ['2026-10-01', AS_OF], quarter: ['2026-07-01', '2026-09-30'], half: ['2026-04-01', '2026-09-30'] });
    expect(filingPeriods('2026-05-15')).toEqual({ current: ['2026-04-01', '2026-05-15'], quarter: ['2026-01-01', '2026-03-31'], half: ['2025-10-01', '2026-03-31'] });
    for (const f of filings) {
      expect(f.sections).toBeGreaterThan(3);
      if (f.status === 'draft') continue;
      expect(f.reviewed_by).not.toBe(f.prepared_by);
      expect(f.reviewer_roles).toContain('compliance');
      if (f.status === 'filed') expect(f.filed_on >= f.period_to && f.filed_on <= AS_OF).toBe(true);
    }
    // every related party is actually held somewhere
    const { rows: parties } = await pool.query(`
      select rp.id, (select count(*)::int from tax_lot l join security s on s.id = l.security_id
                     where l.quantity_remaining > 0 and (s.id = rp.security_id or s.issuer_id = rp.issuer_id)) as lots from related_party rp`);
    expect(parties).toHaveLength(3);
    for (const p of parties) expect(p.lots, `related party ${p.id}`).toBeGreaterThan(0);
    // a complaint open for more than 30 days
    const { rows: [old] } = await pool.query("select count(*)::int as n from complaint where status = 'open' and received_date < $1::date - 30", [AS_OF]);
    expect(old.n).toBe(1);
  });

  it('leaves failed sign-ins in the security log without locking anybody out', async () => {
    const { rows: events } = await pool.query('select kind, login from security_event order by id');
    expect(events.filter((e) => e.kind === 'login_failed')).toHaveLength(4);
    expect(events.some((e) => e.kind === 'login_locked')).toBe(false);
    const { rows: [users] } = await pool.query('select count(*)::int as n from app_user where failed_logins > 0 or locked_until is not null or not active');
    expect(users.n).toBe(0);
  });

  it('uses example.com for every e-mail address', async () => {
    const { rows: columns } = await pool.query(`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and data_type = 'text' and (column_name = 'email' or column_name like '%\\_email')`);
    expect(columns.length).toBeGreaterThan(5);
    let seen = 0;
    for (const c of columns) {
      const { rows } = await pool.query(`select distinct "${c.column_name}" as v from "${c.table_name}" where "${c.column_name}" is not null and "${c.column_name}" <> ''`);
      for (const r of rows) {
        seen += 1;
        expect(r.v, `${c.table_name}.${c.column_name}`).toMatch(/^[^@\s]+@example\.com$/);
      }
    }
    expect(seen).toBeGreaterThan(10);
    // and no other domain hides in free text that the seeder wrote
    const stray = await pool.query(`select count(*)::int as n from note where body ~* '[a-z0-9._-]+@(?!example\\.com)[a-z0-9-]+\\.[a-z]{2,}'`);
    expect(stray.rows[0].n).toBe(0);
  });

  it('refuses to run again without --reset and changes nothing', async () => {
    await expect(runSeed({ ...options })).rejects.toBeInstanceOf(SeedRefused);
    expect(await rowCounts(pool)).toEqual(first.counts);
  }, 60000);

  it('reproduces the same row counts and the same total AUM with --reset', async () => {
    const second = await runSeed({ ...options, reset: true });
    expect(second.problems).toEqual([]);
    expect(second.counts).toEqual(first.counts);
    expect(second.aum).toBe(first.aum);
    expect(await totalAum(AS_OF, pool)).toBe(first.aum);
    expect(D(second.aum).gt(10000000)).toBe(true);
  }, 180000);
});
