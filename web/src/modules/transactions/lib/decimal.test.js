import { describe, expect, it } from 'vitest';
import { abs, add, cmp, div, isZero, mul, pct, round, sub, sum } from './decimal.js';

describe('decimal', () => {
  it('adds and subtracts exactly', () => {
    expect(add('0.1', '0.2')).toBe('0.3');
    expect(sub('787844.0000', '25075')).toBe('762769.0000');
    expect(add('-5.50', '2')).toBe('-3.50');
    expect(sum(['1.10', '2.20', '3.30'])).toBe('6.60');
    expect(sum([{ v: '10' }, { v: '-0.5' }], 'v')).toBe('9.5');
  });

  it('multiplies and rounds half away from zero', () => {
    expect(mul('100', '250.5', 2)).toBe('25050.00');
    expect(mul('3', '0.335', 2)).toBe('1.01');
    expect(mul('1234567.891', '1000')).toBe('1234567891.000');
    expect(mul('', '5')).toBe('');
    expect(round('2.345', 2)).toBe('2.35');
    expect(round('-2.345', 2)).toBe('-2.35');
    expect(round('2', 2)).toBe('2.00');
  });

  it('divides to a number of places and gives percentages', () => {
    expect(div('1', '3', 4)).toBe('0.3333');
    expect(div('2', '3', 4)).toBe('0.6667');
    expect(div('1', '0')).toBeNull();
    expect(pct('26988', '358012', 2)).toBe('7.54');
    expect(pct('1066444', '1586444', 2)).toBe('67.22');
  });

  it('compares', () => {
    expect(cmp('10', '9.99')).toBe(1);
    expect(cmp('-1', '0')).toBe(-1);
    expect(cmp('25050.00', '25050')).toBe(0);
    expect(isZero('0.0000')).toBe(true);
    expect(isZero('0.0001')).toBe(false);
    expect(abs('-12.5')).toBe('12.5');
  });
});
