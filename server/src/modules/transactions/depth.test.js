// Levies broken out of taxes and the treatment of transaction tax, closed periods, matured and suspended
// securities, transfers between accounts, settlement dates and unsettled trades. Figures are worked by hand.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insert, query, withTx } from '../../db.js';
import {
  api, ledgerOf, loginAs, makeAccount, makeBond, makeExchange, makeSecurity, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { computeAmounts } from './engine.js';
import {
  amendTransaction, reverseTransaction, reverseTransfer, settlementDate, transferSecurities, unsettledTrades,
} from './service.js';

let base;
const db = { query };
const rows = async (sql, params) => (await query(sql, params)).rows;
const lotsOf = (accountId, securityId) => rows(`
  select acquired_date, open_date, quantity_remaining, cost_remaining from tax_lot where account_id = $1 and security_id = $2 order by acquired_date, id`, [accountId, securityId]);
const flowsOf = async (accountId) => (await rows('select amount from capital_flow where account_id = $1 order by id', [accountId])).map((r) => r.amount);
const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
const refusal = async (promise) => {
  try { await promise; } catch (err) { return err; }
  throw new Error('Expected a refusal');
};

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
});
afterAll(() => setParam('books_locked_through', ''));

describe('levies broken out of taxes', () => {
  const BUY = { code: 'BUY', name: 'Buy', qty_effect: 1, cash_effect: -1, lot_action: 'open' };
  const DIVIDEND = { code: 'DIVIDEND', name: 'Dividend received', qty_effect: 0, cash_effect: 1, lot_action: 'none', income_kind: 'dividend' };

  it('taxes default to the sum of the parts', () => {
    const a = computeAmounts(BUY, { quantity: '100', price: '200', brokerage: '20', stt: '20', stamp_duty: '3', gst: '3.60' }, { family: 'equity' });
    expect(a.taxes.toFixed(4)).toBe('26.6000');
    expect(a.consideration.toFixed(4)).toBe('-20046.6000'); // 20,000 + 20 + 26.60
  });

  it('a total given for taxes must cover the parts; the rest is other levies', () => {
    const a = computeAmounts(BUY, { quantity: '100', price: '200', taxes: '30', stt: '20', gst: '3.60' }, { family: 'equity' });
    expect(a.taxes.toFixed(4)).toBe('30.0000');
    expect(() => computeAmounts(BUY, { quantity: '100', price: '200', taxes: '20', stt: '20', gst: '3.60' }, { family: 'equity' })).toThrow(/less than/);
  });

  it('are refused on anything that is not a purchase or sale', () => {
    expect(() => computeAmounts(DIVIDEND, { gross_amount: '500', stt: '1' }, { family: 'equity' })).toThrow(/apply only to purchases and sales/);
    expect(() => computeAmounts(BUY, { quantity: '1', price: '1', stt: '-1' }, { family: 'equity' })).toThrow(/negative/);
  });
});

