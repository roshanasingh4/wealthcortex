import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../db.js';
import {
  api, ledgerOf, loginAs, makeAccount, makeBond, makeExchange, makeFuture, makeSecurity, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { computeAmounts, holdingRule, longTermOn, selectLots, termOf } from './engine.js';
import { D } from '../../lib/money.js';
import {
  amendTransaction, getTransaction, listTransactions, postTransaction, postTransactions, previewTransaction, rebuildLots, reverseTransaction, reverseTransactions,
} from './service.js';

let base;
let equity;

const rows = async (sql, params) => (await query(sql, params)).rows;
const lotsOf = (accountId, securityId) => rows(`
  select id, open_txn_id, open_date, acquired_date, side, quantity_open, quantity_remaining, cost_per_unit, cost_total, cost_remaining
  from tax_lot where account_id = $1 and security_id = $2 order by open_date, open_txn_id`, [accountId, securityId]);
const closuresOf = (txnId) => rows(`
  select c.quantity, c.proceeds, c.cost, c.gain, c.holding_days, c.term, l.open_date, l.open_txn_id
  from lot_closure c join tax_lot l on l.id = c.tax_lot_id where c.close_txn_id = $1 order by l.open_date, l.open_txn_id`, [txnId]);
const cashOf = async (accountId) => (await rows("select coalesce(sum(net_amount), 0) as c from txn where account_id = $1 and status = 'posted'", [accountId]))[0].c;
const flowsOf = async (accountId) => (await rows('select amount from capital_flow where account_id = $1 order by id', [accountId])).map((r) => r.amount);
const pick = (list, ...keys) => list.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));

/** A fresh account and a helper that posts into it against one security. */
async function book(accountOptions = {}, security = equity) {
  const account = await makeAccount(accountOptions);
  const post = (type, trade_date, o = {}) => postTxn({ account_id: account.id, type, security_id: security.id, trade_date, ...o });
  return { account, post, security };
}

beforeAll(async () => {
  await resetDb();
  base = await seedBasics();
  equity = base.equity;
});

describe('amount rules (pure)', () => {
  const BUY = { code: 'BUY', name: 'Buy', family: 'equity', qty_effect: 1, cash_effect: -1, lot_action: 'open', capital_treatment: 'cash' };
  const SELL = { code: 'SELL', name: 'Sell', family: 'equity', qty_effect: -1, cash_effect: 1, lot_action: 'close', capital_treatment: 'cash' };

  it('buy: net cash out = gross + all charges + accrued interest', () => {
    const a = computeAmounts(BUY, { quantity: '10', price: '1000', brokerage: '50', taxes: '12.5', other_charges: '2.5', accrued_interest: '250' }, { family: 'debt' });
    expect(a.gross.toFixed(4)).toBe('10000.0000');
    expect(a.consideration.toFixed(4)).toBe('-10315.0000');
  });

  it('sell: net cash in = gross - charges + accrued interest', () => {
    const a = computeAmounts(SELL, { quantity: '4', price: '1010', brokerage: '20', taxes: '5', accrued_interest: '60' }, { family: 'debt' });
    expect(a.consideration.toFixed(4)).toBe('4075.0000');
  });

  it('derivatives multiply by the contract multiplier', () => {
    const a = computeAmounts({ ...BUY, code: 'BUY_OPEN' }, { quantity: '2', price: '100' }, { family: 'future', multiplier: '50' });
    expect(a.gross.toFixed(4)).toBe('10000.0000');
  });

  it('derives gross from a net amount, and the price from gross', () => {
    const a = computeAmounts(BUY, { quantity: '100', net_amount: '-1015', brokerage: '10', taxes: '5' }, { family: 'equity' });
    expect(a.gross.toFixed(4)).toBe('1000.0000');
    expect(a.price.toFixed(6)).toBe('10.000000');
  });

  it('rejects a net amount that disagrees with gross by more than 0.01', () => {
    expect(() => computeAmounts(BUY, { quantity: '100', price: '10', brokerage: '10', net_amount: '1010.02' }, { family: 'equity' })).toThrow(/does not match/);
    expect(computeAmounts(BUY, { quantity: '100', price: '10', brokerage: '10', net_amount: '1010.01' }, { family: 'equity' }).consideration.toFixed(2)).toBe('-1010.00');
  });

  it('average selection consumes lots in proportion and never loses a unit to rounding', () => {
    const lot = (id, q) => ({ open_txn_id: id, open_date: '2024-05-01', acquired_date: '2024-05-01', quantity_remaining: D(q), cost_remaining: D(q) });
    const picks = selectLots([lot(1, '1'), lot(2, '1'), lot(3, '1')], D('1'), 'average');
    expect(picks.map((p) => p.quantity.toFixed(6))).toEqual(['0.333334', '0.333333', '0.333333']);
    expect(picks.reduce((s, p) => s.plus(p.quantity), D(0)).toFixed(6)).toBe('1.000000');
  });
});

describe('lot methods with exact cost and gain per closure', () => {
  // Buy 100 @ 10 (brokerage 10, taxes 5)  -> cost 1015.00
  // Buy 100 @ 12 (brokerage 12, taxes 6)  -> cost 1218.00
  // Sell 150 @ 15 (brokerage 20, taxes 10, other 5) -> gross 2250, proceeds for gain 2215
  async function twoBuysOneSell(lot_method) {
    const b = await book({ lot_method });
    const buy1 = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10', brokerage: '10', taxes: '5' });
    const buy2 = await b.post('BUY', '2024-05-10', { quantity: '100', price: '12', brokerage: '12', taxes: '6' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '150', price: '15', brokerage: '20', taxes: '10', other_charges: '5' });
    return { ...b, buy1, buy2, sell };
  }

  it('FIFO: oldest lot first; charges are in cost and reduce proceeds', async () => {
    const { account, buy1, buy2, sell } = await twoBuysOneSell('fifo');
    expect(buy1.txn.net_amount).toBe('-1015.0000');
    expect(buy1.lots[0]).toMatchObject({ cost_total: '1015.0000', cost_per_unit: '10.1500000000', quantity_remaining: '100.000000' });
    expect(await ledgerOf(buy2.txn.id)).toEqual({ INVESTMENTS: '1218.0000', BANK: '-1218.0000' });
    expect(sell.txn.net_amount).toBe('2215.0000');
    // lot 1: all 100, cost 1015, proceeds 2215 x 100/150 = 1476.6667, gain 461.6667
    // lot 2: 50 of 100, cost 609, proceeds 2215 - 1476.6667 = 738.3333, gain 129.3333
    expect(pick(await closuresOf(sell.txn.id), 'quantity', 'cost', 'proceeds', 'gain')).toEqual([
      { quantity: '100.000000', cost: '1015.0000', proceeds: '1476.6667', gain: '461.6667' },
      { quantity: '50.000000', cost: '609.0000', proceeds: '738.3333', gain: '129.3333' },
    ]);
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '2215.0000', INVESTMENTS: '-1624.0000', REALIZED_GAIN: '-591.0000' });
    expect(pick(await lotsOf(account.id, equity.id), 'quantity_remaining', 'cost_remaining')).toEqual([
      { quantity_remaining: '0.000000', cost_remaining: '0.0000' },
      { quantity_remaining: '50.000000', cost_remaining: '609.0000' },
    ]);
  });

  it('LIFO: newest lot first', async () => {
    const { sell } = await twoBuysOneSell('lifo');
    // lot 2: all 100, cost 1218, proceeds 1476.6667, gain 258.6667; lot 1: 50, cost 507.50, proceeds 738.3333, gain 230.8333
    expect(pick(await closuresOf(sell.txn.id), 'quantity', 'cost', 'proceeds', 'gain')).toEqual([
      { quantity: '50.000000', cost: '507.5000', proceeds: '738.3333', gain: '230.8333' },
      { quantity: '100.000000', cost: '1218.0000', proceeds: '1476.6667', gain: '258.6667' },
    ]);
    expect((await ledgerOf(sell.txn.id)).REALIZED_GAIN).toBe('-489.5000');
  });

  it('highest cost: dearest units first, regardless of date', async () => {
    const b = await book({ lot_method: 'highest_cost' });
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '12' }); // A 1200
    await b.post('BUY', '2024-05-10', { quantity: '100', price: '10' }); // B 1000
    await b.post('BUY', '2024-05-20', { quantity: '100', price: '11' }); // C 1100
    const sell = await b.post('SELL', '2024-06-01', { quantity: '150', price: '15' });
    // A: 100, cost 1200, proceeds 1500, gain 300; C: 50, cost 550, proceeds 750, gain 200; B untouched
    expect(pick(await closuresOf(sell.txn.id), 'open_date', 'quantity', 'cost', 'proceeds', 'gain')).toEqual([
      { open_date: '2024-05-01', quantity: '100.000000', cost: '1200.0000', proceeds: '1500.0000', gain: '300.0000' },
      { open_date: '2024-05-20', quantity: '50.000000', cost: '550.0000', proceeds: '750.0000', gain: '200.0000' },
    ]);
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining')).toEqual([
      { quantity_remaining: '0.000000' }, { quantity_remaining: '100.000000' }, { quantity_remaining: '50.000000' },
    ]);
  });

  it('average: every open lot is consumed in proportion, so cost sold = average cost', async () => {
    const b = await book({ lot_method: 'average' });
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' }); // 1000
    await b.post('BUY', '2024-05-10', { quantity: '300', price: '12' }); // 3600 -> 400 units, 4600, average 11.50
    const sell = await b.post('SELL', '2024-06-01', { quantity: '100', price: '15' });
    // 25 from lot 1 (cost 250, proceeds 375, gain 125), 75 from lot 2 (cost 900, proceeds 1125, gain 225); total cost 1150 = 100 x 11.50
    expect(pick(await closuresOf(sell.txn.id), 'quantity', 'cost', 'proceeds', 'gain')).toEqual([
      { quantity: '25.000000', cost: '250.0000', proceeds: '375.0000', gain: '125.0000' },
      { quantity: '75.000000', cost: '900.0000', proceeds: '1125.0000', gain: '225.0000' },
    ]);
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining', 'cost_remaining')).toEqual([
      { quantity_remaining: '75.000000', cost_remaining: '750.0000' },
      { quantity_remaining: '225.000000', cost_remaining: '2700.0000' },
    ]);
  });
});

