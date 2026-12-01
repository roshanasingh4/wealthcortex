import { describe, expect, it } from 'vitest';
import { D } from '../../lib/money.js';
import { allocate, businessDay, nextRunDate } from './engine.js';

const total = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), D(0)).toFixed(4);

describe('allocate', () => {
  const orders = [{ id: 1, account_id: 11, remaining: '100' }, { id: 2, account_id: 12, remaining: '50' }, { id: 3, account_id: 13, remaining: '50' }];

  it('gives a full fill to every order exactly', () => {
    const a = allocate(orders, { quantity: '200', price: '250.5', brokerage: '100', taxes: '20', other_charges: '0' });
    expect(a.map((x) => x.quantity)).toEqual(['100.000000', '50.000000', '50.000000']);
    expect(a.map((x) => x.brokerage)).toEqual(['50.0000', '25.0000', '25.0000']);
    expect(a[0]).toMatchObject({ trade_order_id: 1, account_id: 11, price: '250.500000', taxes: '10.0000', other_charges: '0.0000' });
  });

  it('rounds a partial fill to whole units and hands the remainder to the largest orders, lowest id first', () => {
    // 101 of 200: pro-rata 50.5 / 25.25 / 25.25 -> 50 / 25 / 25, one unit left -> order 1 (largest)
    const a = allocate(orders, { quantity: '101', price: '10', brokerage: '10.01', taxes: '3.33', other_charges: '1' });
    expect(a.map((x) => x.quantity)).toEqual(['51.000000', '25.000000', '25.000000']);
    // brokerage 10.01 x 51/101 = 5.0546 (rounded), 25/101 = 2.4777 each; the largest takes the difference: 10.01 - 2.4777 x 2 = 5.0546
    expect(a.map((x) => x.brokerage)).toEqual(['5.0546', '2.4777', '2.4777']);
    expect(total(a, 'quantity')).toBe('101.0000');
    for (const k of ['brokerage', 'taxes', 'other_charges']) expect(total(a, k)).toBe(D({ brokerage: '10.01', taxes: '3.33', other_charges: '1' }[k]).toFixed(4));
  });

  it('breaks ties by order id and is the same whatever order the input is in', () => {
    // 3 units over three equal orders of 2 -> 1 each; 4 units -> the extra one goes to the lowest id
    const equal = [{ id: 7, account_id: 1, remaining: '2' }, { id: 5, account_id: 2, remaining: '2' }, { id: 6, account_id: 3, remaining: '2' }];
    expect(allocate(equal, { quantity: '4', price: '1' }).map((x) => [x.trade_order_id, x.quantity])).toEqual([[5, '2.000000'], [6, '1.000000'], [7, '1.000000']]);
    expect(allocate([...equal].reverse(), { quantity: '4', price: '1' })).toEqual(allocate(equal, { quantity: '4', price: '1' }));
  });

  it('leaves out orders that get nothing and never gives more than an order needs', () => {
    const a = allocate([{ id: 1, account_id: 1, remaining: '1000' }, { id: 2, account_id: 2, remaining: '1' }], { quantity: '1', price: '5', brokerage: '2' });
    expect(a).toEqual([{ trade_order_id: 1, account_id: 1, quantity: '1.000000', price: '5.000000', brokerage: '2.0000', taxes: '0.0000', other_charges: '0.0000' }]);
    const capped = allocate([{ id: 1, account_id: 1, remaining: '3' }, { id: 2, account_id: 2, remaining: '3' }], { quantity: '6', price: '5' });
    expect(capped.map((x) => x.quantity)).toEqual(['3.000000', '3.000000']);
  });

  it('rejects a deal above the open quantity or a fractional deal in whole-unit securities', () => {
    expect(() => allocate(orders, { quantity: '201', price: '1' })).toThrow(/larger than the open quantity/);
    expect(() => allocate(orders, { quantity: '10.5', price: '1' })).toThrow(/whole number/);
  });

  it('splits fund units to six decimals by the amount each order asked for', () => {
    // 10,000 + 5,000 at NAV 23.4567: 639.476141 units; shares 426.317427.33 and 213.158713.67 -> floor, one micro-unit left to the largest
    const a = allocate([{ id: 1, account_id: 1, remaining: '10000' }, { id: 2, account_id: 2, remaining: '5000' }], { quantity: '639.476141', price: '23.4567', other_charges: '0.75' }, { whole: false, basis: 'amount' });
    expect(a.map((x) => x.quantity)).toEqual(['426.317428', '213.158713']);
    expect(total(a, 'quantity')).toBe('639.4761');
    expect(D(a[0].quantity).plus(a[1].quantity).toFixed(6)).toBe('639.476141');
    expect(a.map((x) => x.other_charges)).toEqual(['0.5000', '0.2500']);
  });
});

