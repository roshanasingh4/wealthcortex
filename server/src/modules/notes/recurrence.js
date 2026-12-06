// When a repeating task is completed, the date its next occurrence is due. Pure: no database access.
import { addDays, addMonths, isDate, isWeekend } from '../../lib/dates.js';

export const RECURRENCES = ['none', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly'];
const MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

/**
 * The due date of the task that follows a completed repeating task.
 *
 *   due          the completed task's due date ('YYYY-MM-DD'), or null: then the day it was completed counts
 *   recurrence   daily (weekdays only), weekly, monthly, quarterly or yearly; 'none' gives null
 *   completedOn  the day it was completed
 *
 * It is the first occurrence after `due` that is not before `completedOn`: a task completed early is followed by
 * the next occurrence, one completed late skips the occurrences that have already gone by. Monthly, quarterly and
 * yearly dates keep the day of the month and fall back to the month's last day (31 January -> 28 February).
 */
export function nextDueDate(due, recurrence, completedOn) {
  if (!RECURRENCES.includes(recurrence) || recurrence === 'none' || !isDate(completedOn)) return null;
  const base = isDate(due) ? due : completedOn;
  if (recurrence === 'daily') {
    let d = addDays(base, 1);
    if (d < completedOn) d = completedOn;
    while (isWeekend(d)) d = addDays(d, 1);
    return d;
  }
  for (let k = 1; k <= 5000; k += 1) {
    const d = recurrence === 'weekly' ? addDays(base, 7 * k) : addMonths(base, MONTHS[recurrence] * k);
    if (d >= completedOn) return d;
  }
  return null;
}