describe('fixed income: accrued interest', () => {
  it('accrued interest paid is a receivable, not cost, and is offset when the coupon arrives', async () => {
    const bond = await makeBond();
    const b = await book({}, bond);
    const buy = await b.post('BUY', '2024-05-01', { quantity: '10', price: '1000', brokerage: '50', accrued_interest: '250' });
    expect(buy.txn.net_amount).toBe('-10300.0000');
    expect(buy.lots[0].cost_total).toBe('10050.0000');
    expect(await ledgerOf(buy.txn.id)).toEqual({ INVESTMENTS: '10050.0000', RECEIVABLE: '250.0000', BANK: '-10300.0000' });

    // Coupon 400 less 40 tax deducted: 250 repays the receivable, only 150 is income.
    const coupon = await b.post('INTEREST', '2024-07-01', { gross_amount: '400', taxes: '40' });
    expect(coupon.txn.net_amount).toBe('360.0000');
    expect(await ledgerOf(coupon.txn.id)).toEqual({ BANK: '360.0000', TDS_RECEIVABLE: '40.0000', RECEIVABLE: '-250.0000', INTEREST_INCOME: '-150.0000' });

    // Sell 4 @ 1010 with 60 accrued received: cost 4020, gain 20, nothing left in the receivable so the 60 is income.
    const sell = await b.post('SELL', '2024-08-01', { quantity: '4', price: '1010', accrued_interest: '60' });
    expect(sell.txn.net_amount).toBe('4100.0000');
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '4100.0000', INVESTMENTS: '-4020.0000', REALIZED_GAIN: '-20.0000', INTEREST_INCOME: '-60.0000' });
    expect(pick(await closuresOf(sell.txn.id), 'cost', 'proceeds', 'gain')).toEqual([{ cost: '4020.0000', proceeds: '4040.0000', gain: '20.0000' }]);
  });

  it('a sale before the coupon releases the receivable pro rata to the quantity sold', async () => {
    const bond = await makeBond();
    const b = await book({}, bond);
    await b.post('BUY', '2024-05-01', { quantity: '10', price: '1000', accrued_interest: '250' });
    // 4 of 10 sold: 250 x 4/10 = 100 of the receivable is released; the other 20 received is income.
    const sell = await b.post('SELL', '2024-06-01', { quantity: '4', price: '1000', accrued_interest: '120' });
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '4120.0000', INVESTMENTS: '-4000.0000', RECEIVABLE: '-100.0000', INTEREST_INCOME: '-20.0000' });
    // A back-dated coupon of 200 now comes first: it takes 200 of the 250, leaving 50, so the sale releases only 50 x 4/10 = 20.
    const coupon = await b.post('INTEREST', '2024-05-20', { gross_amount: '200' });
    expect(await ledgerOf(coupon.txn.id)).toEqual({ BANK: '200.0000', RECEIVABLE: '-200.0000' });
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '4120.0000', INVESTMENTS: '-4000.0000', RECEIVABLE: '-20.0000', INTEREST_INCOME: '-100.0000' });
  });

  it('accrued interest is refused on an equity trade', async () => {
    const b = await book();
    await expect(b.post('BUY', '2024-05-01', { quantity: '10', price: '10', accrued_interest: '5' })).rejects.toMatchObject({ status: 422 });
  });
});

describe('short and long term classification', () => {
  it('equity-oriented: 365 days held is short term, 366 is long term', async () => {
    const b = await book();
    await b.post('BUY', '2024-04-01', { quantity: '10', price: '100' });
    const onBoundary = await b.post('SELL', '2025-04-01', { quantity: '5', price: '110' });
    const dayAfter = await b.post('SELL', '2025-04-02', { quantity: '5', price: '110' });
    expect(pick(onBoundary.closures, 'holding_days', 'term')).toEqual([{ holding_days: 365, term: 'short' }]);
    expect(pick(dayAfter.closures, 'holding_days', 'term')).toEqual([{ holding_days: 366, term: 'long' }]);
  });

  // The classes below follow the Income-tax Act, 2025 s.2(101) and s.76 (migration 100): 12 months for listed
  // securities, 24 months for other assets, and some debt instruments always short term.
  const terms = (...results) => results.map((r) => r.closures[0].term);
  const withParam = async (key, value, fn) => {
    const { rows: [before] } = await query('select value from parameter where key = $1', [key]);
    await query('update parameter set value = $2 where key = $1', [key, value]);
    try { return await fn(); } finally { await query('update parameter set value = $2 where key = $1', [key, before.value]); }
  };

  it('a listed bond: long term after 12 months, like any listed security', async () => {
    const b = await book({}, await makeBond({ exchange_id: (await makeExchange()).id }));
    await b.post('BUY', '2024-04-01', { quantity: '10', price: '1000' });
    const onBoundary = await b.post('SELL', '2025-04-01', { quantity: '5', price: '1000' });
    const dayAfter = await b.post('SELL', '2025-04-02', { quantity: '5', price: '1000' });
    expect(pick(onBoundary.closures, 'holding_days', 'term')).toEqual([{ holding_days: 365, term: 'short' }]);
    expect(pick(dayAfter.closures, 'holding_days', 'term')).toEqual([{ holding_days: 366, term: 'long' }]);
  });

  it('an unlisted bond is always short term, however long it was held', async () => {
    const b = await book({ inception_date: '2020-04-01' }, await makeBond());
    await b.post('BUY', '2020-04-01', { quantity: '10', price: '1000' });
    expect(terms(await b.post('SELL', '2027-04-02', { quantity: '5', price: '1000' }))).toEqual(['short']);
    // a firm that does not apply that rule gets the period for other assets (24 months)
    await withParam('unlisted_debt_always_short_term', 'false', async () => {
      expect(terms(await b.post('SELL', '2027-04-03', { quantity: '5', price: '1000' }))).toEqual(['long']);
    });
  });

  it('unlisted shares: 24 months held is short term, a day more is long term', async () => {
    const b = await book({}, await makeSecurity({ subtype: 'EQ_UNLISTED', name: 'Sample Private Company' }));
    await b.post('BUY', '2024-04-01', { quantity: '10', price: '100' });
    const onBoundary = await b.post('SELL', '2026-04-01', { quantity: '5', price: '110' });
    const dayAfter = await b.post('SELL', '2026-04-02', { quantity: '5', price: '110' });
    expect(pick(onBoundary.closures, 'holding_days', 'term')).toEqual([{ holding_days: 730, term: 'short' }]);
    expect(pick(dayAfter.closures, 'holding_days', 'term')).toEqual([{ holding_days: 731, term: 'long' }]);
  });

  it('debt fund units: always short term when bought on or after 1 April 2023, 24 months when bought before', async () => {
    const b = await book({ inception_date: '2023-03-01' }, await makeSecurity({ subtype: 'MF_DEBT_OPEN', name: 'Sample Debt Fund' }));
    await b.post('BUY', '2023-03-31', { quantity: '10', price: '10' });
    await b.post('BUY', '2023-04-01', { quantity: '10', price: '10' });
    // first in, first out: the lot of 31 Mar 2023, exactly 24 months on 31 Mar 2025 and a day more on 1 Apr 2025
    const old = terms(await b.post('SELL', '2025-03-31', { quantity: '5', price: '12' }), await b.post('SELL', '2025-04-01', { quantity: '5', price: '12' }));
    expect(old).toEqual(['short', 'long']);
    expect(terms(await b.post('SELL', '2030-04-01', { quantity: '5', price: '12' }))).toEqual(['short']);
    // with the date cleared the units are treated like any other unlisted asset
    await withParam('specified_fund_short_term_from', '', async () => {
      expect(terms(await b.post('SELL', '2030-04-02', { quantity: '5', price: '12' }))).toEqual(['long']);
    });
  });

  it('a market linked debenture is always short term, listed or not', async () => {
    const mld = await book({ inception_date: '2020-04-01' }, await makeSecurity({ subtype: 'MLD_STD', name: 'Sample MLD', face_value: '1000', exchange_id: (await makeExchange()).id }));
    await mld.post('BUY', '2020-04-01', { quantity: '10', price: '1000' });
    expect(terms(await mld.post('SELL', '2027-04-02', { quantity: '5', price: '1000' }))).toEqual(['short']);

  });

  it('the thresholds are parameters: a firm can set its own', async () => {
    await withParam('listed_long_term_days', '1095', async () => {
      const b = await book({}, await makeBond({ exchange_id: (await makeExchange()).id }));
      await b.post('BUY', '2024-04-01', { quantity: '10', price: '1000' });
      expect(terms(await b.post('SELL', '2027-04-01', { quantity: '5', price: '1000' }), await b.post('SELL', '2027-04-02', { quantity: '5', price: '1000' }))).toEqual(['short', 'long']);
    });
  });

  it('holdingRule and longTermOn (pure): every class, listed and unlisted', () => {
    const t = { equity: 365, listed: 365, other: 730, specifiedFundFrom: '2023-04-01', unlistedDebtAlwaysShort: true };
    const on = (security, acquired = '2024-01-15') => longTermOn(acquired, holdingRule(security, t));
    expect(on({ holding_period_class: 'equity' })).toBe('2025-01-16'); // 12 months with a 29 February in them
    expect(on({ holding_period_class: 'by_listing', listed: true })).toBe('2025-01-16');
    expect(on({ holding_period_class: 'by_listing', listed: false })).toBe('2026-01-16');
    expect(on({ holding_period_class: 'debt', listed: true })).toBe('2025-01-16');
    expect(on({ holding_period_class: 'debt', listed: false })).toBeNull();
    expect(on({ holding_period_class: 'specified_fund' })).toBeNull();
    expect(on({ holding_period_class: 'specified_fund' }, '2023-03-31')).toBe('2025-04-01');
    expect(on({ holding_period_class: 'specified_fund', listed: true }, '2023-03-31')).toBe('2024-04-01');
    expect(on({ holding_period_class: 'always_short', listed: true })).toBeNull();
    expect(on({ holding_period_class: 'other', listed: true })).toBe('2026-01-16');
    expect(on({ holding_period_class: null, equity_oriented: true })).toBe('2025-01-16');
    expect(on({ holding_period_class: null, equity_oriented: false })).toBe('2026-01-16');
    expect(on({ holding_period_class: 'not a class', equity_oriented: false })).toBe('2026-01-16');
    expect(longTermOn('2024-01-15', holdingRule({ holding_period_class: 'debt', listed: false }, { ...t, unlistedDebtAlwaysShort: false }))).toBe('2026-01-16');
    expect(termOf('2024-01-15', '2025-01-15', holdingRule({ holding_period_class: 'equity' }, t))).toBe('short');
    expect(termOf('2024-01-15', '2025-01-16', holdingRule({ holding_period_class: 'equity' }, t))).toBe('long');
    expect(termOf('2024-01-15', '2099-01-01', holdingRule({ holding_period_class: 'always_short' }, t))).toBe('short');
    // defaults when no thresholds are given: 12 and 24 months
    expect(holdingRule({ holding_period_class: 'by_listing', listed: false })).toEqual({ days: 730, shortIfAcquiredFrom: null });
  });
});

