import { describe, expect, it } from 'vitest';
import { headroom } from './NavTab.jsx';

describe('NAV chart headroom', () => {
  it('leaves room above the highest and below the lowest NAV, on round numbers', () => {
    const [low, high] = headroom([{ nav: 100 }, { nav: 104.2 }, { nav: 112.6 }], ['nav']);
    expect(low).toBeLessThan(100);
    expect(high).toBeGreaterThan(112.6);
    // At least a tenth of the spread on each side.
    expect(100 - low).toBeGreaterThanOrEqual(1.26);
    expect(high - 112.6).toBeGreaterThanOrEqual(1.26);
    expect(Number.isInteger(low)).toBe(true);
    expect(Number.isInteger(high)).toBe(true);
  });

  it('does not draw a flat line along an edge, and never goes below zero', () => {
    const [low, high] = headroom([{ a: 10 }, { a: 10 }], ['a']);
    expect(low).toBeLessThan(10);
    expect(high).toBeGreaterThan(10);
    expect(headroom([{ a: 0.02 }, { a: 0.5 }], ['a'])[0]).toBe(0);
  });

  it('covers every class and leaves the axis to the chart when there is nothing to plot', () => {
    const [low, high] = headroom([{ A: 10, B: 50 }, { A: 12 }], ['A', 'B']);
    expect(low).toBeLessThan(10);
    expect(high).toBeGreaterThan(50);
    expect(headroom([], ['nav'])).toEqual(['auto', 'auto']);
    expect(headroom([{ nav: undefined }], ['nav'])).toEqual(['auto', 'auto']);
  });
});
