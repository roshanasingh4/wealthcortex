import { describe, expect, it } from 'vitest';
import { EMPTY, formatDate, formatDatesInText, formatLabel, formatMoney, formatPct, formatQty, humanize, signClass } from './format.js';

describe('formatMoney', () => {
  it('groups digits the Indian way with two decimals', () => {
    expect(formatMoney('1234567.5')).toBe('12,34,567.50');
    expect(formatMoney('100000')).toBe('1,00,000.00');
    expect(formatMoney('999')).toBe('999.00');
    expect(formatMoney('12345678901.239')).toBe('12,34,56,78,901.24');
  });

  it('keeps precision beyond what a float can hold', () => {
    expect(formatMoney('98765432109876543.21')).toBe('98,76,54,32,10,98,76,543.21');
  });

  it('rounds half away from zero', () => {
    expect(formatMoney('1.005')).toBe('1.01');
    expect(formatMoney('-1.005')).toBe('-1.01');
    expect(formatMoney('0.994')).toBe('0.99');
    expect(formatMoney('99.999')).toBe('100.00');
  });

  it('formats negatives and never shows negative zero', () => {
    expect(formatMoney('-2500000')).toBe('-25,00,000.00');
    expect(formatMoney('-0.001')).toBe('0.00');
    expect(formatMoney(-1234.5)).toBe('-1,234.50');
  });

  it('returns a dash for null, undefined, empty and non-numbers', () => {
    expect(formatMoney(null)).toBe(EMPTY);
    expect(formatMoney(undefined)).toBe(EMPTY);
    expect(formatMoney('')).toBe(EMPTY);
    expect(formatMoney('abc')).toBe(EMPTY);
  });

  it('formats zero as a number, not as a blank', () => {
    expect(formatMoney('0')).toBe('0.00');
    expect(formatMoney(0)).toBe('0.00');
  });

  it('supports currency, sign and decimals options', () => {
    expect(formatMoney('1500', { currency: 'INR' })).toBe('₹1,500.00');
    expect(formatMoney('-1500', { currency: 'INR' })).toBe('-₹1,500.00');
    expect(formatMoney('1500', { sign: true })).toBe('+1,500.00');
    expect(formatMoney('0', { sign: true })).toBe('0.00');
    expect(formatMoney('1500.4567', { decimals: 0 })).toBe('1,500');
  });
});

describe('formatQty', () => {
  it('groups and drops trailing zeros', () => {
    expect(formatQty('1500.2500')).toBe('1,500.25');
    expect(formatQty('250000')).toBe('2,50,000');
    expect(formatQty('0.123456')).toBe('0.1235');
    expect(formatQty('-12.5')).toBe('-12.5');
  });

  it('handles blanks', () => {
    expect(formatQty(null)).toBe(EMPTY);
  });
});

describe('formatPct', () => {
  it('formats percent units', () => {
    expect(formatPct('12.5')).toBe('12.50%');
    expect(formatPct('-3.456')).toBe('-3.46%');
    expect(formatPct('7', { sign: true })).toBe('+7.00%');
    expect(formatPct(null)).toBe(EMPTY);
  });

  it('converts ratios when asked', () => {
    expect(formatPct('0.125', { fraction: true })).toBe('12.50%');
    expect(formatPct('-0.0312', { fraction: true })).toBe('-3.12%');
    expect(formatPct('1', { fraction: true })).toBe('100.00%');
  });
});

describe('formatDate', () => {
  it('turns ISO dates into day month year', () => {
    expect(formatDate('2026-03-12')).toBe('12 Mar 2026');
    expect(formatDate('2025-12-01')).toBe('1 Dec 2025');
    expect(formatDate('2026-03-12T18:30:00.000Z')).toBe('12 Mar 2026');
  });

  it('handles blanks and junk', () => {
    expect(formatDate(null)).toBe(EMPTY);
    expect(formatDate('')).toBe(EMPTY);
    expect(formatDate('12/03/2026')).toBe(EMPTY);
    expect(formatDate('2026-13-01')).toBe(EMPTY);
  });
});

describe('signClass', () => {
  it('classifies by sign', () => {
    expect(signClass('10.5')).toBe('num-pos');
    expect(signClass('-0.01')).toBe('num-neg');
    expect(signClass('0.00')).toBe('');
    expect(signClass('-0.00')).toBe('');
    expect(signClass(null)).toBe('');
    expect(signClass(-4)).toBe('num-neg');
  });
});

describe('humanize', () => {
  it('makes sentence case from snake case', () => {
    expect(humanize('awaiting_approval')).toBe('Awaiting approval');
    expect(humanize('')).toBe('');
  });
});

describe('formatLabel', () => {
  it('shows a record named by a bare date as a readable date', () => {
    expect(formatLabel('2025-09-16')).toBe('16 Sep 2025');
  });
  it('leaves other names, and dates inside a name, unchanged', () => {
    expect(formatLabel('Sharma family')).toBe('Sharma family');
    expect(formatLabel('364-Day Treasury Bill (2027-05-03)')).toBe('364-Day Treasury Bill (2027-05-03)');
    expect(formatLabel(undefined)).toBeUndefined();
  });
});

describe('formatDatesInText', () => {
  it('shows bare dates in a sentence readably', () => {
    expect(formatDatesInText('2026-04-01 to 2026-12-04. Time-weighted')).toBe('1 Apr 2026 to 4 Dec 2026. Time-weighted');
    expect(formatDatesInText('As of 2026-12-04')).toBe('As of 4 Dec 2026');
  });
  it('leaves dates inside file names and codes alone', () => {
    expect(formatDatesInText('Uploaded bank-balances-2026-12-04.csv')).toBe('Uploaded bank-balances-2026-12-04.csv');
    expect(formatDatesInText(null)).toBeNull();
  });
});
