import { describe, expect, it } from 'vitest';
import { applicableRules, evaluate, frozenQuantity, restriction, ruleSentence, simulate, utilisation } from './evaluator.js';

// Net value 1,00,000: Alpha 14,200 + Beta 30,800 + Gamma 25,000 + Delta bond 25,000 + cash 5,000.
const EQ = 1; const FI = 2;
const portfolio = {
  net_value: '100000', cash: '5000',
  positions: [
    { security_id: 1, security_name: 'Alpha Industries', quantity: '142', price: '100', market_value: '14200', sector: 'Industrials', asset_class_id: EQ, asset_class: 'Equity', security_type_id: 10, issuer_id: 1, issuer_name: 'Alpha Group' },
    { security_id: 2, security_name: 'Beta Finance', quantity: '308', price: '100', market_value: '30800', sector: 'Financials', asset_class_id: EQ, asset_class: 'Equity', security_type_id: 10, issuer_id: 2, issuer_name: 'Beta Group' },
    { security_id: 3, security_name: 'Gamma Bank', quantity: '250', price: '100', market_value: '25000', sector: 'Financials', asset_class_id: EQ, asset_class: 'Equity', security_type_id: 10, issuer_id: 2, issuer_name: 'Beta Group' },
    { security_id: 4, security_name: 'Delta Bond', quantity: '25', price: '1000', market_value: '25000', sector: null, asset_class_id: FI, asset_class: 'Fixed income', security_type_id: 20, issuer_id: 3, issuer_name: 'Delta Corp' },
  ],
};
let seq = 0;
const rule = (kind, o = {}) => ({ id: ++seq, kind, scope_kind: 'firm', target_kind: 'none', severity: 'error', ...o });
const one = (r, trades) => evaluate([r], portfolio, trades);
const buyAlpha = { security_id: 1, side: 'buy', quantity: '58' }; // 5,800: Alpha becomes 20,000 = 20%, cash -800

