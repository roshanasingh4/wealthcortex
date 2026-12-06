import { describe, expect, it } from 'vitest';
import { raiseCashPlan, rebalance, saleGains, shortGainFreeQuantity, validateLines } from './engine.js';

// Portfolio worth 1,00,000: X 500 @ 100 = 50,000, Y 200 @ 200 = 40,000, cash 10,000. Z (not held) is priced at 50.
// Model: X 40%, Y 40%, Z 15%, cash 5%.
const X = { security_id: 1, security_name: 'X Ltd', security_family: 'equity', asset_class_id: 1, asset_class: 'Equity', sector: 'Industrials' };
const Y = { security_id: 2, security_name: 'Y Ltd', security_family: 'equity', asset_class_id: 1, asset_class: 'Equity', sector: 'Financials' };
const Z = { security_id: 3, security_name: 'Z Ltd', security_family: 'equity', asset_class_id: 1, asset_class: 'Equity', sector: 'Energy' };
const portfolio = { cash: '10000', positions: [{ ...X, quantity: '500' }, { ...Y, quantity: '200' }] };
const prices = { 1: '100', 2: '200', 3: '50', 4: '30', 5: '12.34' };
const model = { lines: [{ ...X, weight_pct: '40' }, { ...Y, weight_pct: '40' }, { ...Z, weight_pct: '15' }, { line_kind: 'cash', weight_pct: '5' }] };
const run = (options, m = model, p = portfolio) => rebalance(p, m, prices, options);
const trades = (r) => Object.fromEntries(r.lines.filter((l) => l.trade_side).map((l) => [l.security_name, `${l.trade_side} ${Number(l.trade_qty)} = ${Number(l.trade_value)}`]));
const line = (r, name) => r.lines.find((l) => l.security_name === name);

