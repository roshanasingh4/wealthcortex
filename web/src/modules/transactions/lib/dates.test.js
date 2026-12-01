import { describe, expect, it } from 'vitest';
import { addDays, addMonths, daysBetween, financialYear, fyLabel, fyStartYear, lookbackRange, matchPreset, presetRange } from './dates.js';

describe('Indian financial year', () => {
  it('starts on 1 April and ends on 31 March', () => {
    expect(financialYear('2026-12-01')).toEqual({ from: '2026-04-01', to: '2027-03-31' });
    expect(financialYear('2026-04-01')).toEqual({ from: '2026-04-01', to: '2027-03-31' });
  });

  it('puts January to March in the year that began the previous April', () => {
    expect(fyStartYear('2026-01-15')).toBe(2025);
    expect(financialYear('2026-02-28')).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(financialYear('2026-03-31')).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(fyLabel('2026-03-31')).toBe('FY 2025-26');
    expect(fyLabel('2026-04-01')).toBe('FY 2026-27');
    expect(fyLabel('2000-01-01')).toBe('FY 1999-00');
  });
});

describe('presetRange', () => {
  it('works out periods for a date late in the calendar year', () => {
    const today = '2026-12-01';
    expect(presetRange('this_month', today)).toEqual({ from: '2026-12-01', to: '2026-12-01' });
    expect(presetRange('last_month', today)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(presetRange('this_quarter', today)).toEqual({ from: '2026-10-01', to: '2026-12-01' });
    expect(presetRange('fytd', today)).toEqual({ from: '2026-04-01', to: '2026-12-01' });
    expect(presetRange('last_fy', today)).toEqual({ from: '2025-04-01', to: '2026-03-31' });
  });

  it('works out periods for a date in January to March', () => {
    const today = '2026-02-10';
    expect(presetRange('this_month', today)).toEqual({ from: '2026-02-01', to: '2026-02-10' });
    expect(presetRange('last_month', today)).toEqual({ from: '2026-01-01', to: '2026-01-31' });
    expect(presetRange('this_quarter', today)).toEqual({ from: '2026-01-01', to: '2026-02-10' });
    expect(presetRange('fytd', today)).toEqual({ from: '2025-04-01', to: '2026-02-10' });
    expect(presetRange('last_fy', today)).toEqual({ from: '2024-04-01', to: '2025-03-31' });
  });

  it('crosses the calendar year for last month in January and handles leap years', () => {
    expect(presetRange('last_month', '2026-01-05')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(presetRange('last_month', '2024-03-10')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(presetRange('fytd', '2026-03-31')).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(presetRange('fytd', '2026-04-01')).toEqual({ from: '2026-04-01', to: '2026-04-01' });
  });

  it('returns null for custom and recognises a preset from its dates', () => {
    expect(presetRange('custom', '2026-02-10')).toBeNull();
    expect(matchPreset({ from: '2025-04-01', to: '2026-02-10' }, '2026-02-10')).toBe('fytd');
    expect(matchPreset({ from: '2025-05-01', to: '2026-02-10' }, '2026-02-10')).toBe('custom');
    expect(matchPreset({ from: '', to: '' }, '2026-02-10')).toBe('all');
  });
});

describe('date arithmetic', () => {
  it('adds days and months without timezone drift', () => {
    expect(addDays('2026-03-31', 1)).toBe('2026-04-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2026-01-15', -3)).toBe('2025-10-15');
    expect(daysBetween('2025-04-15', '2026-09-15')).toBe(518);
  });

  it('builds chart look-backs', () => {
    expect(lookbackRange('3m', '2026-12-01')).toEqual({ from: '2026-09-01', to: '2026-12-01' });
    expect(lookbackRange('fytd', '2026-02-10')).toEqual({ from: '2025-04-01', to: '2026-02-10' });
    expect(lookbackRange('all', '2026-02-10', '2000-01-01')).toEqual({ from: '2000-01-01', to: '2026-02-10' });
  });
});
