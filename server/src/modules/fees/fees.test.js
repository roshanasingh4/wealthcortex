import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import {
  api, ledgerOf, loginAs, makeAccount, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb,
} from '../../../test/helpers.js';
import { askAndApprove } from '../../lib/secondApproval.testkit.js';
import { accountValue, cashBalance } from '../valuation/service.js';
import { accrueFees, calculateFees, feesDue } from './service.js';

const db = { query };
let admin; let checker; let s1; let s2; let a; let b; let c; let equity; let full; let basic; let distributor;
const runs = {};
const invoiceOf = (run, account) => run.invoices.find((i) => i.account_id === account.id);
const lineAmounts = (inv) => inv.lines.map((l) => [l.component, l.amount]);
const cashOf = async (account, date) => (await cashBalance(db, [account.id], date))[0].balance;

// Strategy one, template "Full": 1% a year on average daily value, in arrears, 365 days, GST 18%,
// plus 20% of the gain above the high-water mark, charged at quarter ends.
//  Account A (from 1 Apr 2024): deposit 10,00,000 and buy 5,000 shares at 100 on 1 Apr; deposit 5,00,000 on 16 May.
//  Account B (from 17 May 2024): deposit 20,00,000 on 17 May, no holdings.
// Strategy two, template "Basic" (1% management only):
//  Account C (from 1 Apr 2024, distributor share 30%): deposit 10,00,000, buy 9,990 shares at 100 (cash left 1,000).
// Share price: 100 from 1 Apr, 120 from 1 Jun, 100 from 1 Aug, 130 from 1 Nov.
beforeAll(async () => {
  await resetDb();
  await makeFirm({ name: 'Sample Capital Advisors', address: '12 Example Road, Mumbai', tax_id: '27AAAAA0000A1Z5', processing_date: '2025-01-15' });
  admin = await api();
  checker = await loginAs('checker');
  s1 = await makeStrategy({ name: 'Core equity' });
  s2 = await makeStrategy({ name: 'Focused' });
  distributor = (await query("insert into distributor (code, name, default_share_pct) values ('DS1', 'Sample Distribution', 30) returning *")).rows[0];
  a = await makeAccount({ name: 'Account A', strategy_id: s1.id, owner_id: (await makeOwner({ name: 'Asha Example' })).id });
  b = await makeAccount({ name: 'Account B', strategy_id: s1.id, inception_date: '2024-05-17' });
  c = await makeAccount({ name: 'Account C', strategy_id: s2.id, distributor_id: distributor.id });
  equity = await makeSecurity({ name: 'Alpha Industries' });
  for (const [date, close] of [['2024-04-01', '100'], ['2024-06-01', '120'], ['2024-08-01', '100'], ['2024-11-01', '130']]) await makePrice(equity.id, date, close);
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  await postTxn({ account_id: a.id, type: 'BUY', trade_date: '2024-04-01', security_id: equity.id, quantity: '5000', price: '100' });
  await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: '2024-05-16', gross_amount: '500000' });
  await postTxn({ account_id: b.id, type: 'DEPOSIT', trade_date: '2024-05-17', gross_amount: '2000000' });
  await postTxn({ account_id: c.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  await postTxn({ account_id: c.id, type: 'BUY', trade_date: '2024-04-01', security_id: equity.id, quantity: '9990', price: '100' });

  const management = { component: 'management', from_value: '0', to_value: null, rate_pct: '1' };
  full = (await admin.post('/api/fees/templates', {
    name: 'Full', valuation_basis: 'average_daily', frequency: 'quarterly', slabs: [management, { component: 'performance', from_value: '0', to_value: null, rate_pct: '20' }],
    performance_terms: { hurdle_type: 'none', high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'quarterly' },
  })).body;
  basic = (await admin.post('/api/fees/templates', { name: 'Basic', slabs: [management] })).body;
});