describe('rebalance', () => {
  it('brings the portfolio to the model: sell the overweight, buy the missing, cash to the model', () => {
    const r = run();
    expect(trades(r)).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' });
    expect(line(r, 'X Ltd')).toMatchObject({ current_qty: '500.000000', current_value: '50000.0000', current_pct: '50.0000', target_pct: '40.0000', target_value: '40000.0000', drift_pct: '10.0000', post_qty: '400.000000', post_pct: '40.0000', skipped_reason: null });
    expect(line(r, 'Y Ltd')).toMatchObject({ drift_pct: '0.0000', trade_side: null, post_pct: '40.0000', skipped_reason: null });
    expect(line(r, 'Z Ltd')).toMatchObject({ current_qty: '0.000000', current_pct: '0.0000', drift_pct: '-15.0000', post_pct: '15.0000', price: '50.000000' });
    expect(r.cash).toEqual({ current_value: '10000.0000', current_pct: '10.0000', target_pct: '5.0000', target_value: '5000.0000', post_value: '5000.0000', post_pct: '5.0000' });
    // turnover (10,000 + 15,000) / 1,00,000; drift 10 + 0 + 15 + 5 (cash)
    expect(r.totals).toMatchObject({ total_value: '100000.0000', sell_value: '10000.0000', buy_value: '15000.0000', turnover_pct: '25.0000', cash_before: '10000.0000', cash_after: '5000.0000', trades: 2, skipped: 0, total_abs_drift_pct: '30.0000' });
  });

  it('drift threshold: a line below it is left alone, and the buys are cut to the cash that is then free', () => {
    const r = run({ drift_threshold: 11 });
    expect(line(r, 'X Ltd')).toMatchObject({ trade_side: null, skipped_reason: 'Drift of 10 points is below the threshold of 11' });
    // only 10,000 - 5,000 target cash can be spent: 15,000 scaled by 1/3 -> 100 shares
    expect(line(r, 'Z Ltd')).toMatchObject({ trade_side: 'buy', trade_qty: '100.000000', trade_value: '5000.0000', note: 'Scaled down to the cash available' });
    expect(r.totals).toMatchObject({ cash_after: '5000.0000', turnover_pct: '5.0000' });
    expect(trades(run({ drift_threshold: 10 }))).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' }); // a drift equal to the threshold trades
  });

  it('minimum trade value and minimum trade as a percent of the portfolio', () => {
    const byValue = run({ min_trade_value: 12000 });
    expect(line(byValue, 'X Ltd').skipped_reason).toBe('Trade of 10,000 is below the minimum of 12,000');
    // Z passes at 15,000 but, with the sale gone, is scaled to 5,000 and then falls below the minimum too
    expect(line(byValue, 'Z Ltd').skipped_reason).toBe('Trade of 5,000 is below the minimum of 12,000');
    expect(byValue.totals).toMatchObject({ trades: 0, cash_after: '10000.0000', turnover_pct: '0.0000' });
    const byPct = run({ min_trade_pct: 12 });
    expect(line(byPct, 'X Ltd').skipped_reason).toBe('Trade of 10% of the portfolio is below the minimum of 12%');
    expect(trades(run({ min_trade_pct: 10, min_trade_value: 10000 }))).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' });
  });

  it('cash handling: keep current, fully invest, or a chosen percentage rescale the security weights', () => {
    // keep 10% cash: weights x 90/95 -> X 37,894.74 (sell 121.05 -> 121), Y 37,894.74 (sell 10.53 -> 11), Z 14,210.53 (buy 284.21 -> 284)
    const keep = run({ cash: 'keep_current' });
    expect(trades(keep)).toEqual({ 'X Ltd': 'sell 121 = 12100', 'Y Ltd': 'sell 11 = 2200', 'Z Ltd': 'buy 284 = 14200' });
    expect(keep.cash).toMatchObject({ target_pct: '10.0000', post_value: '10100.0000' });
    expect(line(keep, 'X Ltd').target_pct).toBe('37.8947');
    // fully invested: x 100/95 -> X 42,105.26 (sell 78.95 -> 79), Y buy 10.53 -> 10, Z buy 315.79 -> 315
    const full = run({ cash: 'fully_invest' });
    expect(trades(full)).toEqual({ 'X Ltd': 'sell 79 = 7900', 'Y Ltd': 'buy 10 = 2000', 'Z Ltd': 'buy 315 = 15750' });
    expect(full.totals).toMatchObject({ cash_after: '150.0000', target_cash_pct: '0.0000' });
    // 20% cash: x 80/95 -> X sell 163.16 -> 163, Y sell 31.58 -> 32, Z buy 252.63 -> 252
    const chosen = run({ cash: 'specified_pct', cash_pct: 20 });
    expect(trades(chosen)).toEqual({ 'X Ltd': 'sell 163 = 16300', 'Y Ltd': 'sell 32 = 6400', 'Z Ltd': 'buy 252 = 12600' });
    expect(chosen.totals.cash_after).toBe('20100.0000');
  });

  it('buys are scaled to the cash left after estimated charges on both sides', () => {
    // sale proceeds 10,000 x 0.99 = 9,900; spendable 10,000 + 9,900 - 5,000 = 14,900; buys cost 15,000 x 1.01 = 15,150
    // scale 14,900 / 15,150 = 0.98350 -> 295.05 -> 295 shares = 14,750
    const r = run({ charges_pct: 1 });
    expect(trades(r)).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 295 = 14750' });
    expect(r.totals).toMatchObject({ est_charges: '247.5000', cash_after: '5002.5000' }); // 10,000 + 10,000 - 14,750 - 247.50
  });

  it('holdings the model does not name are sold, or left alone when asked', () => {
    const W = { security_id: 4, security_name: 'W Ltd', security_family: 'equity', quantity: '100' };
    const p = { cash: '7000', positions: [...portfolio.positions, W] }; // W is worth 3,000
    const sold = run({ not_in_model: 'sell' }, model, p);
    expect(trades(sold)).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000', 'W Ltd': 'sell 100 = 3000' });
    expect(line(sold, 'W Ltd')).toMatchObject({ in_model: false, target_pct: '0.0000', post_qty: '0.000000' });
    expect(sold.totals.cash_after).toBe('5000.0000');
    // held: W keeps its 3%, so the model shares the 92% left after W and the 5% cash, in its own proportions
    // (40 : 40 : 15 of 95). X and Y: 40 x 92/95 = 38.7368% = 38,736.84; Z: 15 x 92/95 = 14.5263% = 14,526.32.
    // X sells 11,263.16 -> 113 shares; Y sells 1,263.16 -> 6 shares; Z buys 290 (290.5 rounded down).
    const kept = run({ not_in_model: 'hold' }, model, p);
    expect(line(kept, 'W Ltd')).toMatchObject({ trade_side: null, target_pct: '3.0000', skipped_reason: 'Not in the model; left as it is' });
    expect(line(kept, 'X Ltd').target_pct).toBe('38.7368');
    expect(line(kept, 'Z Ltd').target_pct).toBe('14.5263');
    expect(trades(kept)).toEqual({ 'X Ltd': 'sell 113 = 11300', 'Y Ltd': 'sell 6 = 1200', 'Z Ltd': 'buy 290 = 14500' });
    expect(kept.totals.cash_after).toBe('5000.0000'); // 7,000 + 12,500 - 14,500
    // targets add up to the whole portfolio: 38.7368 + 38.7368 + 14.5263 + 3 (W) + 5 (cash) = 100
    expect(kept.lines.reduce((sum, l) => sum + Number(l.target_pct), 0) + Number(kept.cash.target_pct)).toBeCloseTo(100, 3);
  });

  it('respects no-sell, no-buy and frozen quantities and says why', () => {
    const noSell = run({ rules: [{ kind: 'no_sell', target_kind: 'security', target_id: 1, note: 'Promoter lock-in' }] });
    expect(line(noSell, 'X Ltd')).toMatchObject({ trade_side: null, skipped_reason: 'On the no-sell list (Promoter lock-in)' });
    expect(trades(noSell)).toEqual({ 'Z Ltd': 'buy 100 = 5000' });

    // 450 of the 500 X are frozen: only 50 can go; spendable 10,000 + 5,000 - 5,000 -> Z 200 shares
    const frozen = run({ rules: [{ kind: 'freeze_quantity', target_kind: 'security', target_id: 1, limit_value: '450' }] });
    expect(line(frozen, 'X Ltd')).toMatchObject({ trade_side: 'sell', trade_qty: '50.000000', note: 'Limited to 50: 450 are frozen' });
    expect(trades(frozen)).toEqual({ 'X Ltd': 'sell 50 = 5000', 'Z Ltd': 'buy 200 = 10000' });
    expect(line(run({ rules: [{ kind: 'freeze_quantity', target_kind: 'security', target_id: 1, limit_value: '500' }] }), 'X Ltd').skipped_reason).toBe('500 are frozen and may not be sold');

    const noBuy = run({ rules: [{ kind: 'no_buy', target_kind: 'sector', target_text: 'Energy' }] });
    expect(line(noBuy, 'Z Ltd').skipped_reason).toBe('On the no-buy list');
    expect(trades(noBuy)).toEqual({ 'X Ltd': 'sell 100 = 10000' });
    expect(noBuy.totals.cash_after).toBe('20000.0000');
  });

  it('a zero target sells the whole holding, fractions included, and never more', () => {
    const F = { security_id: 5, security_name: 'F Fund', security_family: 'fund', quantity: '10.5555' };
    const p = { cash: '10000', positions: [...portfolio.positions, F] };
    const r = run({}, { lines: [{ ...Y, weight_pct: '95' }, { line_kind: 'cash', weight_pct: '5' }] }, p);
    expect(line(r, 'X Ltd')).toMatchObject({ trade_side: 'sell', trade_qty: '500.000000', post_qty: '0.000000' });
    expect(line(r, 'F Fund')).toMatchObject({ trade_side: 'sell', trade_qty: '10.555500', post_qty: '0.000000', post_value: '0.0000' });
    // total 1,00,130.2549; Y target 95% = 95,123.74 -> buy 55,123.74 / 200 = 275.6 -> 275
    expect(line(r, 'Y Ltd')).toMatchObject({ trade_side: 'buy', trade_qty: '275.000000' });
  });

  it('rounds funds to three decimals and other securities to whole lots', () => {
    const G = { security_id: 5, security_name: 'G Fund', security_family: 'fund' };
    const fund = run({}, { lines: [{ ...X, weight_pct: '40' }, { ...Y, weight_pct: '40' }, { ...G, weight_pct: '15' }, { line_kind: 'cash', weight_pct: '5' }] });
    // 15,000 / 12.34 = 1215.5591... -> 1215.559 units = 14,999.9981
    expect(line(fund, 'G Fund')).toMatchObject({ trade_qty: '1215.559000', trade_value: '14999.9981' });
    const lots = run({ cash: 'keep_current' }, { lines: [{ ...X, weight_pct: '40' }, { ...Y, weight_pct: '40' }, { ...Z, lot_size: '25', weight_pct: '15' }, { line_kind: 'cash', weight_pct: '5' }] });
    expect(line(lots, 'Z Ltd').trade_qty).toBe('275.000000'); // 284.21 rounded down to a lot of 25
    const tiny = run({}, { lines: [{ ...X, weight_pct: '50' }, { ...Y, weight_pct: '40' }, { ...Z, lot_size: '500', weight_pct: '5' }, { line_kind: 'cash', weight_pct: '5' }] });
    expect(line(tiny, 'Z Ltd').skipped_reason).toBe('Smaller than one lot of 500');
  });

  it('a line inside its own band is not traded', () => {
    const r = run({}, { lines: [{ ...X, weight_pct: '40', min_pct: '35', max_pct: '55' }, { ...Y, weight_pct: '40' }, { ...Z, weight_pct: '15' }, { line_kind: 'cash', weight_pct: '5' }] });
    expect(line(r, 'X Ltd').skipped_reason).toBe('Inside its band of 35% to 55%');
    expect(trades(r)).toEqual({ 'Z Ltd': 'buy 100 = 5000' });
  });

  it('a model by classification spreads each weight over what is held there', () => {
    const dynamic = { lines: [{ line_kind: 'asset_class', asset_class_id: 1, asset_class: 'Equity', weight_pct: '60' }, { line_kind: 'sector', sector: 'Energy', weight_pct: '35' }, { line_kind: 'cash', weight_pct: '5' }] };
    const r = run({}, dynamic);
    // equity 60% split 50,000 : 40,000 -> X 33,333.33 (sell 166.67 -> 167), Y 26,666.67 (sell 66.67 -> 67)
    expect(line(r, 'X Ltd')).toMatchObject({ label: 'Equity', target_pct: '33.3333', trade_side: 'sell', trade_qty: '167.000000' });
    expect(line(r, 'Y Ltd')).toMatchObject({ target_pct: '26.6667', trade_side: 'sell', trade_qty: '67.000000' });
    const energy = r.lines.find((l) => l.security_id === null);
    expect(energy).toMatchObject({ label: 'Energy sector', target_pct: '35.0000', trade_side: null, skipped_reason: 'Nothing is held in Energy sector; choose securities for this part of the model' });
    expect(r.totals.cash_after).toBe('40100.0000');
  });

  it('buys only: invests spare cash without selling anything', () => {
    const r = run({ sides: 'buys_only' });
    expect(trades(r)).toEqual({ 'Z Ltd': 'buy 100 = 5000' });
    expect(line(r, 'X Ltd')).toMatchObject({ trade_side: null, skipped_reason: null });
  });

  it('skips a security without a price and copes with an empty account', () => {
    const r = rebalance(portfolio, model, { 1: '100', 2: '200' });
    expect(line(r, 'Z Ltd').skipped_reason).toBe('No price, so no trade can be sized');
    const empty = rebalance({ cash: '0', positions: [] }, model, prices);
    expect(empty.totals).toMatchObject({ total_value: '0.0000', trades: 0, turnover_pct: '0.0000' });
    expect(empty.lines.every((l) => l.skipped_reason === 'The account has no value to rebalance')).toBe(true);
  });
});

