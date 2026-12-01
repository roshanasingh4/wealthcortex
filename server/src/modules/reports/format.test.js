import { describe, expect, it } from 'vitest';
import { formatCell, formatDate, formatDateTime, formatInteger, formatMoney, formatPercent, formatPrice, formatQuantity, groupIndian, plainCell, slug } from './format.js';

describe('report formatters', () => {
  it('groups digits the Indian way', () => {
    expect(groupIndian('1')).toBe('1');
    expect(groupIndian('999')).toBe('999');
    expect(groupIndian('1000')).toBe('1,000');
    expect(groupIndian('100000')).toBe('1,00,000');
    expect(groupIndian('1234567')).toBe('12,34,567');
    expect(groupIndian('123456789012')).toBe('1,23,45,67,89,012');
  });

  it('formats money with two decimals, rounding half up', () => {
    expect(formatMoney('1234567.5')).toBe('12,34,567.50');
    expect(formatMoney('-1500')).toBe('-1,500.00');
    expect(formatMoney('0')).toBe('0.00');
    expect(formatMoney('2.345')).toBe('2.35');
    expect(formatMoney('-0.004')).toBe('0.00');
    expect(formatMoney('99999999999999999999.99')).toBe('9,99,99,99,99,99,99,99,99,999.99');
    expect(formatMoney(null)).toBe('');
    expect(formatMoney('')).toBe('');
    expect(formatMoney('abc')).toBe('');
  });

  it('formats quantities with up to four decimals, trimmed', () => {
    expect(formatQuantity('1500.250000')).toBe('1,500.25');
    expect(formatQuantity('100.000000')).toBe('100');
    expect(formatQuantity('0.123456')).toBe('0.1235');
    expect(formatQuantity('-25.500000')).toBe('-25.5');
  });

  it('formats prices with two to four decimals', () => {
    expect(formatPrice('251.400000')).toBe('251.40');
    expect(formatPrice('10.123456')).toBe('10.1235');
    expect(formatPrice('100000')).toBe('1,00,000.00');
    expect(formatPrice('7.125')).toBe('7.125');
  });

  it('formats percentages, integers and dates', () => {
    expect(formatPercent('12.5')).toBe('12.50%');
    expect(formatPercent('-3.14159')).toBe('-3.14%');
    expect(formatPercent(null)).toBe('');
    expect(formatInteger(1234567)).toBe('12,34,567');
    expect(formatDate('2026-03-12')).toBe('12 Mar 2026');
    expect(formatDate('2025-12-01')).toBe('1 Dec 2025');
    expect(formatDate(null)).toBe('');
    expect(formatDate('soon')).toBe('soon');
    expect(formatDateTime('2026-03-12T14:05:33.000Z')).toBe('12 Mar 2026, 14:05');
  });

  it('formats a cell by column type', () => {
    expect(formatCell('1234.5', 'money')).toBe('1,234.50');
    expect(formatCell('1234.5', 'quantity')).toBe('1,234.5');
    expect(formatCell('1234.5', 'price')).toBe('1,234.50');
    expect(formatCell('8', 'percent')).toBe('8.00%');
    expect(formatCell(42, 'integer')).toBe('42');
    expect(formatCell('2025-03-31', 'date')).toBe('31 Mar 2025');
    expect(formatCell('Alpha', 'text')).toBe('Alpha');
    expect(formatCell(true)).toBe('Yes');
    expect(formatCell(null, 'money')).toBe('');
  });

  it('writes plain values for CSV', () => {
    expect(plainCell('1234567.5000', 'money')).toBe('1234567.50');
    expect(plainCell('100.000000', 'quantity')).toBe('100');
    expect(plainCell('100.250000', 'quantity')).toBe('100.25');
    expect(plainCell('12.3456', 'percent')).toBe('12.35');
    expect(plainCell('2025-03-31', 'date')).toBe('2025-03-31');
    expect(plainCell(null, 'money')).toBe('');
  });

  it('makes file-safe names', () => {
    expect(slug('Holdings statement')).toBe('holdings-statement');
    expect(slug('AC01 - Sample / Account')).toBe('ac01-sample-account');
  });
});
