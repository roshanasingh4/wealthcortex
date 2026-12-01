// Business-day arithmetic for alert scheduling and the dashboard. Pure apart from loadHolidays.
// A business day is a weekday that is not in the holiday table.

import { many } from '../../db.js';
import { addDays, isWeekend, monthStart, toDate } from '../../lib/dates.js';

const NONE = new Set();

export const isBusinessDay = (date, holidays = NONE) => !isWeekend(date) && !holidays.has(date);

/** The latest business day strictly before `date`. */
export function previousBusinessDay(date, holidays = NONE) {
  let d = addDays(date, -1);
  while (!isBusinessDay(d, holidays)) d = addDays(d, -1);
  return d;
}

/** The first business day of the month containing `date`. */
export function firstBusinessDayOfMonth(date, holidays = NONE) {
  let d = monthStart(date);
  while (!isBusinessDay(d, holidays)) d = addDays(d, 1);
  return d;
}

/** The first business day of the Monday-to-Sunday week containing `date`, or null when the whole week is closed. */
export function firstBusinessDayOfWeek(date, holidays = NONE) {
  const weekday = (toDate(date).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(date, -weekday);
  for (let i = 0; i < 7; i += 1) {
    const d = addDays(monday, i);
    if (isBusinessDay(d, holidays)) return d;
  }
  return null;
}

/**
 * Is a rule of this frequency due on `date`?
 * daily: every run. weekly: on Monday, or the first business day of the week when Monday is a holiday.
 * monthly: on the first business day of the month.
 */
export function isDue(frequency, date, holidays = NONE) {
  switch (frequency) {
    case 'daily': return true;
    case 'weekly': return firstBusinessDayOfWeek(date, holidays) === date;
    case 'monthly': return firstBusinessDayOfMonth(date, holidays) === date;
    default: return false;
  }
}

/** Holiday dates in a range as a Set of 'YYYY-MM-DD'. Every row of `holiday` counts, whatever its exchange. */
export async function loadHolidays(db, from, to) {
  const rows = await many(db, 'select distinct date from holiday where date between $1 and $2', [from, to]);
  return new Set(rows.map((r) => r.date));
}