describe('raiseCashPlan', () => {
  const sells = (r) => Object.fromEntries(r.lines.filter((l) => l.trade_side).map((l) => [l.security_name, `${Number(l.trade_qty)} = ${Number(l.trade_value)}`]));

  it('pro-rata by value', () => {
    const r = raiseCashPlan(portfolio, '9000', prices);
    expect(sells(r)).toEqual({ 'X Ltd': '50 = 5000', 'Y Ltd': '20 = 4000' }); // 9,000 split 5 : 4
    expect(r.totals).toMatchObject({ requested: '9000.0000', sale_value: '9000.0000', raised: '9000.0000', shortfall: '0.0000', cash_after: '19000.0000' });
  });

  it('sells a little more to cover charges, rounding up', () => {
    // 9,000 / 0.99 = 9,090.91: X 5,050.51 -> 51 shares, Y 4,040.40 -> 21 shares; 9,300 less 1% = 9,207
    const r = raiseCashPlan(portfolio, '9000', prices, { charges_pct: 1 });
    expect(sells(r)).toEqual({ 'X Ltd': '51 = 5100', 'Y Ltd': '21 = 4200' });
    expect(r.totals).toMatchObject({ sale_value: '9300.0000', est_charges: '93.0000', raised: '9207.0000' });
  });

  it('overweight first: down to the model target, then pro-rata for the rest', () => {
    const targets = new Map([[1, '40000'], [2, '40000']]);
    expect(sells(raiseCashPlan(portfolio, '9000', prices, { method: 'overweight_first', targets }))).toEqual({ 'X Ltd': '90 = 9000' });
    // 15,000: X's 10,000 overweight first, then 5,000 split over X 40,000 and Y 40,000 -> 25 and 12.5 -> 13
    const more = raiseCashPlan(portfolio, '15000', prices, { method: 'overweight_first', targets });
    expect(sells(more)).toEqual({ 'X Ltd': '125 = 12500', 'Y Ltd': '13 = 2600' });
    expect(more.lines[0]).toMatchObject({ target_value: '40000.0000', drift_pct: '10.0000' });
  });

  it('leaves out no-sell holdings, keeps frozen quantity and reports a shortfall', () => {
    expect(sells(raiseCashPlan(portfolio, '9000', prices, { rules: [{ kind: 'no_sell', target_kind: 'security', target_id: 1 }] }))).toEqual({ 'Y Ltd': '45 = 9000' });
    // 480 X frozen: 20 saleable (2,000) next to Y 40,000 -> X 428.57 -> 5 shares, Y 8,571.43 -> 43 shares
    const frozen = raiseCashPlan(portfolio, '9000', prices, { rules: [{ kind: 'freeze_quantity', target_kind: 'security', target_id: 1, limit_value: '480' }] });
    expect(sells(frozen)).toEqual({ 'X Ltd': '5 = 500', 'Y Ltd': '43 = 8600' });
    const all = raiseCashPlan(portfolio, '200000', prices);
    expect(sells(all)).toEqual({ 'X Ltd': '500 = 50000', 'Y Ltd': '200 = 40000' });
    expect(all.totals).toMatchObject({ raised: '90000.0000', shortfall: '110000.0000' });
  });
});