describe('capital movements', () => {
  it('deposit and withdrawal move cash and contributed capital', async () => {
    const account = await makeAccount();
    const dep = await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '100000' });
    const wd = await postTxn({ account_id: account.id, type: 'WITHDRAWAL', trade_date: '2024-05-15', gross_amount: '25000' });
    expect(dep.txn).toMatchObject({ net_amount: '100000.0000', capital_treatment: 'capital' });
    expect(wd.txn.net_amount).toBe('-25000.0000');
    expect(await ledgerOf(dep.txn.id)).toEqual({ BANK: '100000.0000', CAPITAL: '-100000.0000' });
    expect(await ledgerOf(wd.txn.id)).toEqual({ BANK: '-25000.0000', CAPITAL: '25000.0000' });
    expect(await flowsOf(account.id)).toEqual(['100000.0000', '-25000.0000']);
    expect(await cashOf(account.id)).toBe('75000.0000');
  });

  it('security transferred in keeps its original cost and acquisition date', async () => {
    const b = await book();
    const tin = await b.post('SEC_IN', '2024-05-01', { quantity: '200', price: '50', cost_override: '6000', acquired_date: '2022-01-15' });
    expect(tin.txn).toMatchObject({ net_amount: '0.0000', gross_amount: '10000.0000', cost_override: '6000.0000', acquired_date: '2022-01-15' });
    expect(tin.lots[0]).toMatchObject({ open_date: '2024-05-01', acquired_date: '2022-01-15', cost_total: '6000.0000', cost_per_unit: '30.0000000000' });
    expect(await ledgerOf(tin.txn.id)).toEqual({ INVESTMENTS: '6000.0000', CAPITAL: '-6000.0000' });
    // The capital flow is the value brought in (200 x 50), not the historical cost.
    expect(await flowsOf(b.account.id)).toEqual(['10000.0000']);
    // 2022-01-15 -> 2024-06-01 is 730 + 138 = 868 days: long term even though it arrived a month ago.
    const sell = await b.post('SELL', '2024-06-01', { quantity: '100', price: '55' });
    expect(pick(sell.closures, 'cost', 'proceeds', 'gain', 'holding_days', 'term')).toEqual([
      { cost: '3000.0000', proceeds: '5500.0000', gain: '2500.0000', holding_days: 868, term: 'long' },
    ]);
  });

  it('security transferred out is a capital outflow at its transfer value', async () => {
    const b = await book();
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    const out = await b.post('SEC_OUT', '2024-06-01', { quantity: '40', price: '15' });
    expect(await ledgerOf(out.txn.id)).toEqual({ CAPITAL: '600.0000', INVESTMENTS: '-400.0000', REALIZED_GAIN: '-200.0000' });
    expect((await flowsOf(b.account.id)).at(-1)).toBe('-600.0000');
    expect(await cashOf(b.account.id)).toBe('-1000.0000');
  });

  it('a buy treated as capital leaves cash alone and adds to contributed capital', async () => {
    const b = await book();
    const buy = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10', brokerage: '10', capital_treatment: 'capital' });
    expect(buy.txn).toMatchObject({ net_amount: '0.0000', capital_treatment: 'capital', gross_amount: '1000.0000' });
    expect(await ledgerOf(buy.txn.id)).toEqual({ INVESTMENTS: '1010.0000', CAPITAL: '-1010.0000' });
    expect(await flowsOf(b.account.id)).toEqual(['1010.0000']);
    await expect(postTxn({ account_id: b.account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '5', capital_treatment: 'cash' })).rejects.toMatchObject({ status: 422 });
  });

  it('corporate action out and in carry cost through the clearing account', async () => {
    const b = await book({ inception_date: '2023-01-01' });
    const other = await makeSecurity({ name: 'Merged Entity' });
    await b.post('BUY', '2023-05-01', { quantity: '100', price: '10' });
    const out = await b.post('CA_OUT', '2024-06-01', { quantity: '100', source: 'corporate_action', source_ref: 'CA-1' });
    expect(pick(out.closures, 'cost', 'proceeds', 'gain')).toEqual([{ cost: '1000.0000', proceeds: '1000.0000', gain: '0.0000' }]);
    expect(await ledgerOf(out.txn.id)).toEqual({ CA_CLEARING: '1000.0000', INVESTMENTS: '-1000.0000' });
    const into = await postTxn({
      account_id: b.account.id, type: 'CA_IN', security_id: other.id, trade_date: '2024-06-01', quantity: '50',
      cost_override: '1000', acquired_date: '2023-05-01', source: 'corporate_action', source_ref: 'CA-1',
    });
    expect(into.lots[0]).toMatchObject({ acquired_date: '2023-05-01', cost_total: '1000.0000', cost_per_unit: '20.0000000000' });
    expect(await ledgerOf(into.txn.id)).toEqual({ INVESTMENTS: '1000.0000', CA_CLEARING: '-1000.0000' });
    expect(await flowsOf(b.account.id)).toEqual([]);
  });
});

