// All business dates are 'YYYY-MM-DD' strings handled in UTC to avoid timezone drift.

export const toDate = (s) => new Date(`${s}T00:00:00Z`);
export const fmt = (d) => d.toISOString().slice(0, 10);
export const today = () => fmt(new Date());

export function addDays(s, n) {
  const d = toDate(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}

export function addMonths(s, n) {
  const d = toDate(s);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}

export const addYears = (s, n) => addMonths(s, n * 12);

/** Whole days from a to b (b - a). */
export const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);

export function eachDay(from, to) {
  // One Date stepped forward a day at a time (the same strings as addDays(d, 1) in a loop, without a new Date
  // per day: performance reads call this once per account).
  const out = [];
  if (!(from <= to)) return out;
  const d = toDate(from);
  for (let s = from; s <= to; d.setUTCDate(d.getUTCDate() + 1), s = fmt(d)) out.push(s);
  return out;
}

export const monthEnd = (s) => {
  const d = toDate(s);
  return fmt(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
};
export const monthStart = (s) => `${s.slice(0, 8)}01`;
export const isWeekend = (s) => [0, 6].includes(toDate(s).getUTCDay());
export const isLeapYear = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** A real calendar date as 'YYYY-MM-DD' ('2025-02-30' is not one). */
export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(toDate(s).getTime()) && fmt(toDate(s)) === s;

/** Indian financial year start (1 April) containing the date. */
export function fyStart(s) {
  const y = Number(s.slice(0, 4));
  return s.slice(5) >= '04-01' ? `${y}-04-01` : `${y - 1}-04-01`;
}
