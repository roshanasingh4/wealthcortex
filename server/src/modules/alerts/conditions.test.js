import { describe, expect, it } from 'vitest';
import {
  firstBusinessDayOfMonth, firstBusinessDayOfWeek, isBusinessDay, isDue, previousBusinessDay,
} from './calendar.js';
import { CONDITION_TYPES, evaluateCondition, inr, nextAnniversary, normalizeCondition } from './conditions.js';

const DATE = '2025-05-15';
const run = (condition, subject) => evaluateCondition(condition, subject, { date: DATE });
const only = (result) => {
  expect(result).toHaveLength(1);
  return result[0];
};

// Net value 1,000,000: cash 150,000; Alpha 600,000 (cost 500,000); Beta 250,000 (cost 300,000).
const portfolio = (o = {}) => ({
  account_id: 1, label: 'Sample Account (AC1)', net_value: '1000000', cash: '150000', cost: '800000', unrealized_gain: '50000',
  holdings: [
    { security_id: 11, security_name: 'Alpha Industries', market_value: '600000', accrued_income: '0', cost: '500000', unrealized_gain: '100000', priced: true },
    { security_id: 12, security_name: 'Beta Mills', market_value: '250000', accrued_income: '0', cost: '300000', unrealized_gain: '-50000', priced: true },
  ],
  value_then: null, flow_since: '0', ...o,
});

describe('wording helpers', () => {
  it('formats money with Indian grouping', () => {
    expect(inr('1234567.5')).toBe('12,34,567.50');
    expect(inr('-1500')).toBe('-1,500.00');
    expect(inr('999')).toBe('999.00');
    expect(inr('100000')).toBe('1,00,000.00');
    expect(inr('0')).toBe('0.00');
  });
});

