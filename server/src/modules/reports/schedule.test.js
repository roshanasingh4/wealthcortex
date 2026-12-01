import { describe, expect, it } from 'vitest';
import { firesOn, nextRunAt, RUN_HOUR_UTC } from './schedule.js';

const at = (s) => new Date(`${s}Z`);
const next = (schedule, after) => nextRunAt(schedule, at(after)).toISOString().slice(0, 16);
const HH = String(RUN_HOUR_UTC).padStart(2, '0');

describe('nextRunAt', () => {
  it('daily: later today if the hour has not passed, otherwise tomorrow', () => {
    expect(next({ frequency: 'daily' }, '2025-03-10T00:30:00')).toBe(`2025-03-10T${HH}:00`);
    expect(next({ frequency: 'daily' }, `2025-03-10T${HH}:00:00`)).toBe(`2025-03-11T${HH}:00`);
    expect(next({ frequency: 'daily' }, '2025-12-31T18:00:00')).toBe(`2026-01-01T${HH}:00`);
  });

  it('weekly: the next given weekday (0 = Sunday)', () => {
    // 2025-03-10 is a Monday
    expect(next({ frequency: 'weekly', run_day: 1 }, '2025-03-10T00:00:00')).toBe(`2025-03-10T${HH}:00`);
    expect(next({ frequency: 'weekly', run_day: 1 }, '2025-03-10T09:00:00')).toBe(`2025-03-17T${HH}:00`);
    expect(next({ frequency: 'weekly', run_day: 5 }, '2025-03-10T09:00:00')).toBe(`2025-03-14T${HH}:00`);
    expect(next({ frequency: 'weekly', run_day: 0 }, '2025-03-10T09:00:00')).toBe(`2025-03-16T${HH}:00`);
  });

  it('monthly: the given day, falling on the month end in shorter months', () => {
    expect(next({ frequency: 'monthly', run_day: 5 }, '2025-03-10T09:00:00')).toBe(`2025-04-05T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 15 }, '2025-03-10T09:00:00')).toBe(`2025-03-15T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 31 }, '2025-01-31T09:00:00')).toBe(`2025-02-28T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 31 }, '2024-01-31T09:00:00')).toBe(`2024-02-29T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 31 }, '2025-02-28T09:00:00')).toBe(`2025-03-31T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 30 }, '2025-03-31T09:00:00')).toBe(`2025-04-30T${HH}:00`);
    expect(next({ frequency: 'monthly', run_day: 1 }, '2025-12-15T09:00:00')).toBe(`2026-01-01T${HH}:00`);
  });

  it('quarterly: the given day of January, April, July and October', () => {
    expect(next({ frequency: 'quarterly', run_day: 1 }, '2025-03-10T09:00:00')).toBe(`2025-04-01T${HH}:00`);
    expect(next({ frequency: 'quarterly', run_day: 1 }, '2025-04-01T09:00:00')).toBe(`2025-07-01T${HH}:00`);
    expect(next({ frequency: 'quarterly', run_day: 31 }, '2025-02-01T09:00:00')).toBe(`2025-04-30T${HH}:00`);
    expect(next({ frequency: 'quarterly', run_day: 10 }, '2025-10-11T00:00:00')).toBe(`2026-01-10T${HH}:00`);
  });

  it('is always strictly after the given moment and rejects unknown frequencies', () => {
    const after = at(`2025-06-30T${HH}:00:00`);
    for (const s of [{ frequency: 'daily' }, { frequency: 'weekly', run_day: 1 }, { frequency: 'monthly', run_day: 30 }, { frequency: 'quarterly', run_day: 1 }]) {
      expect(nextRunAt(s, after).getTime()).toBeGreaterThan(after.getTime());
    }
    expect(() => nextRunAt({ frequency: 'yearly' }, after)).toThrow(/Unknown frequency/);
    expect(firesOn({ frequency: 'monthly', run_day: 31 }, at('2025-04-30T12:00:00'))).toBe(true);
    expect(firesOn({ frequency: 'monthly', run_day: 31 }, at('2025-04-29T12:00:00'))).toBe(false);
  });
});
