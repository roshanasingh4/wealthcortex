import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import { api, loginAs, makeAccount, makeSecurity, postTxn, resetDb } from '../../../test/helpers.js';
import { getReport } from '../../lib/reports.js';
import { rebuildDaily } from '../valuation/service.js';
import { AS_OF, buildScenario } from './scenario.js';
import { attention, loadContext } from './service.js';

const db = { query };
const pick = (rows, ...keys) => rows.map((r) => (keys.length === 1 ? r[keys[0]] : Object.fromEntries(keys.map((k) => [k, r[k]]))));
let client;
let s;

describe('empty database', () => {
  beforeAll(async () => {
    await resetDb();
    client = await api();
  });

  it('returns zeros, no attention items and the getting-started checklist', async () => {
    const res = await client.get('/api/dashboard/overview');
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ net_value: '0.0000', cost: '0.0000', cash: '0.0000', cash_pct: null, accounts: 0, owners: 0, family_groups: 0, processing_date: null, processing_behind: true });
    expect(res.body.attention).toEqual([]);
    expect(res.body.allocation.rows).toEqual([]);
    expect(res.body.aum_series).toEqual([]);
    expect(res.body.top_holdings).toEqual([]);
    expect(res.body.getting_started).toEqual({ has_firm: false, has_client: false, has_security: false, has_transaction: false, has_processing: false, complete: false });
  });
});