describe('validateLines', () => {
  const cashLine = (w) => ({ line_kind: 'cash', weight_pct: w });
  it('accepts weights that total exactly 100 with the cash line', () => {
    expect(validateLines([{ security_id: 1, weight_pct: '33.3333' }, { security_id: 2, weight_pct: '61.6667' }, cashLine('5')])).toEqual([]);
  });
  it('says what the total is when it is not 100', () => {
    expect(validateLines([{ security_id: 1, weight_pct: '60' }, cashLine('39.5')])).toEqual([{ path: 'lines', message: 'Weights total 99.5%; they must total 100%' }]);
    expect(validateLines([{ security_id: 1, weight_pct: '60' }, { security_id: 2, weight_pct: '45' }])[0].message).toBe('Weights total 105%; they must total 100%');
    expect(validateLines([])).toEqual([{ path: 'lines', message: 'Add at least one line' }]);
  });
  it('rejects duplicates, bad bands and classification lines in a model by security', () => {
    expect(validateLines([{ security_id: 1, weight_pct: '50' }, { security_id: 1, weight_pct: '50' }])).toEqual([{ path: 'lines.1.security_id', message: 'Already in this version' }]);
    expect(validateLines([{ security_id: 1, weight_pct: '50', min_pct: '60', max_pct: '40' }, cashLine('50')]).map((e) => e.path)).toEqual(['lines.0.min_pct', 'lines.0.max_pct']);
    expect(validateLines([{ line_kind: 'asset_class', asset_class_id: 1, weight_pct: '100' }])).toMatchObject([{ path: 'lines.0.line_kind' }]);
    expect(validateLines([{ line_kind: 'asset_class', asset_class_id: 1, weight_pct: '100' }], 'dynamic')).toEqual([]);
    expect(validateLines([{ security_id: 1, weight_pct: '120' }])).toMatchObject([{ path: 'lines.0.weight_pct' }]);
  });
});

