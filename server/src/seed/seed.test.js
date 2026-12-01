// End-to-end test of the demo seeder on the tiny profile. It loads every module and every migration:
//   WC_TEST_DB=wealthcortex_test_seed npx vitest run src/seed
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../db.js';
import { D } from '../lib/money.js';
import { trialBalance } from '../modules/accounting/books.js';
import { cashBalance, holdingsAsOf } from '../modules/valuation/service.js';
import { rowCounts, runSeed, SeedRefused, stopApi, totalAum } from './index.js';

const AS_OF = '2026-11-27';
const options = { profile: 'tiny', asOf: AS_OF, password: 'seed-test-password', log: () => {} };
let first;
let accountIds;

beforeAll(async () => {
  first = await runSeed({ ...options, reset: true });
  accountIds = (await pool.query('select id from account order by id')).rows.map((r) => r.id);
}, 180000);

afterAll(async () => {
  await stopApi();
  await pool.end();
});

describe('demo seeder, tiny profile', () => {
  it('completes without skipping any part', () => {
    expect(first.problems).toEqual([]);
    expect(first.as_of).toBe(AS_OF);
    expect(first.counts.account).toBe(3);
    expect(first.counts.txn).toBeGreaterThan(100);
    expect(first.counts.price).toBeGreaterThan(500);
    expect(first.logins.map((u) => u.login)).toEqual(['admin', 'ops', 'checker', 'fm', 'rm', 'compliance', 'viewer']);
    // every part of the story left something behind
    for (const table of ['corporate_action_application', 'invoice', 'fee_accrual', 'income_accrual', 'account_value_daily', 'return_series', 'processing_step_run',
      'import_batch', 'recon_break', 'alert_event', 'report_run', 'note', 'task', 'commitment', 'drawdown_payment', 'lot_closure']) {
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
      expect(D(tb.totals.debit).gt(0), `account ${id}`).toBe(true);
    }
  });

  it('never holds a negative quantity', async () => {
    const holdings = await holdingsAsOf(pool, accountIds, AS_OF);
    expect(holdings.length).toBeGreaterThan(15);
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