describe('transaction tax charged to expense', () => {
  it('stays out of cost and out of the proceeds a gain is measured on', async () => {
    const account = await makeAccount({ stt_treatment: 'expense' });
    const security = await makeSecurity();
    const buy = await postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-06', quantity: '100', price: '200', brokerage: '20', stt: '20', stamp_duty: '3', gst: '3.60' });
    expect(buy.txn).toMatchObject({ taxes: '26.6000', stt: '20.0000', stamp_duty: '3.0000', gst: '3.6000', stt_treatment: 'expense', net_amount: '-20046.6000' });
    // cost = 20,000 + 20 brokerage + 3 stamp duty + 3.60 GST; the 20 of transaction tax is an expense
    expect(buy.lots[0].cost_total).toBe('20026.6000');
    expect(await ledgerOf(buy.txn.id)).toEqual({ INVESTMENTS: '20026.6000', STT: '20.0000', BANK: '-20046.6000' });

    const sell = await postTxn({ account_id: account.id, type: 'SELL', security_id: security.id, trade_date: '2025-02-06', quantity: '40', price: '250', brokerage: '10', stt: '10', gst: '1.80' });
    expect(sell.txn.net_amount).toBe('9978.2000'); // 10,000 - 10 - 11.80
    // proceeds for gain = 9,978.20 + 10 of tax expensed = 9,988.20; cost = 20,026.60 x 40/100 = 8,010.64
    expect(sell.closures[0]).toMatchObject({ proceeds: '9988.2000', cost: '8010.6400', gain: '1977.5600' });
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '9978.2000', STT: '10.0000', INVESTMENTS: '-8010.6400', REALIZED_GAIN: '-1977.5600' });
  });

  it('is part of cost by default, and an entry can say otherwise', async () => {
    const account = await makeAccount();
    const security = await makeSecurity();
    const buy = await postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-06', quantity: '100', price: '200', brokerage: '20', stt: '20', stamp_duty: '3', gst: '3.60' });
    expect(buy.txn.stt_treatment).toBe('cost');
    expect(buy.lots[0].cost_total).toBe('20046.6000');
    expect(await ledgerOf(buy.txn.id)).toEqual({ INVESTMENTS: '20046.6000', BANK: '-20046.6000' });
    const sell = await postTxn({ account_id: account.id, type: 'SELL', security_id: security.id, trade_date: '2025-02-06', quantity: '40', price: '250', brokerage: '10', stt: '10', gst: '1.80', stt_treatment: 'expense' });
    // cost 20,046.60 x 40/100 = 8,018.64; proceeds 9,988.20
    expect(sell.closures[0]).toMatchObject({ proceeds: '9988.2000', cost: '8018.6400', gain: '1969.5600' });
  });

  it('survives a reversal and a rebuild: the mirror carries the same parts', async () => {
    const account = await makeAccount({ stt_treatment: 'expense' });
    const security = await makeSecurity();
    const buy = await postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-06', quantity: '10', price: '100', stt: '1' });
    // A back-dated purchase makes the pair replay from the start.
    await postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-02', quantity: '10', price: '90', stt: '0.90' });
    expect((await lotsOf(account.id, security.id)).map((l) => l.cost_remaining)).toEqual(['900.0000', '1000.0000']);
    const { reversal } = await withTx((tx) => reverseTransaction(tx, buy.txn.id, null, 'Entered twice'));
    expect(reversal).toMatchObject({ stt: '1.0000', stt_treatment: 'expense', net_amount: '1001.0000' });
    const [{ net }] = await rows("select coalesce(sum(le.debit - le.credit), 0) as net from ledger_entry le join ledger_account la on la.id = le.ledger_account_id where la.code = 'STT' and le.account_id = $1", [account.id]);
    expect(net).toBe('0.9000');
  });
});

