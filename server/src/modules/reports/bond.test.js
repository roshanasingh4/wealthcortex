import { describe, expect, it } from 'vitest';
import { couponDates, projectCashFlows, yieldToMaturity } from './bond.js';

describe('couponDates', () => {
  it('steps back from maturity', () => {
    expect(couponDates({ maturity: '2030-01-01', frequency: 2, after: '2025-03-31', until: '2026-03-31' })).toEqual(['2025-07-01', '2026-01-01']);
    expect(couponDates({ maturity: '2026-08-31', frequency: 4, after: '2025-08-31', until: '2026-08-31' })).toEqual(['2025-11-30', '2026-02-28', '2026-05-31', '2026-08-31']);
    expect(couponDates({ maturity: '2030-01-01', frequency: 0, after: '2025-01-01' })).toEqual([]);
  });
});

describe('yieldToMaturity', () => {
  it('equals the coupon for a bond bought at par on a coupon date', () => {
    expect(yieldToMaturity({ price: 1000, face: 1000, couponRate: 8, frequency: 2, settle: '2025-01-01', maturity: '2030-01-01' })).toBe('8.0000');
    expect(yieldToMaturity({ price: 100, face: 100, couponRate: 7.5, frequency: 1, settle: '2024-06-30', maturity: '2027-06-30' })).toBe('7.5000');
  });

  it('matches a hand-computed two-year annual bond', () => {
    // 10% annual coupon, face 100, two years left. At 12%: 10 / 1.12 + 110 / 1.12^2 = 8.928571 + 87.691327 = 96.619898
    expect(Number(yieldToMaturity({ price: 96.619898, face: 100, couponRate: 10, frequency: 1, settle: '2024-01-01', maturity: '2026-01-01' }))).toBeCloseTo(12, 3);
    // Above par the yield is below the coupon. At 8%: 10 / 1.08 + 110 / 1.1664 = 9.259259 + 94.307270 = 103.566529
    expect(Number(yieldToMaturity({ price: 103.566529, face: 100, couponRate: 10, frequency: 1, settle: '2024-01-01', maturity: '2026-01-01' }))).toBeCloseTo(8, 3);
  });

  it('handles a semi-annual bond below par', () => {
    // 8% semi-annual, face 100, one year left (two coupons of 4). At a 10% nominal yield: 4 / 1.05 + 104 / 1.1025 = 3.809524 + 94.331066 = 98.140590
    expect(Number(yieldToMaturity({ price: 98.14059, face: 100, couponRate: 8, frequency: 2, settle: '2025-01-01', maturity: '2026-01-01' }))).toBeCloseTo(10, 3);
  });

  it('accounts for accrued interest between coupon dates', () => {
    // 10% annual, last coupon 2025-01-01, maturity 2026-01-01, settled 2025-07-02: 183 of 365 days remain, w = 0.501370.
    // Accrued = 10 x (1 - w) = 4.986301; dirty price = 104.986301; one payment of 110 after w periods:
    // y = (110 / 104.986301)^(1 / w) - 1 = 1.047756^1.994536 - 1 = 9.7513%
    expect(Number(yieldToMaturity({ price: 100, face: 100, couponRate: 10, frequency: 1, settle: '2025-07-02', maturity: '2026-01-01' }))).toBeCloseTo(9.7513, 2);
  });

  it('prices zero-coupon paper and interest paid at maturity as one payment', () => {
    // Bought at 90, redeemed at 100 in 365 days: 100 / 90 - 1 = 11.1111%
    expect(yieldToMaturity({ price: 90, face: 100, couponRate: 0, frequency: 0, settle: '2025-01-01', maturity: '2026-01-01' })).toBe('11.1111');
    // Half a year (182 days) at 95: (100 / 95)^(365 / 182) - 1 = 10.8347%
    expect(Number(yieldToMaturity({ price: 95, face: 100, settle: '2025-01-01', maturity: '2025-07-02', frequency: 0 }))).toBeCloseTo(10.8347, 3);
    // A one-year deposit at 7% paid at maturity, bought at par on issue: 107 / 100 - 1 = 7%
    expect(yieldToMaturity({ price: 100, face: 100, couponRate: 7, frequency: 0, settle: '2025-01-01', maturity: '2026-01-01', issue: '2025-01-01' })).toBe('7.0000');
  });

  it('returns null when it cannot be worked out', () => {
    expect(yieldToMaturity({ price: 100, face: 100, couponRate: 8, frequency: 2, settle: '2030-01-01', maturity: '2030-01-01' })).toBeNull();
    expect(yieldToMaturity({ price: 0, face: 100, couponRate: 8, frequency: 2, settle: '2025-01-01', maturity: '2030-01-01' })).toBeNull();
    expect(yieldToMaturity({ price: 100, face: 100, couponRate: 8, frequency: 3, settle: '2025-01-01', maturity: '2030-01-01' })).toBeNull();
    expect(yieldToMaturity({ price: 100, face: 100, couponRate: 8, frequency: 2, settle: null, maturity: '2030-01-01' })).toBeNull();
  });
});

