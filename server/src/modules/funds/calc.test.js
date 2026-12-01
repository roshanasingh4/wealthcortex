import { describe, expect, it } from 'vitest';
import {
  allocateClasses, costOfUnits, distributionPayout, holdingValue, investorXirr, navPerUnit, positions, redemptionProceeds, roundUnits, unitRollForward,
  unitsAllotted, unitsForAmount,
} from './calc.js';

describe('NAV per unit', () => {
  it('is net assets divided by units, rounded half up to 4 places', () => {
    // 1,631,855.50 / 150,000 = 10.879036666...
    expect(navPerUnit('1631855.50', '150000')).toBe('10.8790');
    // 1000 / 3 = 333.33333 (down), 2000 / 3 = 666.66667 (up)
    expect(navPerUnit('1000', '3')).toBe('333.3333');
    expect(navPerUnit('2000', '3')).toBe('666.6667');
    expect(navPerUnit('1575000', '150000', { precision: 2 })).toBe('10.50');
  });
  it('is the face value while no units exist', () => {
    expect(navPerUnit('0', '0', { faceValue: '10' })).toBe('10.0000');
    expect(navPerUnit('250', '0', { faceValue: '100' })).toBe('100.0000');
  });
});

describe('units for a subscription', () => {
  it('divides the amount after entry load by the NAV', () => {
    expect(unitsAllotted('525000', '0', '10.5')).toBe('50000.0000');
    // (100,000 - 1,000) / 10.8790 = 9100.10111...
    expect(unitsAllotted('100000', '1000', '10.8790')).toBe('9100.1011');
  });
  it('follows the precision and rounding rule of the fund', () => {
    // 200,000 / 3 = 66666.66666...
    expect(unitsAllotted('200000', '0', '3')).toBe('66666.6667');
    expect(unitsAllotted('200000', '0', '3', { rounding: 'down' })).toBe('66666.6666');
    expect(unitsAllotted('200000', '0', '3', { precision: 2 })).toBe('66666.67');
    expect(unitsForAmount('108790', '10.8790')).toBe('10000.0000');
    expect(roundUnits('1.23456', { precision: 3, rounding: 'down' }).toFixed(3)).toBe('1.234');
  });
  it('rejects a load that eats the whole amount and a NAV that is not positive', () => {
    expect(() => unitsAllotted('1000', '1000', '10')).toThrow(/entry load/);
    expect(() => unitsAllotted('1000', '0', '0')).toThrow(/NAV/);
  });
});

describe('redemption proceeds', () => {
  it('is units x NAV less the exit load', () => {
    // 10,000 x 10.8790 = 108,790.00; 1% load = 1,087.90
    expect(redemptionProceeds('10000', '10.8790', { exitLoadPct: '1' })).toEqual({ gross: '108790.00', exit_load: '1087.90', proceeds: '107702.10' });
    expect(redemptionProceeds('10000', '10.8790')).toEqual({ gross: '108790.00', exit_load: '0.00', proceeds: '108790.00' });
    expect(redemptionProceeds('1234.5678', '11.1950', { exitLoad: '50' })).toEqual({ gross: '13820.99', exit_load: '50.00', proceeds: '13770.99' });
    expect(() => redemptionProceeds('1', '10', { exitLoad: '11' })).toThrow(/exit load/);
  });
});