describe('closed periods', () => {
  it('nothing dated on or before the closing date can be posted, amended or reversed', async () => {
    const account = await makeAccount();
    const early = await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-05-15', gross_amount: '1000' });
    await setParam('books_locked_through', '2025-06-30');
    try {
      const posted = await refusal(postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-06-30', gross_amount: '500' }));
      expect(posted.status).toBe(422);
      expect(posted.message).toMatch(/closed up to 2025-06-30/);
      expect(posted.details[0].path).toBe('trade_date');
      const ok = await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-07-01', gross_amount: '500' });
      expect(ok.txn.status).toBe('posted');
      expect((await refusal(withTx((tx) => reverseTransaction(tx, early.txn.id, null, 'Wrong amount')))).status).toBe(422);
      expect((await refusal(withTx((tx) => amendTransaction(tx, early.txn.id, { trade_date: '2025-07-02', gross_amount: '900' }, null, 'Fix')))).status).toBe(422);
      // Moving a later transaction into the closed period is refused as well.
      expect((await refusal(withTx((tx) => amendTransaction(tx, ok.txn.id, { trade_date: '2025-06-01', gross_amount: '500' }, null, 'Fix')))).status).toBe(422);
      const [{ status }] = await rows('select status from txn where id = $1', [ok.txn.id]);
      expect(status).toBe('posted');
      const client = await api();
      expect((await client.get('/api/transactions/books-lock')).body).toEqual({ locked_through: '2025-06-30' });
    } finally {
      await setParam('books_locked_through', '');
    }
    const { reversal } = await withTx((tx) => reverseTransaction(tx, early.txn.id, null, 'Wrong amount'));
    expect(reversal.status).toBe('reversed');
  });
});

describe('matured, expired, suspended and delisted securities', () => {
  it('a position cannot be opened after maturity', async () => {
    const account = await makeAccount();
    const bond = await makeBond({ maturity_date: '2025-03-31' });
    const ok = await postTxn({ account_id: account.id, type: 'BUY', security_id: bond.id, trade_date: '2025-03-31', quantity: '5', price: '1000' });
    expect(ok.txn.status).toBe('posted');
    const late = await refusal(postTxn({ account_id: account.id, type: 'BUY', security_id: bond.id, trade_date: '2025-04-01', quantity: '5', price: '1000' }));
    expect(late.status).toBe(422);
    expect(late.message).toMatch(/matured on 2025-03-31/);
    // What is held can still be redeemed after the date.
    const out = await postTxn({ account_id: account.id, type: 'REDEMPTION', security_id: bond.id, trade_date: '2025-04-02', quantity: '5', price: '1000' });
    expect(out.closures).toHaveLength(1);
  });

  it('a suspended or delisted security cannot be bought, but can be received and sold', async () => {
    const account = await makeAccount();
    const security = await makeSecurity({ listing_status: 'suspended', listing_status_date: '2025-01-01' });
    const buy = await refusal(postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-02-03', quantity: '10', price: '50' }));
    expect(buy.status).toBe(422);
    expect(buy.message).toMatch(/is suspended and cannot be bought/);
    const received = await postTxn({ account_id: account.id, type: 'SEC_IN', security_id: security.id, trade_date: '2025-02-03', quantity: '10', price: '50' });
    expect(received.lots).toHaveLength(1);
    const sold = await postTxn({ account_id: account.id, type: 'SELL', security_id: security.id, trade_date: '2025-02-04', quantity: '10', price: '40' });
    expect(sold.closures[0].gain).toBe('-100.0000');
  });
});

describe('transfer between accounts', () => {
  it('carries each lot with its cost and acquisition date, with no gain, at transfer value for capital', async () => {
    const from = await makeAccount();
    const to = await makeAccount();
    const security = await makeSecurity();
    await postTxn({ account_id: from.id, type: 'BUY', security_id: security.id, trade_date: '2024-05-01', quantity: '100', price: '100' });
    await postTxn({ account_id: from.id, type: 'BUY', security_id: security.id, trade_date: '2024-08-01', quantity: '100', price: '150' });

    const t = await withTx((tx) => transferSecurities(tx, {
      from_account_id: from.id, to_account_id: to.id, security_id: security.id, trade_date: '2025-01-10', quantity: '150', price: '200', narration: 'Consolidating accounts',
    }));
    // first in, first out: all 100 of the first lot (cost 10,000) and 50 of the second (15,000 x 50/100 = 7,500)
    expect(t).toMatchObject({ quantity: '150.000000', cost: '17500.0000', value: '30000.0000' });
    expect(t.out.closures.map((c) => [c.quantity, c.cost, c.gain])).toEqual([['100.000000', '10000.0000', '0.0000'], ['50.000000', '7500.0000', '0.0000']]);
    expect(await ledgerOf(t.out.txn.id)).toEqual({ CAPITAL: '17500.0000', INVESTMENTS: '-17500.0000' });
    expect(await flowsOf(from.id)).toEqual(['-30000.0000']);
    expect(await flowsOf(to.id)).toEqual(['20000.0000', '10000.0000']);
    expect(await lotsOf(from.id, security.id)).toEqual([
      { acquired_date: '2024-05-01', open_date: '2024-05-01', quantity_remaining: '0.000000', cost_remaining: '0.0000' },
      { acquired_date: '2024-08-01', open_date: '2024-08-01', quantity_remaining: '50.000000', cost_remaining: '7500.0000' },
    ]);
    expect(await lotsOf(to.id, security.id)).toEqual([
      { acquired_date: '2024-05-01', open_date: '2025-01-10', quantity_remaining: '100.000000', cost_remaining: '10000.0000' },
      { acquired_date: '2024-08-01', open_date: '2025-01-10', quantity_remaining: '50.000000', cost_remaining: '7500.0000' },
    ]);

    // A later sale in the receiving account uses the carried cost and the original holding period.
    const sale = await postTxn({ account_id: to.id, type: 'SELL', security_id: security.id, trade_date: '2025-06-02', quantity: '100', price: '210' });
    expect(sale.closures[0]).toMatchObject({ cost: '10000.0000', gain: '11000.0000', term: 'long', holding_days: 397 });

    // One side cannot be undone alone, and the transfer cannot be undone while that sale depends on it.
    expect((await refusal(withTx((tx) => reverseTransaction(tx, t.in[0].txn.id, null, 'Mistake')))).message).toMatch(/one side of a transfer/);
    expect((await refusal(withTx((tx) => reverseTransfer(tx, t.transfer_ref, null, 'Mistake')))).status).toBe(422);
    expect((await rows('select status from txn where id = $1', [t.out.txn.id]))[0].status).toBe('posted');

    await withTx((tx) => reverseTransaction(tx, sale.txn.id, null, 'Sale cancelled'));
    const undone = await withTx((tx) => reverseTransfer(tx, t.transfer_ref, null, 'Sent to the wrong account'));
    expect(undone.reversed).toHaveLength(3);
    expect((await lotsOf(from.id, security.id)).map((l) => [l.quantity_remaining, l.cost_remaining])).toEqual([['100.000000', '10000.0000'], ['100.000000', '15000.0000']]);
    expect(await lotsOf(to.id, security.id)).toEqual([]);
    expect((await refusal(withTx((tx) => reverseTransfer(tx, t.transfer_ref, null, 'Again')))).message).toMatch(/already been reversed/);
  });

  it('refuses the same account twice, more than is held, and leaves nothing behind', async () => {
    const from = await makeAccount();
    const to = await makeAccount({ status: 'suspended' });
    const security = await makeSecurity();
    await postTxn({ account_id: from.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-02', quantity: '10', price: '100' });
    const input = { from_account_id: from.id, to_account_id: from.id, security_id: security.id, trade_date: '2025-01-10', quantity: '5', price: '100' };
    expect((await refusal(withTx((tx) => transferSecurities(tx, input)))).message).toMatch(/two different accounts/);
    const other = await makeAccount();
    expect((await refusal(withTx((tx) => transferSecurities(tx, { ...input, to_account_id: other.id, quantity: '11' })))).message).toMatch(/exceeds the quantity held/);
    // The receiving account is suspended: the transfer out is undone with it.
    const closed = await refusal(withTx((tx) => transferSecurities(tx, { ...input, to_account_id: to.id })));
    expect(closed.message).toMatch(/receiving account could not take the transfer/);
    expect(closed.details[0].path).toBe('to_account_id');
    expect((await lotsOf(from.id, security.id))[0].quantity_remaining).toBe('10.000000');
    expect((await refusal(withTx((tx) => transferSecurities(tx, { ...input, to_account_id: other.id, quantity: '0' })))).status).toBe(400);
  });

  it('through the API: write roles only, and both accounts must be visible', async () => {
    const from = await makeAccount();
    const to = await makeAccount();
    const security = await makeSecurity();
    await postTxn({ account_id: from.id, type: 'BUY', security_id: security.id, trade_date: '2025-01-02', quantity: '10', price: '100' });
    const body = { from_account_id: from.id, to_account_id: to.id, security_id: security.id, trade_date: '2025-01-10', quantity: '4', price: '120' };
    const viewer = await loginAs('viewer');
    expect((await viewer.post('/api/transactions/transfer', body)).status).toBe(403);
    const ops = await loginAs('operations');
    const res = await ops.post('/api/transactions/transfer', body);
    expect(res.status).toBe(201);
    expect(res.body.in).toHaveLength(1);
    expect(res.body.out.txn.narration).toBe(`Transfer to account ${to.code}`);
    // A user limited to the first account's family cannot write to the second.
    const scoped = await loginAs('operations');
    await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: from.id });
    expect((await scoped.post('/api/transactions/transfer', body)).status).toBe(404);
    expect((await scoped.post('/api/transactions/transfer/reverse', { transfer_ref: res.body.transfer_ref, reason: 'x' })).status).toBe(404);
    expect((await ops.post('/api/transactions/transfer/reverse', { transfer_ref: res.body.transfer_ref })).status).toBe(400);
    const undone = await ops.post('/api/transactions/transfer/reverse', { transfer_ref: res.body.transfer_ref, reason: 'Entered for the wrong client' });
    expect(undone.status).toBe(200);
    expect(undone.body.reversed).toHaveLength(2);
  });
});

describe('settlement', () => {
  it('counts business days by instrument, skipping weekends and holidays; a calendar entry wins', async () => {
    const share = await makeSecurity();
    const fund = await makeSecurity({ subtype: 'MF_EQ_OPEN', fund_option: 'growth' });
    const exchange = await makeExchange();
    // Friday 10 January 2025: shares settle the next business day, funds two business days on.
    expect(await settlementDate(db, { trade_date: '2025-01-10', security_id: share.id })).toEqual({ settle_date: '2025-01-13', days: 1, basis: 'cycle' });
    expect(await settlementDate(db, { trade_date: '2025-01-10', security_id: fund.id })).toEqual({ settle_date: '2025-01-14', days: 2, basis: 'cycle' });
    expect((await settlementDate(db, { trade_date: '2025-01-10' })).settle_date).toBe('2025-01-13');
    // Monday the 13th is a holiday on this exchange only.
    await insert(db, 'holiday', { exchange_id: exchange.id, date: '2025-01-13', description: 'Exchange holiday' });
    expect((await settlementDate(db, { trade_date: '2025-01-10', security_id: share.id, exchange_id: exchange.id })).settle_date).toBe('2025-01-14');
    expect((await settlementDate(db, { trade_date: '2025-01-10', security_id: share.id })).settle_date).toBe('2025-01-13');
    // A security can have its own cycle.
    const own = await makeSecurity({ settlement_days: 0 });
    expect((await settlementDate(db, { trade_date: '2025-01-10', security_id: own.id })).settle_date).toBe('2025-01-10');
    await insert(db, 'settlement_calendar', { exchange_id: exchange.id, trade_date: '2025-01-10', settlement_date: '2025-01-16' });
    expect(await settlementDate(db, { trade_date: '2025-01-10', security_id: share.id, exchange_id: exchange.id })).toEqual({ settle_date: '2025-01-16', days: null, basis: 'calendar' });

    const client = await loginAs('viewer');
    const res = await client.get('/api/transactions/settlement-date', { trade_date: '2025-01-10', security_id: fund.id });
    expect(res.body.settle_date).toBe('2025-01-14');
    expect((await client.get('/api/transactions/settlement-date', { trade_date: 'soon' })).status).toBe(400);
    expect((await client.get('/api/transactions/settlement-date', { trade_date: '2025-01-10', security_id: 'x' })).status).toBe(400);
  });

  it('lists trades done but not yet settled, with the cash still to move', async () => {
    const account = await makeAccount();
    const security = await makeSecurity();
    await postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: '2025-02-03', settle_date: '2025-02-04', quantity: '10', price: '100' });
    await postTxn({ account_id: account.id, type: 'SELL', security_id: security.id, trade_date: '2025-02-03', settle_date: '2025-02-05', quantity: '4', price: '110' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-02-03', gross_amount: '5000' });
    const open = await unsettledTrades(db, [account.id], '2025-02-03');
    expect(open.totals).toEqual({ cash_to_receive: '440.0000', cash_to_pay: '-1000.0000', net: '-560.0000', trades: 2 });
    expect((await unsettledTrades(db, [account.id], '2025-02-04')).totals).toMatchObject({ cash_to_receive: '440.0000', cash_to_pay: '0.0000', trades: 1 });
    expect((await unsettledTrades(db, [account.id], '2025-02-05')).rows).toEqual([]);
    const client = await api();
    const res = await client.get('/api/transactions/unsettled', { scope_kind: 'account', scope_id: account.id, as_of: '2025-02-03' });
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r) => r.type_code)).toEqual(['BUY', 'SELL']);
  });
});

describe('entry through the API', () => {
  it('takes the parts of taxes and the treatment, and shows them on the transaction', async () => {
    const client = await api();
    const res = await client.post('/api/transactions', {
      account_id: base.account.id, type: 'BUY', security_id: base.equity.id, trade_date: '2025-03-03', quantity: '10', price: '100', stt: '1', stamp_duty: '0.15', stt_treatment: 'expense',
    });
    expect(res.status).toBe(201);
    expect(res.body.txn).toMatchObject({ taxes: '1.1500', stt: '1.0000', stamp_duty: '0.1500', stt_treatment: 'expense' });
    expect(res.body.lots[0].cost_total).toBe('1000.1500');
    const bad = await client.post('/api/transactions', { account_id: base.account.id, type: 'BUY', security_id: base.equity.id, trade_date: '2025-03-03', quantity: '10', price: '100', stt_treatment: 'later' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toBe('stt_treatment');
    const carry = await client.post('/api/transactions', { account_id: base.account.id, type: 'BUY', security_id: base.equity.id, trade_date: '2025-03-03', quantity: '10', price: '100', carry_cost: true });
    expect(carry.status).toBe(422);
  });
});
