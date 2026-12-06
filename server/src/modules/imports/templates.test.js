// Every system template on a small realistic file: what validation says, and what posting leaves in the books.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { query } from '../../db.js';
import { revealRows } from '../../lib/sensitive.js';
import {
  loginAs, makeAccount, makeBank, makeBenchmark, makeBond, makeBroker, makeCustodian, makeFamilyGroup, makeOwner, makeSecurity, makeStaff, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { cashBalance, holdingsAsOf } from '../valuation/service.js';
import { corporateActionsProbe } from './templates/corporateActions.js';
import { csvOf, loadApproved, rowsOf, uploadBatch, removeBatch } from './testkit.js';

const db = { query };
let base; let ops; let checker; let acct; let sec;

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  acct = base.account.code;
  sec = base.equity.code;
  ops = await loginAs('operations');
  checker = await loginAs('checker');
});

const statuses = (rows) => rows.map((r) => [r.row_no, r.status]);
const problems = (rows) => rows.filter((r) => r.errors.length).map((r) => [r.row_no, ...r.errors.map((e) => `${e.path}: ${e.message}`)]);

describe('benchmark_values', () => {
  it('upserts values by benchmark and date', async () => {
    const bm = await makeBenchmark({ code: 'BM500' });
    await query("insert into benchmark_value (benchmark_id, date, value) values ($1, '2025-01-01', 100)", [bm.id]);
    const up = await uploadBatch(ops, 'benchmark_values', csvOf([
      ['Index', 'Date', 'Closing value'], ['bm500', '01-Jan-2025', '22,519.40'], ['BM500', '02-Jan-2025', '22,600'], ['BM500', '03-Jan-2025', '0'], ['OTHER', '02-Jan-2025', '5'],
    ]));
    expect(up.status).toBe(201);
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([[4, 'value: Must be greater than zero'], [5, 'benchmark: Unknown benchmark "OTHER"']]);
    const post = await ops.post(`/api/imports/batches/${up.body.id}/post`);
    expect(post.body).toMatchObject({ status: 'posted', posted_rows: 2, error_rows: 2 });
    const values = () => query('select date, value from benchmark_value where benchmark_id = $1 order by date', [bm.id]).then((r) => r.rows);
    expect(await values()).toEqual([{ date: '2025-01-01', value: '22519.400000' }, { date: '2025-01-02', value: '22600.000000' }]);
    await removeBatch(ops, checker, up.body.id);
    expect(await values()).toEqual([{ date: '2025-01-01', value: '100.000000' }]);
  });
});

