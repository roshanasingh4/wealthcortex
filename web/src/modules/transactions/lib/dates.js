// Date arithmetic on 'YYYY-MM-DD' strings. The Indian financial year runs from
// 1 April to 31 March, so January to March belong to the year that began the
// previous April. Everything here works in UTC so the local timezone never
// moves a date.

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (date) => String(date).slice(0, 10).split('-').map(Number);
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** date plus n days (n may be negative). */
export function addDays(date, n) {
  const [y, m, d] = parts(date);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** date plus n calendar months, clamped to the end of a shorter month. */
export function addMonths(date, n) {
  const [y, m, d] = parts(date);
  const index = y * 12 + (m - 1) + n;
  const ny = Math.floor(index / 12);
  const nm = (index % 12) + 1;
  return iso(ny, nm, Math.min(d, lastDay(ny, nm)));
}

/** Whole days from a to b. */
export function daysBetween(a, b) {
  const [ay, am, ad] = parts(a);
  const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

/** The calendar year in which the financial year containing `date` began. */
export function fyStartYear(date) {
  const [y, m] = parts(date);
  return m >= 4 ? y : y - 1;
}

/** { from: 1 April, to: 31 March } of the financial year containing `date`. */
export function financialYear(date) {
  const y = fyStartYear(date);
  return { from: iso(y, 4, 1), to: iso(y + 1, 3, 31) };
}

/** 'FY 2025-26' for any date in that year. */
export function fyLabel(date) {
  const y = fyStartYear(date);
  return `FY ${y}-${pad((y + 1) % 100)}`;
}

export const RANGE_PRESETS = [
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'this_quarter', label: 'This quarter' },
  { id: 'fytd', label: 'Financial year to date' },
  { id: 'last_fy', label: 'Last financial year' },
  { id: 'custom', label: 'Custom dates' },
];

/**
 * { from, to } for a preset as of `today`. Periods still running end today;
 * finished periods (last month, last financial year) are whole. Returns null
 * for 'custom' and unknown ids.
 */
export function presetRange(preset, today) {
  const [y, m] = parts(today);
  switch (preset) {
    case 'this_month':
      return { from: iso(y, m, 1), to: today };
    case 'last_month': {
      const ly = m === 1 ? y - 1 : y;
      const lm = m === 1 ? 12 : m - 1;
      return { from: iso(ly, lm, 1), to: iso(ly, lm, lastDay(ly, lm)) };
    }
    case 'this_quarter': {
      // Financial quarters start in April, July, October and January, the same months as calendar quarters.
      const qm = m - ((m - 1) % 3);
      return { from: iso(y, qm, 1), to: today };
    }
    case 'fytd':
      return { from: financialYear(today).from, to: today };
    case 'last_fy': {
      const start = fyStartYear(today) - 1;
      return { from: iso(start, 4, 1), to: iso(start + 1, 3, 31) };
    }
    default:
      return null;
  }
}

/** The preset id whose range equals { from, to } as of `today`, else 'custom' ('all' when both are blank). */
export function matchPreset(range, today) {
  if (!range.from && !range.to) return 'all';
  for (const { id } of RANGE_PRESETS) {
    const r = presetRange(id, today);
    if (r && r.from === range.from && r.to === range.to) return id;
  }
  return 'custom';
}

export const LOOKBACKS = [
  { id: '1m', label: '1M', months: 1 },
  { id: '3m', label: '3M', months: 3 },
  { id: '6m', label: '6M', months: 6 },
  { id: '1y', label: '1Y', months: 12 },
  { id: 'fytd', label: 'FYTD' },
  { id: 'all', label: 'All' },
];

/** { from, to } for a chart look-back ending on `end`. 'all' starts at `earliest`. */
export function lookbackRange(id, end, earliest = '1990-01-01') {
  if (id === 'fytd') return { from: financialYear(end).from, to: end };
  if (id === 'all') return { from: earliest, to: end };
  const hit = LOOKBACKS.find((l) => l.id === id);
  return { from: addMonths(end, -(hit ? hit.months : 12)), to: end };
}
