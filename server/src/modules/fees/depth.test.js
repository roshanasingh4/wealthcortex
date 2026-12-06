import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import {
  api, loginAs, makeAccount, makeFamilyGroup, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb,
} from '../../../test/helpers.js';
import { formatInr } from '../../lib/money.js';
import { accrueFees, calculateFees, createFeeRun } from './service.js';

// Maximum fee, values left out of the fee basis, slabs on family assets, fee holidays and invoice numbering,
// through the database and the routes. The arithmetic of each rule is hand-checked in
// test/reference/fees.depth.diff.test.js; the figures here are the same rules on real valuations.
//
// Quarter 1 Apr - 30 Jun 2025 (91 days). All accounts start on 1 Apr 2025 with a deposit that day.
//  Family "Example family": P 3 crore, Q 1 crore, R 2 crore, cash only. Template "Family slabs":
//    stepped 0-1 cr 2%, 1-5 cr 1.5%, above 5 cr 1%, slab found on the family's combined value.
//  X: 1 crore; buys Alpha 30,000 at 100 (30 lakh) and Beta 50,000 at 100 (50 lakh); cash 20 lakh.
//    Template "Investments only": 2%, cash left out, maximum 80,000 a year.
//  H: 1 crore, cash only. Template "Plain": 2%.
const db = { query };
const Q1 = { from: '2025-04-01', to: '2025-06-30' };
let admin; let checker; let viewer; let p; let q; let r; let x; let h; let alpha; let beta; let familyTemplate; let investments;
const of = (calc, account) => calc.accounts.find((a) => a.account_id === account.id);
const amounts = (acc) => acc.lines.map((l) => [l.detail.kind, l.amount]);
const template = async (body) => {
  const created = await admin.post('/api/fees/templates', body);
  expect(created.status).toBe(201);
  expect((await checker.post(`/api/fees/templates/${created.body.id}/approve`)).status).toBe(200);
  return created.body;
};

beforeAll(async () => {
  await resetDb();
  await makeFirm({ processing_date: '2025-07-15' });
  admin = await api();
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
  const strategy = await makeStrategy({ name: 'Core equity' });
  const family = await makeFamilyGroup({ name: 'Example family' });
  const account = async (name, owner = {}) => makeAccount({ name, strategy_id: strategy.id, inception_date: '2025-04-01', owner_id: (await makeOwner({ name: `${name} owner`, ...owner })).id });
  p = await account('Account P', { family_group_id: family.id });
  q = await account('Account Q', { family_group_id: family.id });
  r = await account('Account R', { family_group_id: family.id });
  x = await account('Account X');
  h = await account('Account H');
  alpha = await makeSecurity({ name: 'Alpha Industries' });
  beta = await makeSecurity({ name: 'Beta Works' });
  await makePrice(alpha.id, '2025-04-01', '100');
  await makePrice(beta.id, '2025-04-01', '100');
  for (const [acc, amount] of [[p, '30000000'], [q, '10000000'], [r, '20000000'], [x, '10000000'], [h, '10000000']]) {
    await postTxn({ account_id: acc.id, type: 'DEPOSIT', trade_date: '2025-04-01', gross_amount: amount });
  }
  await postTxn({ account_id: x.id, type: 'BUY', trade_date: '2025-04-01', security_id: alpha.id, quantity: '30000', price: '100' });
  await postTxn({ account_id: x.id, type: 'BUY', trade_date: '2025-04-01', security_id: beta.id, quantity: '50000', price: '100' });

  const slab = (from_value, to_value, rate_pct) => ({ component: 'management', from_value, to_value, rate_pct });
  familyTemplate = await template({ name: 'Family slabs', aggregate_family: true, slabs: [slab('0', '10000000', '2'), slab('10000000', '50000000', '1.5'), slab('50000000', null, '1')] });
  investments = await template({ name: 'Investments only', basis_excludes_cash: true, max_annual: '80000', slabs: [slab('0', null, '2')] });
  const plain = await template({ name: 'Plain', slabs: [slab('0', null, '2')] });
  await admin.post('/api/fees/assignments', { account_ids: [p.id, q.id, r.id], fee_template_id: familyTemplate.id, valid_from: '2025-04-01' });
  await admin.post('/api/fees/assignments', { account_ids: [x.id], fee_template_id: investments.id, valid_from: '2025-04-01' });
  await admin.post('/api/fees/assignments', { account_ids: [h.id], fee_template_id: plain.id, valid_from: '2025-04-01' });
});