describe('evaluate: limits on the portfolio as it stands', () => {
  it('max_security_pct reports each security above the limit, in plain words', () => {
    const v = one(rule('max_security_pct', { limit_value: '20' }));
    expect(v.map((x) => [x.subject_name, x.actual])).toEqual([['Beta Finance', '30.800000'], ['Gamma Bank', '25.000000'], ['Delta Bond', '25.000000']]);
    const alpha = one(rule('max_security_pct', { limit_value: '10' }))[0];
    expect(alpha).toMatchObject({ actual: '14.200000', limit: '10.000000', severity: 'error', limit_unit: 'pct', security_id: 1 });
    expect(alpha.message).toBe('Alpha Industries is 14.2% of the portfolio; the limit is 10%');
  });

  it('max_security_pct on one security only looks at that security', () => {
    expect(one(rule('max_security_pct', { limit_value: '10', target_kind: 'security', target_id: 3 })).map((x) => x.subject_name)).toEqual(['Gamma Bank']);
  });

  it('max_sector_pct sums the sector (30,800 + 25,000 = 55.8%)', () => {
    const v = one(rule('max_sector_pct', { limit_value: '50' }));
    expect(v).toHaveLength(1);
    expect(v[0].actual).toBe('55.800000');
    expect(v[0].message).toBe('The Financials sector is 55.8% of the portfolio; the limit is 50%');
    expect(one(rule('max_sector_pct', { limit_value: '56' }))).toEqual([]);
    expect(one(rule('max_sector_pct', { limit_value: '10', target_kind: 'sector', target_text: 'industrials' }))[0].actual).toBe('14.200000');
  });

  it('max_issuer_pct sums the issuer', () => {
    const v = one(rule('max_issuer_pct', { limit_value: '50' }));
    expect(v.map((x) => [x.subject_name, x.actual])).toEqual([['Beta Group', '55.800000']]);
  });

  it('asset class maximum and minimum (equity 70%, fixed income 25%)', () => {
    expect(one(rule('max_asset_class_pct', { limit_value: '60', target_kind: 'asset_class', target_id: EQ }))[0]).toMatchObject({ actual: '70.000000', message: 'Equity is 70% of the portfolio; the limit is 60%' });
    expect(one(rule('max_asset_class_pct', { limit_value: '70', target_kind: 'asset_class', target_id: EQ }))).toEqual([]);
    expect(one(rule('min_asset_class_pct', { limit_value: '30', target_kind: 'asset_class', target_id: FI }))[0]).toMatchObject({ actual: '25.000000', message: 'Fixed income is 25% of the portfolio; the minimum is 30%' });
    expect(one(rule('min_asset_class_pct', { limit_value: '25', target_kind: 'asset_class', target_id: FI }))).toEqual([]);
  });

  it('cash counts towards the cash asset class when the portfolio says which one that is', () => {
    const r = rule('min_asset_class_pct', { limit_value: '6', target_kind: 'asset_class', target_id: 7, target_label: 'Cash and equivalents' });
    expect(evaluate([r], { ...portfolio, cash_asset_class_id: 7 })[0].actual).toBe('5.000000');
  });

  it('max_positions counts holdings', () => {
    expect(one(rule('max_positions', { limit_value: '3' }))[0]).toMatchObject({ actual: '4.000000', limit: '3.000000', message: 'The portfolio holds 4 positions; the limit is 3' });
    expect(one(rule('max_positions', { limit_value: '4' }))).toEqual([]);
  });

  it('minimum cash as a percentage and as an amount', () => {
    expect(one(rule('min_cash_pct', { limit_value: '10' }))[0].message).toBe('Cash is 5% of the portfolio; the minimum is 10%');
    expect(one(rule('min_cash_pct', { limit_value: '5' }))).toEqual([]);
    expect(one(rule('min_cash_amount', { limit_value: '600000' }))[0].message).toBe('Cash is 5,000; the minimum is 6,00,000');
    expect(one(rule('min_cash_amount', { limit_value: '5000' }))).toEqual([]);
  });

  it('rules about trades say nothing without a trade', () => {
    expect(evaluate([rule('no_buy', { target_kind: 'security', target_id: 1 }), rule('freeze_quantity', { target_kind: 'security', target_id: 1, limit_value: '500' }), rule('max_order_value', { limit_value: '1' })], portfolio)).toEqual([]);
  });

  it('keeps the severity of a warning rule', () => {
    expect(one(rule('max_positions', { limit_value: '3', severity: 'warning' }))[0].severity).toBe('warning');
  });
});

