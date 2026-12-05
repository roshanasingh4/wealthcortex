import { describe, expect, it } from 'vitest';
import { allocate, holdingDate, planCorporateAction, postingDate } from './plan.js';

// Two lots used throughout: 100 bought for 1,000 on 10 Jan 2023 and 50 bought for 900 on 1 Jun 2024.
const LOTS = [
  { lot_id: 1, quantity: '100.000000', cost: '1000.0000', acquired_date: '2023-01-10' },
  { lot_id: 2, quantity: '50.000000', cost: '900.0000', acquired_date: '2024-06-01' },
];
const EQUITY = { id: 7, family: 'equity', face_value: '10' };
const base = { id: 3, security_id: 7, ex_date: '2025-02-10', fraction_handling: 'drop', rate_is_percent: false };
const pick = (steps, ...keys) => steps.map((s) => Object.fromEntries(keys.filter((k) => s[k] !== undefined).map((k) => [k, s[k]])));
const strings = (parts) => parts.map((p) => p.toString());

describe('dates', () => {
  it('holders are those at the close of the day before the ex-date, else on the record date', () => {
    expect(holdingDate({ ex_date: '2025-02-10', record_date: '2025-02-11' })).toBe('2025-02-09');
    expect(holdingDate({ record_date: '2025-02-11' })).toBe('2025-02-11');
  });

  it('cash kinds post on the payment date, the others on the effective date, falling back to the ex-date', () => {
    expect(postingDate({ kind: 'dividend', ex_date: '2025-02-10', payment_date: '2025-02-28', effective_date: '2025-02-12' })).toBe('2025-02-28');
    expect(postingDate({ kind: 'split', ex_date: '2025-02-10', payment_date: '2025-02-28', effective_date: '2025-02-12' })).toBe('2025-02-12');
    expect(postingDate({ kind: 'bonus', ex_date: '2025-02-10' })).toBe('2025-02-10');
    expect(postingDate({ kind: 'coupon', record_date: '2025-02-10' })).toBe('2025-02-10');
  });
});

describe('allocate', () => {
  it('works the entitlement out on the whole holding and hands spare units to the largest remainders', () => {
    // 3 lots of 3, 1 for 2: 1.5 each, 4.5 in all -> 4 delivered, 0.5 left over; the first lot gets the spare unit.
    const a = allocate(['3', '3', '3'], 1, 2);
    expect(strings(a.parts)).toEqual(['2', '1', '1']);
    expect(a.total.toString()).toBe('4');
    expect(a.fraction.toString()).toBe('0.5');
  });

  it('keeps fractional units for funds', () => {
    const a = allocate(['10.5', '3.333'], 1, 3, false);
    expect(strings(a.parts)).toEqual(['3.5', '1.111']);
    expect(a.fraction.toString()).toBe('0');
  });
});

describe('dividend', () => {
  it('pays holding x rate on the payment date, with tax as a separate transaction', () => {
    const plan = planCorporateAction({ ...base, kind: 'dividend', rate: '2.5', tds_rate: '10', payment_date: '2025-02-28' }, LOTS, { security: EQUITY });
    // 150 x 2.50 = 375.00; tax 10% = 37.50
    expect(plan).toMatchObject({ holding: '150.000000', cash: '375.0000', tds: '37.5000', net_cash: '337.5000', date: '2025-02-28' });
    expect(pick(plan.steps, 'type', 'trade_date', 'gross_amount', 'security_id', 'source', 'source_ref')).toEqual([
      { type: 'DIVIDEND', trade_date: '2025-02-28', gross_amount: '375.0000', security_id: 7, source: 'corporate_action', source_ref: '3' },
      { type: 'TDS', trade_date: '2025-02-28', gross_amount: '37.5000', security_id: 7, source: 'corporate_action', source_ref: '3' },
    ]);
  });

  it('takes a percent of face value when the rate is a percent', () => {
    // 50% of a face value of 10 = 5 a share; 150 x 5 = 750
    const plan = planCorporateAction({ ...base, kind: 'dividend', rate: '50', rate_is_percent: true }, LOTS, { security: EQUITY });
    expect(plan.cash).toBe('750.0000');
    expect(plan.steps).toHaveLength(1);
  });

  it('gives nothing to an account that holds nothing', () => {
    const plan = planCorporateAction({ ...base, kind: 'dividend', rate: '2.5' }, [], { security: EQUITY });
    expect(plan).toMatchObject({ holding: '0.000000', cash: '0.0000', steps: [] });
  });
});