describe('plan dates', () => {
  const holidays = new Set(['2025-03-31', '2025-04-14']);

  it('moves weekends and holidays forward', () => {
    expect(businessDay('2025-03-28', holidays)).toBe('2025-03-28'); // Friday
    expect(businessDay('2025-03-29', holidays)).toBe('2025-04-01'); // Saturday, Sunday, holiday Monday
    expect(businessDay('2025-04-12', holidays)).toBe('2025-04-15'); // Saturday, Sunday, holiday Monday
  });

  it('monthly on a day of the month, starting from the first date on or after the start', () => {
    const plan = { frequency: 'monthly', day_of_month: 5, start_date: '2025-01-10', end_date: null };
    expect(nextRunDate(plan, '2025-01-09')).toBe('2025-02-05'); // 5 Jan is before the start
    expect(nextRunDate(plan, '2025-02-05')).toBe('2025-03-05');
    expect(nextRunDate(plan, '2025-03-05')).toBe('2025-04-07'); // 5 Apr 2025 is a Saturday
    expect(nextRunDate(plan, '2025-04-07')).toBe('2025-05-05'); // counted from the schedule, not from the 7th
  });

  it('uses the last day of a shorter month and keeps the month when the date rolls forward', () => {
    const plan = { frequency: 'monthly', day_of_month: 31, start_date: '2025-01-01', end_date: null };
    expect(nextRunDate(plan, '2024-12-31')).toBe('2025-01-31');
    expect(nextRunDate(plan, '2025-01-31')).toBe('2025-02-28');
    expect(nextRunDate(plan, '2025-02-28', holidays)).toBe('2025-04-01'); // 31 Mar is a holiday
    expect(nextRunDate(plan, '2025-04-01', holidays)).toBe('2025-04-30'); // April is not skipped
    expect(nextRunDate({ ...plan, start_date: '2024-02-01' }, '2024-02-01')).toBe('2024-02-29'); // leap year
  });

  it('quarterly and weekly', () => {
    const q = { frequency: 'quarterly', day_of_month: 15, start_date: '2025-01-15', end_date: null };
    expect(nextRunDate(q, '2025-01-14')).toBe('2025-01-15');
    expect(nextRunDate(q, '2025-01-15')).toBe('2025-04-15');
    expect(nextRunDate(q, '2025-04-15')).toBe('2025-07-15');
    const w = { frequency: 'weekly', start_date: '2025-03-05', end_date: null }; // a Wednesday
    expect(nextRunDate(w, '2025-03-04')).toBe('2025-03-05');
    expect(nextRunDate(w, '2025-03-05')).toBe('2025-03-12');
    expect(nextRunDate({ ...w, start_date: '2025-03-08' }, '2025-03-07')).toBe('2025-03-10'); // Saturday start runs on Monday
    expect(nextRunDate({ ...w, start_date: '2025-03-08' }, '2025-03-10')).toBe('2025-03-17');
  });

  it('stops after the end date', () => {
    const plan = { frequency: 'monthly', day_of_month: 10, start_date: '2025-01-01', end_date: '2025-03-31' };
    expect(nextRunDate(plan, '2025-02-10')).toBe('2025-03-10');
    expect(nextRunDate(plan, '2025-03-10')).toBeNull();
  });

  it('skips missed runs when asked for the date after a later day', () => {
    const plan = { frequency: 'monthly', day_of_month: 10, start_date: '2025-01-01', end_date: null };
    expect(nextRunDate(plan, '2025-06-20')).toBe('2025-07-10');
  });
});