describe('evaluate: proposed trades', () => {
  it('simulates the portfolio after the trades at current prices', () => {
    const after = simulate(portfolio, [buyAlpha, { security_id: 9, side: 'buy', quantity: '10', price: '50', security_name: 'New Co', sector: 'Energy' }, { security_id: 2, side: 'sell', value: '800' }]);
    expect(after.cash).toBe('-500.0000'); // 5000 - 5800 - 500 + 800
    expect(after.positions.find((p) => p.security_id === 1)).toMatchObject({ quantity: '200.000000', market_value: '20000.0000' });
    expect(after.positions.find((p) => p.security_id === 9)).toMatchObject({ quantity: '10.000000', market_value: '500.0000', sector: 'Energy' });
    expect(after.positions.find((p) => p.security_id === 2)).toMatchObject({ quantity: '300.000000', market_value: '30000.0000' });
  });

  it('reports only what the trade makes worse', () => {
    const v = one(rule('max_security_pct', { limit_value: '10' }), [buyAlpha]);
    expect(v).toHaveLength(1); // Beta, Gamma and Delta are above 10% too, but the trade does not touch them
    expect(v[0].message).toBe('Alpha Industries would be 20% of the portfolio; the limit is 10%');
  });

  it('a sale that reduces an existing excess is not a violation', () => {
    expect(one(rule('max_security_pct', { limit_value: '10', target_kind: 'security', target_id: 1 }), [{ security_id: 1, side: 'sell', quantity: '20' }])).toEqual([]);
  });

  it('a buy that takes cash below the minimum is reported', () => {
    const v = one(rule('min_cash_pct', { limit_value: '2' }), [buyAlpha]);
    expect(v[0].message).toBe('Cash would be -0.8% of the portfolio; the minimum is 2%');
  });

  it('a new position counts towards the position limit', () => {
    const t = { security_id: 9, side: 'buy', quantity: '10', price: '50', security_name: 'New Co' };
    expect(one(rule('max_positions', { limit_value: '4' }), [t])[0].message).toBe('The portfolio would hold 5 positions; the limit is 4');
    expect(one(rule('max_positions', { limit_value: '4' }), [buyAlpha])).toEqual([]);
  });

  it('no_buy and no_sell match the target of the trade', () => {
    const noBuySector = rule('no_buy', { target_kind: 'sector', target_text: 'Financials', note: 'Group policy' });
    expect(one(noBuySector, [buyAlpha])).toEqual([]);
    expect(one(noBuySector, [{ security_id: 2, side: 'buy', quantity: '1' }])[0].message).toBe('Beta Finance is on the no-buy list (Group policy)');
    expect(one(noBuySector, [{ security_id: 2, side: 'sell', quantity: '1' }])).toEqual([]);
    const noSell = rule('no_sell', { target_kind: 'issuer', target_id: 2 });
    expect(one(noSell, [{ security_id: 3, side: 'sell', quantity: '1' }])[0].message).toBe('Gamma Bank is on the no-sell list');
    expect(one(rule('no_buy', { target_kind: 'asset_class', target_id: FI }), [{ security_id: 4, side: 'buy', quantity: '1' }])).toHaveLength(1);
    expect(one(rule('no_buy', { target_kind: 'security_type', target_id: 20 }), [buyAlpha])).toEqual([]);
  });

  it('freeze_quantity stops a sale that would leave less than the frozen quantity', () => {
    const freeze = rule('freeze_quantity', { target_kind: 'security', target_id: 1, limit_value: '100' });
    expect(one(freeze, [{ security_id: 1, side: 'sell', quantity: '42' }])).toEqual([]); // leaves exactly 100
    const v = one(freeze, [{ security_id: 1, side: 'sell', quantity: '50' }]);
    expect(v[0]).toMatchObject({ actual: '92.000000', limit: '100.000000' });
    expect(v[0].message).toBe('Selling 50 Alpha Industries would leave 92; 100 are frozen and may not be sold');
    expect(frozenQuantity([freeze, rule('freeze_quantity', { target_kind: 'security', target_id: 1, limit_value: '120' })], 1).toString()).toBe('120');
    expect(frozenQuantity([freeze], 2).toString()).toBe('0');
  });

  it('max_order_value looks at each order', () => {
    const r = rule('max_order_value', { limit_value: '5000' });
    expect(one(r, [buyAlpha])[0].message).toBe('This order is worth 5,800; the limit per order is 5,000');
    expect(one(r, [{ security_id: 1, side: 'buy', quantity: '50' }])).toEqual([]);
  });

  it('restriction finds the rule that blocks a side', () => {
    const rules = [rule('no_buy', { target_kind: 'security', target_id: 1 })];
    expect(restriction(rules, { security_id: 1 }, 'buy')).toBe(rules[0]);
    expect(restriction(rules, { security_id: 1 }, 'sell')).toBeNull();
  });
});