describe('income, fees and IPO', () => {
  it('dividend with tax deducted, and a management fee with tax', async () => {
    const b = await book();
    const div = await b.post('DIVIDEND', '2024-07-01', { gross_amount: '500', taxes: '50' });
    expect(div.txn.net_amount).toBe('450.0000');
    expect(await ledgerOf(div.txn.id)).toEqual({ BANK: '450.0000', TDS_RECEIVABLE: '50.0000', DIVIDEND_INCOME: '-500.0000' });
    const fee = await postTxn({ account_id: b.account.id, type: 'MGMT_FEE', trade_date: '2024-07-05', gross_amount: '1000', taxes: '180', source: 'fee' });
    expect(fee.txn.net_amount).toBe('-1180.0000');
    expect(await ledgerOf(fee.txn.id)).toEqual({ MGMT_FEE: '1180.0000', BANK: '-1180.0000' });
    const margin = await postTxn({ account_id: b.account.id, type: 'MARGIN_PAID', trade_date: '2024-07-06', gross_amount: '5000' });
    expect(await ledgerOf(margin.txn.id)).toEqual({ MARGIN: '5000.0000', BANK: '-5000.0000' });
  });

  it('IPO: application, allotment and refund clear the application account', async () => {
    const b = await book();
    const apply = await b.post('IPO_APPLY', '2024-05-01', { quantity: '100', gross_amount: '15000' });
    const allot = await b.post('IPO_ALLOT', '2024-05-08', { quantity: '60', price: '150' });
    const refund = await b.post('IPO_REFUND', '2024-05-09', { gross_amount: '6000' });
    expect(await ledgerOf(apply.txn.id)).toEqual({ APPLICATION: '15000.0000', BANK: '-15000.0000' });
    expect(await ledgerOf(allot.txn.id)).toEqual({ INVESTMENTS: '9000.0000', APPLICATION: '-9000.0000' });
    expect(await ledgerOf(refund.txn.id)).toEqual({ BANK: '6000.0000', APPLICATION: '-6000.0000' });
    expect(allot.lots[0]).toMatchObject({ quantity_open: '60.000000', cost_total: '9000.0000', acquired_date: '2024-05-08' });
    expect(await cashOf(b.account.id)).toBe('-9000.0000');
    const [app] = await rows(`
      select sum(le.debit - le.credit) as bal from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
      where le.account_id = $1 and la.code = 'APPLICATION'`, [b.account.id]);
    expect(app.bal).toBe('0.0000');
  });
});

describe('derivatives', () => {
  it('long round trip uses the multiplier', async () => {
    const fut = await makeFuture();
    const b = await book({}, fut);
    const open = await b.post('BUY_OPEN', '2024-05-01', { quantity: '2', price: '100', brokerage: '20' });
    expect(open.txn).toMatchObject({ gross_amount: '10000.0000', net_amount: '-10020.0000' });
    const close = await b.post('SELL_CLOSE', '2024-05-20', { quantity: '2', price: '110', brokerage: '20' });
    // proceeds 2 x 110 x 50 - 20 = 10980; cost 10020; gain 960
    expect(close.txn.net_amount).toBe('10980.0000');
    expect(pick(close.closures, 'cost', 'proceeds', 'gain')).toEqual([{ cost: '10020.0000', proceeds: '10980.0000', gain: '960.0000' }]);
    expect(await ledgerOf(close.txn.id)).toEqual({ BANK: '10980.0000', INVESTMENTS: '-10020.0000', REALIZED_GAIN: '-960.0000' });
  });

  it('short round trip: gain = open proceeds - close cost', async () => {
    const fut = await makeFuture();
    const b = await book({}, fut);
    const open = await b.post('SELL_OPEN', '2024-05-01', { quantity: '3', price: '200', brokerage: '30' });
    // 3 x 200 x 50 = 30000 less 30 = 29970 received
    expect(open.txn.net_amount).toBe('29970.0000');
    expect(open.lots[0]).toMatchObject({ side: 'short', quantity_open: '3.000000', cost_total: '29970.0000' });
    expect(await ledgerOf(open.txn.id)).toEqual({ BANK: '29970.0000', SHORT_POSITIONS: '-29970.0000' });
    const close = await b.post('BUY_CLOSE', '2024-05-15', { quantity: '1', price: '190', brokerage: '10' });
    // buy back 1 x 190 x 50 + 10 = 9510 against 29970 / 3 = 9990 received: gain 480
    expect(close.txn.net_amount).toBe('-9510.0000');
    expect(pick(close.closures, 'quantity', 'proceeds', 'cost', 'gain')).toEqual([{ quantity: '1.000000', proceeds: '9990.0000', cost: '9510.0000', gain: '480.0000' }]);
    expect(await ledgerOf(close.txn.id)).toEqual({ SHORT_POSITIONS: '9990.0000', BANK: '-9510.0000', REALIZED_GAIN: '-480.0000' });
    expect(pick(await lotsOf(b.account.id, fut.id), 'quantity_remaining', 'cost_remaining')).toEqual([{ quantity_remaining: '2.000000', cost_remaining: '19980.0000' }]);
    await expect(b.post('BUY_CLOSE', '2024-05-16', { quantity: '3', price: '190' })).rejects.toMatchObject({ status: 422 });
    await expect(b.post('BUY_OPEN', '2024-05-16', { quantity: '1', price: '190' })).rejects.toMatchObject({ status: 422 });
  });

  it('short selling is only possible with derivative types on derivative securities', async () => {
    const b = await book();
    await expect(b.post('SELL', '2024-05-01', { quantity: '1', price: '10' })).rejects.toMatchObject({ status: 422 });
    await expect(b.post('SELL_OPEN', '2024-05-01', { quantity: '1', price: '10' })).rejects.toMatchObject({ status: 422 });
  });
});

