import { formatDate, formatDateTime, today } from '../../lib/format.js';

const DAY = 86400000;

/**
 * A timestamp as people say it: 'Just now', '12 min ago', '3 h ago', 'Yesterday', '4 days ago',
 * 'In 2 h', 'Tomorrow', 'In 5 days'. Anything more than `maxDays` away is shown as a date.
 * Use it with the exact time in a `title`.
 */
export function relativeTime(value, { now = new Date(), maxDays = 30 } = {}) {
  if (value === null || value === undefined || value === '') return '';
  const then = new Date(value);
  if (Number.isNaN(then.getTime())) return '';
  const diff = then.getTime() - now.getTime();
  const past = diff <= 0;
  const abs = Math.abs(diff);
  if (abs > maxDays * DAY) return formatDate(then.toISOString());
  if (abs < 60000) return past ? 'Just now' : 'In a moment';
  const minutes = Math.round(abs / 60000);
  if (minutes < 60) return past ? `${minutes} min ago` : `In ${minutes} min`;
  const hours = Math.round(abs / 3600000);
  if (hours < 24) return past ? `${hours} h ago` : `In ${hours} h`;
  const days = Math.round(abs / DAY);
  if (days === 1) return past ? 'Yesterday' : 'Tomorrow';
  return past ? `${days} days ago` : `In ${days} days`;
}

/** The same for a calendar date ('YYYY-MM-DD'): 'Today', 'Yesterday', '5 days ago', 'In 3 days', else the date. */
export function relativeDay(value, { now = today(), maxDays = 14 } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(value || ''))) return '';
  const days = Math.round((Date.parse(`${String(value).slice(0, 10)}T00:00:00Z`) - Date.parse(`${now}T00:00:00Z`)) / DAY);
  if (Math.abs(days) > maxDays) return formatDate(value);
  if (days === 0) return 'Today';
  if (days === -1) return 'Yesterday';
  if (days === 1) return 'Tomorrow';
  return days < 0 ? `${-days} days ago` : `In ${days} days`;
}

/** The exact local time, for the `title` beside a relative one. */
export const exactTime = (value) => (value ? formatDateTime(value) : undefined);
