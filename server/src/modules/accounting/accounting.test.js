import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import {
  api, makeAccount, makeBond, makeFamilyGroup, makeOwner, makePrice, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { reverseTransaction } from '../transactions/service.js';
import {
  balanceSheet, bankBook, capitalRegister, expenses, income, openLots, profitLoss, realizedGains, securityLedger, trialBalance,
} from './books.js';

const db = { query };
const pick = (list, ...keys) => list.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
let group; let a; let b; let equity; let bond; let sell;

// Account A (FIFO)                                             cash after
//  05-01 DEPOSIT 100000                                         100000
//  05-02 BUY equity 100 @ 10, brokerage 10 (cost 1010)           98990
//  05-10 BUY equity 100 @ 12 (cost 1200)                         97790
//  05-15 BUY bond 10 @ 1000, accrued interest 250 (cost 10000)   87540
//  06-01 SELL equity 150 @ 15, brokerage 15 (net 2235)           89775   cost 1010 + 600 = 1610, gain 625
//  06-05 DIVIDEND 200, tax deducted 20 (net 180)                 89955
//  06-10 MGMT_FEE 500 + tax 90                                   89365
//  06-15 WITHDRAWAL 10000                                        79365
//  06-20 EXPENSE 100                                             79265
//  06-21 EXPENSE 77, then reversed                               79265
//  07-01 INTEREST 400 on the bond (250 repays the receivable)    79665
// Account B, same family group: 05-03 DEPOSIT 50000; 05-04 BUY equity 10 @ 11 -> cash 49890
beforeAll(async () => {
  await resetDb();
  const base = await seedBasics();
  equity = base.equity;
  bond = await makeBond();
  group = await makeFamilyGroup({ name: 'Meridian Family' });
  a = await makeAccount({ owner_id: (await makeOwner({ family_group_id: group.id })).id, name: 'Account A' });
  b = await makeAccount({ owner_id: (await makeOwner({ family_group_id: group.id })).id, name: 'Account B' });
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  await post(a, 'DEPOSIT', '2024-05-01', { gross_amount: '100000' });
  await post(a, 'BUY', '2024-05-02', { security_id: equity.id, quantity: '100', price: '10', brokerage: '10' });
  await post(a, 'BUY', '2024-05-10', { security_id: equity.id, quantity: '100', price: '12' });
  await post(a, 'BUY', '2024-05-15', { security_id: bond.id, quantity: '10', price: '1000', accrued_interest: '250' });
  sell = await post(a, 'SELL', '2024-06-01', { security_id: equity.id, quantity: '150', price: '15', brokerage: '15' });
  await post(a, 'DIVIDEND', '2024-06-05', { security_id: equity.id, gross_amount: '200', taxes: '20' });
  await post(a, 'MGMT_FEE', '2024-06-10', { gross_amount: '500', taxes: '90', source: 'fee' });
  await post(a, 'WITHDRAWAL', '2024-06-15', { gross_amount: '10000' });
  await post(a, 'EXPENSE', '2024-06-20', { gross_amount: '100', narration: 'Audit fee' });
  const wrong = await post(a, 'EXPENSE', '2024-06-21', { gross_amount: '77' });
  await withTx((tx) => reverseTransaction(tx, wrong.txn.id, null, 'Posted to the wrong account'));
  await post(a, 'INTEREST', '2024-07-01', { security_id: bond.id, gross_amount: '400' });
  await post(b, 'DEPOSIT', '2024-05-03', { gross_amount: '50000' });
  await post(b, 'BUY', '2024-05-04', { security_id: equity.id, quantity: '10', price: '11' });
  await makePrice(equity.id, '2024-06-28', '16');
});

describe('books for one account', () => {
  it('trial balance balances after a mixed sequence', async () => {
    const tb = await trialBalance(db, [a.id], '2024-07-31');
    expect(Object.fromEntries(tb.rows.map((r) => [r.code, r.debit !== '0.0000' ? r.debit : `-${r.credit}`]))).toEqual({
      BANK: '79665.0000', INVESTMENTS: '10600.0000', TDS_RECEIVABLE: '20.0000', CAPITAL: '-90000.0000', REALIZED_GAIN: '-625.0000',
      DIVIDEND_INCOME: '-200.0000', INTEREST_INCOME: '-150.0000', MGMT_FEE: '590.0000', OTHER_EXPENSE: '100.0000',
    });
    expect(tb.totals).toEqual({ debit: '90975.0000', credit: '90975.0000', difference: '0.0000' });
    // Mid-way, with the accrued interest still receivable.
    const mid = await trialBalance(db, [a.id], '2024-05-31');
    expect(mid.rows.find((r) => r.code === 'RECEIVABLE').debit).toBe('250.0000');
    expect(mid.totals.difference).toBe('0.0000');
  });

  it('profit and loss and balance sheet agree', async () => {
    const pl = await profitLoss(db, [a.id], '2024-05-01', '2024-07-31');
    expect(pl.totals).toEqual({ income: '975.0000', expenses: '690.0000', net_profit: '285.0000' });
    expect((await profitLoss(db, [a.id], '2024-07-01', '2024-07-31')).totals).toEqual({ income: '150.0000', expenses: '0.0000', net_profit: '150.0000' });
    const bs = await balanceSheet(db, [a.id], '2024-07-31');
    expect(bs.totals).toEqual({
      assets: '90285.0000', liabilities: '0.0000', capital: '90000.0000', surplus: '285.0000', liabilities_and_capital: '90285.0000', difference: '0.0000',
    });
    // 50 shares at 16 = 800 against cost 600; the bond has no price and is carried at cost 10000.
    expect(bs.memo).toEqual({ investments_at_cost: '10600.0000', investments_market_value: '10800.0000', unrealized_gain: '200.0000' });
    expect(bs.rows.find((r) => r.code === 'INVESTMENTS').amount).toBe('10600.0000');
  });

  it('bank book has opening, running and closing balances', async () => {
    const book = await bankBook(db, [a.id], '2024-06-01', '2024-06-30');
    expect(book.totals).toEqual({ opening: '87540.0000', receipts: '2415.0000', payments: '10690.0000', closing: '79265.0000' });
    expect(pick(book.rows, 'date', 'type_code', 'receipt', 'payment', 'balance')).toEqual([
      { date: '2024-06-01', type_code: 'SELL', receipt: '2235.0000', payment: '0.0000', balance: '89775.0000' },
      { date: '2024-06-05', type_code: 'DIVIDEND', receipt: '180.0000', payment: '0.0000', balance: '89955.0000' },
      { date: '2024-06-10', type_code: 'MGMT_FEE', receipt: '0.0000', payment: '590.0000', balance: '89365.0000' },
      { date: '2024-06-15', type_code: 'WITHDRAWAL', receipt: '0.0000', payment: '10000.0000', balance: '79365.0000' },
      { date: '2024-06-20', type_code: 'EXPENSE', receipt: '0.0000', payment: '100.0000', balance: '79265.0000' },
    ]);
    expect(book.groups).toHaveLength(1);
  });

  it('security ledger shows quantity and cost movements with running balances', async () => {
    const full = await securityLedger(db, [a.id], equity.id, '2024-05-01', '2024-06-30');
    expect(pick(full.rows, 'date', 'quantity_in', 'quantity_out', 'cost_change', 'realized_gain', 'quantity_balance', 'cost_balance')).toEqual([
      { date: '2024-05-02', quantity_in: '100.000000', quantity_out: '0.000000', cost_change: '1010.0000', realized_gain: '0.0000', quantity_balance: '100.000000', cost_balance: '1010.0000' },
      { date: '2024-05-10', quantity_in: '100.000000', quantity_out: '0.000000', cost_change: '1200.0000', realized_gain: '0.0000', quantity_balance: '200.000000', cost_balance: '2210.0000' },
      { date: '2024-06-01', quantity_in: '0.000000', quantity_out: '150.000000', cost_change: '-1610.0000', realized_gain: '625.0000', quantity_balance: '50.000000', cost_balance: '600.0000' },
    ]);
    const june = await securityLedger(db, [a.id], equity.id, '2024-06-01', '2024-06-30');
    expect(june.groups[0]).toMatchObject({ opening_quantity: '200.000000', opening_cost: '2210.0000', closing_quantity: '50.000000', closing_cost: '600.0000' });
    const all = await securityLedger(db, [a.id], null, '2024-05-01', '2024-06-30');
    expect(all.groups).toHaveLength(2);
    expect(all.totals).toMatchObject({ quantity_in: '210.000000', quantity_out: '150.000000', cost_in: '12210.0000', cost_out: '1610.0000', realized_gain: '625.0000' });
  });

  it('capital register runs contributed capital', async () => {
    const reg = await capitalRegister(db, [a.id], '2024-05-01', '2024-07-31');
    expect(pick(reg.rows, 'date', 'type_code', 'capital_in', 'capital_out', 'balance')).toEqual([
      { date: '2024-05-01', type_code: 'DEPOSIT', capital_in: '100000.0000', capital_out: '0.0000', balance: '100000.0000' },
      { date: '2024-06-15', type_code: 'WITHDRAWAL', capital_in: '0.0000', capital_out: '10000.0000', balance: '90000.0000' },
    ]);
    expect((await capitalRegister(db, [a.id], '2024-06-01', '2024-06-30')).totals).toEqual({ opening: '100000.0000', capital_in: '0.0000', capital_out: '10000.0000', closing: '90000.0000' });
  });

  it('open lots as of a date, before and after the sale', async () => {
    const before = await openLots(db, [a.id], '2024-05-31');
    expect(pick(before.rows.filter((r) => r.security_id === equity.id), 'open_date', 'quantity', 'cost')).toEqual([
      { open_date: '2024-05-02', quantity: '100.000000', cost: '1010.0000' },
      { open_date: '2024-05-10', quantity: '100.000000', cost: '1200.0000' },
    ]);
    const after = await openLots(db, [a.id], '2024-06-30');
    expect(pick(after.rows, 'security_id', 'open_date', 'quantity', 'cost', 'price', 'market_value', 'unrealized_gain', 'holding_days', 'term')).toEqual([
      { security_id: equity.id, open_date: '2024-05-10', quantity: '50.000000', cost: '600.0000', price: '16.000000', market_value: '800.0000', unrealized_gain: '200.0000', holding_days: 51, term: 'short' },
      { security_id: bond.id, open_date: '2024-05-15', quantity: '10.000000', cost: '10000.0000', price: null, market_value: '10000.0000', unrealized_gain: '0.0000', holding_days: 46, term: 'short' },
    ]);
    expect(after.totals).toEqual({ cost: '10600.0000', market_value: '10800.0000', unrealized_gain: '200.0000', short_term_gain: '200.0000', long_term_gain: '0.0000' });
  });

  it('realized gains list each closure and split short and long term', async () => {
    const rg = await realizedGains(db, [a.id], '2024-06-01', '2024-06-30');
    // proceeds 2235 split 100:50 -> 1490 and 745
    expect(pick(rg.rows, 'buy_date', 'sell_date', 'quantity', 'cost', 'proceeds', 'gain', 'holding_days', 'term', 'close_txn_id')).toEqual([
      { buy_date: '2024-05-02', sell_date: '2024-06-01', quantity: '100.000000', cost: '1010.0000', proceeds: '1490.0000', gain: '480.0000', holding_days: 30, term: 'short', close_txn_id: sell.txn.id },
      { buy_date: '2024-05-10', sell_date: '2024-06-01', quantity: '50.000000', cost: '600.0000', proceeds: '745.0000', gain: '145.0000', holding_days: 22, term: 'short', close_txn_id: sell.txn.id },
    ]);
    expect(rg.totals).toEqual({ cost: '1610.0000', proceeds: '2235.0000', gain: '625.0000', short_term_gain: '625.0000', long_term_gain: '0.0000' });
    expect((await realizedGains(db, [a.id], '2024-07-01', '2024-07-31')).rows).toEqual([]);
  });

  it('income and expense registers', async () => {
    const inc = await income(db, [a.id], '2024-05-01', '2024-07-31');
    expect(pick(inc.rows, 'date', 'kind', 'gross', 'tds', 'net')).toEqual([
      { date: '2024-06-05', kind: 'dividend', gross: '200.0000', tds: '20.0000', net: '180.0000' },
      { date: '2024-07-01', kind: 'interest', gross: '400.0000', tds: '0.0000', net: '400.0000' },
    ]);
    expect(inc.totals).toEqual({ gross: '600.0000', tds: '20.0000', charges: '0.0000', net: '580.0000', by_kind: { dividend: '200.0000', interest: '400.0000', other: '0.0000' } });
    expect((await income(db, [a.id], '2024-05-01', '2024-07-31', 'dividend')).rows).toHaveLength(1);
    const exp = await expenses(db, [a.id], '2024-05-01', '2024-07-31');
    expect(pick(exp.rows, 'type_code', 'amount', 'taxes', 'total')).toEqual([
      { type_code: 'MGMT_FEE', amount: '500.0000', taxes: '90.0000', total: '590.0000' },
      { type_code: 'EXPENSE', amount: '100.0000', taxes: '0.0000', total: '100.0000' },
    ]);
    expect(exp.totals).toMatchObject({ total: '690.0000', by_kind: { management_fee: '590.0000', other: '100.0000', tax: '0.0000' } });
  });
});

describe('coverage by family group aggregates both accounts', () => {
  it('service functions take the resolved account list', async () => {
    const ids = await resolveAccounts(db, null, 'family_group', group.id);
    expect(ids).toEqual([a.id, b.id]);
    const book = await bankBook(db, ids, '2024-06-01', '2024-06-30');
    expect(book.groups.map((g) => g.closing)).toEqual(['79265.0000', '49890.0000']);
    expect(book.totals).toEqual({ opening: '137430.0000', receipts: '2415.0000', payments: '10690.0000', closing: '129155.0000' });
    expect((await capitalRegister(db, ids, '2024-05-01', '2024-07-31')).totals.closing).toBe('140000.0000');
    const tb = await trialBalance(db, ids, '2024-07-31');
    expect(tb.rows.find((r) => r.code === 'BANK').debit).toBe('129555.0000');
    expect(tb.rows.find((r) => r.code === 'INVESTMENTS').debit).toBe('10710.0000');
    expect(tb.totals.difference).toBe('0.0000');
    expect((await balanceSheet(db, ids, '2024-07-31')).totals.difference).toBe('0.0000');
  });

  it('routes resolve coverage and validate dates', async () => {
    const admin = await api();
    const scope = { scope_kind: 'family_group', scope_id: group.id };
    const range = { ...scope, from: '2024-05-01', to: '2024-07-31' };
    const bank = await admin.get('/api/accounting/bank-book', range);
    expect(bank.status).toBe(200);
    expect(bank.body.totals.closing).toBe('129555.0000');
    expect(bank.body.columns.length).toBeGreaterThan(5);
    expect((await admin.get('/api/accounting/security-ledger', { ...range, security_id: equity.id })).body.groups).toHaveLength(2);
    expect((await admin.get('/api/accounting/capital-register', range)).body.totals.closing).toBe('140000.0000');
    expect((await admin.get('/api/accounting/realized-gains', range)).body.totals.gain).toBe('625.0000');
    expect((await admin.get('/api/accounting/profit-loss', range)).body.totals.net_profit).toBe('285.0000');
    expect((await admin.get('/api/accounting/income', { ...range, kind: 'interest' })).body.totals.gross).toBe('400.0000');
    expect((await admin.get('/api/accounting/expenses', range)).body.totals.total).toBe('690.0000');
    const lots = await admin.get('/api/accounting/open-lots', { ...scope, as_of: '2024-06-30' });
    expect(lots.body.rows).toHaveLength(3);
    expect(lots.body.as_of).toBe('2024-06-30');
    expect((await admin.get('/api/accounting/trial-balance', { ...scope, as_of: '2024-07-31' })).body.totals.difference).toBe('0.0000');
    expect((await admin.get('/api/accounting/balance-sheet', { scope_kind: 'account', scope_id: a.id, as_of: '2024-07-31' })).body.totals.assets).toBe('90285.0000');
    // as_of defaults to the firm's processing date (2025-03-31 in the seed)
    expect((await admin.get('/api/accounting/trial-balance', scope)).body.as_of).toBe('2025-03-31');

    expect((await admin.get('/api/accounting/bank-book', scope)).status).toBe(400);
    expect((await admin.get('/api/accounting/income', { ...range, kind: 'rent' })).status).toBe(400);
    expect((await admin.get('/api/accounting/trial-balance', { scope_kind: 'family_group' })).status).toBe(400);
    expect((await admin.get('/api/accounting/open-lots', { ...scope, as_of: 'yesterday' })).status).toBe(400);

    // security_id limits open lots and realized gains (rows and totals) to one security.
    const bondLots = await admin.get('/api/accounting/open-lots', { ...scope, as_of: '2024-06-30', security_id: bond.id });
    expect(bondLots.body.rows.map((r) => [r.account_id, r.security_id, r.cost])).toEqual([[a.id, bond.id, '10000.0000']]);
    expect(bondLots.body.totals).toMatchObject({ cost: '10000.0000', market_value: '10000.0000', unrealized_gain: '0.0000' });
    const equityLots = await admin.get('/api/accounting/open-lots', { ...scope, as_of: '2024-06-30', security_id: equity.id });
    expect(equityLots.body.rows.map((r) => [r.account_id, r.quantity])).toEqual([[a.id, '50.000000'], [b.id, '10.000000']]);
    expect(equityLots.body.totals.cost).toBe('710.0000'); // 600 + 110
    expect((await admin.get('/api/accounting/realized-gains', { ...range, security_id: equity.id })).body.totals).toMatchObject({ cost: '1610.0000', gain: '625.0000' });
    const none = await admin.get('/api/accounting/realized-gains', { ...range, security_id: bond.id });
    expect(none.body.rows).toEqual([]);
    expect(none.body.totals).toMatchObject({ cost: '0.0000', proceeds: '0.0000', gain: '0.0000' });
    for (const path of ['open-lots', 'realized-gains', 'security-ledger']) {
      const bad = await admin.get(`/api/accounting/${path}`, { ...range, as_of: '2024-06-30', security_id: 'alpha' });
      expect(bad.status).toBe(400);
      expect(bad.body.error.details).toEqual([{ path: 'security_id', message: 'Must be a record id' }]);
    }
  });
});