describe('rebalance: bands, floors, restricted weight and substitutes', () => {
  it('relative drift band: a line within the given percent of its own target is left alone', () => {
    // X is at 50% against 40%: off by 25% of its target. Z is at 0 against 15%: off by 100%.
    const tight = run({ drift_threshold_rel: 30 });
    expect(line(tight, 'X Ltd')).toMatchObject({ trade_side: null, skipped_reason: 'Within 30% of its target weight (off by 25%)' });
    expect(line(tight, 'Z Ltd').trade_side).toBe('buy');
    expect(trades(run({ drift_threshold_rel: 25 }))).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' }); // equal to the band trades
  });

  it('minimum trade in units, never applied to a sale of the whole holding', () => {
    const r = run({ min_trade_units: 150 });
    expect(line(r, 'X Ltd').skipped_reason).toBe('Trade of 100 units is below the minimum of 150');
    // without the sale only 5,000 is free for Z: 100 shares, also below 150
    expect(line(r, 'Z Ltd').skipped_reason).toBe('Trade of 100 units is below the minimum of 150');
    const W = { security_id: 4, security_name: 'W Ltd', security_family: 'equity', quantity: '100' };
    const closing = run({ min_trade_units: 150 }, model, { cash: '7000', positions: [...portfolio.positions, W] });
    expect(line(closing, 'W Ltd')).toMatchObject({ trade_side: 'sell', trade_qty: '100.000000', post_qty: '0.000000' });
  });

  it('keeps a floor under cash: the amount asked for, or the account\'s own minimum-cash rule', () => {
    // floor 8,000 = 8% instead of the model's 5%: securities share 92%. X 40 x 92/95 = 38.7368% -> sell 113;
    // Y 38,736.84 -> sell 6; Z 14,526.32 -> 290 shares. Cash: 10,000 + 12,500 - 14,500 = 8,000.
    const r = run({ min_cash_amount: 8000 });
    expect(r.cash.target_pct).toBe('8.0000');
    expect(trades(r)).toEqual({ 'X Ltd': 'sell 113 = 11300', 'Y Ltd': 'sell 6 = 1200', 'Z Ltd': 'buy 290 = 14500' });
    expect(r.totals).toMatchObject({ cash_after: '8000.0000', cash_floor: '8000.0000' });
    // a rule of 8% on the account does the same; a floor below the target changes nothing
    const byRule = run({ rules: [{ kind: 'min_cash_pct', limit_value: '8' }] });
    expect(byRule.totals).toMatchObject({ cash_after: '8000.0000', cash_floor: '8000.0000' });
    expect(run({ rules: [{ kind: 'min_cash_amount', limit_value: '4000' }] }).totals).toMatchObject({ cash_after: '5000.0000', cash_floor: null });
    // even "fully invest" leaves the floor
    expect(run({ cash: 'fully_invest', min_cash_amount: 2000 }).cash.target_pct).toBe('2.0000');
  });

  it('weight on the no-buy list stays in cash by default, or is spread over the rest of the model', () => {
    const rules = [{ kind: 'no_buy', target_kind: 'security', target_id: 3 }];
    const inCash = run({ rules });
    expect(line(inCash, 'Z Ltd')).toMatchObject({ trade_side: null, target_pct: '15.0000', skipped_reason: 'On the no-buy list' });
    expect(trades(inCash)).toEqual({ 'X Ltd': 'sell 100 = 10000' });
    // spread: Z's 15% is shared over X and Y in proportion to their targets (40 : 40): 47.5% each.
    // X sells 2,500 -> 25 shares; Y buys 7,500 -> 37 shares (37.5 rounded down) = 7,400. Cash 10,000 + 2,500 - 7,400 = 5,100.
    const spread = run({ rules, restricted_weight: 'spread' });
    expect(line(spread, 'X Ltd').target_pct).toBe('47.5000');
    expect(line(spread, 'Y Ltd').target_pct).toBe('47.5000');
    expect(line(spread, 'Z Ltd')).toMatchObject({ trade_side: null, target_pct: '0.0000', skipped_reason: 'On the no-buy list; its weight is shared over the other model securities' });
    expect(trades(spread)).toEqual({ 'X Ltd': 'sell 25 = 2500', 'Y Ltd': 'buy 37 = 7400' });
    expect(spread.totals.cash_after).toBe('5100.0000');
  });

  it('buys the substitute of a model security the account may not buy, and keeps what is already held', () => {
    const V = { security_id: 5, security_name: 'V Fund', security_family: 'equity' }; // priced at 12.34
    const withSub = { lines: [{ ...X, weight_pct: '40' }, { ...Y, weight_pct: '40' }, { ...Z, weight_pct: '15', substitute: V }, { line_kind: 'cash', weight_pct: '5' }] };
    const rules = [{ kind: 'no_buy', target_kind: 'security', target_id: 3 }];
    // Z's 15% = 15,000 goes to V: 15,000 / 12.34 = 1,215.5 -> 1,215 units = 14,993.10
    const r = run({ rules }, withSub);
    expect(line(r, 'Z Ltd')).toMatchObject({ trade_side: null, target_pct: '0.0000', skipped_reason: 'On the no-buy list; V Fund is bought in its place' });
    expect(line(r, 'V Fund')).toMatchObject({ in_model: true, target_pct: '15.0000', trade_side: 'buy', trade_qty: '1215.000000', trade_value: '14993.1000', note: 'Substitute for Z Ltd, which is on the no-buy list' });
    expect(trades(r)).toEqual({ 'X Ltd': 'sell 100 = 10000', 'V Fund': 'buy 1215 = 14993.1' });
    // Without the rule the substitute is not used at all.
    expect(trades(run({}, withSub))).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' });
    expect(line(run({}, withSub), 'V Fund')).toBeUndefined();
    // Holding 100 Z already (5,000 = 5%; portfolio 1,05,000 -> 4.7619%): it is kept, and only the missing part goes to V.
    const held = { cash: '10000', positions: [...portfolio.positions, { ...Z, quantity: '100' }] };
    const part = run({ rules }, withSub, held);
    expect(line(part, 'Z Ltd')).toMatchObject({ trade_side: null, target_pct: '4.7619', post_qty: '100.000000' });
    expect(line(part, 'V Fund').target_pct).toBe('10.2381'); // 15 - 4.7619
    // If the substitute is on the list as well, the weight stays in cash.
    const both = run({ rules: [...rules, { kind: 'no_buy', target_kind: 'security', target_id: 5 }] }, withSub);
    expect(line(both, 'Z Ltd').skipped_reason).toBe('On the no-buy list');
    expect(line(both, 'V Fund')).toBeUndefined();
  });
});