describe('template options', () => {
  it('are off unless set, and are saved, read back and copied', async () => {
    const plain = (await admin.get('/api/fees/templates')).body.rows.find((t) => t.name === 'Plain');
    expect(plain).toMatchObject({ max_annual: null, basis_excludes_cash: false, aggregate_family: false });
    expect((await admin.get(`/api/fees/templates/${investments.id}`)).body).toMatchObject({ max_annual: '80000.0000', basis_excludes_cash: true, aggregate_family: false });
    const copy = await admin.post(`/api/fees/templates/${familyTemplate.id}/clone`, { name: 'Family slabs 2' });
    expect(copy.body).toMatchObject({ aggregate_family: true, basis_excludes_cash: false, max_annual: null, approval_status: 'pending' });
  });

  it('refuses a maximum below the minimum, and family slabs with rates by asset class', async () => {
    const slabs = [{ component: 'management', from_value: '0', to_value: null, rate_pct: '1' }];
    const low = await admin.post('/api/fees/templates', { name: 'Low cap', min_annual: '50000', max_annual: '40000', slabs });
    expect(low.status).toBe(400);
    expect(low.body.error.details).toEqual([{ path: 'max_annual', message: 'Must not be less than the minimum fee' }]);
    const byClass = await admin.post('/api/fees/templates', { name: 'Family by class', rate_level: 'asset_class', aggregate_family: true, slabs });
    expect(byClass.status).toBe(400);
    expect(byClass.body.error.details).toEqual([{ path: 'aggregate_family', message: 'Slabs on family assets need rates set for the whole portfolio' }]);
    expect((await admin.post('/api/fees/templates', { name: 'Equal', min_annual: '50000', max_annual: '50000', slabs })).status).toBe(201);
  });
});

describe('slabs on the family\'s combined value', () => {
  it('charges the three accounts as one holding of 6 crore', async () => {
    // 6 crore: 200,000 + 600,000 + 100,000 = 900,000 a year, shared 3 : 1 : 2 = 450,000, 150,000, 300,000
    // x 91 / 365 = 112,191.78, 37,397.26, 74,794.52 (together 224,383.56 = 900,000 x 91 / 365)
    const calc = await calculateFees(db, { accountIds: [p.id, q.id, r.id], ...Q1 });
    expect([p, q, r].map((a) => of(calc, a).subtotal)).toEqual(['112191.78', '37397.26', '74794.52']);
    expect(calc.totals.subtotal).toBe('224383.56');
    expect(of(calc, p).lines[0].detail.family).toMatchObject({ basis: '60000000.0000', accounts: 3, share_pct: '50.000000' });
    expect(of(calc, p).notes).toContain(`The slab is found on the family's combined value of ${formatInr('60000000')} across 3 accounts in this run`);
  });

  it('counts only the accounts in the run, and says which are missing', async () => {
    // P and Q alone: 4 crore: 200,000 + 3 crore x 1.5% = 650,000 a year, shared 3 : 1 = 487,500 and 162,500
    // P 487,500 x 91 / 365 = 121,541.0958... -> 121,541.10; Q 162,500 x 91 / 365 = 40,513.6986... -> 40,513.70
    // the whole is 650,000 x 91 / 365 = 162,054.7945 -> 162,054.79, a paisa less than the two: it comes off P, the larger
    const calc = await calculateFees(db, { accountIds: [p.id, q.id], ...Q1 });
    expect([of(calc, p).subtotal, of(calc, q).subtotal]).toEqual(['121541.09', '40513.70']);
    expect(of(calc, q).notes[0]).toMatch(/across 2 accounts in this run; 1 other account of the family on this template is not in this run and not counted/);
  });

  it('accrues each day on the combined value of the day', async () => {
    // 900,000 a year on 6 crore: P 450,000 / 365 = 1,232.8767, Q 150,000 / 365 = 410.9589, R 300,000 / 365 = 821.9178
    await accrueFees(db, [p.id, q.id, r.id], '2025-04-10', '2025-04-10');
    const rows = (await query('select account_id, amount from fee_accrual where account_id = any($1) order by account_id', [[p.id, q.id, r.id]])).rows;
    expect(rows.map((row) => row.amount)).toEqual(['1232.8767', '410.9589', '821.9178']);
  });
});