describe('transactions', () => {
  it('validates fields, then posts in trade-date order and skips references already in the books', async () => {
    const account = await makeAccount({ name: 'Trades account' });
    const broker = await makeBroker({ code: 'BRK77' });
    const pending = await makeAccount({ name: 'Not yet open', status: 'pending' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-02', gross_amount: '1000', external_ref: 'OLD-1' });

    const head = ['Client Code', 'Txn Type', 'ISIN', 'Trade Date', 'Settle Date', 'Qty', 'Rate', 'Gross', 'Brokerage', 'Taxes', 'Other charges', 'Net amount', 'Broker', 'Contract note', 'Remarks'];
    const isin = 'INE000T01018';
    await query('update security set isin = $2 where id = $1', [base.equity.id, isin]);
    const file = csvOf([head,
      [account.code, 'sell', isin, '20/05/2024', '21/05/2024', '(40)', '12.00', '', '4.80', '1.20', '', '474.00', 'BRK77', 'CN-3', 'part sale'],
      [account.code, 'DEPOSIT', '', '02/05/2024', '', '', '', '1,00,000.00', '', '', '', '', '', 'CN-1', ''],
      [account.code, 'BUY', sec, '10/05/2024', '11/05/2024', '100', '10.00', '', '5.00', '2.00', '1.00', '1,008.00 Dr', 'BRK77', 'CN-2', ''],
      [account.code, 'DEPOSIT', '', '02/05/2024', '', '', '', '1000', '', '', '', '', '', 'OLD-1', 'sent twice'],
      // rows that must not pass validation
      [account.code, 'BUY', sec, '12/05/2024', '11/05/2024', '10', '10', '', '', '', '', '', '', 'BAD-1', ''],
      [account.code, 'BUY', '', '12/05/2024', '', '', '10', '', '', '', '', '', '', 'BAD-2', ''],
      [pending.code, 'DEPOSIT', '', '12/05/2024', '', '', '', '10', '', '', '', '', '', 'BAD-3', ''],
      [account.code, 'DEPOSIT', '', '01/01/2020', '', '', '', '10', '', '', '', '', 'NOBROKER', 'BAD-4', ''],
      [account.code, 'TELEPORT', sec, '12/05/2024', '', '1', '1', '', '', '', '', '', '', 'BAD-5', ''],
      [account.code, 'BUY', sec, '13/05/2024', '', '10', '10', '', '', '', '', '999', '', 'BAD-6', ''],
    ]);
    const up = await uploadBatch(ops, 'transactions', file, { fileName: 'contract-notes.csv' });
    expect(up.status).toBe(201);
    expect(up.body.mapping).toMatchObject({ 'Client Code': 'account', ISIN: 'security', Qty: 'quantity', Rate: 'price', Gross: 'gross_amount', 'Contract note': 'external_ref', Remarks: 'narration' });
    const rows = await rowsOf(ops, up.body.id);
    expect(problems(rows)).toEqual([
      [5, expect.stringMatching(/^external_ref: A transaction with reference "OLD-1" already exists.*This row will be skipped\.$/)],
      [6, 'settle_date: Cannot be before the trade date'],
      [7, 'security: Required for BUY', 'quantity: Required for BUY'],
      [8, `account: Account ${pending.code} is pending, not active`],
      [9, 'broker: Unknown broker "NOBROKER"'],
      [10, 'type: Unknown transaction type "TELEPORT"'],
      [11, expect.stringMatching(/^net_amount: /)], // found by the dry run: 999 does not agree with 10 x 10
    ]);
    expect(up.body).toMatchObject({ total_rows: 10, valid_rows: 4, error_rows: 6 });

    for (const [who, step] of [[ops, 'submit'], [checker, 'approve'], [ops, 'post']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    const after = await rowsOf(ops, up.body.id);
    expect(statuses(after).slice(0, 4)).toEqual([[2, 'posted'], [3, 'posted'], [4, 'posted'], [5, 'skipped']]);
    expect(after[3].errors[0]).toMatchObject({ path: 'external_ref', message: expect.stringContaining('OLD-1') });
    expect((await ops.get(`/api/imports/batches/${up.body.id}`)).body).toMatchObject({ status: 'posted', posted_rows: 3, skipped_rows: 1, error_rows: 6 });

    const txns = (await query(
      `select t.external_ref, tt.code as type, t.trade_date, t.settle_date, t.quantity, t.price, t.gross_amount, t.brokerage, t.taxes, t.other_charges, t.net_amount, t.broker_id, t.narration, t.source
       from txn t join txn_type tt on tt.id = t.txn_type_id where t.batch_id = $1 order by t.id`, [up.body.id])).rows;
    expect(txns).toEqual([
      { external_ref: 'CN-1', type: 'DEPOSIT', trade_date: '2024-05-02', settle_date: null, quantity: '0.000000', price: '0.000000', gross_amount: '100000.0000', brokerage: '0.0000', taxes: '0.0000', other_charges: '0.0000', net_amount: '100000.0000', broker_id: null, narration: null, source: 'import' },
      // 100 x 10 = 1000, plus 5 + 2 + 1 charges = 1008 out
      { external_ref: 'CN-2', type: 'BUY', trade_date: '2024-05-10', settle_date: '2024-05-11', quantity: '100.000000', price: '10.000000', gross_amount: '1000.0000', brokerage: '5.0000', taxes: '2.0000', other_charges: '1.0000', net_amount: '-1008.0000', broker_id: broker.id, narration: null, source: 'import' },
      // 40 x 12 = 480, less 4.80 + 1.20 = 474 in
      { external_ref: 'CN-3', type: 'SELL', trade_date: '2024-05-20', settle_date: '2024-05-21', quantity: '40.000000', price: '12.000000', gross_amount: '480.0000', brokerage: '4.8000', taxes: '1.2000', other_charges: '0.0000', net_amount: '474.0000', broker_id: broker.id, narration: 'part sale', source: 'import' },
    ]);
    expect((await holdingsAsOf(db, [account.id], '2024-12-31')).map((h) => [h.quantity, h.cost])).toEqual([['60.000000', '604.8000']]); // 1008 x 60 / 100
    expect((await cashBalance(db, [account.id], '2024-12-31'))[0].balance).toBe('100466.0000'); // 1000 + 100000 - 1008 + 474
  });
});

describe('opening balances', () => {
  it('carries transaction tax, stamp duty and GST as parts of the taxes on a trade', async () => {
    const account = await makeAccount({ name: 'Levies account' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-02', gross_amount: '100000' });
    // Row 2: no total, so taxes = 10 + 1.50 + 3.60 = 15.10. Row 3: total 20 covers the parts (17), 3 is other levies.
    // Row 4: total 5 is less than the parts (6), refused. Row 5: a negative part, refused.
    const up = await uploadBatch(ops, 'transactions', csvOf([
      ['Account', 'Type', 'Security', 'Trade date', 'Qty', 'Rate', 'Brokerage', 'Taxes', 'STT', 'Stamp duty', 'GST', 'Reference'],
      [account.code, 'BUY', sec, '2024-05-06', '10', '100', '20', '', '10', '1.50', '3.60', 'LV-1'],
      [account.code, 'BUY', sec, '2024-05-07', '10', '100', '0', '20', '12', '5', '', 'LV-2'],
      [account.code, 'BUY', sec, '2024-05-08', '10', '100', '0', '5', '4', '2', '', 'LV-3'],
      [account.code, 'BUY', sec, '2024-05-08', '10', '100', '0', '', '-1', '', '', 'LV-4'],
    ]));
    expect(up.status).toBe(201);
    expect(up.body.mapping).toMatchObject({ STT: 'stt', 'Stamp duty': 'stamp_duty', GST: 'gst', Taxes: 'taxes' });
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([
      [4, 'taxes: Less than the transaction tax, stamp duty and GST on this row (6.00). Leave it empty to use their sum'],
      [5, 'stt: Cannot be negative'],
    ]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    const post = await ops.post(`/api/imports/batches/${up.body.id}/post`);
    expect(post.body).toMatchObject({ status: 'posted', posted_rows: 2, error_rows: 2 });
    const { rows } = await query("select external_ref, taxes, stt, stamp_duty, gst, net_amount from txn where account_id = $1 and external_ref like 'LV-%' order by external_ref", [account.id]);
    expect(rows).toEqual([
      { external_ref: 'LV-1', taxes: '15.1000', stt: '10.0000', stamp_duty: '1.5000', gst: '3.6000', net_amount: '-1035.1000' },
      { external_ref: 'LV-2', taxes: '20.0000', stt: '12.0000', stamp_duty: '5.0000', gst: '0.0000', net_amount: '-1020.0000' },
    ]);
  });

  it('books the transaction tax as cost or as an expense, row by row', async () => {
    const account = await makeAccount({ name: 'Tax treatment account' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-02', gross_amount: '100000' });
    // Row 2: expense, so cost = 1,000 + 10 brokerage + 15 taxes - 10 stt = 1,015. Row 3: empty, the account's own
    // setting (cost): 1,000 + 10 + 15 = 1,025. Row 4: a treatment the template does not know. Row 5: a treatment
    // on a row with no tax at all.
    const up = await uploadBatch(ops, 'transactions', csvOf([
      ['Account', 'Type', 'Security', 'Trade date', 'Qty', 'Rate', 'Brokerage', 'STT', 'Stamp duty', 'Tax treatment', 'Reference'],
      [account.code, 'BUY', sec, '2024-05-06', '10', '100', '10', '10', '5', 'Expense', 'TT-1'],
      [account.code, 'BUY', sec, '2024-05-07', '10', '100', '10', '10', '5', '', 'TT-2'],
      [account.code, 'BUY', sec, '2024-05-08', '10', '100', '10', '10', '5', 'later', 'TT-3'],
      [account.code, 'BUY', sec, '2024-05-08', '10', '100', '10', '', '', 'cost', 'TT-4'],
    ]));
    expect(up.status).toBe(201);
    expect(up.body.mapping).toMatchObject({ 'Tax treatment': 'stt_treatment' });
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([
      [4, 'stt_treatment: "later" is not one of: cost, expense'],
      [5, 'stt_treatment: Give the transaction tax on this row, or leave the treatment empty'],
    ]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    expect((await ops.post(`/api/imports/batches/${up.body.id}/post`)).body).toMatchObject({ posted_rows: 2, error_rows: 2 });
    const { rows } = await query(`select t.external_ref, t.stt_treatment, t.net_amount, l.cost_total as cost from txn t join tax_lot l on l.open_txn_id = t.id
      where t.account_id = $1 and t.external_ref like 'TT-%' order by t.external_ref`, [account.id]);
    expect(rows).toEqual([
      { external_ref: 'TT-1', stt_treatment: 'expense', net_amount: '-1025.0000', cost: '1015.0000' },
      { external_ref: 'TT-2', stt_treatment: 'cost', net_amount: '-1025.0000', cost: '1025.0000' },
    ]);
  });

  it('brings holdings in at their original cost and date, and cash as capital', async () => {
    const account = await makeAccount({ name: 'Transferred in' });
    const bond = await makeBond({ code: 'BOND30', maturity_date: '2030-03-31' });
    const holdings = csvOf([
      ['Account', 'Security', 'Units', 'Book cost', 'Purchase date', 'As of', 'Remarks'],
      [account.code, sec, '250', '61,250.00', '06-Nov-2023', '01/04/2025', ''],
      [account.code, 'BOND30', '10', '10,150.00', '', '01/04/2025', 'From previous manager'],
      [account.code, sec, '0', '10', '', '01/04/2025', ''],
      [account.code, sec, '5', '10', '02/04/2025', '01/04/2025', ''],
      [account.code, 'UNKNOWN', '5', '10', '', '01/04/2025', ''],
    ]);
    const up = await uploadBatch(ops, 'opening_holdings', holdings);
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([
      [4, 'quantity: Must be greater than zero'], [5, 'acquisition_date: Cannot be after the as-of date'], [6, 'security: Unknown security "UNKNOWN"'],
    ]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve'], [ops, 'post']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);

    const lots = (await query(
      `select s.code, l.open_date, l.acquired_date, l.quantity_remaining, l.cost_total from tax_lot l join security s on s.id = l.security_id where l.account_id = $1 order by s.code`, [account.id])).rows;
    expect(lots).toEqual([
      { code: 'BOND30', open_date: '2025-04-01', acquired_date: '2025-04-01', quantity_remaining: '10.000000', cost_total: '10150.0000' },
      { code: sec, open_date: '2025-04-01', acquired_date: '2023-11-06', quantity_remaining: '250.000000', cost_total: '61250.0000' },
    ].sort((a, b) => a.code.localeCompare(b.code)));
    const types = (await query('select tt.code, t.narration from txn t join txn_type tt on tt.id = t.txn_type_id where t.account_id = $1 order by t.id', [account.id])).rows;
    expect(types).toEqual(expect.arrayContaining([{ code: 'SEC_IN', narration: 'Opening holding' }, { code: 'SEC_IN', narration: 'From previous manager' }]));
    expect((await cashBalance(db, [account.id], '2025-12-31'))[0].balance).toBe('0.0000'); // securities came in without cash
    const flows = (await query('select sum(amount) as total from capital_flow where account_id = $1', [account.id])).rows[0].total;
    expect(flows).toBe('71400.0000');

    const overdrawn = await makeAccount({ name: 'Overdrawn' });
    const cash = await loadApproved(ops, checker, 'opening_cash', csvOf([
      ['Account', 'Opening date', 'Opening balance'], [account.code, '01/04/2025', '1,50,000.00'], [overdrawn.code, '01/04/2025', '(2,500.00)'], [account.code, '01/04/2025', '0'],
    ]));
    expect(cash).toMatchObject({ posted_rows: 2, error_rows: 1 });
    const balances = await cashBalance(db, [account.id, overdrawn.id], '2025-04-01');
    expect(Object.fromEntries(balances.map((b) => [b.account_id, b.balance]))).toEqual({ [account.id]: '150000.0000', [overdrawn.id]: '-2500.0000' });
    const kinds = (await query('select tt.code from txn t join txn_type tt on tt.id = t.txn_type_id where t.batch_id = $1 order by t.id', [cash.id])).rows.map((r) => r.code);
    expect(kinds).toEqual(['DEPOSIT', 'WITHDRAWAL']);
  });
});

describe('dividends_interest and capital_flows', () => {
  it('posts income with tax deducted', async () => {
    const account = await makeAccount({ name: 'Income account' });
    const bond = await makeBond({ code: 'BOND31', maturity_date: '2031-03-31' });
    const file = csvOf([
      ['Account', 'Security', 'Type', 'Payment date', 'Amount', 'TDS'],
      [account.code, sec, 'Dividend', '20/06/2025', '1,250.00', '125.00'],
      [account.code, bond.code, 'INTEREST', '30/06/2025', '400', ''],
      [account.code, sec, 'BONUS', '20/06/2025', '10', ''],
      [account.code, sec, 'DIVIDEND', '20/06/2025', '10', '11'],
      [account.code, bond.code, 'DIVIDEND', '21/06/2025', '10', ''],
    ]);
    const up = await uploadBatch(ops, 'dividends_interest', file);
    const rows = await rowsOf(ops, up.body.id);
    expect(problems(rows)).toEqual([
      [4, 'type: "BONUS" is not one of: DIVIDEND, INTEREST'], [5, 'tds: Cannot be more than the gross amount'],
      [6, expect.stringMatching(/./)], // a dividend on a bond: refused by the posting rules in the dry run
    ]);
    for (const [who, step] of [[ops, 'submit'], [checker, 'approve'], [ops, 'post']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    const txns = (await query('select tt.code, t.gross_amount, t.taxes, t.net_amount from txn t join txn_type tt on tt.id = t.txn_type_id where t.batch_id = $1 order by t.id', [up.body.id])).rows;
    expect(txns).toEqual([
      { code: 'DIVIDEND', gross_amount: '1250.0000', taxes: '125.0000', net_amount: '1125.0000' },
      { code: 'INTEREST', gross_amount: '400.0000', taxes: '0.0000', net_amount: '400.0000' },
    ]);
    expect((await cashBalance(db, [account.id], '2025-12-31'))[0].balance).toBe('1525.0000');
  });

  it('posts money in as deposits and money out as withdrawals', async () => {
    const account = await makeAccount({ name: 'Flows account' });
    const file = csvOf([
      ['Account', 'Date', 'Credit', 'Debit', 'UTR'],
      [account.code, '02/05/2025', '5,00,000.00', '', 'UTR1'],
      [account.code, '09/05/2025', '', '75,000.00', 'UTR2'],
      [account.code, '10/05/2025', '', '', 'UTR3'],
      [account.code, '11/05/2025', '10', '10', 'UTR4'],
    ]);
    const b = await loadApproved(ops, checker, 'capital_flows', file);
    expect(b).toMatchObject({ posted_rows: 2, error_rows: 2 });
    expect(problems(await rowsOf(ops, b.id, 'error'))).toEqual([[4, 'amount_in: Give an amount in or an amount out'], [5, 'amount_out: Give an amount in or an amount out, not both']]);
    const flows = (await query('select date, amount from capital_flow where account_id = $1 order by date', [account.id])).rows;
    expect(flows).toEqual([{ date: '2025-05-02', amount: '500000.0000' }, { date: '2025-05-09', amount: '-75000.0000' }]);
    expect((await cashBalance(db, [account.id], '2025-12-31'))[0].balance).toBe('425000.0000');
  });
});

describe('securities', () => {
  it('applies the security rules for each family, creates approved records and updates by code', async () => {
    const existing = await makeSecurity({ code: 'OLDCO', name: 'Old Company', sector: 'Textiles' });
    const file = csvOf([
      ['Code', 'Name', 'ISIN', 'Type', 'Subtype', 'Sector', 'Face value', 'Coupon', 'Frequency', 'Maturity date', 'Fund option', 'Active'],
      ['NEWCO', 'New Company', 'ine111a01011', 'SHARE', 'EQ_LISTED', 'Industrials', '10', '', '', '', '', 'Y'],
      ['NCD28', 'Sample NCD 9% 2028', '', '', 'BOND_CORP', '', '1,000', '9%', '2', '31/03/2028', '', ''],
      ['FUNDG', 'Sample Equity Fund - Growth', '', 'MF_EQ', 'MF_EQ_OPEN', '', '', '', '', '', 'Growth', ''],
      ['OLDCO', 'Old Company Ltd', '', '', '', 'Apparel', '', '', '', '', '', ''],
      // refused
      ['NCD29', 'Bond without terms', '', 'BOND', 'BOND_CORP', '', '', '', '', '', '', ''],
      ['WRONG', 'Mismatched types', '', 'SHARE', 'BOND_CORP', '', '', '', '', '', '', ''],
      ['FUNDX', 'Fund without option', '', '', 'MF_EQ_OPEN', '', '', '', '', '', '', ''],
      ['NOTYPE', 'No type at all', '', '', '', '', '', '', '', '', '', ''],
      ['NEWCO', 'New Company again', '', 'SHARE', '', '', '', '', '', '', '', ''],
    ]);
    const up = await uploadBatch(ops, 'securities', file, { fileName: 'securities.csv' });
    expect(up.status).toBe(201);
    expect(problems(await rowsOf(ops, up.body.id))).toEqual([
      [6, 'maturity_date: Required for debt and deposits', 'coupon_rate: Required for debt and deposits (use 0 for zero-coupon)', 'coupon_frequency: Required for debt and deposits (0 = paid at maturity)'],
      [7, 'security_subtype: This detailed type belongs to a different security type'],
      [8, 'fund_option: Required for funds'],
      [9, 'security_type: Required'],
      [10, 'code: Code NEWCO is already on row 2 of this file'],
    ]);
    expect((await query("select count(*)::int as n from security where code in ('NEWCO', 'NCD28', 'FUNDG')")).rows[0].n).toBe(0);

    for (const [who, step] of [[ops, 'submit'], [checker, 'approve'], [ops, 'post']]) expect((await who.post(`/api/imports/batches/${up.body.id}/${step}`)).status).toBe(200);
    const saved = (await query(
      `select s.code, s.name, s.isin, st.code as type, s.sector, s.face_value, s.coupon_rate, s.coupon_frequency, s.day_count, s.maturity_date, s.fund_option, s.active, s.approval_status, s.approved_by
       from security s join security_type st on st.id = s.security_type_id where s.code in ('NEWCO', 'NCD28', 'FUNDG', 'OLDCO') order by s.code`)).rows;
    expect(saved).toEqual([
      { code: 'FUNDG', name: 'Sample Equity Fund - Growth', isin: null, type: 'MF_EQ', sector: null, face_value: null, coupon_rate: null, coupon_frequency: null, day_count: null, maturity_date: null, fund_option: 'growth', active: true, approval_status: 'approved', approved_by: checker.user.id },
      { code: 'NCD28', name: 'Sample NCD 9% 2028', isin: null, type: 'BOND', sector: null, face_value: '1000.000000', coupon_rate: '9.000000', coupon_frequency: 2, day_count: 'ACT/365', maturity_date: '2028-03-31', fund_option: null, active: true, approval_status: 'approved', approved_by: checker.user.id },
      { code: 'NEWCO', name: 'New Company', isin: 'INE111A01011', type: 'SHARE', sector: 'Industrials', face_value: '10.000000', coupon_rate: null, coupon_frequency: null, day_count: null, maturity_date: null, fund_option: null, active: true, approval_status: 'approved', approved_by: checker.user.id },
      // updated in place: the name and sector changed, nothing else
      { code: 'OLDCO', name: 'Old Company Ltd', isin: null, type: 'SHARE', sector: 'Apparel', face_value: null, coupon_rate: null, coupon_frequency: null, day_count: null, maturity_date: null, fund_option: null, active: true, approval_status: 'approved', approved_by: checker.user.id },
    ]);
    expect((await query('select id from security where code = $1', ['OLDCO'])).rows[0].id).toBe(existing.id);
    const refs = (await rowsOf(ops, up.body.id, 'posted')).map((r) => [r.parsed.code, r.created_ref.action]);
    expect(refs).toEqual([['NEWCO', 'created'], ['NCD28', 'created'], ['FUNDG', 'created'], ['OLDCO', 'updated']]);
    expect((await query("select action from audit_log where entity = 'security' and entity_id = $1 order by id desc limit 1", [existing.id])).rows[0].action).toBe('update');

    // Deleting the batch is refused while one of its securities is in use; then nothing is undone.
    await query("insert into price (security_id, date, close) select id, '2025-01-01', 1 from security where code = 'NEWCO'");
    const refused = await removeBatch(ops, checker, up.body.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toEqual([{ path: 'row 2', message: 'Security NEWCO is already used by other records', row_no: 2 }]);
    expect((await query("select count(*)::int as n from security where code in ('NEWCO', 'NCD28', 'FUNDG')")).rows[0].n).toBe(3);
    expect((await query("select name from security where code = 'OLDCO'")).rows[0].name).toBe('Old Company Ltd');

    await query("delete from price where security_id = (select id from security where code = 'NEWCO')");
    expect((await removeBatch(ops, checker, up.body.id)).body).toMatchObject({ status: 'deleted', undone: 4 });
    expect((await query("select count(*)::int as n from security where code in ('NEWCO', 'NCD28', 'FUNDG')")).rows[0].n).toBe(0);
    expect((await query("select name, sector from security where code = 'OLDCO'")).rows[0]).toEqual({ name: 'Old Company', sector: 'Textiles' });
  });
});

describe('client masters', () => {
  it('loads family groups, owners, accounts, banks and custody accounts in turn', async () => {
    const rm = await makeStaff({ code: 'RM01', role: 'relationship_manager' });
    await makeBank({ code: 'BNK01' });
    await makeCustodian({ code: 'CUS01' });
    const strategyCode = base.strategy.code;

    const groups = await loadApproved(ops, checker, 'family_groups', csvOf([
      ['Family code', 'Family name', 'RM', 'Email', 'City', 'Contact preference'],
      ['FGM1', 'Meridian Family', 'rm01', 'meridian@example.com', 'Pune', 'Email'],
      ['FGM2', 'Northfield Family', '', '', '', ''],
      ['FGM3', 'Bad RM Family', 'RM99', '', '', ''],
      ['FGM4', 'Bad Preference', '', '', '', 'pigeon'],
    ]));
    expect(groups).toMatchObject({ posted_rows: 2, error_rows: 2 });
    const g = (await query("select code, name, relationship_manager_id, city, contact_preference, approval_status from family_group where code ~ '^FGM[0-9]$' order by code")).rows;
    expect(g).toEqual([
      { code: 'FGM1', name: 'Meridian Family', relationship_manager_id: rm.id, city: 'Pune', contact_preference: 'email', approval_status: 'approved' },
      { code: 'FGM2', name: 'Northfield Family', relationship_manager_id: null, city: null, contact_preference: null, approval_status: 'approved' },
    ]);

    const owners = await loadApproved(ops, checker, 'owners', csvOf([
      ['Owner code', 'Owner name', 'Family group', 'Kind', 'PAN', 'DOB', 'Head'],
      ['OWM1', 'Asha Meridian', 'FGM1', 'Individual', 'AAAAA0000A', '14/02/1975', 'yes'],
      ['OWM2', 'Meridian Holdings', 'FGM1', 'company', '', '', 'n'],
      ['OWM3', 'No Family', '', '', '', '', ''],
      ['OWM4', 'Ghost Family', 'FGM9', '', '', '', ''],
    ]));
    expect(owners).toMatchObject({ posted_rows: 2, error_rows: 2 });
    expect(problems(await rowsOf(ops, owners.id, 'error'))).toEqual([[4, 'family_group: Required'], [5, 'family_group: Unknown family group "FGM9"']]);
    // tax ids are stored encrypted: read them back the way the application does
    const o = revealRows('owner', (await query("select o.code, o.kind, o.tax_id, o.date_of_birth, o.is_head_of_family, fg.code as family from owner o join family_group fg on fg.id = o.family_group_id where o.code ~ '^OWM[0-9]$' order by o.code")).rows);
    expect(o).toEqual([
      { code: 'OWM1', kind: 'individual', tax_id: 'AAAAA0000A', date_of_birth: '1975-02-14', is_head_of_family: true, family: 'FGM1' },
      { code: 'OWM2', kind: 'company', tax_id: null, date_of_birth: null, is_head_of_family: false, family: 'FGM1' },
    ]);

    const accounts = await loadApproved(ops, checker, 'accounts', csvOf([
      ['Account code', 'Account name', 'Owner', 'Strategy', 'Service type', 'Inception date', 'Lot method', 'Holding mode', 'Distributor share'],
      ['ACM1', 'Asha Meridian - Core', 'OWM1', strategyCode, 'Discretionary', '01/04/2025', 'FIFO', '', ''],
      ['ACM2', 'Meridian Holdings - Advisory', 'OWM2', '', 'advisory', '', 'average', '', ''],
      ['ACM3', 'Joint without holders', 'OWM1', '', '', '01/04/2025', '', 'joint', ''],
      ['ACM4', 'Bad share', 'OWM1', '', '', '', '', '', '150'],
      ['ACM5', 'No owner', '', '', '', '', '', '', ''],
    ]));
    expect(accounts).toMatchObject({ posted_rows: 2, error_rows: 3 });
    const errs = problems(await rowsOf(ops, accounts.id, 'error'));
    expect(errs).toEqual([
      [4, ': A joint account needs at least one joint holder before it can be activated'], // found while posting, not tied to one field
      [5, 'distributor_share_pct: Must be between 0 and 100'],
      [6, 'owner: Required'],
    ]);
    const a = (await query(
      `select a.code, a.status, a.approval_status, a.inception_date, a.service_type, a.lot_method, o.code as owner, s.code as strategy
       from account a join owner o on o.id = a.owner_id left join strategy s on s.id = a.strategy_id where a.code ~ '^ACM[0-9]$' order by a.code`)).rows;
    expect(a).toEqual([
      // approved with the batch, so active from its inception date
      { code: 'ACM1', status: 'active', approval_status: 'approved', inception_date: '2025-04-01', service_type: 'discretionary', lot_method: 'fifo', owner: 'OWM1', strategy: strategyCode },
      // no inception date yet: approved but still pending, as with the approve button
      { code: 'ACM2', status: 'pending', approval_status: 'approved', inception_date: null, service_type: 'advisory', lot_method: 'average', owner: 'OWM2', strategy: null },
    ]);
    const history = (await query("select h.status, h.effective_date, h.reason from account_status_history h join account a on a.id = h.account_id where a.code = 'ACM1'")).rows;
    expect(history).toEqual([{ status: 'active', effective_date: '2025-04-01', reason: 'Activated on approval' }]);

    const banks = await loadApproved(ops, checker, 'account_banks', csvOf([
      ['Account', 'Bank', 'Account number', 'Type', 'Primary'],
      ['ACM1', 'BNK01', '000111222333', 'Savings', 'Y'],
      ['ACM1', 'BNK01', '000111222444', 'current', 'Y'],
      ['ACM1', 'BNK99', '1', '', ''],
      ['ACM1', 'BNK01', '000111222333', '', ''],
    ]));
    expect(banks).toMatchObject({ posted_rows: 2, error_rows: 2 });
    const b = revealRows('account_bank', (await query("select ab.account_no, ab.kind, ab.is_default from account_bank ab join account a on a.id = ab.account_id where a.code = 'ACM1'")).rows)
      .sort((x, y) => x.account_no.localeCompare(y.account_no));
    // the second default took the flag from the first, as on the screen
    expect(b).toEqual([{ account_no: '000111222333', kind: 'savings', is_default: false }, { account_no: '000111222444', kind: 'current', is_default: true }]);

    const custody = await loadApproved(ops, checker, 'account_custody', csvOf([['Account', 'DP', 'Demat ID', 'Default'], ['ACM1', 'cus01', '1200000000012345', 'yes'], ['ACM9', 'CUS01', '1', '']]));
    expect(custody).toMatchObject({ posted_rows: 1, error_rows: 1 });
    const c = revealRows('account_custody', (await query("select ac.client_id, ac.is_default from account_custody ac join account a on a.id = ac.account_id where a.code = 'ACM1'")).rows);
    expect(c).toEqual([{ client_id: '1200000000012345', is_default: true }]);

    // An owner that now has accounts cannot be undone; the batch says which rows.
    const refused = await removeBatch(ops, checker, owners.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.map((d) => d.path)).toEqual(['row 2', 'row 3']);
    expect((await query("select count(*)::int as n from owner where code ~ '^OWM[0-9]$'")).rows[0].n).toBe(2);
    // The custody batch has nothing depending on it.
    expect((await removeBatch(ops, checker, custody.id)).status).toBe(200);
    expect((await query("select count(*)::int as n from account_custody ac join account a on a.id = ac.account_id where a.code = 'ACM1'")).rows[0].n).toBe(0);
  });

  it('leaves records pending when the template is set not to need approval', async () => {
    await query(`update import_template set options = '{"requires_approval": false}' where code = 'family_groups'`);
    try {
      const up = await uploadBatch(ops, 'family_groups', csvOf([['Code', 'Name'], ['FGP1', 'Unchecked Family']]));
      expect(up.body.requires_approval).toBe(false);
      expect((await ops.post(`/api/imports/batches/${up.body.id}/post`)).body.posted_rows).toBe(1);
      expect((await query("select approval_status, approved_by from family_group where code = 'FGP1'")).rows[0]).toEqual({ approval_status: 'pending', approved_by: null });
    } finally {
      await query(`update import_template set options = '{"requires_approval": true}' where code = 'family_groups'`);
    }
  });
});

describe('corporate_actions', () => {
  const file = () => csvOf([
    ['Security', 'Action', 'Ex date', 'Record date', 'Ratio new', 'Ratio held', 'Rate'],
    [sec, 'Bonus', '10/07/2025', '11/07/2025', '1', '2', ''],
    [sec, 'dividend', '15/07/2025', '', '', '', '2.50'],
    [sec, 'split', '20/07/2025', '', '', '', ''],
  ]);
  // The corporate-actions module's table when that module is installed in this database; otherwise a stand-in with a
  // subset of its columns, created here and dropped afterwards. The real table is never dropped.
  let standIn = false;
  beforeAll(async () => {
    const real = (await query("select to_regclass('public.corporate_action') as t")).rows[0].t;
    if (real) return;
    standIn = true;
    await query(`create table corporate_action (
      id bigint generated always as identity primary key, security_id bigint not null references security (id), kind text not null, ex_date date,
      record_date date, ratio_old numeric(24,6), ratio_new numeric(24,6), rate numeric(20,6), status text not null default 'draft',
      approval_status text not null default 'approved', created_by bigint)`);
  });
  afterAll(async () => {
    if (standIn) await query('drop table corporate_action');
  });

  it('reports that it is not available when the corporate actions module is not installed', async () => {
    const absent = vi.spyOn(corporateActionsProbe, 'tableExists').mockResolvedValue(false);
    try {
      const listed = (await ops.get('/api/imports/templates')).body.find((t) => t.code === 'corporate_actions');
      expect(listed).toMatchObject({ available: false });
      expect(listed.unavailable_reason).toMatch(/not available/);
      const up = await uploadBatch(ops, 'corporate_actions', file());
      expect(up.status).toBe(422);
      expect(up.body.error.message).toMatch(/Corporate actions are not available/);
    } finally {
      absent.mockRestore();
    }
  });

  it('creates drafts awaiting approval, writing only the columns the table has', async () => {
    expect((await ops.get('/api/imports/templates')).body.find((t) => t.code === 'corporate_actions')).toMatchObject({ available: true, unavailable_reason: null });
    const b = await loadApproved(ops, checker, 'corporate_actions', file());
    expect(b).toMatchObject({ posted_rows: 2, error_rows: 1 });
    expect(problems(await rowsOf(ops, b.id, 'error'))).toEqual([[4, 'ratio_num: Required for a split']]);
    const drafts = (await query('select kind, ex_date, record_date, ratio_new, ratio_old, rate, status, approval_status, created_by from corporate_action order by id')).rows;
    expect(drafts).toEqual([
      { kind: 'bonus', ex_date: '2025-07-10', record_date: '2025-07-11', ratio_new: '1.000000', ratio_old: '2.000000', rate: null, status: 'draft', approval_status: 'pending', created_by: ops.user.id },
      { kind: 'dividend', ex_date: '2025-07-15', record_date: null, ratio_new: null, ratio_old: null, rate: '2.500000', status: 'draft', approval_status: 'pending', created_by: ops.user.id },
    ]);
    await query("update corporate_action set status = 'approved', approval_status = 'approved' where kind = 'bonus'");
    expect((await removeBatch(ops, checker, b.id)).status).toBe(422); // one is no longer a draft
    expect((await query('select count(*)::int as n from corporate_action')).rows[0].n).toBe(2);
  });
});