describe('portfolio conditions', () => {
  it('value_below and value_above compare the net value with the amount', () => {
    const below = only(run({ type: 'value_below', amount: '1200000' }, portfolio()));
    expect(below).toMatchObject({ value: '1000000.000000', threshold: '1200000.000000', security_id: null });
    expect(below.message).toBe('Sample Account (AC1): net value 10,00,000.00 is below 12,00,000.00.');
    expect(run({ type: 'value_below', amount: '1000000' }, portfolio())).toEqual([]); // equal is not below
    expect(only(run({ type: 'value_above', amount: '999999.99' }, portfolio())).message).toBe('Sample Account (AC1): net value 10,00,000.00 is above 9,99,999.99.');
    expect(run({ type: 'value_above', amount: '1000000' }, portfolio())).toEqual([]);
  });

  it('cash_pct_above and cash_pct_below use cash as a share of net value (15%)', () => {
    const above = only(run({ type: 'cash_pct_above', pct: '10' }, portfolio()));
    expect(above).toMatchObject({ value: '15.000000', threshold: '10.000000' });
    expect(above.message).toBe('Sample Account (AC1): cash is 15.00% of net value, above 10.00% (cash 1,50,000.00).');
    expect(run({ type: 'cash_pct_above', pct: '15' }, portfolio())).toEqual([]);
    expect(only(run({ type: 'cash_pct_below', pct: '20' }, portfolio())).message).toContain('below 20.00%');
    expect(run({ type: 'cash_pct_below', pct: '15' }, portfolio())).toEqual([]);
    // No percentage can be worked out for a portfolio that is worth nothing.
    expect(run({ type: 'cash_pct_below', pct: '20' }, portfolio({ net_value: '0', cash: '0' }))).toEqual([]);
  });

  it('cash_negative fires only below zero', () => {
    expect(run({ type: 'cash_negative' }, portfolio())).toEqual([]);
    expect(run({ type: 'cash_negative' }, portfolio({ cash: '0' }))).toEqual([]);
    const hit = only(run({ type: 'cash_negative' }, portfolio({ cash: '-2500.75' })));
    expect(hit).toMatchObject({ value: '-2500.750000', threshold: '0.000000' });
    expect(hit.message).toBe('Sample Account (AC1): cash balance is negative at -2,500.75.');
  });

  it('unrealized_gain_pct for the whole portfolio: 50,000 on 800,000 = 6.25%', () => {
    const above = only(run({ type: 'unrealized_gain_pct_above', pct: '5' }, portfolio()));
    expect(above).toMatchObject({ value: '6.250000', threshold: '5.000000', security_id: null });
    expect(above.message).toBe('Sample Account (AC1): unrealized gain on the portfolio is 6.25% of cost, above 5.00%.');
    expect(run({ type: 'unrealized_gain_pct_above', pct: '6.25' }, portfolio())).toEqual([]);
    expect(only(run({ type: 'unrealized_gain_pct_below', pct: '10' }, portfolio())).value).toBe('6.250000');
    expect(run({ type: 'unrealized_gain_pct_below', pct: '-5' }, portfolio())).toEqual([]);
  });

  it('unrealized_gain_pct for one security: Beta is down 50,000 on 300,000 = -16.67%', () => {
    const hit = only(run({ type: 'unrealized_gain_pct_below', pct: '-10', security_id: 12 }, portfolio()));
    expect(hit).toMatchObject({ value: '-16.666667', threshold: '-10.000000', security_id: 12 });
    expect(hit.message).toBe('Sample Account (AC1): unrealized gain on Beta Mills is -16.67% of cost, below -10.00%.');
    expect(only(run({ type: 'unrealized_gain_pct_above', pct: '15', security_id: 11 }, portfolio())).value).toBe('20.000000');
    expect(run({ type: 'unrealized_gain_pct_above', pct: '15', security_id: 99 }, portfolio())).toEqual([]); // not held
  });

  it('unpriced holdings are left out of gain percentages', () => {
    const p = portfolio();
    p.holdings[1].priced = false; // carried at cost; only Alpha counts: 100,000 on 500,000 = 20%
    expect(only(run({ type: 'unrealized_gain_pct_above', pct: '15' }, p)).value).toBe('20.000000');
    expect(run({ type: 'unrealized_gain_pct_below', pct: '0', security_id: 12 }, p)).toEqual([]);
  });

  it('position_weight_above gives one result per holding over the limit', () => {
    const hits = run({ type: 'position_weight_above', pct: '20' }, portfolio());
    expect(hits.map((h) => [h.security_id, h.value])).toEqual([[11, '60.000000'], [12, '25.000000']]);
    const hit = only(run({ type: 'position_weight_above', pct: '25' }, portfolio()));
    expect(hit.message).toBe('Sample Account (AC1): Alpha Industries is 60.00% of the portfolio, above 25.00%.');
    expect(run({ type: 'position_weight_above', pct: '60' }, portfolio())).toEqual([]);
  });

  it('position weight includes accrued income', () => {
    const p = portfolio();
    p.holdings[1].accrued_income = '10000'; // (250,000 + 10,000) / 1,000,000 = 26%
    expect(run({ type: 'position_weight_above', pct: '25.5' }, p).map((h) => h.security_id)).toEqual([11, 12]);
  });

  it('value_change_pct takes capital flows out of the change', () => {
    // 900,000 -> 1,000,000 with 150,000 added: (1,000,000 - 150,000 - 900,000) / 900,000 = -5.5556%
    const p = portfolio({ value_then: '900000', flow_since: '150000' });
    const down = only(run({ type: 'value_change_pct', days: 30, pct: '5', direction: 'down' }, p));
    expect(down).toMatchObject({ value: '-5.555556', threshold: '5.000000' });
    expect(down.message).toBe('Sample Account (AC1): value fell 5.56% over 30 days, more than 5.00% (9,00,000.00 to 10,00,000.00, net capital flow 1,50,000.00).');
    expect(run({ type: 'value_change_pct', days: 30, pct: '6', direction: 'down' }, p)).toEqual([]);
    expect(run({ type: 'value_change_pct', days: 30, pct: '5', direction: 'up' }, p)).toEqual([]);
    expect(run({ type: 'value_change_pct', days: 30, pct: '5', direction: 'either' }, p)).toHaveLength(1);
    // No flows: 800,000 -> 1,000,000 = +25%
    const up = only(run({ type: 'value_change_pct', days: 1, pct: '20', direction: 'up' }, portfolio({ value_then: '800000' })));
    expect(up.value).toBe('25.000000');
    expect(up.message).toContain('value rose 25.00% over 1 day,');
    // Nothing to compare with.
    expect(run({ type: 'value_change_pct', days: 30, pct: '5', direction: 'either' }, portfolio({ value_then: null }))).toEqual([]);
    expect(run({ type: 'value_change_pct', days: 30, pct: '5', direction: 'either' }, portfolio({ value_then: '0' }))).toEqual([]);
  });

  it('net_flow_above by direction', () => {
    const inflow = portfolio({ flow_since: '250000' });
    const hit = only(run({ type: 'net_flow_above', days: 7, amount: '200000', direction: 'in' }, inflow));
    expect(hit).toMatchObject({ value: '250000.000000', threshold: '200000.000000' });
    expect(hit.message).toBe('Sample Account (AC1): net capital added was 2,50,000.00 over 7 days, more than 2,00,000.00.');
    expect(run({ type: 'net_flow_above', days: 7, amount: '200000', direction: 'out' }, inflow)).toEqual([]);
    expect(run({ type: 'net_flow_above', days: 7, amount: '250000', direction: 'in' }, inflow)).toEqual([]);
    const outflow = portfolio({ flow_since: '-300000' });
    expect(only(run({ type: 'net_flow_above', days: 7, amount: '200000', direction: 'out' }, outflow)).message)
      .toBe('Sample Account (AC1): net capital withdrawn was 3,00,000.00 over 7 days, more than 2,00,000.00.');
    expect(run({ type: 'net_flow_above', days: 7, amount: '200000', direction: 'in' }, outflow)).toEqual([]);
    expect(run({ type: 'net_flow_above', days: 7, amount: '200000', direction: 'either' }, outflow)).toHaveLength(1);
  });
});