describe('templates and assignments', () => {
  it('saves slabs and performance terms in one payload and waits for a checker', async () => {
    expect(full).toMatchObject({ name: 'Full', approval_status: 'pending', tax_rate_pct: '18.000000', day_basis: '365' });
    expect(full.slabs.map((s) => [s.component, s.rate_pct])).toEqual([['management', '1.000000'], ['performance', '20.000000']]);
    expect(full.performance_terms).toMatchObject({ hurdle_type: 'none', high_water_mark: true, charge_frequency: 'quarterly', partial_withdrawal: 'crystallize_proportionally' });
  });

  it('rejects overlapping slabs with the field at fault', async () => {
    const res = await admin.post('/api/fees/templates', { name: 'Bad', slabs: [{ component: 'management', from_value: 0, to_value: 100, rate_pct: 1 }, { component: 'management', from_value: 50, to_value: null, rate_pct: 2 }] });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: 'slabs.1.from_value', message: 'Overlaps the slab that ends at 100.00' }]);
  });

  it('an unapproved template bills nothing; the maker cannot approve it', async () => {
    await admin.post('/api/fees/assignments', { account_ids: [a.id], fee_template_id: full.id, valid_from: '2024-04-01' });
    const calc = await calculateFees(db, { accountIds: [a.id], from: '2024-04-01', to: '2024-06-30' });
    expect(calc.accounts[0].skipped).toMatch(/waiting for approval/);
    expect((await admin.post(`/api/fees/templates/${full.id}/approve`)).status).toBe(403);
    expect((await checker.post(`/api/fees/templates/${full.id}/approve`)).body.approval_status).toBe('approved');
    expect((await checker.post(`/api/fees/templates/${basic.id}/approve`)).status).toBe(200);
  });

  it('assigns by strategy and keeps account.fee_template_id on the latest assignment', async () => {
    const res = await admin.post('/api/fees/assignments', { strategy_id: s1.id, fee_template_id: full.id, valid_from: '2024-04-01' });
    expect(res.status).toBe(201);
    expect(res.body.assigned).toBe(2);
    await admin.post('/api/fees/assignments', { account_ids: [c.id], fee_template_id: basic.id, valid_from: '2024-04-01' });
    const later = await admin.post('/api/fees/assignments', { account_ids: [c.id], fee_template_id: full.id, valid_from: '2030-01-01' });
    const ids = async () => Object.fromEntries((await query('select id, fee_template_id from account order by id')).rows.map((r) => [r.id, r.fee_template_id]));
    expect(await ids()).toMatchObject({ [a.id]: full.id, [b.id]: full.id, [c.id]: full.id });
    expect((await admin.delete(`/api/fees/assignments/${later.body.rows[0].id}`)).status).toBe(204);
    expect((await ids())[c.id]).toBe(basic.id);
    const list = await admin.get('/api/fees/assignments', { strategy_id: s1.id });
    expect(list.body.rows.map((r) => [r.account_code, r.fee_template_name, r.current])).toEqual([[a.code, 'Full', true], [b.code, 'Full', true]]);
  });

  it('clones a template as a new pending version', async () => {
    const res = await admin.post(`/api/fees/templates/${full.id}/clone`, { valid_from: '2026-04-01' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Full', valid_from: '2026-04-01', approval_status: 'pending' });
    expect(res.body.slabs).toHaveLength(2);
    expect(res.body.performance_terms.charge_frequency).toBe('quarterly');
  });
});

