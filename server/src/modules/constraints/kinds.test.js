import { describe, expect, it } from 'vitest';
import { evaluate, furtherOut, isMinKind, ruleSentence, utilisation } from './evaluator.js';

// Net value 1,00,000: Alpha 14,200 + Beta 30,800 + Gamma 25,000 (all type 10) + Delta bond 25,000 (type 20) + cash 5,000.
const portfolio = {
  net_value: '100000', cash: '5000',
  positions: [
    { security_id: 1, security_name: 'Alpha Industries', quantity: '142', price: '100', market_value: '14200', asset_class_id: 1, security_type_id: 10 },
    { security_id: 2, security_name: 'Beta Finance', quantity: '308', price: '100', market_value: '30800', asset_class_id: 1, security_type_id: 10 },
    { security_id: 3, security_name: 'Gamma Bank', quantity: '250', price: '100', market_value: '25000', asset_class_id: 1, security_type_id: 10 },
    { security_id: 4, security_name: 'Delta Bond', quantity: '25', price: '1000', market_value: '25000', asset_class_id: 2, security_type_id: 20 },
  ],
};
let seq = 100;
const rule = (kind, o = {}) => ({ id: ++seq, kind, scope_kind: 'firm', target_kind: 'none', severity: 'error', ...o });
const one = (r, trades) => evaluate([r], portfolio, trades);

describe('rule kinds added for mandates', () => {
  it('max_security_type_pct sums a security type (14,200 + 30,800 + 25,000 = 70%)', () => {
    const r = rule('max_security_type_pct', { target_kind: 'security_type', target_id: 10, target_label: 'Listed shares', limit_value: '65' });
    expect(one(r)).toMatchObject([{ actual: '70.000000', limit: '65.000000', message: 'Listed shares is 70% of the portfolio; the limit is 65%' }]);
    expect(one({ ...r, limit_value: '70' })).toEqual([]);
    // a buy of 10 Delta bonds (10,000) does not touch the type; a buy of 50 Alpha (5,000) takes it to 75%
    expect(one({ ...r, limit_value: '72' }, [{ security_id: 4, side: 'buy', quantity: '10' }])).toEqual([]);
    expect(one({ ...r, limit_value: '72' }, [{ security_id: 1, side: 'buy', quantity: '50' }])[0].message).toBe('Listed shares would be 75% of the portfolio; the limit is 72%');
  });

  it('min_security_pct is a floor on one holding, and a holding that is absent counts as nothing', () => {
    const r = rule('min_security_pct', { target_kind: 'security', target_id: 1, limit_value: '15' });
    expect(one(r)).toMatchObject([{ actual: '14.200000', limit: '15.000000', security_id: 1, message: 'Alpha Industries is 14.2% of the portfolio; the minimum is 15%' }]);
    expect(one({ ...r, limit_value: '14.2' })).toEqual([]);
    expect(one(rule('min_security_pct', { target_kind: 'security', target_id: 9, target_label: 'Omega Ltd', limit_value: '1' }))[0]).toMatchObject({ actual: '0.000000', message: 'Omega Ltd is 0% of the portfolio; the minimum is 1%' });
    // selling 42 Alpha (4,200) takes it from 14.2% to 10%: further below the floor, so the sale is reported
    expect(one(r, [{ security_id: 1, side: 'sell', quantity: '42' }])[0].message).toBe('Alpha Industries would be 10% of the portfolio; the minimum is 15%');
    // buying 5 more is still under 15% but closer, so it is not a violation of the trade
    expect(one(r, [{ security_id: 1, side: 'buy', quantity: '5' }])).toEqual([]);
  });

  it('min_positions and max_cash_pct', () => {
    expect(one(rule('min_positions', { limit_value: '5' }))[0].message).toBe('The portfolio holds 4 positions; the minimum is 5');
    expect(one(rule('min_positions', { limit_value: '4' }))).toEqual([]);
    expect(one(rule('max_cash_pct', { limit_value: '4' }))[0]).toMatchObject({ actual: '5.000000', message: 'Cash is 5% of the portfolio; the limit is 4%' });
    expect(one(rule('max_cash_pct', { limit_value: '5' }))).toEqual([]);
    // a sale of 30 Alpha (3,000) lifts cash to 8%
    expect(one(rule('max_cash_pct', { limit_value: '6' }), [{ security_id: 1, side: 'sell', quantity: '30' }])[0].message).toBe('Cash would be 8% of the portfolio; the limit is 6%');
  });

  it('max_order_pct looks at each order against the portfolio value', () => {
    const r = rule('max_order_pct', { limit_value: '5' });
    expect(one(r)).toEqual([]);
    expect(one(r, [{ security_id: 1, side: 'buy', quantity: '50' }])).toEqual([]); // 5,000 = exactly 5%
    expect(one(r, [{ security_id: 1, side: 'sell', quantity: '51' }])[0]).toMatchObject({ actual: '5.100000', limit: '5.000000', message: 'This order is 5.1% of the portfolio; the limit per order is 5%' });
  });

  it('knows which way each kind gets worse and reads back in words', () => {
    expect([isMinKind('min_positions'), isMinKind('min_security_pct'), isMinKind('max_cash_pct')]).toEqual([true, true, false]);
    expect([furtherOut('max_cash_pct', '9', '8'), furtherOut('max_cash_pct', '7', '8'), furtherOut('min_cash_pct', '1', '2'), furtherOut('min_cash_pct', '2', '2')]).toEqual([true, false, true, false]);
    expect(ruleSentence(rule('max_security_type_pct', { target_kind: 'security_type', target_label: 'Listed shares', limit_value: '65' }))).toBe('Every account may hold at most 65% in securities of type Listed shares');
    expect(ruleSentence(rule('min_security_pct', { target_kind: 'security', target_label: 'Alpha Industries', limit_value: '2.5' }))).toBe('Every account must hold at least 2.5% in Alpha Industries');
    expect(ruleSentence(rule('min_positions', { limit_value: '15' }))).toBe('Every account must hold at least 15 positions');
    expect(ruleSentence(rule('max_cash_pct', { limit_value: '10' }))).toBe('Every account may keep at most 10% in cash');
    expect(ruleSentence(rule('max_order_pct', { limit_value: '5', severity: 'warning' }))).toBe('Every account may not place a single order above 5% of the portfolio (warning only)');
    const used = utilisation([rule('max_cash_pct', { limit_value: '10' }), rule('min_positions', { limit_value: '8' })], portfolio);
    expect(used.map((u) => [u.actual, u.utilisation_pct, u.breached])).toEqual([['5.000000', '50.00', false], ['4.000000', '200.00', true]]);
  });
});
