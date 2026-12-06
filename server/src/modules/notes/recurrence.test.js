import { describe, expect, it } from 'vitest';
import { nextDueDate } from './recurrence.js';

describe('nextDueDate', () => {
  it('gives the next occurrence when the task is completed on time or early', () => {
    expect(nextDueDate('2025-05-01', 'weekly', '2025-05-01')).toBe('2025-05-08');
    expect(nextDueDate('2025-05-05', 'monthly', '2025-05-02')).toBe('2025-06-05'); // completed three days early
    expect(nextDueDate('2025-03-31', 'quarterly', '2025-03-31')).toBe('2025-06-30');
    expect(nextDueDate('2025-04-15', 'yearly', '2025-04-10')).toBe('2026-04-15');
  });

  it('skips the occurrences that went by when the task is completed late', () => {
    // Weekly from 1 May: 8, 15 and 22 May. Completed on the 20th, the next one still ahead is the 22nd.
    expect(nextDueDate('2025-05-01', 'weekly', '2025-05-20')).toBe('2025-05-22');
    // Monthly on the 5th, completed on 20 February: 5 February has gone, 5 March is next.
    expect(nextDueDate('2025-01-05', 'monthly', '2025-02-20')).toBe('2025-03-05');
    expect(nextDueDate('2025-05-01', 'weekly', '2025-05-22')).toBe('2025-05-22'); // completed on an occurrence day
  });

  it('keeps the day of the month and falls back to the month end', () => {
    expect(nextDueDate('2025-01-31', 'monthly', '2025-01-31')).toBe('2025-02-28');
    expect(nextDueDate('2024-01-31', 'monthly', '2024-01-31')).toBe('2024-02-29');
    expect(nextDueDate('2025-01-31', 'monthly', '2025-03-10')).toBe('2025-03-31'); // not 28 March: counted from 31 January
    expect(nextDueDate('2024-02-29', 'yearly', '2024-02-29')).toBe('2025-02-28');
    expect(nextDueDate('2024-11-30', 'quarterly', '2024-11-30')).toBe('2025-02-28');
  });

  it('daily means the next working day', () => {
    expect(nextDueDate('2025-05-15', 'daily', '2025-05-15')).toBe('2025-05-16'); // Thursday -> Friday
    expect(nextDueDate('2025-05-16', 'daily', '2025-05-16')).toBe('2025-05-19'); // Friday -> Monday
    expect(nextDueDate('2025-05-12', 'daily', '2025-05-15')).toBe('2025-05-15'); // late: the day it was completed
    expect(nextDueDate('2025-05-12', 'daily', '2025-05-17')).toBe('2025-05-19'); // completed on a Saturday
  });

  it('counts from the completion day when the task had no due date, and gives nothing for a task that does not repeat', () => {
    expect(nextDueDate(null, 'weekly', '2025-05-15')).toBe('2025-05-22');
    expect(nextDueDate(null, 'daily', '2025-05-16')).toBe('2025-05-19');
    expect(nextDueDate('2025-05-15', 'none', '2025-05-15')).toBeNull();
    expect(nextDueDate('2025-05-15', 'fortnightly', '2025-05-15')).toBeNull();
    expect(nextDueDate('2025-05-15', 'weekly', 'soon')).toBeNull();
  });
});