describe('values left out of the fee basis, and the maximum fee', () => {
  it('a viewer cannot add an exclusion; the fields are checked', async () => {
    expect((await viewer.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: alpha.id })).status).toBe(403);
    expect((await admin.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: 999999 })).status).toBe(400);
    expect((await admin.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: alpha.id, valid_from: '2025-06-01', valid_to: '2025-05-01' })).status).toBe(400);
  });

  it('with cash left out the fee is on the investments: 80 lakh, capped', async () => {
    // 80 lakh x 2% = 160,000 a year x 91 / 365 = 39,890.410... -> 39,890.41
    // maximum 80,000 x 91 / 365 = 19,945.205... -> 19,945.21: reduction -19,945.20
    const acc = of(await calculateFees(db, { accountIds: [x.id], ...Q1 }), x);
    expect(amounts(acc)).toEqual([['slab_fee', '39890.41'], ['cap', '-19945.20']]);
    expect(acc.lines[0].basis_amount).toBe('8000000.0000');
    expect(acc.notes).toContain('Cash, margin and application money are left out of the value the management fee is charged on');
  });

  it('an excluded holding comes off too: 50 lakh', async () => {
    const added = await admin.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: alpha.id, reason: 'Held outside the mandate' });
    expect(added.status).toBe(201);
    expect((await admin.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: alpha.id, valid_from: '2025-05-01' })).status).toBe(422);
    const list = await admin.get('/api/fees/basis-exclusions', { scope_kind: 'account', scope_id: x.id });
    expect(list.body.rows).toMatchObject([{ account_code: x.code, security_name: 'Alpha Industries', valid_from: null, valid_to: null, reason: 'Held outside the mandate' }]);
    // 50 lakh x 2% = 100,000 a year x 91 / 365 = 24,931.506... -> 24,931.51; maximum 19,945.21: reduction -4,986.30
    // GST 18% on 19,945.21 = 3,590.1378 -> 3,590.14; total 23,535.35
    const acc = of(await calculateFees(db, { accountIds: [x.id], ...Q1 }), x);
    expect(amounts(acc)).toEqual([['slab_fee', '24931.51'], ['cap', '-4986.30']]);
    expect([acc.lines[0].basis_amount, acc.subtotal, acc.tax, acc.total]).toEqual(['5000000.0000', '19945.21', '3590.14', '23535.35']);
    expect(acc.notes).toContain('Holdings excluded for this account are left out of the value the management fee is charged on');

    // the same on the other bases: the value is 50 lakh on every day
    for (const valuation_basis of ['period_end', 'period_start', 'average_month_end']) {
      await query('update fee_template set valuation_basis = $2 where id = $1', [investments.id, valuation_basis]);
      expect(of(await calculateFees(db, { accountIds: [x.id], ...Q1 }), x).lines[0].basis_amount, valuation_basis).toBe('5000000.0000');
    }
    await query("update fee_template set valuation_basis = 'average_daily' where id = $1", [investments.id]);
  });

  it('the daily accrual uses the same value and the maximum', async () => {
    // min(50 lakh x 2%, 80,000) / 365 = 219.1781 a day
    const res = await accrueFees(db, [x.id], '2025-04-02', '2025-04-03');
    expect(res).toMatchObject({ rows: 2, total: '438.3562' });
    const rows = (await query('select amount, basis_amount from fee_accrual where account_id = $1 order by date', [x.id])).rows;
    expect(rows).toEqual([{ amount: '219.1781', basis_amount: '5000000.0000' }, { amount: '219.1781', basis_amount: '5000000.0000' }]);
  });

  it('an exclusion can run from a date', async () => {
    const [row] = (await admin.get('/api/fees/basis-exclusions', { scope_kind: 'account', scope_id: x.id })).body.rows;
    expect((await admin.delete(`/api/fees/basis-exclusions/${row.id}`)).status).toBe(204);
    expect((await admin.post('/api/fees/basis-exclusions', { account_id: x.id, security_id: alpha.id, valid_from: '2025-05-01' })).status).toBe(201);
    // April (30 days) 80 lakh, May and June (61 days) 50 lakh: average (2,400 + 3,050) / 91 = 59.8901 lakh
    // fee = 5,450 lakh-days x 2% / 365 = 10,900,000 / 365 = 29,863.013... -> 29,863.01; maximum 19,945.21: reduction -9,917.80
    const acc = of(await calculateFees(db, { accountIds: [x.id], ...Q1 }), x);
    expect(acc.lines[0].basis_amount).toBe('5989010.9890');
    expect(amounts(acc)).toEqual([['slab_fee', '29863.01'], ['cap', '-9917.80']]);
  });

  it('the invoice carries the reduction as its own line and posts the net fee', async () => {
    const run = await admin.post('/api/fees/runs', { scope_kind: 'account', scope_id: x.id, ...Q1 });
    expect(run.status).toBe(201);
    const [invoice] = run.body.invoices;
    expect(invoice.lines.map((l) => [l.description, l.amount])).toEqual([['Management fee on average daily value', '29863.0100'], ['Reduction to the maximum fee', '-9917.8000']]);
    expect([invoice.subtotal, invoice.tax, invoice.total]).toEqual(['19945.2100', '3590.1400', '23535.3500']);
    expect((await checker.post(`/api/fees/runs/${run.body.id}/approve`)).status).toBe(200);
    const posted = await admin.post(`/api/fees/runs/${run.body.id}/post`);
    expect(posted.status).toBe(200);
    const txns = (await query("select tt.code, t.gross_amount from txn t join txn_type tt on tt.id = t.txn_type_id where t.source = 'fee' and t.source_ref = $1 order by t.id", [String(invoice.id)])).rows;
    expect(txns).toEqual([{ code: 'MGMT_FEE', gross_amount: '19945.2100' }, { code: 'FEE_TAX', gross_amount: '3590.1400' }]);
    const pdf = await admin.get(`/api/fees/invoices/${invoice.id}/pdf`);
    expect(pdf.status).toBe(200);
  });
});

