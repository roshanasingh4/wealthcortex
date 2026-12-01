import { describe, expect, it } from 'vitest';
import { accruedInterest, yearFraction } from './accruals.js';

// 10 bonds of face value 1,000 at 8% a year: 800 of interest a year.
const bond = (o = {}) => ({ face_value: '1000', coupon_rate: '8', day_count: 'ACT/365', family: 'debt', ...o });

describe('accruedInterest by day-count convention', () => {
  it('ACT/365: actual days over 365', () => {
    // 1 Jan to 31 Jan 2024 = 30 days: 800 x 30 / 365 = 65.7534
    expect(accruedInterest(bond(), '10', '2024-01-01', '2024-01-31')).toBe('65.7534');
    // one day: 800 / 365 = 2.1918
    expect(accruedInterest(bond(), '10', '2024-07-01', '2024-07-02')).toBe('2.1918');
  });

  it('ACT/360: actual days over 360', () => {
    // 800 x 30 / 360 = 66.6667
    expect(accruedInterest(bond({ day_count: 'ACT/360' }), '10', '2024-01-01', '2024-01-31')).toBe('66.6667');
  });

  it('30/360: every month counts 30 days', () => {
    // 15 Jan to 15 Jul = 180 days: exactly half a year = 400
    expect(accruedInterest(bond({ day_count: '30/360' }), '10', '2024-01-15', '2024-07-15')).toBe('400.0000');
    // 31 Jan (taken as the 30th) to 29 Feb = 29 days: 800 x 29 / 360 = 64.4444
    expect(accruedInterest(bond({ day_count: '30/360' }), '10', '2024-01-31', '2024-02-29')).toBe('64.4444');
    // 30 Jan to 31 Mar: the 31st becomes the 30th, 60 days: 800 x 60 / 360 = 133.3333
    expect(accruedInterest(bond({ day_count: '30/360' }), '10', '2024-01-30', '2024-03-31')).toBe('133.3333');
  });

  it('ACT/ACT: each day over the length of its own year', () => {
    // 22 Dec 2023 to 11 Jan 2024: 10 days in 2023 (365) and 10 in 2024 (366): 800 x (10/365 + 10/366) = 43.7757
    expect(accruedInterest(bond({ day_count: 'ACT/ACT' }), '10', '2023-12-22', '2024-01-11')).toBe('43.7757');
    // a whole leap year is exactly one year
    expect(yearFraction('ACT/ACT', '2024-01-01', '2025-01-01').toString()).toBe('1');
  });

  it('stops at maturity and does not start before the issue date', () => {
    // matures 16 Jan: 15 days of the 30 count: 800 x 15 / 365 = 32.8767
    expect(accruedInterest(bond({ maturity_date: '2024-01-16' }), '10', '2024-01-01', '2024-01-31')).toBe('32.8767');
    expect(accruedInterest(bond({ maturity_date: '2024-01-16' }), '10', '2024-01-16', '2024-01-17')).toBe('0.0000');
    // issued 21 Jan: 10 days: 800 x 10 / 365 = 21.9178
    expect(accruedInterest(bond({ issue_date: '2024-01-21' }), '10', '2024-01-01', '2024-01-31')).toBe('21.9178');
  });

  it('a deposit without a face value accrues on its quantity as principal', () => {
    // 2,50,000 at 7.3% for one day: 250000 x 7.3% / 365 = 50
    expect(accruedInterest({ coupon_rate: '7.3', day_count: 'ACT/365', family: 'deposit', face_value: null }, '250000', '2024-05-01', '2024-05-02')).toBe('50.0000');
  });

  it('is zero without a coupon, a quantity or a period', () => {
    expect(accruedInterest(bond({ coupon_rate: '0' }), '10', '2024-01-01', '2024-01-31')).toBe('0.0000');
    expect(accruedInterest(bond(), '0', '2024-01-01', '2024-01-31')).toBe('0.0000');
    expect(accruedInterest(bond(), '10', '2024-01-31', '2024-01-31')).toBe('0.0000');
  });
});