describe('fund dividend', () => {
  const FUND = { id: 7, family: 'fund', fund_option: 'reinvest' };
  const units = [{ lot_id: 1, quantity: '1000.500000', cost: '20000.0000', acquired_date: '2024-05-01' }];

  it('reinvests at the NAV into units rounded down to three decimals', () => {
    // 1000.5 x 1.20 = 1200.60; 1200.60 / 25.50 = 47.0823... -> 47.082 units
    const plan = planCorporateAction({ ...base, kind: 'fund_dividend', rate: '1.2', reinvest_price: '25.5' }, units, { security: FUND });
    expect(plan.entitled_quantity).toBe('47.082000');
    expect(pick(plan.steps, 'type', 'quantity', 'gross_amount')).toEqual([{ type: 'DIV_REINVEST', quantity: '47.082000', gross_amount: '1200.6000' }]);
  });

  it('pays out in cash when the action says so', () => {
    const plan = planCorporateAction({ ...base, kind: 'fund_dividend', rate: '1.2', payout_option: 'payout' }, units, { security: FUND });
    expect(pick(plan.steps, 'type', 'gross_amount')).toEqual([{ type: 'DIVIDEND', gross_amount: '1200.6000' }]);
  });
});

describe('bonus', () => {
  it('gives each lot its bonus units at zero cost, held from the allotment date', () => {
    // 1 for 2: 100 -> 50, 50 -> 25
    const plan = planCorporateAction({ ...base, kind: 'bonus', ratio_old: '2', ratio_new: '1' }, LOTS, { security: EQUITY });
    expect(plan).toMatchObject({ entitled_quantity: '75.000000', fraction: '0.000000', cash: '0.0000' });
    expect(pick(plan.steps, 'type', 'quantity', 'cost_override', 'acquired_date', 'trade_date')).toEqual([
      { type: 'CA_IN', quantity: '50.000000', cost_override: '0', acquired_date: '2025-02-10', trade_date: '2025-02-10' },
      { type: 'CA_IN', quantity: '25.000000', cost_override: '0', acquired_date: '2025-02-10', trade_date: '2025-02-10' },
    ]);
    // Books not kept for Indian tax can keep the original lot's date instead.
    const inherit = planCorporateAction({ ...base, kind: 'bonus', ratio_old: '2', ratio_new: '1' }, LOTS, { security: EQUITY, bonusInheritsDate: true });
    expect(inherit.steps.map((s) => s.acquired_date)).toEqual(['2023-01-10', '2024-06-01']);
  });

  it('drops the fraction, or pays it in cash at the fraction rate', () => {
    const lots = [{ ...LOTS[0], quantity: '101.000000' }, LOTS[1]];
    // 151 x 1/2 = 75.5 -> 75 units and half a unit over
    const dropped = planCorporateAction({ ...base, kind: 'bonus', ratio_old: '2', ratio_new: '1' }, lots, { security: EQUITY });
    expect(dropped).toMatchObject({ entitled_quantity: '75.000000', fraction: '0.500000', fraction_cash: '0.0000' });
    expect(dropped.steps.map((s) => s.type)).toEqual(['CA_IN', 'CA_IN']);
    // 0.5 x 120 = 60.00
    const cashed = planCorporateAction({ ...base, kind: 'bonus', ratio_old: '2', ratio_new: '1', fraction_handling: 'cash', fraction_rate: '120' }, lots, { security: EQUITY });
    expect(cashed).toMatchObject({ fraction_cash: '60.0000', cash: '60.0000' });
    expect(pick(cashed.steps.slice(-1), 'type', 'gross_amount')).toEqual([{ type: 'CA_CASH', gross_amount: '60.0000' }]);
  });
});

describe('split and consolidation', () => {
  it('multiplies each lot and keeps its cost and date', () => {
    // 1 becomes 5: 100 -> 500 still costing 1,000 (2.00 a share); 50 -> 250 still costing 900 (3.60 a share)
    const plan = planCorporateAction({ ...base, kind: 'split', ratio_old: '1', ratio_new: '5' }, LOTS, { security: EQUITY });
    expect(pick(plan.steps, 'type', 'quantity', 'cost_override', 'acquired_date')).toEqual([
      { type: 'CA_OUT', quantity: '150.000000' },
      { type: 'CA_IN', quantity: '500.000000', cost_override: '1000.0000', acquired_date: '2023-01-10' },
      { type: 'CA_IN', quantity: '250.000000', cost_override: '900.0000', acquired_date: '2024-06-01' },
    ]);
    expect(plan.entitled_quantity).toBe('750.000000');
  });

  it('a consolidation folds the cost of a lot too small for a unit into the first lot that gets one', () => {
    const lots = [{ lot_id: 1, quantity: '105', cost: '1050', acquired_date: '2023-01-10' }, { lot_id: 2, quantity: '4', cost: '80', acquired_date: '2024-06-01' }];
    // 10 become 1: 109 -> 10.9 -> 10 units, 0.9 over (x 100 = 90.00). Lot 2 (0.4) gets nothing; its 80 joins lot 1: 1,130.
    const plan = planCorporateAction({ ...base, kind: 'split', ratio_old: '10', ratio_new: '1', fraction_handling: 'cash', fraction_rate: '100' }, lots, { security: EQUITY });
    expect(pick(plan.steps, 'type', 'quantity', 'cost_override', 'gross_amount')).toEqual([
      { type: 'CA_OUT', quantity: '109.000000' },
      { type: 'CA_IN', quantity: '10.000000', cost_override: '1130.0000' },
      { type: 'CA_CASH', gross_amount: '90.0000' },
    ]);
    expect(plan).toMatchObject({ entitled_quantity: '10.000000', fraction: '0.900000', fraction_cash: '90.0000' });
  });

  it('a holding too small for a single unit is closed for the fraction cash', () => {
    const lots = [{ lot_id: 1, quantity: '4', cost: '80', acquired_date: '2023-01-10' }];
    const plan = planCorporateAction({ ...base, kind: 'split', ratio_old: '10', ratio_new: '1', fraction_handling: 'cash', fraction_rate: '100' }, lots, { security: EQUITY });
    // 0.4 x 100 = 40 received against a cost of 80
    expect(pick(plan.steps, 'type', 'quantity', 'gross_amount')).toEqual([{ type: 'CA_RETURN', quantity: '4.000000', gross_amount: '40.0000' }]);
  });
});