describe('rebalance: realised gains and avoiding short-term gains', () => {
  // X is priced at 100. Lot A: 60 units bought 2024-01-10 for 9,000 (150 each), long term, at a loss of 50 a unit.
  // Lot B: 40 units bought 2025-02-01 for 6,000 (150 each), short term, at a loss of 50. Lot C: 400 units bought
  // 2025-03-01 for 32,000 (80 each), short term, at a gain of 20; long term from 2026-03-02.
  const A = { acquired_date: '2024-01-10', quantity: '60', cost: '9000', term: 'long', long_term_on: '2025-01-11' };
  const B = { acquired_date: '2025-02-01', quantity: '40', cost: '6000', term: 'short', long_term_on: '2026-02-02' };
  const C = { acquired_date: '2025-03-01', quantity: '400', cost: '32000', term: 'short', long_term_on: '2026-03-02' };
  const withLots = (lots) => ({ cash: '10000', positions: [{ ...X, quantity: '500', lots }, { ...Y, quantity: '200' }] });
  const plainGains = (g) => ({ short: g.short.toFixed(2), long: g.long.toFixed(2) });

  it('works out the gains a sale realises with the lots the lot method closes', () => {
    // FIFO 150: A 60 x -50 = -3,000 long; B 40 x -50 = -2,000 and C 50 x 20 = 1,000 short -> -1,000 short.
    expect(plainGains(saleGains([A, B, C], '150', '100', 'fifo'))).toEqual({ short: '-1000.00', long: '-3000.00' });
    // LIFO 150: all from C, 150 x 20 = 3,000 short.
    expect(plainGains(saleGains([A, B, C], '150', '100', 'lifo'))).toEqual({ short: '3000.00', long: '0.00' });
    // Average 250 of 500: half of each lot. A 30 x -50 = -1,500 long; B 20 x -50 + C 200 x 20 = 3,000 short.
    expect(plainGains(saleGains([A, B, C], '250', '100', 'average'))).toEqual({ short: '3000.00', long: '-1500.00' });
  });

  it('finds the most that can be sold without a net short-term gain', () => {
    // FIFO: A (long) 60, B (short loss, -2,000) 40, then C's gain of 20 a unit uses up the 2,000: 100 more. 200 in all.
    expect(shortGainFreeQuantity([A, B, C], '100', 'fifo')).toMatchObject({ quantity: expect.anything(), blocking: C });
    expect(shortGainFreeQuantity([A, B, C], '100', 'fifo').quantity.toFixed()).toBe('200');
    expect(shortGainFreeQuantity([A, B, C], '100', 'highest_cost').quantity.toFixed()).toBe('200'); // A and B cost more than C
    expect(shortGainFreeQuantity([A, B, C], '100', 'lifo').quantity.toFixed()).toBe('0'); // C comes first
    // Average: the short-term lots net to 8,000 - 2,000 = 6,000 of gain, so nothing; without C everything.
    expect(shortGainFreeQuantity([A, B, C], '100', 'average').quantity.toFixed()).toBe('0');
    expect(shortGainFreeQuantity([A, B], '100', 'average').quantity.toFixed()).toBe('100');
    // At 70 every lot is at a loss: all 500.
    expect(shortGainFreeQuantity([A, B, C], '70', 'lifo')).toMatchObject({ blocking: null });
    expect(shortGainFreeQuantity([A, B, C], '70', 'lifo').quantity.toFixed()).toBe('500');
  });

  it('reports the estimated gains of each sale and in total, whether or not they are avoided', () => {
    const r = run({}, model, withLots([A, B, C]));
    // the sale of 100 takes A and B (FIFO): -3,000 long, -2,000 short
    expect(line(r, 'X Ltd')).toMatchObject({ trade_qty: '100.000000', est_gain_short: '-2000.0000', est_gain_long: '-3000.0000' });
    expect(r.totals).toMatchObject({ est_gain_short: '-2000.0000', est_gain_long: '-3000.0000' });
    expect(line(r, 'Z Ltd')).toMatchObject({ est_gain_short: null, est_gain_long: null }); // a buy
    // LIFO: the 100 come from C, 2,000 short-term gain
    expect(run({ lot_method: 'lifo' }, model, withLots([A, B, C])).totals).toMatchObject({ est_gain_short: '2000.0000', est_gain_long: '0.0000' });
    // without lots nothing is estimated
    expect(run().totals).toMatchObject({ est_gain_short: '0.0000', est_gain_long: '0.0000' });
  });

  it('holds a sale back to what realises no net short-term gain, and says until when', () => {
    // FIFO with A and B: 200 could go, so the sale of 100 is untouched.
    expect(trades(run({ avoid_short_term_gains: true }, model, withLots([A, B, C])))).toEqual({ 'X Ltd': 'sell 100 = 10000', 'Z Ltd': 'buy 300 = 15000' });
    // Lots A and C only (C 440 units for 35,200): only A's 60 can go. Then 10,000 + 6,000 - 5,000 = 11,000 is free for Z:
    // 300 x 11,000 / 15,000 = 220 shares.
    const C2 = { ...C, quantity: '440', cost: '35200' };
    const limited = run({ avoid_short_term_gains: true }, model, withLots([A, C2]));
    expect(line(limited, 'X Ltd')).toMatchObject({
      trade_side: 'sell', trade_qty: '60.000000', est_gain_long: '-3000.0000', est_gain_short: '0.0000',
      note: 'Limited to 60: selling more would realise a short-term gain on units bought on 2025-03-01 (long term from 2026-03-02)',
    });
    expect(trades(limited)).toEqual({ 'X Ltd': 'sell 60 = 6000', 'Z Ltd': 'buy 220 = 11000' });
    // LIFO: C comes first, so nothing is sold.
    const none = run({ avoid_short_term_gains: true, lot_method: 'lifo' }, model, withLots([A, B, C]));
    expect(line(none, 'X Ltd')).toMatchObject({ trade_side: null, skipped_reason: 'Selling would realise a short-term gain on units bought on 2025-03-01 (long term from 2026-03-02)' });
  });
});