describe('market conditions', () => {
  const security = (o = {}) => ({ security_id: 11, security_name: 'Alpha Industries', price: '90', price_date: '2025-05-14', price_then: '100', price_then_date: '2025-05-07', ...o });

  it('price_change_pct: 100 -> 90 is a 10% fall', () => {
    const hit = only(run({ type: 'price_change_pct', days: 7, pct: '8', direction: 'down' }, security()));
    expect(hit).toMatchObject({ value: '-10.000000', threshold: '8.000000', security_id: 11 });
    expect(hit.message).toBe('Alpha Industries: price fell 10.00% over 7 days, more than 8.00% (100 to 90).');
    expect(run({ type: 'price_change_pct', days: 7, pct: '10', direction: 'down' }, security())).toEqual([]);
    expect(run({ type: 'price_change_pct', days: 7, pct: '8', direction: 'up' }, security())).toEqual([]);
    expect(run({ type: 'price_change_pct', days: 7, pct: '8', direction: 'either' }, security())).toHaveLength(1);
    expect(only(run({ type: 'price_change_pct', days: 7, pct: '8', direction: 'up' }, security({ price: '112.5' }))).value).toBe('12.500000');
    expect(run({ type: 'price_change_pct', days: 7, pct: '1', direction: 'either' }, security({ price_then: null }))).toEqual([]);
    expect(run({ type: 'price_change_pct', days: 7, pct: '1', direction: 'either' }, security({ price: null }))).toEqual([]);
  });

  it('price_above and price_below', () => {
    expect(only(run({ type: 'price_above', security_id: 11, price: '89.5' }, security())).message).toBe('Alpha Industries: price 90 is above 89.5.');
    expect(run({ type: 'price_above', security_id: 11, price: '90' }, security())).toEqual([]);
    expect(only(run({ type: 'price_below', security_id: 11, price: '95' }, security()))).toMatchObject({ value: '90.000000', threshold: '95.000000', security_id: 11 });
    expect(run({ type: 'price_below', security_id: 11, price: '90' }, security())).toEqual([]);
    expect(run({ type: 'price_below', security_id: 11, price: '95' }, security({ price: null }))).toEqual([]);
  });
});