describe('unit capital', () => {
  it('rolls forward: opening + in - out = closing', () => {
    const r = unitRollForward('100000', [
      { kind: 'subscription', units: '5000' }, { kind: 'redemption', units: '2000' }, { kind: 'transfer_in', units: '300' },
      { kind: 'transfer_out', units: '100' }, { kind: 'distribution_reinvest', units: '50.5' },
    ]);
    expect(r).toEqual({ opening: '100000.0000', subscribed: '5000.0000', reinvested: '50.5000', transferred_in: '300.0000', redeemed: '2000.0000', transferred_out: '100.0000', closing: '103250.5000' });
    expect(() => unitRollForward('0', [{ kind: 'gift', units: '1' }])).toThrow(/Unknown/);
  });
  it('values a holding at units x NAV', () => {
    expect(holdingValue('80000', '10.6950')).toBe('855600.00');
    expect(holdingValue('1234.5678', '11.1950')).toBe('13820.99');
  });
  it('keeps units and average cost per holder', () => {
    const map = positions([
      { investor_account_id: 2, fund_class_id: null, kind: 'subscription', units: '50000', amount: '525000' },
      // 10,000 of 50,000 units leave: cost 525,000 x 1/5 = 105,000
      { investor_account_id: 2, fund_class_id: null, kind: 'redemption', units: '10000', amount: '108790' },
      { investor_account_id: 1, fund_class_id: null, kind: 'subscription', units: '100000', amount: '1000000' },
      { investor_account_id: 1, fund_class_id: null, kind: 'transfer_out', units: '20000', cost: '200000' },
      { investor_account_id: 2, fund_class_id: null, kind: 'transfer_in', units: '20000', cost: '200000' },
    ]);
    expect(map.get('2:0').units.toFixed(4)).toBe('60000.0000');
    expect(map.get('2:0').cost.toFixed(2)).toBe('620000.00');
    expect(map.get('1:0').units.toFixed(4)).toBe('80000.0000');
    expect(map.get('1:0').cost.toFixed(2)).toBe('800000.00');
    expect(costOfUnits('3', '100', '1').toFixed(4)).toBe('33.3333');
    expect(costOfUnits('3', '100', '3').toFixed(4)).toBe('100.0000');
  });
});

describe('distribution payout', () => {
  it('is units x amount per unit, with tax deducted at the rate', () => {
    expect(distributionPayout('80000', '0.5', '10')).toEqual({ gross: '40000.00', tds: '4000.00', net: '36000.00' });
    expect(distributionPayout('1234.5678', '0.25')).toEqual({ gross: '308.64', tds: '0.00', net: '308.64' });
  });
});

describe('net assets by class', () => {
  it('splits by base and charges each class the gap between its fee and the average', () => {
    // Net assets 1,010,000. A: base 600,000 at 2%; B: base 400,000 at 1%; 73 days = 0.2 year.
    // Pro rata: A 606,000, B 404,000. Fees: A 2,400, B 800; average rate 3,200 / 1,000,000 = 0.32%.
    // A is charged 2,400 - 1,920 = 480 more than average, B 480 less.
    const out = allocateClasses('1010000', [{ id: 1, base: '600000', fee_pct: '2' }, { id: 2, base: '400000', fee_pct: '1' }], 73);
    expect(out).toEqual([{ id: 1, net_assets: '605520.0000' }, { id: 2, net_assets: '404480.0000' }]);
  });
  it('leaves shared classes at their pro rata share and gives everything to the only class with units', () => {
    const shared = allocateClasses('1010000', [{ id: 1, base: '600000', fee_pct: '2', expense_treatment: 'shared' }, { id: 2, base: '400000', fee_pct: '1', expense_treatment: 'shared' }], 73);
    expect(shared).toEqual([{ id: 1, net_assets: '606000.0000' }, { id: 2, net_assets: '404000.0000' }]);
    expect(allocateClasses('500', [{ id: 1, base: '0', fee_pct: '2' }, { id: 2, base: '400', fee_pct: '1' }], 30)).toEqual([{ id: 1, net_assets: '0.0000' }, { id: 2, net_assets: '500.0000' }]);
    expect(allocateClasses('500', [{ id: 1, base: '0', fee_pct: '2' }], 30)).toEqual([{ id: 1, net_assets: '0.0000' }]);
  });
});

describe('investor return', () => {
  it('is the XIRR of money paid in against money received and the value held', () => {
    // 1,000 in, worth 1,100 exactly 365 days later: 10% a year
    expect(investorXirr([{ date: '2023-01-01', amount: '-1000' }], '2024-01-01', '1100')).toEqual({ rate: '0.10000000', rate_pct: '10.0000' });
    expect(investorXirr([{ date: '2023-01-01', amount: '-1000' }], '2024-01-01', '900').rate).toBe('-0.10000000');
    // 1,000 in, 550 back after a year, 605 left after two: 1000 = 550 / 1.1 + 605 / 1.21
    const two = investorXirr([{ date: '2022-01-01', amount: '-1000' }, { date: '2023-01-01', amount: '550' }], '2024-01-01', '605');
    expect(Number(two.rate)).toBeCloseTo(0.1, 6);
  });
  it('is null without both a payment and something back', () => {
    expect(investorXirr([], '2024-01-01', '0')).toEqual({ rate: null, rate_pct: null });
    expect(investorXirr([{ date: '2023-01-01', amount: '-1000' }], '2024-01-01', '0').rate).toBeNull();
  });
});