describe('dashboard on the three-account scenario', () => {
  beforeAll(async () => {
    await resetDb();
    s = await buildScenario();
    client = await api();
  });

  it('summary: value, cost, gain, cash and counts', async () => {
    const res = await client.get('/api/dashboard/summary');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      as_of: AS_OF, net_value: '2056000.0000', market_value: '361000.0000', cost: '355000.0000', unrealized_gain: '6000.0000',
      cash: '1695000.0000', cash_pct: '82.4416', accounts: 3, owners: 3, family_groups: 2,
      processing_date: AS_OF, processing_behind: true, pending_approvals: 0,
    });
    expect(res.body.unrealized_gain_pct).toBe('1.6901'); // 6,000 / 355,000
  });

  it('summary: flows month to date and financial year to date stop at 1 April', async () => {
    const may = (await client.get('/api/dashboard/summary')).body;
    expect(may).toMatchObject({ net_flow_mtd: '50000.0000', net_flow_fytd: '750000.0000', fy_start: '2025-04-01' });
    // The day before the new financial year: March deposits count, April ones do not.
    const march = (await client.get('/api/dashboard/summary', { as_of: '2025-03-31' })).body;
    expect(march).toMatchObject({ net_flow_mtd: '1300000.0000', net_flow_fytd: '1300000.0000', fy_start: '2024-04-01' });
    // 1 April itself belongs to the new year: only account C's deposit of that day.
    const april = (await client.get('/api/dashboard/summary', { as_of: '2025-04-01' })).body;
    expect(april).toMatchObject({ net_flow_mtd: '500000.0000', net_flow_fytd: '500000.0000', fy_start: '2025-04-01' });
  });

  it('summary: change against the previous month end needs the daily values', async () => {
    const before = (await client.get('/api/dashboard/summary')).body;
    expect(before).toMatchObject({ previous_month_end: '2025-04-30', previous_month_value: null, change_since_month_end: null });
    expect((await client.get('/api/dashboard/aum-series', { months: 2 })).body.rows).toEqual([]);

    await withTx((tx) => rebuildDaily(tx, [s.a.id, s.b.id, s.c.id], '2025-03-01', AS_OF));
    const after = (await client.get('/api/dashboard/summary')).body;
    expect(after).toMatchObject({ previous_month_value: '2008000.0000', change_since_month_end: '48000.0000', change_since_month_end_pct: '2.3904' });

    const series = (await client.get('/api/dashboard/aum-series', { months: 2 })).body.rows;
    // 31 March: no price yet, so positions are at cost: A 1,000,000 + B 300,000.
    expect(series).toEqual([
      { date: '2025-03-31', net_value: '1300000.0000' }, { date: '2025-04-30', net_value: '2008000.0000' }, { date: AS_OF, net_value: '2056000.0000' },
    ]);
  });

  it('allocation weights add up to 100', async () => {
    const { rows, total } = (await client.get('/api/dashboard/allocation')).body;
    expect(rows).toEqual([
      { code: 'EQ', label: 'Equity', value: '260000.0000', weight_pct: '12.6459' },
      { code: 'FI', label: 'Fixed income', value: '101000.0000', weight_pct: '4.9125' },
      { code: 'CASH', label: 'Cash and equivalents', value: '1695000.0000', weight_pct: '82.4416' },
    ]);
    expect(total).toBe('2056000.0000');
    expect(rows.reduce((t, r) => t + Math.round(Number(r.weight_pct) * 10000), 0)).toBe(1000000);
  });

  it('allocation still adds up to 100 when the weights do not round evenly', async () => {
    // Account C alone: 60,000 equity and 445,000 cash = 11.8812 + 88.1188.
    const one = (await client.get('/api/dashboard/allocation', { scope_kind: 'account', scope_id: s.c.id })).body.rows;
    expect(pick(one, 'code', 'weight_pct')).toEqual([{ code: 'EQ', weight_pct: '11.8812' }, { code: 'CASH', weight_pct: '88.1188' }]);
    // Account A: 120,000 + 101,000 + 950,000 of 1,171,000 = 10.2477 + 8.6251 + 81.1272.
    const three = (await client.get('/api/dashboard/allocation', { scope_kind: 'account', scope_id: s.a.id })).body.rows;
    expect(pick(three, 'weight_pct')).toEqual(['10.2477', '8.6251', '81.1272']);
  });

  it('top holdings merge the same security across accounts', async () => {
    const all = (await client.get('/api/dashboard/top-holdings')).body.rows;
    expect(pick(all, 'security_code', 'market_value', 'accounts', 'weight_pct')).toEqual([
      { security_code: 'ALPHA', market_value: '180000.0000', accounts: 2, weight_pct: '8.7549' },
      { security_code: 'GAMMA25', market_value: '101000.0000', accounts: 1, weight_pct: '4.9125' },
      { security_code: 'BETA', market_value: '80000.0000', accounts: 1, weight_pct: '3.8911' },
    ]);
    expect(all[0]).toMatchObject({ quantity: '1500.000000', cost: '155000.0000', unrealized_gain: '25000.0000', gain_pct: '16.1290' });
    expect(pick((await client.get('/api/dashboard/top-holdings', { limit: 1 })).body.rows, 'security_code')).toEqual(['ALPHA']);
  });

  it('top clients are ordered by value at each level', async () => {
    const groups = (await client.get('/api/dashboard/top-clients')).body;
    expect(groups.by).toBe('family_group');
    expect(pick(groups.rows, 'label', 'net_value', 'accounts', 'weight_pct')).toEqual([
      { label: 'North Family', net_value: '1551000.0000', accounts: 2, weight_pct: '75.4377' },
      { label: 'South Family', net_value: '505000.0000', accounts: 1, weight_pct: '24.5623' },
    ]);
    const owners = (await client.get('/api/dashboard/top-clients', { by: 'owner' })).body.rows;
    expect(pick(owners, 'label', 'net_value')).toEqual([
      { label: 'Asha North', net_value: '1171000.0000' }, { label: 'Chitra South', net_value: '505000.0000' }, { label: 'Bhavin North', net_value: '380000.0000' },
    ]);
    const accounts = (await client.get('/api/dashboard/top-clients', { by: 'account', limit: 2 })).body.rows;
    expect(pick(accounts, 'label')).toEqual(['ACA - Account A', 'ACC - Account C']);
    expect((await client.get('/api/dashboard/top-clients', { by: 'branch' })).status).toBe(400);
  });

  it('best and worst positions by unrealized gain %', async () => {
    const res = (await client.get('/api/dashboard/best-worst')).body;
    expect(pick(res.best, 'security_code', 'gain_pct')).toEqual([{ security_code: 'ALPHA', gain_pct: '16.1290' }, { security_code: 'GAMMA25', gain_pct: '1.0000' }]);
    expect(pick(res.worst, 'security_code', 'gain_pct')).toEqual([{ security_code: 'BETA', gain_pct: '-20.0000' }]);
    const big = (await client.get('/api/dashboard/best-worst', { min_value: '150000' })).body;
    expect(pick(big.best, 'security_code')).toEqual(['ALPHA']);
    expect(big.worst).toEqual([]);
    expect((await client.get('/api/dashboard/best-worst', { min_value: 'lots' })).status).toBe(400);
  });

  it('recent activity lists the latest transactions with account and security', async () => {
    const rows = (await client.get('/api/dashboard/recent-activity', { limit: 3 })).body.rows;
    expect(pick(rows, 'trade_date', 'type_code', 'account_code', 'security_code', 'net_amount')).toEqual([
      { trade_date: '2025-05-05', type_code: 'DEPOSIT', account_code: 'ACB', security_code: null, net_amount: '100000.0000' },
      { trade_date: '2025-05-02', type_code: 'WITHDRAWAL', account_code: 'ACA', security_code: null, net_amount: '-50000.0000' },
      { trade_date: '2025-04-10', type_code: 'BUY', account_code: 'ACA', security_code: 'GAMMA25', net_amount: '-100000.0000' },
    ]);
    expect(rows[2]).toMatchObject({ security_name: 'Gamma Power 8% 2025', quantity: '100.000000' });
  });

  it('capital flows by month, with empty months filled in', async () => {
    const res = (await client.get('/api/dashboard/flows', { months: 4 })).body;
    expect(res.rows).toEqual([
      { month: '2025-02', inflow: '0.0000', outflow: '0.0000', net: '0.0000' },
      { month: '2025-03', inflow: '1300000.0000', outflow: '0.0000', net: '1300000.0000' },
      { month: '2025-04', inflow: '700000.0000', outflow: '0.0000', net: '700000.0000' },
      { month: '2025-05', inflow: '100000.0000', outflow: '-50000.0000', net: '50000.0000' },
    ]);
    expect(res.totals).toEqual({ inflow: '2100000.0000', outflow: '-50000.0000', net: '2050000.0000' });
  });

  it('a reversed flow does not show as money in and out', async () => {
    const { reverseTransaction } = await import('../transactions/service.js');
    const { txn } = await postTxn({ account_id: s.c.id, type: 'DEPOSIT', trade_date: '2025-05-06', gross_amount: '75000' });
    await withTx((tx) => reverseTransaction(tx, txn.id, null, 'Entered twice'));
    const may = (await client.get('/api/dashboard/flows', { months: 1 })).body.rows[0];
    expect(may).toEqual({ month: '2025-05', inflow: '100000.0000', outflow: '-50000.0000', net: '50000.0000' });
  });

  it('new accounts in the last 90 days', async () => {
    const res = (await client.get('/api/dashboard/new-accounts')).body;
    expect(pick(res.rows, 'code', 'inception_date', 'net_value')).toEqual([{ code: 'ACB', inception_date: '2025-03-01', net_value: '380000.0000' }]);
    expect((await client.get('/api/dashboard/new-accounts', { days: 30 })).body.rows).toEqual([]);
  });

  it('overview returns everything in one call', async () => {
    const res = await client.get('/api/dashboard/overview');
    expect(res.status).toBe(200);
    expect(res.body.scope_label).toBe('All clients');
    expect(res.body.summary.net_value).toBe('2056000.0000');
    expect(res.body.allocation.rows).toHaveLength(3);
    expect(res.body.top_holdings).toHaveLength(3);
    expect(res.body.top_clients.rows).toHaveLength(2);
    expect(res.body.best_worst.worst).toHaveLength(1);
    expect(res.body.recent_activity).toHaveLength(10);
    expect(res.body.flows.rows).toHaveLength(12);
    expect(res.body.aum_series.at(-1)).toEqual({ date: AS_OF, net_value: '2056000.0000' });
    expect(res.body.new_accounts).toHaveLength(1);
    expect(res.body.getting_started.complete).toBe(true);
    expect(res.body.my_tasks).toEqual({ rows: [], total: 0 });
  });

  it('respects the coverage in the request', async () => {
    const res = (await client.get('/api/dashboard/summary', { scope_kind: 'family_group', scope_id: s.north.id })).body;
    expect(res).toMatchObject({ net_value: '1551000.0000', cash: '1250000.0000', accounts: 2, owners: 2, family_groups: 1, net_flow_fytd: '250000.0000' });
    expect((await client.get('/api/dashboard/summary', { scope_kind: 'owner' })).status).toBe(400);
    expect((await client.get('/api/dashboard/summary', { as_of: 'yesterday' })).status).toBe(400);
  });

  it('a user limited to one family sees only that family', async () => {
    const rm = await loginAs('relationship_manager');
    await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'family_group', scope_id: s.south.id });
    const res = (await rm.get('/api/dashboard/overview')).body;
    expect(res.summary).toMatchObject({ net_value: '505000.0000', cost: '55000.0000', cash: '445000.0000', accounts: 1, owners: 1, family_groups: 1, net_flow_fytd: '500000.0000' });
    expect(pick(res.top_clients.rows, 'label')).toEqual(['South Family']);
    expect(pick(res.top_holdings, 'security_code', 'market_value')).toEqual([{ security_code: 'ALPHA', market_value: '60000.0000' }]);
    expect(res.recent_activity.every((r) => r.account_code === 'ACC')).toBe(true);
    // Asking for another family by id answers as if that family did not exist.
    const other = await rm.get('/api/dashboard/summary', { scope_kind: 'family_group', scope_id: s.north.id });
    expect(other.status).toBe(404);
  });

  it('management reports: top holdings and capital flows by month', async () => {
    const ids = [s.a.id, s.b.id, s.c.id];
    const top = await getReport('top-holdings-with-gains').run(db, { accountIds: ids, params: { as_of: AS_OF, limit: 2 }, user: null });
    expect(getReport('top-holdings-with-gains').category).toBe('Management');
    expect(pick(top.rows, 'security_code', 'market_value')).toEqual([
      { security_code: 'ALPHA', market_value: '180000.0000' }, { security_code: 'GAMMA25', market_value: '101000.0000' },
    ]);
    expect(top.totals.weight_pct).toBe('13.6674');
    const flows = await getReport('capital-flows-by-month').run(db, { accountIds: ids, params: { from: '2025-03-12', to: AS_OF }, user: null });
    // From 12 March: account A's deposit of the 10th is outside the period.
    expect(flows.rows).toEqual([
      { month: '2025-03', inflow: '300000.0000', outflow: '0.0000', net: '300000.0000' },
      { month: '2025-04', inflow: '700000.0000', outflow: '0.0000', net: '700000.0000' },
      { month: '2025-05', inflow: '100000.0000', outflow: '-50000.0000', net: '50000.0000' },
    ]);
    expect(flows.totals).toMatchObject({ month: 'Total', net: '1050000.0000' });
  });

  describe('needs attention', () => {
    const kinds = async (params) => Object.fromEntries((await client.get('/api/dashboard/attention', params)).body.rows.map((r) => [r.kind, r]));

    it('starts with only the bond that matures within 30 days', async () => {
      // The scenario's processing date is long past, so "processing behind" is always there too; it has its own test.
      const rows = (await client.get('/api/dashboard/attention')).body.rows.filter((r) => r.kind !== 'processing_behind');
      expect(rows).toEqual([{ kind: 'maturing_debt', label: 'Debt holding maturing in the next 30 days', count: 1, link: `/securities/${s.bond.id}` }]);
      // Sixty days earlier the maturity is too far away to mention.
      expect((await client.get('/api/dashboard/attention', { as_of: '2025-04-20' })).body.rows.some((r) => r.kind === 'maturing_debt')).toBe(false);
    });

    it('stale prices appear when the last price is more than five days old and go when prices arrive', async () => {
      // 25 May: the latest prices are from the 14th.
      expect((await kinds({ as_of: '2025-05-25' })).stale_prices).toMatchObject({ count: 3, link: '/securities/prices', label: 'Held securities with missing or stale prices' });
      for (const sec of [s.alpha, s.beta]) await insert(db, 'price', { security_id: sec.id, date: '2025-05-23', close: '100', source: 'manual' });
      expect((await kinds({ as_of: '2025-05-25' })).stale_prices).toMatchObject({ count: 1, label: 'Held security with a missing or stale price' });
      await insert(db, 'price', { security_id: s.bond.id, date: '2025-05-23', close: '1010', source: 'manual' });
      expect((await kinds({ as_of: '2025-05-25' })).stale_prices).toBeUndefined();
    });

    it('a deposit with no price is not a stale price, as in the daily processing check', async () => {
      const deposit = await makeSecurity({ subtype: 'FD_BANK', name: 'Sample Bank deposit', coupon_rate: '7', coupon_frequency: 0, day_count: 'ACT/365', maturity_date: '2027-03-31' });
      const unlisted = await makeSecurity({ name: 'Quartz Unlisted' });
      const placed = await postTxn({ account_id: s.c.id, type: 'DEPOSIT_PLACE', security_id: deposit.id, trade_date: '2025-05-10', quantity: '1000', price: '1' });
      expect((await kinds()).stale_prices).toBeUndefined();
      // An unpriced equity, on the other hand, is counted.
      const bought = await postTxn({ account_id: s.c.id, type: 'BUY', security_id: unlisted.id, trade_date: '2025-05-10', quantity: '1', price: '10' });
      expect((await kinds()).stale_prices).toMatchObject({ count: 1 });
      const { reverseTransaction } = await import('../transactions/service.js');
      for (const t of [bought, placed]) await withTx((tx) => reverseTransaction(tx, t.txn.id, null, 'test clean-up'));
      expect((await kinds()).stale_prices).toBeUndefined();
    });

    it('negative cash appears with the overdraft and goes when it is covered', async () => {
      expect((await kinds()).negative_cash).toBeUndefined();
      await postTxn({ account_id: s.c.id, type: 'WITHDRAWAL', trade_date: '2025-05-20', gross_amount: '500000' });
      expect((await kinds({ as_of: '2025-05-25' })).negative_cash).toEqual({ kind: 'negative_cash', label: 'Account with negative cash', count: 1, link: `/clients/accounts/${s.c.id}` });
      expect((await kinds()).negative_cash).toBeUndefined(); // not yet on the 15th
      await postTxn({ account_id: s.c.id, type: 'DEPOSIT', trade_date: '2025-05-21', gross_amount: '500000' });
      expect((await kinds({ as_of: '2025-05-25' })).negative_cash).toBeUndefined();
    });

    it('accounts pending activation and records awaiting approval', async () => {
      const pending = await makeAccount({ owner_id: s.chitra.id, name: 'Account D', status: 'pending', approval_status: 'pending', inception_date: null });
      const sec = await makeSecurity({ name: 'Delta Foods', approval_status: 'pending' });
      let k = await kinds();
      expect(k.pending_activation).toEqual({ kind: 'pending_activation', label: 'Account waiting to be activated', count: 1, link: `/clients/accounts/${pending.id}` });
      expect(k['approval:accounts']).toEqual({ kind: 'approval:accounts', label: 'Accounts awaiting approval', count: 1, link: '/approvals' });
      expect(k['approval:securities']).toMatchObject({ count: 1, link: '/approvals' });
      expect((await client.get('/api/dashboard/summary')).body.pending_approvals).toBe(2);

      // An action waiting for a second approver counts too, and the total is the one the sidebar shows.
      const { rows: [request] } = await query(`insert into action_request (kind, target_table, target_id, target_label, reason, requested_by)
        values ('fee_run_cancel', 'fee_run', 987654, 'Sample fee run', 'Agreed with the client', 987654) returning id`);
      k = await kinds();
      expect(k['approval:action-requests']).toEqual({ kind: 'approval:action-requests', label: 'Action waiting for a second approver', count: 1, link: '/approvals' });
      expect((await client.get('/api/dashboard/summary')).body.pending_approvals).toBe(3);
      const sidebar = (await client.get('/api/approvals/summary')).body;
      expect(sidebar.reduce((n, r) => n + r.pending, 0)).toBe(3);
      await query('delete from action_request where id = $1', [request.id]);
      expect((await client.get('/api/dashboard/summary')).body.pending_approvals).toBe(2);
      expect((await client.get('/api/dashboard/summary')).body.accounts).toBe(3); // a pending account is not counted as active

      await query("update account set status = 'active', approval_status = 'approved', inception_date = '2025-05-10' where id = $1", [pending.id]);
      await query("update security set approval_status = 'approved' where id = $1", [sec.id]);
      k = await kinds();
      expect(k.pending_activation).toBeUndefined();
      expect(k['approval:accounts']).toBeUndefined();
      expect(k['approval:securities']).toBeUndefined();
    });

    it('overdue drawdown payments', async () => {
      const drawdown = await insert(db, 'drawdown', { scope_kind: 'account', scope_id: s.a.id, date: '2025-05-01', pct: '10' });
      const payment = await insert(db, 'drawdown_payment', { drawdown_id: drawdown.id, account_id: s.a.id, amount_due: '1000', amount_paid: '400' });
      expect((await kinds()).drawdown_overdue).toEqual({ kind: 'drawdown_overdue', label: 'Drawdown payment overdue', count: 1, link: '/clients/drawdowns' });
      expect((await kinds({ as_of: '2025-05-01' })).drawdown_overdue).toBeUndefined(); // due that day, not yet late
      await query('update drawdown_payment set amount_paid = amount_due where id = $1', [payment.id]);
      expect((await kinds()).drawdown_overdue).toBeUndefined();
    });

    it('open alerts and overdue tasks of the signed-in user', async () => {
      const rule = await insert(db, 'alert_rule', { name: 'Low cash', kind: 'portfolio', condition: JSON.stringify({ type: 'cash_negative' }) });
      const event = await insert(db, 'alert_event', { alert_rule_id: rule.id, account_id: s.a.id, triggered_on: AS_OF, message: 'Test alert' });
      const task = await insert(db, 'task', { title: 'Call the client', due_date: '2020-01-01', assigned_to: client.user.id });
      let k = await kinds();
      expect(k.open_alerts).toEqual({ kind: 'open_alerts', label: 'Open alert', count: 1, link: '/alerts' });
      expect(k.overdue_tasks).toEqual({ kind: 'overdue_tasks', label: 'Task of yours past its due date', count: 1, link: '/tasks' });
      expect((await client.get('/api/dashboard/overview')).body.my_tasks).toMatchObject({ total: 1, rows: [{ title: 'Call the client' }] });
      await query("update alert_event set status = 'acknowledged' where id = $1", [event.id]);
      await query("update task set status = 'done' where id = $1", [task.id]);
      k = await kinds();
      expect(k.open_alerts).toBeUndefined();
      expect(k.overdue_tasks).toBeUndefined();
    });

    const tableThere = async (table) => Boolean((await query('select to_regclass($1) as t', [`public.${table}`])).rows[0].t);

    it('daily processing behind the calendar', async () => {
      const before = (await query('select processing_date from firm order by id limit 1')).rows[0].processing_date;
      expect((await kinds()).processing_behind).toEqual({ kind: 'processing_behind', label: `Daily processing is behind: last processed ${before}`, count: 1, link: '/processing' });
      await query('update firm set processing_date = current_date');
      try {
        expect((await kinds({ as_of: AS_OF })).processing_behind).toBeUndefined();
      } finally {
        await query('update firm set processing_date = $1', [before]);
      }
    });

    it('reads other modules defensively: absent tables add nothing, present ones are counted', async () => {
      // "Module not installed" is simulated explicitly, whatever this database happens to hold.
      const absent = await loadContext(db, client.user, { as_of: AS_OF });
      absent.tableExists = async () => false;
      const foreign = ['constraint_breaches', 'import_batches', 'corporate_actions_due', 'corporate_actions_draft', 'fee_runs', 'orders_with_errors', 'orders_to_block', 'recon_breaks', 'open_alerts', 'overdue_tasks'];
      expect((await attention(absent)).rows.map((r) => r.kind).filter((k) => foreign.includes(k))).toEqual([]);

      // Present: the fees module's own table when it is installed, otherwise a stand-in with the columns the count reads.
      const real = await tableThere('fee_run');
      if (!real) await query("create table fee_run (id bigint generated always as identity primary key, period_from date, period_to date, components text[], status text not null default 'draft')");
      try {
        expect((await kinds()).fee_runs).toBeUndefined();
        await query("insert into fee_run (period_from, period_to, components) values ('2025-04-01', '2025-04-30', '{management}'), ('2025-05-01', '2025-05-31', '{management}')");
        expect((await kinds()).fee_runs).toEqual({ kind: 'fee_runs', label: 'Fee runs awaiting approval', count: 2, link: '/fees/runs' });
        await query("update fee_run set status = 'approved' where period_from = '2025-04-01'");
        expect((await kinds()).fee_runs).toMatchObject({ count: 1, label: 'Fee run awaiting approval' });
        await query("update fee_run set status = 'cancelled'");
        expect((await kinds()).fee_runs).toBeUndefined();
      } finally {
        if (real) await query('delete from fee_run');
        else await query('drop table fee_run');
      }
    });

    it('counts what the other modules leave waiting, with links to their screens', async () => {
      // Needs the real tables of the constraints, imports, corporate actions, orders and reconciliation modules.
      for (const table of ['constraint_breach', 'import_batch', 'corporate_action', 'trade_order', 'recon_break']) if (!(await tableThere(table))) return;
      const rule = await insert(db, 'constraint_rule', { kind: 'min_cash_pct', limit_value: '5', limit_unit: 'pct' });
      await insert(db, 'constraint_breach', { rule_id: rule.id, account_id: s.a.id, date: AS_OF });
      await insert(db, 'constraint_breach', { rule_id: rule.id, account_id: s.b.id, date: AS_OF, status: 'resolved' });
      for (const status of ['uploaded', 'validated', 'pending_approval', 'approved', 'posted']) {
        await insert(db, 'import_batch', { template_code: 'prices', file_hash: `hash-${status}`, status });
      }
      // Statements loaded for reconciliation stay 'validated' for ever and must not be counted.
      for (const code of ['custodian_holdings', 'bank_balances', 'custodian_transactions']) {
        await insert(db, 'import_batch', { template_code: code, file_hash: `hash-${code}`, status: 'validated' });
      }
      const ca = { security_id: s.alpha.id, kind: 'dividend', rate: '2' };
      await insert(db, 'corporate_action', { ...ca, ex_date: '2025-05-01', payment_date: '2025-05-10', status: 'approved', approval_status: 'approved' });
      await insert(db, 'corporate_action', { ...ca, ex_date: '2025-05-01', payment_date: '2025-06-10', status: 'approved', approval_status: 'approved' }); // not due yet
      await insert(db, 'corporate_action', { ...ca, ex_date: '2025-04-01', payment_date: '2025-04-10', status: 'applied', approval_status: 'approved' });
      await insert(db, 'corporate_action', { ...ca, ex_date: '2025-05-12', status: 'draft', approval_status: 'pending' });
      const order = { account_id: s.a.id, security_id: s.alpha.id, side: 'buy', quantity: '10', order_date: AS_OF };
      await insert(db, 'trade_order', { ...order, check_result: JSON.stringify({ errors: [{ code: 'insufficient_cash', message: 'Not enough cash' }] }) });
      await insert(db, 'trade_order', { ...order, check_result: JSON.stringify({ errors: [] }) }); // a clean draft needs nobody yet
      await insert(db, 'trade_order', { ...order, status: 'verified' });
      await insert(db, 'trade_order', { ...order, status: 'verified' });
      await insert(db, 'trade_order', { ...order, status: 'filled' });
      const run = await insert(db, 'recon_run', { kind: 'cash', status: 'done' });
      await insert(db, 'recon_break', { recon_run_id: run.id, account_id: s.a.id, key: 'A', break_type: 'amount' });
      await insert(db, 'recon_break', { recon_run_id: run.id, account_id: s.a.id, key: 'B', break_type: 'amount', status: 'resolved' });

      const k = await kinds();
      expect(k.constraint_breaches).toEqual({ kind: 'constraint_breaches', label: 'Open constraint breach', count: 1, link: '/constraints/breaches' });
      expect(k.import_batches).toEqual({ kind: 'import_batches', label: 'Import batches waiting to be approved or posted', count: 3, link: '/imports/batches' });
      expect(k.corporate_actions_due).toEqual({ kind: 'corporate_actions_due', label: 'Corporate action due and not applied', count: 1, link: '/corporate-actions' });
      expect(k.corporate_actions_draft).toEqual({ kind: 'corporate_actions_draft', label: 'Corporate action awaiting approval', count: 1, link: '/corporate-actions' });
      expect(k['approval:corporate-actions']).toBeUndefined(); // not listed a second time as a generic approval
      expect(k.orders_with_errors).toEqual({ kind: 'orders_with_errors', label: 'Draft order with errors', count: 1, link: '/orders' });
      expect(k.orders_to_block).toEqual({ kind: 'orders_to_block', label: 'Verified orders not yet in a block', count: 2, link: '/orders' });
      expect(k.recon_breaks).toEqual({ kind: 'recon_breaks', label: 'Open reconciliation break', count: 1, link: '/reconciliation' });
      // A user limited to another family sees none of the account-bound items.
      const rm = await loginAs('relationship_manager');
      await insert(db, 'user_scope', { user_id: rm.user.id, scope_kind: 'account', scope_id: s.c.id });
      const theirs = Object.fromEntries((await rm.get('/api/dashboard/attention')).body.rows.map((r) => [r.kind, r]));
      expect(theirs.constraint_breaches).toBeUndefined();
      expect(theirs.orders_to_block).toBeUndefined();
      expect(theirs.recon_breaks).toBeUndefined();
    });
  });
});