describe('back-dated postings and rebuilds', () => {
  it('a back-dated buy before an existing sell changes that sell\'s lot and gain', async () => {
    const b = await book();
    const buyLate = await b.post('BUY', '2024-05-10', { quantity: '100', price: '12' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '60', price: '15' });
    expect(pick(sell.closures, 'cost', 'gain')).toEqual([{ cost: '720.0000', gain: '180.0000' }]);
    expect((await ledgerOf(sell.txn.id)).REALIZED_GAIN).toBe('-180.0000');
    const lotIdBefore = (await lotsOf(b.account.id, equity.id))[0].id;

    const buyEarly = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    // FIFO now takes the 60 from the earlier, cheaper lot: cost 600, gain 300.
    expect(pick(await closuresOf(sell.txn.id), 'open_txn_id', 'cost', 'proceeds', 'gain')).toEqual([
      { open_txn_id: buyEarly.txn.id, cost: '600.0000', proceeds: '900.0000', gain: '300.0000' },
    ]);
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '900.0000', INVESTMENTS: '-600.0000', REALIZED_GAIN: '-300.0000' });
    const lots = await lotsOf(b.account.id, equity.id);
    expect(pick(lots, 'open_txn_id', 'quantity_remaining', 'cost_remaining')).toEqual([
      { open_txn_id: buyEarly.txn.id, quantity_remaining: '40.000000', cost_remaining: '400.0000' },
      { open_txn_id: buyLate.txn.id, quantity_remaining: '100.000000', cost_remaining: '1200.0000' },
    ]);
    expect(lots[1].id).toBe(lotIdBefore); // a lot keeps its id through a rebuild

    // Same three trades posted in date order in another account give exactly the same lots and closures.
    const c = await book();
    await c.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    await c.post('BUY', '2024-05-10', { quantity: '100', price: '12' });
    const sell2 = await c.post('SELL', '2024-06-01', { quantity: '60', price: '15' });
    const shape = (l) => pick(l, 'open_date', 'quantity_open', 'quantity_remaining', 'cost_total', 'cost_remaining', 'cost_per_unit');
    expect(shape(await lotsOf(c.account.id, equity.id))).toEqual(shape(lots));
    expect(pick(await closuresOf(sell2.txn.id), 'open_date', 'quantity', 'cost', 'proceeds', 'gain', 'holding_days', 'term'))
      .toEqual(pick(await closuresOf(sell.txn.id), 'open_date', 'quantity', 'cost', 'proceeds', 'gain', 'holding_days', 'term'));
  });

  it('rebuildLots is a no-op on lots that were posted in order', async () => {
    const b = await book({ lot_method: 'average' });
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10', brokerage: '7' });
    await b.post('BUY', '2024-05-10', { quantity: '33', price: '12.37' });
    await b.post('SELL', '2024-06-01', { quantity: '41', price: '15', taxes: '3' });
    await b.post('SELL', '2024-06-05', { quantity: '17.5', price: '16' });
    const snapshot = async () => ({
      lots: await lotsOf(b.account.id, equity.id),
      closures: await rows('select tax_lot_id, close_txn_id, quantity, proceeds, cost, gain, holding_days, term from lot_closure where account_id = $1 order by close_txn_id, tax_lot_id', [b.account.id]),
      ledger: await rows('select txn_id, ledger_account_id, debit, credit from ledger_entry where account_id = $1 order by txn_id, ledger_account_id, debit, credit', [b.account.id]),
    });
    const before = await snapshot();
    const result = await withTx((tx) => rebuildLots(tx, b.account.id, equity.id));
    expect(result).toEqual({ txns: 4, lots: 2, closures: 4 });
    expect(await snapshot()).toEqual(before);
  });

  it('overselling is rejected, also when a back-dated sell would starve a later one', async () => {
    const b = await book();
    await b.post('BUY', '2024-05-10', { quantity: '100', price: '10' });
    await expect(b.post('SELL', '2024-06-01', { quantity: '100.000001', price: '12' })).rejects.toMatchObject({ status: 422, code: 'business_rule' });
    // Held on the trade date matters, not held today.
    await expect(b.post('SELL', '2024-05-05', { quantity: '10', price: '12' })).rejects.toMatchObject({ status: 422 });
    await b.post('SELL', '2024-06-01', { quantity: '80', price: '12' });
    // 50 sold on 15 May would leave only 50 for the 80 already sold on 1 June.
    await expect(b.post('SELL', '2024-05-15', { quantity: '50', price: '12' })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/2024-06-01/) });
    const [{ n }] = await rows('select count(*)::int as n from txn where account_id = $1', [b.account.id]);
    expect(n).toBe(2);
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining')).toEqual([{ quantity_remaining: '20.000000' }]);
    // 20 back-dated is fine.
    await b.post('SELL', '2024-05-15', { quantity: '20', price: '12' });
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining')).toEqual([{ quantity_remaining: '0.000000' }]);
  });

  it('a failed posting leaves the caller\'s transaction usable and clean', async () => {
    const b = await book();
    await withTx(async (tx) => {
      await postTransaction(tx, { account_id: b.account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-01', quantity: '10', price: '10' });
      await expect(postTransaction(tx, { account_id: b.account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-05-02', quantity: '11', price: '10' })).rejects.toMatchObject({ status: 422 });
      await postTransaction(tx, { account_id: b.account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-05-02', quantity: '10', price: '11' });
    });
    expect(await cashOf(b.account.id)).toBe('10.0000');
  });

  it('postTransactions accepts rows in any date order and is all-or-nothing', async () => {
    const b = await book();
    const input = (type, trade_date, quantity, price) => ({ account_id: b.account.id, type, security_id: equity.id, trade_date, quantity, price });
    const results = await withTx((tx) => postTransactions(tx, [
      input('SELL', '2024-06-01', '60', '15'), input('BUY', '2024-05-10', '100', '12'), input('BUY', '2024-05-01', '100', '10'),
    ]));
    expect(results.map((r) => r.txn.type_code)).toEqual(['SELL', 'BUY', 'BUY']);
    expect(pick(results[0].closures, 'cost', 'gain')).toEqual([{ cost: '600.0000', gain: '300.0000' }]);
    await expect(withTx((tx) => postTransactions(tx, [input('BUY', '2024-07-01', '5', '10'), input('SELL', '2024-07-02', '500', '10')])))
      .rejects.toMatchObject({ status: 422 });
    await expect(withTx((tx) => postTransactions(tx, [input('BUY', '2024-07-01', '5', '10'), { ...input('BUY', '2024-07-02', '5', '10'), type: 'NOPE' }])))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Row 2:/) });
    const [{ n }] = await rows('select count(*)::int as n from txn where account_id = $1', [b.account.id]);
    expect(n).toBe(3);
  });

  it('preview shows the lots that would close and writes nothing', async () => {
    const b = await book();
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    const preview = await withTx((tx) => previewTransaction(tx, { account_id: b.account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-06-01', quantity: '30', price: '12', brokerage: '6' }));
    expect(preview.preview).toBe(true);
    expect(preview.txn.net_amount).toBe('354.0000');
    expect(pick(preview.closures, 'quantity', 'cost', 'proceeds', 'gain', 'open_date')).toEqual([
      { quantity: '30.000000', cost: '300.0000', proceeds: '354.0000', gain: '54.0000', open_date: '2024-05-01' },
    ]);
    const [{ n }] = await rows('select count(*)::int as n from txn where account_id = $1', [b.account.id]);
    expect(n).toBe(1);
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining')).toEqual([{ quantity_remaining: '100.000000' }]);
  });
});

describe('reversal and amendment', () => {
  it('reversing a sell restores lots and balances', async () => {
    const b = await book();
    const buy = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '40', price: '12' });
    expect(await cashOf(b.account.id)).toBe('-520.0000');
    const { txn, reversal } = await withTx((tx) => reverseTransaction(tx, sell.txn.id, null, 'Entered twice'));
    expect(txn).toMatchObject({ status: 'reversed', reversed_by_txn_id: reversal.id });
    expect(reversal).toMatchObject({ status: 'reversed', reverses_txn_id: sell.txn.id, trade_date: '2024-06-01', net_amount: '-480.0000' });
    expect(reversal.narration).toMatch(/Entered twice/);
    expect(pick(await lotsOf(b.account.id, equity.id), 'id', 'quantity_remaining', 'cost_remaining')).toEqual([
      { id: buy.lots[0].id, quantity_remaining: '100.000000', cost_remaining: '1000.0000' },
    ]);
    expect(await rows('select 1 from lot_closure where account_id = $1', [b.account.id])).toEqual([]);
    expect(await cashOf(b.account.id)).toBe('-1000.0000');
    // The original's entries and the mirror's cancel account by account.
    expect(await ledgerOf(sell.txn.id)).toEqual({ BANK: '480.0000', INVESTMENTS: '-400.0000', REALIZED_GAIN: '-80.0000' });
    expect(await ledgerOf(reversal.id)).toEqual({ BANK: '-480.0000', INVESTMENTS: '400.0000', REALIZED_GAIN: '80.0000' });
    await expect(withTx((tx) => reverseTransaction(tx, sell.txn.id, null, 'again'))).rejects.toMatchObject({ status: 422 });
    await expect(withTx((tx) => reverseTransaction(tx, reversal.id, null, 'undo'))).rejects.toMatchObject({ status: 422 });
    await expect(withTx((tx) => reverseTransaction(tx, 99999999, null, 'x'))).rejects.toMatchObject({ status: 404 });
    await expect(withTx((tx) => reverseTransaction(tx, buy.txn.id, null, ''))).rejects.toMatchObject({ status: 400 });
    const [log] = await rows("select action, after from audit_log where entity = 'txn' and entity_id = $1 and action <> 'post'", [sell.txn.id]);
    expect(log).toMatchObject({ action: 'reverse', after: { reason: 'Entered twice' } });
  });

  it('a buy cannot be reversed while a later sale depends on it', async () => {
    const b = await book();
    const buy1 = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    const buy2 = await b.post('BUY', '2024-05-10', { quantity: '50', price: '12' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '120', price: '15' });
    await expect(withTx((tx) => reverseTransaction(tx, buy1.txn.id, null, 'Wrong account'))).rejects.toMatchObject({ status: 422 });
    expect((await rows('select status from txn where id = $1', [buy1.txn.id]))[0].status).toBe('posted');
    expect((await closuresOf(sell.txn.id)).length).toBe(2);
    // Reversing a capital deposit also reverses its capital flow.
    const dep = await postTxn({ account_id: b.account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '5000' });
    await withTx((tx) => reverseTransaction(tx, dep.txn.id, null, 'Bounced'));
    expect(await flowsOf(b.account.id)).toEqual(['5000.0000', '-5000.0000']);
    expect(buy2.txn.status).toBe('posted');
  });

  it('amend = reverse + repost, checked only on the final state', async () => {
    const b = await book();
    const buy = await b.post('BUY', '2024-05-01', { quantity: '100', price: '10', external_ref: 'CN-1' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '100', price: '12' });
    const amended = await withTx((tx) => amendTransaction(tx, buy.txn.id, { security_id: equity.id, trade_date: '2024-05-01', quantity: '150', price: '10', external_ref: 'CN-1' }, null, 'Quantity was 150'));
    expect(amended.replaced).toMatchObject({ id: buy.txn.id, status: 'reversed' });
    expect(amended.txn).toMatchObject({ status: 'posted', quantity: '150.000000', external_ref: 'CN-1', type_code: 'BUY' });
    expect(pick(await lotsOf(b.account.id, equity.id), 'open_txn_id', 'quantity_remaining', 'cost_remaining')).toEqual([
      { open_txn_id: amended.txn.id, quantity_remaining: '50.000000', cost_remaining: '500.0000' },
    ]);
    expect(pick(await closuresOf(sell.txn.id), 'cost', 'gain')).toEqual([{ cost: '1000.0000', gain: '200.0000' }]);
    await expect(withTx((tx) => amendTransaction(tx, amended.txn.id, { security_id: equity.id, trade_date: '2024-05-01', quantity: '50', price: '10' }, null, 'Too few')))
      .rejects.toMatchObject({ status: 422 });
    expect((await rows('select status from txn where id = $1', [amended.txn.id]))[0].status).toBe('posted');
    expect(await cashOf(b.account.id)).toBe('-300.0000');
  });
});

describe('validation', () => {
  it('account must be approved, active and past inception; security approved, active and of a suitable family', async () => {
    const input = (account, o = {}) => ({ account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-01', quantity: '1', price: '10', ...o });
    const fails = (i) => expect(postTxn(i)).rejects.toMatchObject({ status: 422, code: 'business_rule' });
    await fails(input(await makeAccount({ status: 'suspended' })));
    await fails(input(await makeAccount({ approval_status: 'pending' })));
    await fails(input(await makeAccount({ inception_date: '2024-06-01' })));
    await fails(input({ id: 99999999 }));
    const ok = await makeAccount();
    await fails(input(ok, { security_id: (await makeSecurity({ approval_status: 'pending' })).id }));
    await fails(input(ok, { security_id: (await makeSecurity({ active: false })).id }));
    await fails(input(ok, { security_id: (await makeFuture()).id }));
    await fails(input(ok, { security_id: undefined }));
    await fails(input(ok, { quantity: '0' }));
    await fails(input(ok, { settle_date: '2024-04-30' }));
    await fails(input(ok, { price: undefined }));
    await fails(input(ok, { net_amount: '-12' }));
    await fails(input(ok, { cost_override: '5' }));
    await fails(input(ok, { acquired_date: '2024-01-01' }));
    await fails(input(ok, { capital_treatment: 'capital', type: 'SEC_IN', acquired_date: '2024-05-02' }));
    await expect(postTxn(input(ok, { quantity: 'ten' }))).rejects.toMatchObject({ status: 400, details: [{ path: 'quantity', message: 'Must be a decimal number' }] });
    await expect(postTxn(input(ok, { type: 'WHATEVER' }))).rejects.toMatchObject({ status: 400 });
    await expect(postTxn(input(ok, { trade_date: '2024-13-01' }))).rejects.toMatchObject({ status: 400 });
    const good = await postTxn(input(ok, { settle_date: '2024-05-02', net_amount: '-10', external_ref: 'REF-9' }));
    expect(good.txn).toMatchObject({ net_amount: '-10.0000', settle_date: '2024-05-02', source: 'manual' });
    await expect(postTxn(input(ok, { external_ref: 'REF-9' }))).rejects.toMatchObject({ status: 409 });
    await postTxn(input(await makeAccount(), { external_ref: 'REF-9' })); // same reference in another account is fine
  });

  it('refuses to run outside a database transaction', async () => {
    const { pool } = await import('../../db.js');
    await expect(postTransaction(pool, {})).rejects.toThrow(/transaction client/);
  });
});

describe('routes', () => {
  it('posts, previews, lists, shows, amends and reverses over HTTP', async () => {
    const admin = await api();
    const account = await makeAccount({ name: 'Route Account' });
    const body = { account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: '2024-05-01', quantity: '100', price: '10', external_ref: 'HTTP-1', narration: 'First purchase' };

    const viewer = await loginAs('viewer');
    expect((await viewer.post('/api/transactions', body)).status).toBe(403);

    const preview = await admin.post('/api/transactions/preview', body);
    expect(preview.status).toBe(200);
    expect(preview.body.txn.net_amount).toBe('-1000.0000');

    const created = await admin.post('/api/transactions', body);
    expect(created.status).toBe(201);
    expect(created.body.txn).toMatchObject({ type_code: 'BUY', account_code: account.code, security_name: 'Alpha Industries', created_by: admin.user.id });
    expect(created.body.lots).toHaveLength(1);
    expect((await admin.post('/api/transactions', body)).status).toBe(409);
    const bad = await admin.post('/api/transactions', { ...body, external_ref: 'HTTP-2', type: 'SELL', quantity: '500' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('business_rule');

    const sell = await admin.post('/api/transactions', { ...body, external_ref: 'HTTP-3', type: 'SELL', trade_date: '2024-06-01', quantity: '40', price: '12', narration: null });
    expect(sell.status).toBe(201);

    const list = await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id });
    expect(list.body).toMatchObject({ total: 2, page: 1, pageSize: 50 });
    expect(list.body.rows[0]).toMatchObject({ type_code: 'SELL', type_name: 'Sell', account_code: account.code, security_code: equity.code });
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id, type: 'BUY' })).body.total).toBe(1);
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id, q: 'first pur' })).body.total).toBe(1);
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id, from: '2024-05-15', to: '2024-06-30' })).body.total).toBe(1);
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id, family: 'cash' })).body.total).toBe(0);
    expect((await admin.get('/api/transactions', { account_id: account.id, security_id: equity.id, source: 'manual', status: 'posted' })).body.total).toBe(2);

    const one = await admin.get(`/api/transactions/${sell.body.txn.id}`);
    expect(one.body.closures).toHaveLength(1);
    expect(one.body.ledger_entries.map((l) => l.ledger_account).sort()).toEqual(['BANK', 'INVESTMENTS', 'REALIZED_GAIN']);
    expect((await admin.get('/api/transactions/99999999')).status).toBe(404);

    const amended = await admin.put(`/api/transactions/${sell.body.txn.id}`, { security_id: equity.id, trade_date: '2024-06-01', quantity: '50', price: '12', reason: 'Fat finger' });
    expect(amended.status).toBe(200);
    expect(amended.body.txn.quantity).toBe('50.000000');
    expect(amended.body.replaced.status).toBe('reversed');

    expect((await admin.post(`/api/transactions/${amended.body.txn.id}/reverse`, {})).status).toBe(400);
    const reversed = await admin.post(`/api/transactions/${amended.body.txn.id}/reverse`, { reason: 'Cancelled trade' });
    expect(reversed.status).toBe(200);
    expect(reversed.body.txn.status).toBe('reversed');
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: account.id, status: 'posted' })).body.total).toBe(1);

    const batch = await admin.post('/api/transactions/batch', { transactions: [
      { account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '1000' },
      { account_id: account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-06-02', quantity: '10', price: '11' },
    ] });
    expect(batch.status).toBe(201);
    expect(batch.body.rows).toHaveLength(2);

    const types = await admin.get('/api/txn-types');
    expect(types.body.find((t) => t.code === 'SELL_OPEN')).toMatchObject({ family: 'derivative', lot_action: 'open_short', qty_effect: -1, cash_effect: 1, needs_security: true });
  });

  it('a user scoped to other accounts cannot post to or read this one', async () => {
    const mine = await makeAccount();
    const theirs = await makeAccount();
    const ops = await loginAs('operations');
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [ops.user.id, mine.id]);
    const t = await postTxn({ account_id: theirs.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '10' });
    // Outside the coverage answers like an account that does not exist.
    expect((await ops.post('/api/transactions', { account_id: theirs.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '10' })).status).toBe(404);
    expect((await ops.get(`/api/transactions/${t.txn.id}`)).status).toBe(404);
    expect((await ops.post('/api/transactions', { account_id: mine.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '10' })).status).toBe(201);
  });
});