describe('account conditions', () => {
  const account = (o = {}) => ({
    account_id: 1, label: 'Sample Account (AC1)', status: 'active', inception_date: '2022-06-01', kyc_status: 'verified',
    last_activity_date: null, maturities: [], lots: [], ...o,
  });

  it('maturity_within_days: from today up to the limit, never past maturities', () => {
    const a = account({ maturities: [
      { security_id: 21, security_name: 'Bond A', maturity_date: '2025-06-01' }, // 17 days
      { security_id: 22, security_name: 'Bond B', maturity_date: '2025-06-14' }, // 30 days
      { security_id: 23, security_name: 'Bond C', maturity_date: '2025-06-15' }, // 31 days
      { security_id: 24, security_name: 'Bond D', maturity_date: '2025-05-14' }, // yesterday
      { security_id: 25, security_name: 'Bond E', maturity_date: DATE }, // today
    ] });
    const hits = run({ type: 'maturity_within_days', days: 30 }, a);
    expect(hits.map((h) => [h.security_id, h.value])).toEqual([[21, '17.000000'], [22, '30.000000'], [25, '0.000000']]);
    expect(hits[0].message).toBe('Sample Account (AC1): Bond A matures on 1 Jun 2025 (in 17 days).');
    expect(hits[2].message).toBe('Sample Account (AC1): Bond E matures on 15 May 2025 (today).');
  });

  it('inception_anniversary_within_days', () => {
    // Inception 1 June 2022: the 3rd anniversary is 17 days after 15 May 2025.
    const hit = only(run({ type: 'inception_anniversary_within_days', days: 17 }, account()));
    expect(hit).toMatchObject({ value: '17.000000', threshold: '17.000000' });
    expect(hit.message).toBe('Sample Account (AC1): 3rd anniversary of inception is on 1 Jun 2025 (in 17 days).');
    expect(run({ type: 'inception_anniversary_within_days', days: 16 }, account())).toEqual([]);
    // The anniversary itself counts; the day after, the next one is a year away.
    expect(only(run({ type: 'inception_anniversary_within_days', days: 1 }, account({ inception_date: '2024-05-15' }))).message).toContain('1st anniversary of inception is on 15 May 2025 (today)');
    expect(run({ type: 'inception_anniversary_within_days', days: 30 }, account({ inception_date: '2024-05-14' }))).toEqual([]);
    expect(run({ type: 'inception_anniversary_within_days', days: 30 }, account({ inception_date: null }))).toEqual([]);
  });

  it('nextAnniversary handles the year boundary and 29 February', () => {
    expect(nextAnniversary('2022-06-01', '2025-05-15')).toEqual({ date: '2025-06-01', years: 3 });
    expect(nextAnniversary('2024-01-10', '2024-12-28')).toEqual({ date: '2025-01-10', years: 1 });
    expect(nextAnniversary('2024-02-29', '2025-02-01')).toEqual({ date: '2025-02-28', years: 1 });
    expect(nextAnniversary('2025-01-10', '2025-01-10')).toEqual({ date: '2026-01-10', years: 1 });
    expect(nextAnniversary('2026-01-10', '2025-01-10')).toBeNull();
  });

  it('kyc_status_is', () => {
    expect(only(run({ type: 'kyc_status_is', status: 'expired' }, account({ kyc_status: 'expired' }))).message).toBe('Sample Account (AC1): KYC status is expired.');
    expect(run({ type: 'kyc_status_is', status: 'expired' }, account())).toEqual([]);
  });

  it('no_activity_days counts from the last transaction, or from inception when there is none', () => {
    const quiet = account({ last_activity_date: '2025-02-14' }); // 90 days before 15 May
    expect(run({ type: 'no_activity_days', days: 90 }, quiet)).toEqual([]);
    const hit = only(run({ type: 'no_activity_days', days: 89 }, quiet));
    expect(hit).toMatchObject({ value: '90.000000', threshold: '89.000000' });
    expect(hit.message).toBe('Sample Account (AC1): last transaction was on 14 Feb 2025, 90 days ago (more than 89).');
    expect(only(run({ type: 'no_activity_days', days: 365 }, account())).message).toContain('no transactions since inception on 1 Jun 2022, 1079 days ago');
    expect(run({ type: 'no_activity_days', days: 89 }, { ...quiet, status: 'suspended' })).toEqual([]);
  });

  it('lots_turning_long_term_within_days: a lot turns on the first long-term date of the shared holding-period rule', () => {
    const a = account({ lots: [
      // Equity (365 days): acquired 20 May 2024 -> held 365 days on 20 May 2025 -> long term from 21 May 2025 (6 days away).
      { security_id: 11, security_name: 'Alpha Industries', acquired_date: '2024-05-20', quantity: '100', long_term_days: 365 },
      { security_id: 11, security_name: 'Alpha Industries', acquired_date: '2024-05-27', quantity: '50.5', long_term_days: 365 }, // 28 May, 13 days
      { security_id: 11, security_name: 'Alpha Industries', acquired_date: '2024-07-01', quantity: '70', long_term_days: 365 }, // too far
      { security_id: 11, security_name: 'Alpha Industries', acquired_date: '2023-01-01', quantity: '500', long_term_days: 365 }, // already long term
      // The date itself, as evaluate.js gives it (longTermOn). 24 months: acquired 17 May 2023, long term from 18 May 2025 (3 days).
      { security_id: 21, security_name: 'Bond A', acquired_date: '2023-05-17', quantity: '10', long_term_on: '2025-05-18' },
      // A security that is never long term (an unlisted bond, a debt fund unit) has no date and never fires.
      { security_id: 22, security_name: 'Debt Fund B', acquired_date: '2020-05-17', quantity: '10', long_term_on: null },
      // A plain threshold is still accepted and goes through the same helper: 36 calendar months, not 1,096 days
      // (17 May 2022 + 36 months = 17 May 2025, long term from 18 May 2025, although that is day 1,097).
      { security_id: 23, security_name: 'Bond C', acquired_date: '2022-05-17', quantity: '4', long_term_days: 1095 },
    ] });
    const hits = run({ type: 'lots_turning_long_term_within_days', days: 14 }, a);
    expect(hits.map((h) => [h.security_id, h.value])).toEqual([[11, '150.500000'], [21, '10.000000'], [23, '4.000000']]);
    expect(hits[0].message).toBe('Sample Account (AC1): 150.5 of Alpha Industries turns long term between 21 May 2025 and 28 May 2025.');
    expect(hits[1].message).toBe('Sample Account (AC1): 10 of Bond A turns long term on 18 May 2025.');
    expect(hits[2].message).toBe('Sample Account (AC1): 4 of Bond C turns long term on 18 May 2025.');
    expect(run({ type: 'lots_turning_long_term_within_days', days: 5 }, a).map((h) => h.security_id)).toEqual([21, 23]);
    expect(run({ type: 'lots_turning_long_term_within_days', days: 2 }, a)).toEqual([]);
    expect(run({ type: 'lots_turning_long_term_within_days', days: 1 }, a)).toEqual([]);
  });
});