describe('fee holiday', () => {
  let holiday;
  it('is added for an account, checked, and cannot overlap another', async () => {
    expect((await viewer.post('/api/fees/holidays', { account_id: h.id, date_from: '2025-05-01', date_to: '2025-05-31' })).status).toBe(403);
    const bad = await admin.post('/api/fees/holidays', { account_id: h.id, date_from: '2025-05-31', date_to: '2025-05-01' });
    expect(bad.status).toBe(400);
    expect((await admin.post('/api/fees/holidays', { account_id: 999999, date_from: '2025-05-01', date_to: '2025-05-31' })).status).toBe(400);
    const res = await admin.post('/api/fees/holidays', { account_id: h.id, date_from: '2025-05-01', date_to: '2025-05-31', reason: 'Waived for the first month after the transfer in' });
    expect(res.status).toBe(201);
    holiday = res.body;
    const clash = await admin.post('/api/fees/holidays', { account_id: h.id, date_from: '2025-05-31', date_to: '2025-06-10' });
    expect(clash.status).toBe(422);
    expect(clash.body.error.message).toMatch(/already has a fee holiday from 2025-05-01 to 2025-05-31/);
    const list = await admin.get('/api/fees/holidays', { scope_kind: 'account', scope_id: h.id });
    expect(list.body.rows).toMatchObject([{ id: holiday.id, account_code: h.code, date_from: '2025-05-01', date_to: '2025-05-31' }]);
  });

  it('the days inside it are not charged and the line says so', async () => {
    // 60 of 91 days: 1 crore x 2% = 200,000 x 60 / 365 = 32,876.712... -> 32,876.71
    const acc = of(await calculateFees(db, { accountIds: [h.id], ...Q1 }), h);
    expect(acc.lines.map((l) => [l.description, l.days, l.amount])).toEqual([['Management fee on average daily value (fee holiday: 31 days not charged)', 60, '32876.71']]);
    expect(acc.notes).toContain('Fee holiday: 31 of the 91 days are not charged');
  });

  it('nothing accrues on those days, and accruals made before the holiday was recorded are cleared', async () => {
    await query('delete from fee_holiday where id = $1', [holiday.id]);
    expect(await accrueFees(db, [h.id], '2025-04-29', '2025-05-02')).toMatchObject({ rows: 4 });
    await query('insert into fee_holiday (account_id, date_from, date_to) values ($1, $2, $3)', [h.id, '2025-05-01', '2025-05-31']);
    // 200,000 / 365 = 547.9452 a day, on 29 and 30 April only
    expect(await accrueFees(db, [h.id], '2025-04-29', '2025-05-02')).toMatchObject({ rows: 2, total: '1095.8904' });
    const rows = (await query('select date from fee_accrual where account_id = $1 order by date', [h.id])).rows;
    expect(rows.map((row) => row.date)).toEqual(['2025-04-29', '2025-04-30']);
    const payable = (await query("select count(*)::int as n from income_accrual where account_id = $1 and kind = 'expense' and date >= '2025-05-01'", [h.id])).rows[0].n;
    expect(payable).toBe(0);
  });

  it('removing it charges the whole period again', async () => {
    const [row] = (await admin.get('/api/fees/holidays', { scope_kind: 'account', scope_id: h.id })).body.rows;
    expect((await admin.delete(`/api/fees/holidays/${row.id}`)).status).toBe(204);
    expect(of(await calculateFees(db, { accountIds: [h.id], ...Q1 }), h).subtotal).toBe('49863.01'); // 200,000 x 91 / 365
  });
});