describe('first quarter: calculate, run, approve, post', () => {
  it('previews without storing anything', async () => {
    const res = await admin.post('/api/fees/calculate', { scope_kind: 'strategy', scope_id: s1.id, from: '2024-04-01', to: '2024-06-30' });
    expect(res.status).toBe(200);
    expect(res.body.totals).toMatchObject({ accounts: 2, billed: 2 });
    expect((await query('select count(*)::int as n from invoice')).rows[0].n).toBe(0);
  });

  it('creates draft invoices with the worked numbers', async () => {
    const res = await admin.post('/api/fees/runs', { scope_kind: 'strategy', scope_id: s1.id, from: '2024-04-01', to: '2024-06-30' });
    expect(res.status).toBe(201);
    runs.q1 = res.body;
    expect(runs.q1).toMatchObject({ status: 'draft', account_count: 2, scope_label: 'Core equity' });
    // A: 45 days at 10,00,000 + 16 days at 15,00,000 + 30 days at 16,00,000 = 11,70,00,000 value-days
    //    management = 11,70,00,000 x 1% / 365 = 3,205.479... -> 3,205.48
    //    unit value 100 -> 106.6667 (16,00,000 / 15,00,000), 15,000 units. Management fee and its GST
    //    (3,205.48 + 576.99 = 3,782.47) come off first: 15,96,217.53. Gain above the mark of 100 x 15,000:
    //    96,217.53 x 20% = 19,243.506 -> 19,243.51
    //    subtotal 22,448.99, GST 18% = 4,040.8182 -> 4,040.82, total 26,489.81
    const invA = invoiceOf(runs.q1, a);
    expect(invA.number).toBe('INV/2024-25/0001');
    expect(lineAmounts(invA)).toEqual([['management', '3205.4800'], ['performance', '19243.5100']]);
    expect(invA.lines[0]).toMatchObject({ basis_amount: '1285714.2857', rate_pct: '1.000000', days: 91 });
    expect(invA.lines[1].detail).toMatchObject({ units: '15000.000000', high_water_mark: '100.0000000000', value_charged_on: '1596217.5300', excess_value: '96217.5300' });
    expect(invA).toMatchObject({ status: 'draft', subtotal: '22448.9900', tax: '4040.8200', total: '26489.8100', invoice_date: '2024-06-30' });
    // B joined on 17 May: 45 days at 20,00,000: 20,000 x 45 / 365 = 2,465.753... -> 2,465.75; GST 443.835 -> 443.84
    const invB = invoiceOf(runs.q1, b);
    expect(lineAmounts(invB)).toEqual([['management', '2465.7500']]);
    expect(invB.lines[0].days).toBe(45);
    expect(invB).toMatchObject({ number: 'INV/2024-25/0002', subtotal: '2465.7500', tax: '443.8400', total: '2909.5900' });
    expect(runs.q1).toMatchObject({ subtotal: '24914.7400', tax: '4484.6600', total: '29399.4000' });
  });

  it('the maker cannot approve the run and it cannot be posted before approval', async () => {
    const own = await admin.post(`/api/fees/runs/${runs.q1.id}/approve`);
    expect(own.status).toBe(403);
    expect((await admin.post(`/api/fees/runs/${runs.q1.id}/post`)).status).toBe(422);
    expect((await (await loginAs('viewer')).post(`/api/fees/runs/${runs.q1.id}/approve`)).status).toBe(403);
    const ok = await checker.post(`/api/fees/runs/${runs.q1.id}/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('approved');
    expect(ok.body.invoices.every((i) => i.status === 'approved')).toBe(true);
  });

  it('posts one transaction per component and the tax, reducing the bank', async () => {
    const res = await admin.post(`/api/fees/runs/${runs.q1.id}/post`);
    expect(res.status).toBe(200);
    runs.q1 = res.body;
    expect(runs.q1.status).toBe('posted');
    const invA = invoiceOf(runs.q1, a);
    expect(invA.status).toBe('posted');
    const txns = (await query(`select t.id, tt.code, t.trade_date, t.gross_amount, t.net_amount, t.source, t.source_ref, t.status
      from txn t join txn_type tt on tt.id = t.txn_type_id where t.id = any($1) order by t.id`, [invA.posted_txn_ids])).rows;
    expect(txns.map((t) => [t.code, t.trade_date, t.gross_amount, t.net_amount])).toEqual([
      ['MGMT_FEE', '2024-06-30', '3205.4800', '-3205.4800'], ['PERF_FEE', '2024-06-30', '19243.5100', '-19243.5100'], ['FEE_TAX', '2024-06-30', '4040.8200', '-4040.8200'],
    ]);
    expect(txns.every((t) => t.source === 'fee' && t.source_ref === String(invA.id) && t.status === 'posted')).toBe(true);
    expect(await ledgerOf(txns[0].id)).toEqual({ MGMT_FEE: '3205.4800', BANK: '-3205.4800' });
    expect(await ledgerOf(txns[1].id)).toEqual({ PERF_FEE: '19243.5100', BANK: '-19243.5100' });
    expect(await ledgerOf(txns[2].id)).toEqual({ OTHER_EXPENSE: '4040.8200', BANK: '-4040.8200' });
    // 15,00,000 deposited - 5,00,000 of shares - 26,489.81
    expect(await cashOf(a, '2024-06-30')).toBe('973510.1900');
    expect(await cashOf(b, '2024-06-30')).toBe('1997090.4100');
    // the mark moves to the unit value after the fee: 15,73,510.19 / 15,000 units
    const marks = (await query('select account_id, date, value_per_unit from high_water_mark order by id')).rows;
    expect(marks).toEqual([{ account_id: a.id, date: '2024-06-30', value_per_unit: '104.9006793333' }]);
  });

  it('rejects another run that overlaps a posted period for the same component', async () => {
    const res = await admin.post('/api/fees/runs', { scope_kind: 'account', scope_id: a.id, from: '2024-06-01', to: '2024-07-31', components: ['management'] });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/already been billed for an overlapping period/);
    expect(res.body.error.details[0]).toEqual({ path: `account.${a.id}.management`, message: 'Already billed in INV/2024-25/0001' });
  });
});

describe('accruals', () => {
  it('accrues daily, can be run again, and shows as a payable without changing the fee basis', async () => {
    // July: 9,73,510.19 cash + 6,00,000 of shares = 15,73,510.19; 1% / 365 = 43.10986... a day
    const first = await accrueFees(db, [a.id], '2024-07-01', '2024-07-10');
    expect(first).toMatchObject({ accounts: 1, days: 10, rows: 10, total: '431.0990' });
    await accrueFees(db, [a.id], '2024-07-01', '2024-07-10');
    const rows = (await query('select date, amount from fee_accrual where account_id = $1 order by date', [a.id])).rows;
    expect(rows).toHaveLength(10);
    expect(rows[0]).toEqual({ date: '2024-07-01', amount: '43.1099' });
    const [value] = await accountValue(db, [a.id], '2024-07-10');
    expect(value.payables).toBe('431.0990');
    const res = await admin.get('/api/fees/accruals', { scope_kind: 'account', scope_id: a.id, as_of: '2024-07-31' });
    expect(res.body.rows[0]).toMatchObject({ account_id: a.id, days: 10, accrued: '431.0990' });
  });
});

describe('high-water mark across a drawdown', () => {
  const runFor = async (from, to) => {
    const created = await admin.post('/api/fees/runs', { scope_kind: 'account', scope_id: a.id, from, to });
    expect(created.status).toBe(201);
    await checker.post(`/api/fees/runs/${created.body.id}/approve`);
    const posted = await admin.post(`/api/fees/runs/${created.body.id}/post`);
    expect(posted.status).toBe(200);
    return posted.body;
  };

  it('second quarter: the price falls back, so no performance fee and the mark stays', async () => {
    runs.q2 = await runFor('2024-07-01', '2024-09-30');
    // 31 days at 15,73,510.19 + 61 days at 14,73,510.19 = 13,86,62,937.48 value-days x 1% / 365 = 3,798.98
    const inv = invoiceOf(runs.q2, a);
    expect(lineAmounts(inv)).toEqual([['management', '3798.9800']]);
    expect(inv).toMatchObject({ tax: '683.8200', total: '4482.8000' });
    expect(inv.detail.notes.join(' ')).toMatch(/No performance fee: the unit value .* is not above the threshold 104.9007/);
    expect((await query('select count(*)::int as n from high_water_mark')).rows[0].n).toBe(1);
    expect(await cashOf(a, '2024-09-30')).toBe('969027.3900');
    // the accruals of the quarter are settled by the invoice and no longer payable
    expect((await accountValue(db, [a.id], '2024-09-30'))[0].payables).toBe('0.0000');
  });

  it('third quarter: the fee is only on the gain above the old mark', async () => {
    runs.q3 = await runFor('2024-10-01', '2024-12-31');
    // 31 days at 14,69,027.39 + 61 days at 16,19,027.39 = 14,43,00,519.88 x 1% / 365 = 3,953.44 (GST 711.62)
    // value after those: 16,19,027.39 - 4,665.06 = 16,14,362.33; mark 104.9006793333 x 15,000 = 15,73,510.19
    // 20% x 40,852.14 = 8,170.428 -> 8,170.43 (the gain since 1 Oct alone would be far more)
    const inv = invoiceOf(runs.q3, a);
    expect(lineAmounts(inv)).toEqual([['management', '3953.4400'], ['performance', '8170.4300']]);
    expect(inv.lines[1].detail).toMatchObject({ high_water_mark: '104.9006793333', hwm_base: '1573510.1900', excess_value: '40852.1400' });
    const marks = (await query('select date from high_water_mark order by id')).rows.map((r) => r.date);
    expect(marks).toEqual(['2024-06-30', '2024-12-31']);
  });

  it('cancelling a posted run reverses its transactions and restores the cash', async () => {
    const inv = invoiceOf(runs.q3, a);
    const before = await cashOf(a, '2024-12-31');
    expect(before).toBe(String((969027.39 - Number(inv.total)).toFixed(4)));
    // A posted run is cancelled in two steps: asked for with a reason, then approved by someone else.
    expect((await admin.post(`/api/fees/runs/${runs.q3.id}/cancel`, {})).status).toBe(400);
    const asked = await admin.post(`/api/fees/runs/${runs.q3.id}/cancel`, { reason: 'Billed in error' });
    expect(asked.status).toBe(202);
    expect(asked.body).toMatchObject({ pending_approval: true, action_request: { kind: 'fee_run_cancel', status: 'pending', reason: 'Billed in error', can_decide: false, can_withdraw: true } });
    expect(await cashOf(a, '2024-12-31')).toBe(before); // nothing has moved yet
    expect((await admin.get(`/api/fees/runs/${runs.q3.id}`)).body.status).toBe('posted');
    const approved = await checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
    expect(approved.status).toBe(200);
    const res = { body: approved.body.result };
    expect(res.body).toMatchObject({ status: 'cancelled', cancel_reason: 'Billed in error', cancelled_by: checker.user.id });
    expect(res.body.invoices.every((i) => i.status === 'cancelled')).toBe(true);
    expect(await cashOf(a, '2024-12-31')).toBe('969027.3900');
    const statuses = (await query('select status from txn where id = any($1)', [inv.posted_txn_ids])).rows.map((r) => r.status);
    expect(statuses).toEqual(['reversed', 'reversed', 'reversed']);
    expect((await query('select count(*)::int as n from high_water_mark')).rows[0].n).toBe(1);
    expect((await admin.post(`/api/fees/runs/${runs.q3.id}/cancel`)).status).toBe(422);
    // the period can be billed again
    const again = await admin.post('/api/fees/calculate', { scope_kind: 'account', scope_id: a.id, from: '2024-10-01', to: '2024-12-31' });
    expect(again.body.accounts[0].total).toBe(inv.total.slice(0, -2));
  });
});

describe('credit notes, PDF, invoices', () => {
  it('credits part of an invoice with proportional tax', async () => {
    const inv = invoiceOf(runs.q2, a);
    const approved = await askAndApprove(admin, checker, `/api/fees/invoices/${inv.id}/credit-notes`, { amount: '1000', reason: 'Goodwill', date: '2025-01-10' });
    expect(approved.status).toBe(200);
    const res = { body: approved.body.result };
    // 1,000 of fee + 18% GST = 1,180 back to the bank
    expect(res.body).toMatchObject({ number: 'CN/2024-25/0001', amount: '1000.0000', tax: '180.0000', total: '1180.0000', date: '2025-01-10' });
    expect(await cashOf(a, '2025-01-10')).toBe('970207.3900');
    expect(await ledgerOf(res.body.posted_txn_id)).toEqual({ BANK: '1180.0000', OTHER_INCOME: '-1180.0000' });
    const full = (await admin.get(`/api/fees/invoices/${inv.id}`)).body;
    expect(full).toMatchObject({ credited: '1000.0000', credited_total: '1180.0000' });
    expect(full.credit_notes).toHaveLength(1);
    const tooMuch = await admin.post(`/api/fees/invoices/${inv.id}/credit-notes`, { amount: '2798.99', reason: 'Too much' });
    expect(tooMuch.status).toBe(422);
    expect((await admin.post(`/api/fees/invoices/${inv.id}/credit-notes`, { amount: '-5' })).status).toBe(400);
    expect((await admin.post(`/api/fees/runs/${runs.q2.id}/cancel`, { reason: 'Billed twice' })).status).toBe(422); // has a credit note
  });

  it('prints the invoice as a PDF', async () => {
    const inv = invoiceOf(runs.q1, a);
    const res = await admin.get(`/api/fees/invoices/${inv.id}/pdf`).buffer(true).parse((r, cb) => {
      const chunks = [];
      r.on('data', (d) => chunks.push(d));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.body.subarray(0, 4).toString()).toBe('%PDF');
    expect(res.body.length).toBeGreaterThan(1500);
  });

  it('lists and filters invoices', async () => {
    const all = await admin.get('/api/fees/invoices', { status: 'posted' });
    expect(all.body.rows.map((r) => r.number).sort()).toEqual(['INV/2024-25/0001', 'INV/2024-25/0002', 'INV/2024-25/0003']);
    const byName = await admin.get('/api/fees/invoices', { q: 'Account B' });
    expect(byName.body.rows.map((r) => r.number)).toEqual(['INV/2024-25/0002']);
    const cancelled = await admin.get('/api/fees/invoices', { status: 'cancelled', from: '2024-12-01', to: '2024-12-31' });
    expect(cancelled.body.total).toBe(1);
  });
});

describe('insufficient cash, fees due, distributor shares, reports', () => {
  const makeRun = async (from, to) => {
    const created = await admin.post('/api/fees/runs', { scope_kind: 'strategy', scope_id: s2.id, from, to });
    expect(created.status).toBe(201);
    await checker.post(`/api/fees/runs/${created.body.id}/approve`);
    return created.body;
  };

  it('posts an account without enough cash and lists it in a warning', async () => {
    const run = await makeRun('2024-04-01', '2024-06-30');
    // C: 61 days at 10,00,000 + 30 days at 11,99,800 = 9,69,94,000 x 1% / 365 = 2,657.37; GST 478.33; total 3,135.70
    expect(invoiceOf(run, c)).toMatchObject({ subtotal: '2657.3700', tax: '478.3300', total: '3135.7000', distributor_share: '797.2100' });
    expect(run.warnings.map((w) => w.kind)).toEqual(['insufficient_cash']);
    const posted = await admin.post(`/api/fees/runs/${run.id}/post`);
    expect(posted.status).toBe(200);
    expect(posted.body.warnings).toEqual([expect.objectContaining({ kind: 'insufficient_cash', account_id: c.id, message: 'Cash 1,000.00 on 2024-06-30 is less than the invoice total 3,135.70' })]);
    expect(await cashOf(c, '2024-06-30')).toBe('-2135.7000');
  });

  it('refuses to post when the parameter blocks it', async () => {
    const run = await makeRun('2024-07-01', '2024-09-30');
    await query("update parameter set value = 'true' where key = 'fees_block_on_insufficient_cash'");
    try {
      const res = await admin.post(`/api/fees/runs/${run.id}/post`);
      expect(res.status).toBe(422);
      expect(res.body.error.message).toMatch(/not hold enough cash/);
      expect((await admin.get(`/api/fees/runs/${run.id}`)).body.status).toBe('approved');
    } finally {
      await query("update parameter set value = 'false' where key = 'fees_block_on_insufficient_cash'");
    }
    expect((await admin.post(`/api/fees/runs/${run.id}/cancel`)).body.status).toBe('cancelled');
  });

  it('shows the overdrawn part of a posted invoice as due', async () => {
    const due = await feesDue(db, '2024-07-31');
    expect(due.rows).toHaveLength(1);
    expect(due.rows[0]).toMatchObject({ account_id: c.id, total: '3135.7000', due: '2135.7000' });
    expect(due.totals.total).toBe('2135.7000');
    const res = await admin.get('/api/fees/due', { as_of: '2024-07-31', scope_kind: 'account', scope_id: a.id });
    expect(res.body.rows).toEqual([]);
  });

  it('reports distributor shares by distributor', async () => {
    const res = await admin.get('/api/fees/distributor-shares', { from: '2024-04-01', to: '2025-03-31' });
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([expect.objectContaining({ distributor_name: 'Sample Distribution', invoices: 1, accounts: 1, fees: '2657.3700', share: '797.2100' })]);
    expect((await admin.get('/api/fees/distributor-shares')).status).toBe(400);
  });

  it('registers the fee reports and they run', async () => {
    const ids = (await query('select id from account order by id')).rows.map((r) => r.id);
    const ctx = (params) => ({ accountIds: ids, params, user: admin.user, coverage: { scope_kind: 'firm' } });
    const register = await getReport('fee-register').run(db, ctx({ from: '2024-04-01', to: '2025-03-31' }));
    expect(register.rows).toHaveLength(6);
    expect(register.totals.total).toBe('37017.9000'); // 26,489.81 + 2,909.59 + 4,482.80 + 3,135.70
    expect((await getReport('fees-due').run(db, ctx({ as_of: '2024-07-31' }))).totals.due).toBe('2135.7000');
    const annual = await getReport('annual-billing-summary').run(db, ctx({ as_of: '2024-08-01' }));
    expect(annual.rows.find((r) => r.client === 'Asha Example')).toMatchObject({ invoices: 2, management: '7004.4600', performance: '19243.5100', credited: '1000.0000' });
    expect((await getReport('distributor-share').run(db, ctx({ from: '2024-04-01', to: '2025-03-31' }))).totals.share).toBe('797.2100');
    expect((await getReport('accrued-fees').run(db, ctx({ as_of: '2025-01-15' }))).rows).toEqual([]);
    const detail = await getReport('fee-calculation-detail').run(db, { ...ctx({ from: '2024-10-01', to: '2024-12-31' }), accountIds: [a.id] });
    expect(detail.sections[0].rows.map((r) => r.component)).toEqual(['Management fee', 'Performance fee', 'Tax']);
    for (const code of ['fee-register', 'accrued-fees', 'fees-due', 'annual-billing-summary', 'distributor-share', 'fee-calculation-detail']) expect(getReport(code).category).toBe('Fees');
  });

  it('gives the account page its summary', async () => {
    const res = await admin.get(`/api/fees/accounts/${a.id}/summary`);
    expect(res.status).toBe(200);
    expect(res.body.template).toMatchObject({ name: 'Full' });
    expect(res.body.invoices.map((i) => i.number)).toEqual(['INV/2024-25/0003', 'INV/2024-25/0001']);
    expect(res.body.high_water_mark.value_per_unit).toBe('104.9006793333');
  });
});

describe('worked example for the template editor', () => {
  it('charges 1% on 5 crore for 91 days', async () => {
    const res = await admin.post('/api/fees/example', { basis: '50000000', days: 91, slab_mode: 'stepped', tax_rate_pct: '18', slabs: [{ from_value: '0', to_value: '', rate_pct: '1' }] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ subtotal: '124657.53', tax: '22438.36', total: '147095.89' });
    expect((await admin.post('/api/fees/example', { basis: 'x', days: 0 })).status).toBe(400);
  });
});

describe('a performance fee charged once a year', () => {
  // Account D (from 1 Apr 2024): deposit 10,00,000, buy 5,000 Beta at 100 (cash 5,00,000). Beta is 100 until it goes
  // to 130 on 1 Feb 2025, so on 31 Mar 2025 the account is worth 11,50,000: unit value 100 -> 115 on 10,000 units.
  // Template "Annual": 20% of the gain above a fixed hurdle of 10% a year, charged at the financial year end.
  let d;
  beforeAll(async () => {
    d = await makeAccount({ name: 'Account D', strategy_id: (await makeStrategy({ name: 'Annual strategy' })).id });
    const beta = await makeSecurity({ name: 'Beta Textiles' });
    await makePrice(beta.id, '2024-04-01', '100');
    await makePrice(beta.id, '2025-02-01', '130');
    await postTxn({ account_id: d.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
    await postTxn({ account_id: d.id, type: 'BUY', trade_date: '2024-04-01', security_id: beta.id, quantity: '5000', price: '100' });
    const annual = (await admin.post('/api/fees/templates', {
      name: 'Annual', frequency: 'quarterly',
      slabs: [{ component: 'management', from_value: '0', to_value: null, rate_pct: '1' }, { component: 'performance', from_value: '0', to_value: null, rate_pct: '20' }],
      performance_terms: { hurdle_type: 'fixed', hurdle_rate_pct: '10', high_water_mark: false, charge_frequency: 'annual' },
    })).body;
    await checker.post(`/api/fees/templates/${annual.id}/approve`);
    await admin.post('/api/fees/assignments', { account_ids: [d.id], fee_template_id: annual.id, valid_from: '2024-04-01' });
  });

  it('is not measured over the last quarter when a quarterly run ends on the year end', async () => {
    // Over January to March alone the hurdle would be 10% x 90 / 365 = 2.47% against a rise of 15%: a fee of about
    // 25,000 that nobody agreed to. The quarterly run bills the management fee and says why there is no performance fee.
    const calc = await calculateFees(db, { accountIds: [d.id], from: '2025-01-01', to: '2025-03-31' });
    const [account] = calc.accounts;
    expect(account.lines.map((l) => l.component)).toEqual(['management']);
    expect(account.notes).toEqual(['No performance fee: it is charged once for the whole financial year (2024-04-01 to 2025-03-31), and this run starts on 2025-01-01. Bill it in a run of its own for that period']);
    expect(account.hwm ?? null).toBeNull();
    // Quarters that do not end on the year end keep their own note.
    const q3 = await calculateFees(db, { accountIds: [d.id], from: '2024-10-01', to: '2024-12-31' });
    expect(q3.accounts[0].notes.join(' ')).toMatch(/charged at the financial year end, and this period does not end on such a date/);
  });

  it('is measured over the whole year in a run of its own', async () => {
    const calc = await calculateFees(db, { accountIds: [d.id], from: '2024-04-01', to: '2025-03-31', components: ['performance'] });
    const [account] = calc.accounts;
    // Hurdle 10% for 365 days: 110 a unit, 11,00,000 on 10,000 units. Gain above it 50,000 x 20% = 10,000.
    expect(account.lines.map((l) => [l.component, l.amount])).toEqual([['performance', '10000.00']]);
    expect(account.notes.join(' ')).not.toMatch(/No performance fee/);
  });

  it('is measured from inception for an account that started during the year', async () => {
    const late = await makeAccount({ name: 'Account E', inception_date: '2025-01-15', strategy_id: d.strategy_id });
    await postTxn({ account_id: late.id, type: 'DEPOSIT', trade_date: '2025-01-15', gross_amount: '100000' });
    const annual = (await query("select id from fee_template where name = 'Annual'")).rows[0];
    await admin.post('/api/fees/assignments', { account_ids: [late.id], fee_template_id: annual.id, valid_from: '2025-01-15' });
    // The quarterly run starts before the account did, so it covers the account's whole performance period.
    const calc = await calculateFees(db, { accountIds: [late.id], from: '2025-01-01', to: '2025-03-31', components: ['performance'] });
    expect(calc.accounts[0].notes.join(' ')).not.toMatch(/whole financial year/);
  });
});

describe('a high-water mark that never resets, with a deposit after the charge', () => {
  // Account F (from 1 Apr 2024): deposit 10,00,000, buy 5,000 Gamma at 100 (cash 5,00,000). Gamma is 140 from 1 Feb 2025:
  // 12,00,000 on 31 Mar 2025, unit value 120 on 10,000 units. Template "Never": 20% above a mark of 100 that never moves.
  // The fee for 2024-25, 20% x 20 x 10,000 = 40,000 (4 a unit), is recorded on the mark as posting would record it.
  // On 1 Apr 2025 another 12,00,000 comes in: 10,000 more units at 120.
  let f; let gamma;
  const fy2026 = () => calculateFees(db, { accountIds: [f.id], from: '2025-04-01', to: '2026-03-31', components: ['performance'] });
  beforeAll(async () => {
    f = await makeAccount({ name: 'Account F', strategy_id: (await makeStrategy({ name: 'Never strategy' })).id });
    gamma = await makeSecurity({ name: 'Gamma Foods' });
    await makePrice(gamma.id, '2024-04-01', '100');
    await makePrice(gamma.id, '2025-02-01', '140');
    await postTxn({ account_id: f.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
    await postTxn({ account_id: f.id, type: 'BUY', trade_date: '2024-04-01', security_id: gamma.id, quantity: '5000', price: '100' });
    await postTxn({ account_id: f.id, type: 'DEPOSIT', trade_date: '2025-04-01', gross_amount: '1200000' });
    const never = (await admin.post('/api/fees/templates', {
      name: 'Never', frequency: 'quarterly', slabs: [{ component: 'performance', from_value: '0', to_value: null, rate_pct: '20' }],
      performance_terms: { hurdle_type: 'none', high_water_mark: true, hwm_reset: 'never', charge_frequency: 'annual' },
    })).body;
    await checker.post(`/api/fees/templates/${never.id}/approve`);
    await admin.post('/api/fees/assignments', { account_ids: [f.id], fee_template_id: never.id, valid_from: '2024-04-01' });
    await query("insert into high_water_mark (account_id, date, value_per_unit, fees_charged, fees_charged_per_unit) values ($1, '2025-03-31', 100, 40000, 4)", [f.id]);
  });

  it('charges the first year on the whole gain above the mark', async () => {
    const calc = await calculateFees(db, { accountIds: [f.id], from: '2024-04-01', to: '2025-03-31', components: ['performance'] });
    expect(lineAmounts(calc.accounts[0])).toEqual([['performance', '40000.00']]);
    expect(calc.accounts[0].hwm.after).toMatchObject({ value_per_unit: '100.0000000000', fees_charged: '40000.0000', fees_charged_per_unit: '4.0000000000', moved: false });
  });

  it('does not charge the deposit for the gain billed before it came in', async () => {
    // 20,000 units at 120: 4 a unit on the whole gain, 4 a unit already charged.
    const [account] = (await fy2026()).accounts;
    expect(account.lines).toEqual([]);
    expect(account.notes.join(' ')).toMatch(/fees already charged against the high-water mark cover the gain/);
  });

  it('works the per-unit figure out for a mark stored before it was kept', async () => {
    await query('update high_water_mark set fees_charged_per_unit = null where account_id = $1', [f.id]);
    // 40,000 over the 10,000 units held on 31 Mar 2025 = 4 a unit: still nothing to charge.
    expect((await fy2026()).accounts[0].lines).toEqual([]);
  });

  it('charges only the new gain, on all the units', async () => {
    // Gamma 145 from 1 Mar 2026: 7,25,000 + cash 17,00,000 = 24,25,000 on 20,000 units = 121.25 a unit.
    // (20% x 21.25 - 4) x 20,000 = 5,000, which is 20% of the 25,000 gained.
    await makePrice(gamma.id, '2026-03-01', '145');
    const [account] = (await fy2026()).accounts;
    expect(lineAmounts(account)).toEqual([['performance', '5000.00']]);
    expect(account.hwm.after).toMatchObject({ fees_charged: '45000.0000', fees_charged_per_unit: '4.2500000000' });
  });
});