describe('applicableRules', () => {
  const account = { id: 5, family_group_id: 7, strategy_id: 9 };
  const firm = rule('max_security_pct', { limit_value: '10' });
  const strategy = rule('max_security_pct', { limit_value: '15', scope_kind: 'strategy', scope_id: 9 });
  const group = rule('max_security_pct', { limit_value: '20', scope_kind: 'family_group', scope_id: 7 });
  const own = rule('max_security_pct', { limit_value: '25', scope_kind: 'account', scope_id: 5 });

  it('the most specific rule of the same kind and target wins', () => {
    expect(applicableRules([firm, strategy], account)).toEqual([strategy]);
    expect(applicableRules([firm, strategy, group], account)).toEqual([group]);
    expect(applicableRules([firm, strategy, group, own], account)).toEqual([own]);
    expect(applicableRules([firm, strategy, group, own], { id: 6, family_group_id: 1, strategy_id: 2 })).toEqual([firm]);
  });

  it('rules with different targets or kinds all apply', () => {
    const onAlpha = rule('max_security_pct', { limit_value: '5', target_kind: 'security', target_id: 1 });
    const cash = rule('min_cash_pct', { limit_value: '2', scope_kind: 'strategy', scope_id: 9 });
    expect(applicableRules([firm, onAlpha, cash], account)).toEqual([firm, onAlpha, cash]);
  });

  it('leaves out inactive, unapproved and out-of-date rules', () => {
    const rules = [
      rule('max_positions', { limit_value: '1', active: false }), rule('max_positions', { limit_value: '2', approval_status: 'pending' }),
      rule('max_positions', { limit_value: '3', valid_from: '2025-04-01' }), rule('max_positions', { limit_value: '4', valid_to: '2025-02-28' }),
      rule('max_positions', { limit_value: '5', valid_from: '2025-01-01', valid_to: '2025-12-31', approval_status: 'approved' }),
    ];
    expect(applicableRules(rules, account, '2025-03-31').map((r) => r.limit_value)).toEqual(['5']);
  });
});

describe('utilisation', () => {
  it('gives the measurement closest to the limit for every rule', () => {
    const u = utilisation([
      rule('max_security_pct', { limit_value: '40' }), rule('min_cash_pct', { limit_value: '2' }), rule('max_positions', { limit_value: '3' }),
      rule('no_buy', { target_kind: 'security', target_id: 1 }), rule('freeze_quantity', { target_kind: 'security', target_id: 1, limit_value: '71' }),
    ], portfolio);
    expect(u[0]).toMatchObject({ subject_name: 'Beta Finance', actual: '30.800000', utilisation_pct: '77.00', breached: false });
    expect(u[1]).toMatchObject({ actual: '5.000000', utilisation_pct: '40.00', breached: false });
    expect(u[2]).toMatchObject({ actual: '4.000000', utilisation_pct: '133.33', breached: true });
    expect(u[3]).toMatchObject({ actual: null, utilisation_pct: null, breached: false });
    expect(u[4]).toMatchObject({ actual: '142.000000', limit: '71.000000', utilisation_pct: '50.00' });
  });
});

describe('ruleSentence', () => {
  it('says each rule in plain words', () => {
    const s = (kind, o) => ruleSentence(rule(kind, o));
    expect(s('max_security_pct', { limit_value: '10.000000', scope_kind: 'strategy', scope_label: 'Core Equity' })).toBe('Accounts in Core Equity may hold at most 10% in any one security');
    expect(s('max_security_pct', { limit_value: '5', target_kind: 'security', target_label: 'Alpha Industries' })).toBe('Every account may hold at most 5% in Alpha Industries');
    expect(s('max_sector_pct', { limit_value: '25' })).toBe('Every account may hold at most 25% in any one sector');
    expect(s('min_asset_class_pct', { limit_value: '20', target_kind: 'asset_class', target_label: 'Fixed income', scope_kind: 'family_group', scope_label: 'Meridian Family' })).toBe('Accounts of Meridian Family must hold at least 20% in Fixed income');
    expect(s('max_positions', { limit_value: '25', scope_kind: 'account', scope_label: 'AC01 - Sample' })).toBe('Account AC01 - Sample may hold at most 25 positions');
    expect(s('min_cash_amount', { limit_value: '150000' })).toBe('Every account must keep at least 1,50,000 in cash');
    expect(s('no_buy', { target_kind: 'sector', target_text: 'Tobacco' })).toBe('Every account may not buy securities in the Tobacco sector');
    expect(s('no_sell', { target_kind: 'security', target_label: 'Alpha Industries', severity: 'warning' })).toBe('Every account may not sell Alpha Industries (warning only)');
    expect(s('freeze_quantity', { target_kind: 'security', target_label: 'Alpha Industries', limit_value: '500' })).toBe('Every account must keep 500 units of Alpha Industries; they are frozen and may not be sold');
    expect(s('max_order_value', { limit_value: '1000000' })).toBe('Every account may not place a single order above 10,00,000');
  });
});