describe('invoice numbers', () => {
  const numbers = async () => (await query('select number from invoice order by number')).rows.map((row) => row.number);

  it('two runs created at the same moment never share a number', async () => {
    const before = await numbers(); // INV/2025-26/0001 from the posted run above
    expect(before).toEqual(['INV/2025-26/0001']);
    const [one, two] = await Promise.all([
      createFeeRun(db, { accountIds: [h.id], ...Q1 }, null),
      createFeeRun(db, { accountIds: [p.id, q.id, r.id], ...Q1 }, null),
    ]);
    const made = [...one.invoices, ...two.invoices].map((i) => i.number).sort();
    expect(made).toEqual(['INV/2025-26/0002', 'INV/2025-26/0003', 'INV/2025-26/0004', 'INV/2025-26/0005']);
    expect(new Set(await numbers()).size).toBe(5);
  });

  it('a cancelled draft keeps its number: the series goes on, nothing is reused', async () => {
    const draft = (await query("select id from fee_run where status = 'draft' order by id limit 1")).rows[0];
    expect((await admin.post(`/api/fees/runs/${draft.id}/cancel`, { reason: 'Wrong coverage' })).body.status).toBe('cancelled');
    const next = await createFeeRun(db, { accountIds: [h.id], ...Q1 }, null);
    expect(next.invoices.map((i) => i.number)).toEqual(['INV/2025-26/0006']);
    const all = await numbers();
    expect(new Set(all).size).toBe(all.length);
    expect((await query("select last_number from fee_number_sequence where kind = 'INV' and financial_year = '2025-26'")).rows[0].last_number).toBe(6);
  });

  it('a run that is refused stores nothing and uses no number', async () => {
    await expect(createFeeRun(db, { accountIds: [h.id], ...Q1, components: ['nonsense'] }, null)).rejects.toMatchObject({ status: 400 });
    expect((await query("select last_number from fee_number_sequence where kind = 'INV' and financial_year = '2025-26'")).rows[0].last_number).toBe(6);
  });
});