describe('batch posting names the failing row', () => {
  const input = (b, type, trade_date, quantity, price, o = {}) => ({ account_id: b.account.id, type, security_id: equity.id, trade_date, quantity, price, ...o });
  const failure = (promise) => promise.then(() => { throw new Error('Expected the batch to be refused'); }, (err) => err);

  it('for a sale that only fails when the lots are worked out', async () => {
    const b = await book();
    const err = await failure(withTx((tx) => postTransactions(tx, [input(b, 'BUY', '2024-07-01', '5', '10'), input(b, 'SELL', '2024-07-02', '500', '10')])));
    expect(err).toMatchObject({ status: 422, code: 'business_rule' });
    expect(err.message).toMatch(/^Row 2: SELL of 500 on 2024-07-02 .*exceeds the quantity held on that date \(5\)$/);
    expect(err.details).toEqual([{ path: 'quantity', message: 'Only 5 held on 2024-07-02', row: 2 }]);
    expect(await lotsOf(b.account.id, equity.id)).toEqual([]);
  });

  it('for a back-dated row that leaves a sale already in the books short', async () => {
    const b = await book();
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    await b.post('SELL', '2024-06-01', { quantity: '100', price: '12' });
    const err = await failure(withTx((tx) => postTransactions(tx, [
      { account_id: b.account.id, type: 'DEPOSIT', trade_date: '2024-05-10', gross_amount: '500' }, input(b, 'BUY', '2024-05-12', '5', '10'), input(b, 'SELL', '2024-05-15', '10', '11'),
    ])));
    // The replay stops at the old sale of 1 June; the row that took the shares away is row 3.
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/^Row 3: SELL of 100 on 2024-06-01 .*exceeds the quantity held on that date \(95\)$/);
    expect(err.details.every((d) => d.row === 3)).toBe(true);
    expect((await rows("select count(*)::int as n from txn where account_id = $1 and status = 'posted'", [b.account.id]))[0].n).toBe(2);
  });

  it('for a database constraint error, a duplicate reference inside the batch and a rule without field details', async () => {
    const b = await book();
    const unknownBroker = await failure(withTx((tx) => postTransactions(tx, [input(b, 'BUY', '2024-07-01', '5', '10'), input(b, 'BUY', '2024-07-02', '5', '10', { broker_id: 99999999 })])));
    expect(unknownBroker).toMatchObject({ status: 409, code: 'conflict' });
    expect(unknownBroker.message).toBe('Row 2: This record is referenced by, or refers to, another record');
    expect(unknownBroker.details).toHaveLength(1);
    expect(unknownBroker.details[0].row).toBe(2);

    const duplicate = await failure(withTx((tx) => postTransactions(tx, [
      input(b, 'BUY', '2024-07-01', '5', '10', { external_ref: 'DUP-1' }), input(b, 'BUY', '2024-07-02', '5', '10'), input(b, 'BUY', '2024-07-03', '5', '10', { external_ref: 'DUP-1' }),
    ])));
    expect(duplicate.status).toBe(409);
    expect(duplicate.message).toMatch(/^Row 3: A transaction with reference "DUP-1" already exists/);
    expect(duplicate.details).toEqual([{ path: '', message: expect.stringMatching(/^A transaction with reference/), row: 3 }]);

    // SEC_IN moves no cash, so it cannot carry brokerage: a rule that names no field still names the row.
    const charges = await failure(withTx((tx) => postTransactions(tx, [input(b, 'SEC_IN', '2024-07-01', '5', '10', { brokerage: '3' })])));
    expect(charges.status).toBe(422);
    expect(charges.message).toMatch(/^Row 1: .*does not move cash/);
    expect(charges.details).toEqual([{ path: '', message: expect.stringMatching(/does not move cash/), row: 1 }]);
    expect((await rows('select count(*)::int as n from txn where account_id = $1', [b.account.id]))[0].n).toBe(0);
  });

  it('over HTTP the row is in the message and in every detail', async () => {
    const admin = await api();
    const b = await book();
    const res = await admin.post('/api/transactions/batch', { transactions: [input(b, 'BUY', '2024-07-01', '5', '10'), input(b, 'SELL', '2024-07-02', '6', '10')] });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/^Row 2: /);
    expect(res.body.error.details).toEqual([{ path: 'quantity', message: 'Only 5 held on 2024-07-02', row: 2 }]);
    const malformed = await admin.post('/api/transactions/batch', { transactions: [input(b, 'BUY', '2024-07-01', '5', '10'), input(b, 'BUY', 'yesterday', 'five', '10')] });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.message).toMatch(/^Row 2: /);
    expect(malformed.body.error.details.map((d) => [d.path, d.row]).sort()).toEqual([['quantity', 2], ['trade_date', 2]]);
  });
});