describe('normalizeCondition', () => {
  it('every condition type has an evaluator', () => {
    for (const type of Object.keys(CONDITION_TYPES)) {
      expect(() => evaluateCondition({ type }, { holdings: [], maturities: [], lots: [] }, { date: DATE }), type).not.toThrow(/Unknown alert condition/);
    }
    expect(() => evaluateCondition({ type: 'nonsense' }, {})).toThrow('Unknown alert condition');
    expect(Object.keys(CONDITION_TYPES)).toHaveLength(18);
  });

  it('cleans values and applies defaults', () => {
    expect(normalizeCondition('portfolio', { type: 'value_below', amount: 100000, extra: 'dropped' })).toEqual({ type: 'value_below', amount: '100000', level: 'account' });
    expect(normalizeCondition('portfolio', { type: 'value_change_pct', days: '30', pct: '5' })).toEqual({ type: 'value_change_pct', days: 30, pct: '5', direction: 'down', level: 'account' });
    expect(normalizeCondition('market', { type: 'price_change_pct', days: 5, pct: '7.5', security_id: '' })).toEqual({ type: 'price_change_pct', days: 5, pct: '7.5', direction: 'either' });
    expect(normalizeCondition('portfolio', { type: 'unrealized_gain_pct_below', pct: '-10', security_id: '12' })).toEqual({ type: 'unrealized_gain_pct_below', pct: '-10', security_id: 12, level: 'account' });
  });

  it('rejects unknown types, the wrong kind and bad or missing fields', () => {
    const details = (fn) => { try { fn(); } catch (err) { return { status: err.status, paths: err.details.map((d) => d.path) }; } return null; };
    expect(details(() => normalizeCondition('portfolio', { type: 'nope' }))).toEqual({ status: 400, paths: ['condition.type'] });
    expect(details(() => normalizeCondition('market', { type: 'value_below', amount: '1' }))).toEqual({ status: 400, paths: ['condition.type'] });
    expect(details(() => normalizeCondition('portfolio', { type: 'value_below' }))).toEqual({ status: 400, paths: ['condition.amount'] });
    expect(details(() => normalizeCondition('portfolio', { type: 'value_change_pct', days: 0, pct: '-3', direction: 'sideways' })))
      .toEqual({ status: 400, paths: ['condition.days', 'condition.pct', 'condition.direction'] });
    expect(details(() => normalizeCondition('market', { type: 'price_above', price: '0' }))).toEqual({ status: 400, paths: ['condition.security_id', 'condition.price'] });
    expect(details(() => normalizeCondition('account', { type: 'kyc_status_is', status: 'unknown' }))).toEqual({ status: 400, paths: ['condition.status'] });
  });
});