describe('projectCashFlows', () => {
  const bond = { face_value: '1000', coupon_rate: '8', coupon_frequency: 2, maturity_date: '2026-01-01', issue_date: '2020-01-01', redemption_value: null };

  it('generates coupons and the redemption from the coupon terms', () => {
    // 100 bonds of 1000 at 8% semi-annual: 100 x 1000 x 8% / 2 = 4,000 per coupon; principal 100,000
    expect(projectCashFlows({ security: bond, quantity: '100', after: '2025-03-31', until: '2026-03-31' })).toEqual([
      { date: '2025-07-01', kind: 'coupon', amount: '4000.0000' },
      { date: '2026-01-01', kind: 'coupon', amount: '4000.0000' },
      { date: '2026-01-01', kind: 'principal', amount: '100000.0000' },
    ]);
    expect(projectCashFlows({ security: { ...bond, maturity_date: '2030-01-01' }, quantity: '100', after: '2025-03-31', until: '2025-06-30' })).toEqual([]);
  });

  it('prefers the debt schedule when one is recorded', () => {
    const schedule = [
      { date: '2025-06-30', kind: 'coupon', amount: '45', rate: null },
      { date: '2025-09-30', kind: 'call', amount: '1000', rate: null },
      { date: '2025-12-31', kind: 'coupon', amount: null, rate: '9' },
      { date: '2025-12-31', kind: 'principal', amount: '500', rate: null },
      { date: '2027-12-31', kind: 'principal', amount: '500', rate: null },
    ];
    // 10 units: 45 x 10; 1000 x 9% / 2 x 10 = 450; 500 x 10. The call date and the payment outside the window are left out.
    expect(projectCashFlows({ security: bond, quantity: '10', schedule, after: '2025-03-31', until: '2026-03-31' })).toEqual([
      { date: '2025-06-30', kind: 'coupon', amount: '450.0000' },
      { date: '2025-12-31', kind: 'coupon', amount: '450.0000' },
      { date: '2025-12-31', kind: 'principal', amount: '5000.0000' },
    ]);
  });

  it('pays interest at maturity for a deposit and falls back to cost per unit without a face value', () => {
    // 50,000 placed for 365 days at 7% paid at maturity: interest 3,500
    const deposit = { face_value: null, coupon_rate: '7', coupon_frequency: 0, maturity_date: '2025-12-31', issue_date: '2024-12-31', redemption_value: null };
    expect(projectCashFlows({ security: deposit, quantity: '1', unitPrincipal: '50000', after: '2025-03-31', until: '2026-03-31' })).toEqual([
      { date: '2025-12-31', kind: 'coupon', amount: '3500.0000' },
      { date: '2025-12-31', kind: 'principal', amount: '50000.0000' },
    ]);
    expect(projectCashFlows({ security: deposit, quantity: '1', after: '2025-03-31', until: '2026-03-31' })).toEqual([]);
  });
});