describe('reversing many transactions at once', () => {
  it('leaves every transaction as reverseTransaction would, and rebuilds the lots once per account and security', async () => {
    const b = await book();
    const other = await makeSecurity({ name: 'Beta Textiles' });
    const dep = await postTxn({ account_id: b.account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '10000' });
    const buy1 = await b.post('BUY', '2024-05-02', { quantity: '100', price: '10' });
    const buy2 = await b.post('BUY', '2024-05-03', { quantity: '50', price: '12' });
    const kept = await b.post('BUY', '2024-05-04', { quantity: '20', price: '11' });
    const sell = await b.post('SELL', '2024-05-10', { quantity: '120', price: '15' });
    const elsewhere = await postTxn({ account_id: b.account.id, type: 'BUY', security_id: other.id, trade_date: '2024-05-05', quantity: '10', price: '20' });
    const user = (await api()).user;

    const out = await withTx((tx) => reverseTransactions(tx, [buy1.txn.id, buy2.txn.id, sell.txn.id, dep.txn.id, elsewhere.txn.id, buy1.txn.id], user, ' Loaded twice '));
    expect(out.pairs).toBe(2); // equity and the other security, however many of their transactions were reversed
    expect(out.reversed.map((r) => r.txn_id)).toEqual([dep.txn.id, buy1.txn.id, buy2.txn.id, sell.txn.id, elsewhere.txn.id].sort((x, y) => x - y));

    // Only the purchase that was kept is left: one lot of 20 at 11, cash -220.
    expect(pick(await lotsOf(b.account.id, equity.id), 'open_txn_id', 'quantity_remaining', 'cost_remaining')).toEqual([{ open_txn_id: kept.txn.id, quantity_remaining: '20.000000', cost_remaining: '220.0000' }]);
    expect(await lotsOf(b.account.id, other.id)).toEqual([]);
    expect(await cashOf(b.account.id)).toBe('-220.0000');
    expect(await flowsOf(b.account.id)).toEqual(['10000.0000', '-10000.0000']);
    expect(await closuresOf(sell.txn.id)).toEqual([]);
    const ledger = await rows(`
      select la.code, sum(le.debit - le.credit) as net from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
      where le.account_id = $1 group by la.code having sum(le.debit - le.credit) <> 0 order by la.code`, [b.account.id]);
    expect(ledger).toEqual([{ code: 'BANK', net: '-220.0000' }, { code: 'INVESTMENTS', net: '220.0000' }]);

    // Each original points at its mirror and the mirror back; the mirror negates the cash; the reason is kept.
    for (const { txn_id: id, reversal_id: mirrorId } of out.reversed) {
      const [original] = await rows('select status, reversed_by_txn_id, net_amount, updated_by from txn where id = $1', [id]);
      const [mirror] = await rows('select status, reverses_txn_id, net_amount, narration, trade_date, created_by from txn where id = $1', [mirrorId]);
      expect(original).toMatchObject({ status: 'reversed', reversed_by_txn_id: mirrorId, updated_by: user.id });
      expect(mirror).toMatchObject({ status: 'reversed', reverses_txn_id: id, narration: `Reversal of transaction ${id}: Loaded twice`, created_by: user.id });
      expect(D(mirror.net_amount).plus(original.net_amount).isZero()).toBe(true);
      expect((await rows('select coalesce(sum(debit - credit), 0) as net, count(*)::int as n from ledger_entry where txn_id = any($1)', [[id, mirrorId]]))[0].net).toBe('0.0000');
      const [log] = await rows("select action, after, user_id from audit_log where entity = 'txn' and entity_id = $1 and action <> 'post'", [id]);
      expect(log).toEqual({ action: 'reverse', after: { status: 'reversed', reversed_by_txn_id: mirrorId, reason: 'Loaded twice' }, user_id: user.id });
      expect(await getTransaction({ query }, id)).toMatchObject({ reversal_reason: 'Loaded twice', reversed_by_name: user.name });
    }
  });

  it('is all or nothing, and says which transactions stand in the way', async () => {
    const b = await book();
    const other = await book();
    const buy = await b.post('BUY', '2024-05-02', { quantity: '100', price: '10' });
    const sell = await b.post('SELL', '2024-05-10', { quantity: '60', price: '15' });
    const free = await other.post('BUY', '2024-05-02', { quantity: '5', price: '10' });
    const before = await lotsOf(b.account.id, equity.id);

    // Reversing the purchase alone would leave the sale short.
    const err = await withTx((tx) => reverseTransactions(tx, [free.txn.id, buy.txn.id], null, 'Wrong file')).catch((e) => e);
    expect(err).toMatchObject({ status: 422, code: 'business_rule' });
    expect(err.message).toMatch(new RegExp(`^Transaction ${buy.txn.id} cannot be reversed: a later transaction depends on it\\. SELL of 60 on 2024-05-10`));
    expect(err.details).toEqual([{ path: 'txn_ids', message: expect.stringMatching(/exceeds the quantity held/), account_id: b.account.id, security_id: equity.id, txn_ids: [buy.txn.id] }]);
    expect(await lotsOf(b.account.id, equity.id)).toEqual(before);
    expect((await rows('select status from txn where id = any($1)', [[free.txn.id, buy.txn.id]])).map((r) => r.status)).toEqual(['posted', 'posted']);

    await expect(withTx((tx) => reverseTransactions(tx, [buy.txn.id], null, ''))).rejects.toMatchObject({ status: 400 });
    await expect(withTx((tx) => reverseTransactions(tx, [buy.txn.id, 'x'], null, 'r'))).rejects.toMatchObject({ status: 400 });
    await expect(withTx((tx) => reverseTransactions(tx, [buy.txn.id, 99999999], null, 'r'))).rejects.toMatchObject({ status: 404, message: 'Transaction 99999999 not found' });
    expect(await withTx((tx) => reverseTransactions(tx, [], null, 'r'))).toEqual({ reversed: [], pairs: 0 });
    // With the sale in the same call the holding is checked on the final state only.
    const both = await withTx((tx) => reverseTransactions(tx, [buy.txn.id, sell.txn.id], null, 'Wrong file'));
    expect(both).toMatchObject({ pairs: 1 });
    await expect(withTx((tx) => reverseTransactions(tx, [buy.txn.id], null, 'again'))).rejects.toMatchObject({ status: 422, message: `Transaction ${buy.txn.id} is already reversed` });
    await expect(withTx((tx) => reverseTransactions(tx, [both.reversed[0].reversal_id], null, 'again'))).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/is a reversal entry/) });
  });

  // The shape that was reported slow: an import of purchases, 100 per account in one security. Row by row, every
  // reversal replays the account's 100 transactions in that security. Measured on the development machine with
  // these 1,000 rows: reverseTransaction in a loop 5.4 s, reverseTransactions 0.08 s (5,000 rows over 50 accounts:
  // 28 s against 0.4 s). The bound of 2 s is well under half of the row-by-row time, so the test fails if the
  // per-row rebuild comes back, and about 25 times the bulk time, so a slow or busy machine does not trip it.
  it('reverses 1,000 transactions across 10 accounts well inside the time the row-by-row way needs', async () => {
    const accounts = [];
    for (let i = 0; i < 10; i += 1) accounts.push(await makeAccount({ name: `Bulk account ${i + 1}` }));
    const inputs = [];
    for (const account of accounts) {
      for (let n = 0; n < 100; n += 1) {
        inputs.push({ account_id: account.id, type: 'BUY', security_id: equity.id, trade_date: `2024-08-${String((n % 28) + 1).padStart(2, '0')}`, quantity: '10', price: '100', source: 'import' });
      }
    }
    const posted = await withTx((tx) => postTransactions(tx, inputs));
    const ids = posted.map((r) => r.txn.id);
    expect(ids).toHaveLength(1000);
    expect((await rows('select count(*)::int as n from tax_lot where account_id = any($1)', [accounts.map((a) => a.id)]))[0].n).toBe(1000);

    const started = performance.now();
    const out = await withTx((tx) => reverseTransactions(tx, ids, null, 'Import batch deleted'));
    const elapsed = performance.now() - started;
    expect(out.reversed).toHaveLength(1000);
    expect(out.pairs).toBe(10);
    expect(elapsed).toBeLessThan(2000);

    const accountIds = accounts.map((a) => a.id);
    expect((await rows('select count(*)::int as n from tax_lot where account_id = any($1)', [accountIds]))[0].n).toBe(0);
    expect((await rows("select count(*)::int as n from txn where account_id = any($1) and status = 'posted'", [accountIds]))[0].n).toBe(0);
    expect((await rows('select count(*)::int as n from txn where account_id = any($1) and reverses_txn_id is not null', [accountIds]))[0].n).toBe(1000);
    expect((await rows('select coalesce(sum(debit - credit), 0) as net from ledger_entry where account_id = any($1)', [accountIds]))[0].net).toBe('0.0000');
    expect((await rows("select count(*)::int as n from audit_log where entity = 'txn' and action = 'reverse' and entity_id = any($1)", [ids]))[0].n).toBe(1000);
  }, 60000);
});