describe('scheduling', () => {
  // May 2025: the 1st is a Thursday; the 3rd and 4th are a weekend; the 5th is a Monday.
  const none = new Set();

  it('business days skip weekends and holidays', () => {
    expect(isBusinessDay('2025-05-02')).toBe(true);
    expect(isBusinessDay('2025-05-03')).toBe(false);
    expect(isBusinessDay('2025-05-02', new Set(['2025-05-02']))).toBe(false);
    expect(previousBusinessDay('2025-05-05')).toBe('2025-05-02'); // Monday -> Friday
    expect(previousBusinessDay('2025-05-05', new Set(['2025-05-02']))).toBe('2025-05-01');
    expect(previousBusinessDay('2025-05-07')).toBe('2025-05-06');
  });

  it('daily rules are due on every run', () => {
    expect(isDue('daily', '2025-05-15', none)).toBe(true);
    expect(isDue('daily', '2025-05-17', none)).toBe(true); // a Saturday run still evaluates daily rules
    expect(isDue('hourly', '2025-05-15', none)).toBe(false);
  });

  it('weekly rules are due on Monday, or the first business day when Monday is a holiday', () => {
    expect(firstBusinessDayOfWeek('2025-05-15')).toBe('2025-05-12');
    expect(isDue('weekly', '2025-05-12', none)).toBe(true);
    expect(isDue('weekly', '2025-05-13', none)).toBe(false);
    expect(isDue('weekly', '2025-05-18', none)).toBe(false); // Sunday
    const mondayOff = new Set(['2025-05-12']);
    expect(isDue('weekly', '2025-05-12', mondayOff)).toBe(false);
    expect(isDue('weekly', '2025-05-13', mondayOff)).toBe(true);
    expect(isDue('weekly', '2025-05-14', mondayOff)).toBe(false);
    expect(firstBusinessDayOfWeek('2025-05-14', new Set(['2025-05-12', '2025-05-13', '2025-05-14', '2025-05-15', '2025-05-16']))).toBeNull();
  });

  it('monthly rules are due on the first business day of the month', () => {
    expect(firstBusinessDayOfMonth('2025-05-20')).toBe('2025-05-01');
    expect(isDue('monthly', '2025-05-01', none)).toBe(true);
    expect(isDue('monthly', '2025-05-02', none)).toBe(false);
    expect(isDue('monthly', '2025-05-02', new Set(['2025-05-01']))).toBe(true);
    // June 2025 starts on a Sunday; March 2025 on a Saturday.
    expect(firstBusinessDayOfMonth('2025-06-15')).toBe('2025-06-02');
    expect(isDue('monthly', '2025-06-01', none)).toBe(false);
    expect(isDue('monthly', '2025-06-02', none)).toBe(true);
    expect(firstBusinessDayOfMonth('2025-03-31')).toBe('2025-03-03');
  });
});