describe('merger', () => {
  it('moves every lot into the new security at its carried cost and original date', () => {
    // 3 new for 2 old: 100 -> 150, 50 -> 75
    const plan = planCorporateAction({ ...base, kind: 'merger', ratio_old: '2', ratio_new: '3', new_security_id: 9 }, LOTS, { security: EQUITY, newSecurity: { id: 9, family: 'equity' } });
    expect(pick(plan.steps, 'type', 'security_id', 'quantity', 'cost_override', 'acquired_date')).toEqual([
      { type: 'CA_OUT', security_id: 7, quantity: '150.000000' },
      { type: 'CA_IN', security_id: 9, quantity: '150.000000', cost_override: '1000.0000', acquired_date: '2023-01-10' },
      { type: 'CA_IN', security_id: 9, quantity: '75.000000', cost_override: '900.0000', acquired_date: '2024-06-01' },
    ]);
  });

  it('needs the new security', () => {
    expect(() => planCorporateAction({ ...base, kind: 'merger', ratio_old: '2', ratio_new: '3' }, LOTS, { security: EQUITY })).toThrow(/new security/);
  });
});

describe('demerger', () => {
  it('moves the stated share of each lot\'s cost to new lots in the new security', () => {
    // 1 new for 4 held, 20% of cost: 100 -> 25 new carrying 200 (800 stays); 50 -> 12.5 -> 12 new carrying 180 (720 stays); 0.5 over
    const plan = planCorporateAction({ ...base, kind: 'demerger', ratio_old: '4', ratio_new: '1', new_security_id: 9, cost_split_pct: '20' }, LOTS,
      { security: EQUITY, newSecurity: { id: 9, family: 'equity' } });
    expect(pick(plan.steps, 'type', 'security_id', 'quantity', 'cost_override', 'acquired_date')).toEqual([
      { type: 'CA_OUT', security_id: 7, quantity: '150.000000' },
      { type: 'CA_IN', security_id: 7, quantity: '100.000000', cost_override: '800.0000', acquired_date: '2023-01-10' },
      { type: 'CA_IN', security_id: 7, quantity: '50.000000', cost_override: '720.0000', acquired_date: '2024-06-01' },
      { type: 'CA_IN', security_id: 9, quantity: '25.000000', cost_override: '200.0000', acquired_date: '2023-01-10' },
      { type: 'CA_IN', security_id: 9, quantity: '12.000000', cost_override: '180.0000', acquired_date: '2024-06-01' },
    ]);
    expect(plan).toMatchObject({ entitled_quantity: '37.000000', fraction: '0.500000' });
  });
});

describe('rights', () => {
  it('records the entitlement and posts nothing', () => {
    const plan = planCorporateAction({ ...base, kind: 'rights', ratio_old: '4', ratio_new: '1' }, LOTS, { security: EQUITY });
    // 150 / 4 = 37.5 -> 37
    expect(plan).toMatchObject({ entitled_quantity: '37.000000', fraction: '0.500000', steps: [] });
  });
});