describe('previewing an amendment, list totals and who entered a transaction', () => {
  it('previews an amendment as if the original were reversed first, and keeps nothing', async () => {
    const b = await book();
    await b.post('BUY', '2024-05-01', { quantity: '100', price: '10' });
    const sell = await b.post('SELL', '2024-06-01', { quantity: '100', price: '12' });
    const change = { account_id: b.account.id, type: 'SELL', security_id: equity.id, trade_date: '2024-06-01', quantity: '80', price: '12.5' };
    // As a new transaction it would be refused: the original sale already sold everything.
    await expect(withTx((tx) => previewTransaction(tx, change))).rejects.toMatchObject({ status: 422 });
    const preview = await withTx((tx) => previewTransaction(tx, change, null, { amends_txn_id: sell.txn.id }));
    expect(preview).toMatchObject({ preview: true, amends_txn_id: sell.txn.id });
    expect(preview.txn).toMatchObject({ quantity: '80.000000', net_amount: '1000.0000' });
    expect(pick(preview.closures, 'quantity', 'cost', 'proceeds', 'gain')).toEqual([{ quantity: '80.000000', cost: '800.0000', proceeds: '1000.0000', gain: '200.0000' }]);
    expect(preview.replaced).toMatchObject({ id: sell.txn.id, status: 'reversed' });
    // Nothing was kept: the original still stands and nothing new was written.
    expect((await rows('select id, status from txn where account_id = $1 order by id', [b.account.id])).map((r) => r.status)).toEqual(['posted', 'posted']);
    expect(pick(await lotsOf(b.account.id, equity.id), 'quantity_remaining')).toEqual([{ quantity_remaining: '0.000000' }]);
    expect(await rows("select 1 from audit_log where entity = 'txn' and entity_id = $1 and action <> 'post'", [sell.txn.id])).toEqual([]);
    // The amendment itself must still be valid: 120 is more than was ever held.
    await expect(withTx((tx) => previewTransaction(tx, { ...change, quantity: '120' }, null, { amends_txn_id: sell.txn.id }))).rejects.toMatchObject({ status: 422 });

    const admin = await api();
    const http = await admin.post('/api/transactions/preview', { ...change, amends_txn_id: sell.txn.id });
    expect(http.status).toBe(200);
    expect(http.body).toMatchObject({ preview: true, amends_txn_id: sell.txn.id, txn: { net_amount: '1000.0000' } });
    expect((await admin.post('/api/transactions/preview', { ...change, amends_txn_id: 99999999 })).status).toBe(404);
    expect((await (await loginAs('viewer')).post('/api/transactions/preview', { ...change, amends_txn_id: sell.txn.id })).status).toBe(403);
  });

  it('lists cash in, cash out and net for everything the filters match, leaving out reversed pairs', async () => {
    const b = await book();
    await postTxn({ account_id: b.account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '5000' });
    await b.post('BUY', '2024-05-02', { quantity: '100', price: '10', brokerage: '5' }); // -1005
    await b.post('SELL', '2024-05-20', { quantity: '40', price: '12' }); // +480
    const mistake = await postTxn({ account_id: b.account.id, type: 'WITHDRAWAL', trade_date: '2024-05-21', gross_amount: '700' });
    await withTx((tx) => reverseTransaction(tx, mistake.txn.id, null, 'Entered twice'));
    await postTxn({ account_id: b.account.id, type: 'SEC_IN', security_id: equity.id, trade_date: '2024-05-22', quantity: '5', price: '10' }); // no cash

    const all = await listTransactions({ query }, [b.account.id], { pageSize: 2 });
    expect(all.total).toBe(6); // the reversed withdrawal and its mirror are listed
    expect(all.rows).toHaveLength(2);
    expect(all.totals).toEqual({ cash_in: '5480.0000', cash_out: '-1005.0000', net: '4475.0000' }); // 5000 + 480 in, 1005 out; the page size does not matter
    expect(all.totals.net).toBe(await cashOf(b.account.id));
    expect((await listTransactions({ query }, [b.account.id], { from: '2024-05-02', to: '2024-05-31' })).totals).toEqual({ cash_in: '480.0000', cash_out: '-1005.0000', net: '-525.0000' });
    expect((await listTransactions({ query }, [b.account.id], { type: 'SELL' })).totals).toEqual({ cash_in: '480.0000', cash_out: '0.0000', net: '480.0000' });
    expect((await listTransactions({ query }, [b.account.id], { status: 'reversed' })).totals).toEqual({ cash_in: '0.0000', cash_out: '0.0000', net: '0.0000' });
    expect((await listTransactions({ query }, [], {})).totals).toEqual({ cash_in: '0.0000', cash_out: '0.0000', net: '0.0000' });
    const admin = await api();
    expect((await admin.get('/api/transactions', { scope_kind: 'account', scope_id: b.account.id, type: 'BUY' })).body.totals).toEqual({ cash_in: '0.0000', cash_out: '-1005.0000', net: '-1005.0000' });
  });

  it('shows who entered and changed a transaction and why it was reversed, to any reader', async () => {
    const maker = await loginAs('operations');
    const fixer = await loginAs('operations');
    const viewer = await loginAs('viewer');
    const account = await makeAccount();
    const body = { account_id: account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '900' };
    const created = (await maker.post('/api/transactions', body)).body.txn;
    const fresh = (await viewer.get(`/api/transactions/${created.id}`)).body;
    expect(fresh).toMatchObject({ created_by_name: maker.user.name, updated_by_name: maker.user.name, reversal_reason: null, reversed_at: null, reversed_by_name: null });

    const reversed = (await fixer.post(`/api/transactions/${created.id}/reverse`, { reason: 'Paid into the wrong account' })).body;
    const original = (await viewer.get(`/api/transactions/${created.id}`)).body;
    expect(original).toMatchObject({ status: 'reversed', created_by_name: maker.user.name, updated_by_name: fixer.user.name, reversal_reason: 'Paid into the wrong account', reversed_by_name: fixer.user.name });
    expect(new Date(original.reversed_at).getTime()).toBeGreaterThan(0);
    // The mirror entry carries the same reason.
    expect((await viewer.get(`/api/transactions/${reversed.reversal.id}`)).body).toMatchObject({ reverses_txn_id: created.id, reversal_reason: 'Paid into the wrong account', created_by_name: fixer.user.name });

    const second = (await maker.post('/api/transactions', body)).body.txn;
    const amended = (await fixer.put(`/api/transactions/${second.id}`, { ...body, gross_amount: '950', reason: 'Amount misread' })).body;
    expect((await viewer.get(`/api/transactions/${second.id}`)).body).toMatchObject({ status: 'reversed', reversal_reason: 'Amount misread' });
    expect((await viewer.get(`/api/transactions/${amended.txn.id}`)).body).toMatchObject({ status: 'posted', reversal_reason: null, created_by_name: fixer.user.name });
  });
});

describe('ledger integrity', () => {
  it('every transaction in this file balances, and so does every account', async () => {
    const perTxn = await rows('select txn_id from ledger_entry group by txn_id having sum(debit) <> sum(credit)');
    expect(perTxn).toEqual([]);
    const perAccount = await rows('select account_id from ledger_entry group by account_id having sum(debit) <> sum(credit)');
    expect(perAccount).toEqual([]);
    // Every posted transaction that moved cash has a bank entry of exactly its net amount.
    const mismatched = await rows(`
      select t.id from txn t
      left join lateral (
        select coalesce(sum(le.debit - le.credit), 0) as bank from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
        where le.txn_id = t.id and la.code = 'BANK') b on true
      where b.bank <> t.net_amount`);
    expect(mismatched).toEqual([]);
    const [{ n }] = await rows('select count(*)::int as n from ledger_entry');
    expect(n).toBeGreaterThan(150);
  });
});