describe('capital and cost reduction', () => {
  it('returns cash against the cost of each lot', () => {
    // 3.00 a share on 150 = 450: 300 to lot 1 (cost 1,000 -> 700), 150 to lot 2 (900 -> 750). No gain.
    const plan = planCorporateAction({ ...base, kind: 'capital_reduction', rate: '3', payment_date: '2025-02-20' }, LOTS, { security: EQUITY });
    expect(plan.cash).toBe('450.0000');
    expect(pick(plan.steps, 'type', 'quantity', 'cost_override', 'gross_amount', 'acquired_date', 'settle_date')).toEqual([
      { type: 'CA_OUT', quantity: '150.000000' },
      { type: 'CA_IN', quantity: '100.000000', cost_override: '300.0000', acquired_date: '2023-01-10' },
      { type: 'CA_RETURN', quantity: '100.000000', gross_amount: '300.0000', settle_date: '2025-02-20' },
      { type: 'CA_IN', quantity: '50.000000', cost_override: '150.0000', acquired_date: '2024-06-01' },
      { type: 'CA_RETURN', quantity: '50.000000', gross_amount: '150.0000', settle_date: '2025-02-20' },
      { type: 'CA_IN', quantity: '100.000000', cost_override: '700.0000', acquired_date: '2023-01-10' },
      { type: 'CA_IN', quantity: '50.000000', cost_override: '750.0000', acquired_date: '2024-06-01' },
    ]);
    expect(plan.lots.map((l) => [l.cost_reduction, l.gain, l.new_cost])).toEqual([['300.0000', '0.0000', '700.0000'], ['150.0000', '0.0000', '750.0000']]);
  });

  it('never takes cost below zero: the excess is a gain', () => {
    const lots = [{ lot_id: 1, quantity: '100', cost: '100', acquired_date: '2023-01-10' }, { lot_id: 2, quantity: '50', cost: '900', acquired_date: '2024-06-01' }];
    const plan = planCorporateAction({ ...base, kind: 'cost_reduction', rate: '3' }, lots, { security: EQUITY });
    // Lot 1 receives 300 against a cost of 100: cost goes to 0 and 200 is a gain.
    expect(plan.lots[0]).toMatchObject({ cash: '300.0000', cost_reduction: '100.0000', gain: '200.0000', new_cost: '0.0000' });
    expect(plan.lots[1]).toMatchObject({ cash: '150.0000', cost_reduction: '150.0000', gain: '0.0000', new_cost: '750.0000' });
    expect(pick(plan.steps.slice(1, 3), 'type', 'cost_override', 'gross_amount')).toEqual([
      { type: 'CA_IN', cost_override: '100.0000' }, { type: 'CA_RETURN', gross_amount: '300.0000' },
    ]);
  });
});

describe('redemption and coupon', () => {
  const BOND = { id: 7, family: 'debt', face_value: '1000', coupon_rate: '8', coupon_frequency: 2 };
  const bonds = [{ lot_id: 1, quantity: '10', cost: '9800', acquired_date: '2024-05-01' }];

  it('redeems the whole holding at face value by default', () => {
    const plan = planCorporateAction({ ...base, kind: 'redemption', payment_date: '2025-02-10' }, bonds, { security: BOND });
    expect(pick(plan.steps, 'type', 'quantity', 'price')).toEqual([{ type: 'REDEMPTION', quantity: '10.000000', price: '1000.000000' }]);
    expect(plan).toMatchObject({ entitled_quantity: '10.000000', cash: '10000.0000' });
  });

  it('redeems part of the holding at a price, with the unpaid accrued interest when asked', () => {
    // 40% of 10 = 4 units at 101% of face = 1,010 each = 4,040; accrued 50 x 4/10 = 20
    const plan = planCorporateAction({ ...base, kind: 'redemption', redemption_pct: '40', rate: '101', rate_is_percent: true, include_accrued: true }, bonds, { security: BOND, accrued: '50' });
    expect(pick(plan.steps, 'type', 'quantity', 'price', 'accrued_interest')).toEqual([{ type: 'REDEMPTION', quantity: '4.000000', price: '1010.000000', accrued_interest: '20.0000' }]);
    expect(plan.cash).toBe('4060.0000');
  });

  it('matures a deposit with no face value at what it cost', () => {
    const plan = planCorporateAction({ ...base, kind: 'redemption' }, [{ lot_id: 1, quantity: '1', cost: '250000', acquired_date: '2024-05-01' }], { security: { id: 7, family: 'deposit' } });
    expect(pick(plan.steps, 'type', 'quantity', 'gross_amount')).toEqual([{ type: 'DEPOSIT_MATURE', quantity: '1.000000', gross_amount: '250000.0000' }]);
  });

  it('pays a coupon of holding x face value x coupon rate / frequency', () => {
    // 10 x 1,000 x 8% / 2 = 400; tax 10% = 40
    const plan = planCorporateAction({ ...base, kind: 'coupon', tds_rate: '10' }, bonds, { security: BOND });
    expect(pick(plan.steps, 'type', 'gross_amount')).toEqual([{ type: 'INTEREST', gross_amount: '400.0000' }, { type: 'TDS', gross_amount: '40.0000' }]);
    expect(plan).toMatchObject({ cash: '400.0000', tds: '40.0000', net_cash: '360.0000' });
  });
});
