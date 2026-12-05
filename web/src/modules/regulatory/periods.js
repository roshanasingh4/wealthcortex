// Period presets for regulatory filings. Pure date arithmetic on 'YYYY-MM-DD' strings; the financial year runs
// from 1 April to 31 March.

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The last complete calendar month before `today`. */
export function lastMonth(today) {
  let y = Number(today.slice(0, 4));
  let m = Number(today.slice(5, 7)) - 1;
  if (m < 1) { m = 12; y -= 1; }
  return { from: iso(y, m, 1), to: iso(y, m, lastDay(y, m)) };
}

/** The last complete calendar quarter before `today`. */
export function lastQuarter(today) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const startOfThis = Math.floor((m - 1) / 3) * 3 + 1;
  let from = startOfThis - 3;
  let year = y;
  if (from < 1) { from += 12; year -= 1; }
  return { from: iso(year, from, 1), to: iso(year, from + 2, lastDay(year, from + 2)) };
}

/** The last complete half of a financial year (April to September, or October to March) before `today`. */
export function lastHalfYear(today) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (m >= 4 && m <= 9) return { from: iso(y - 1, 10, 1), to: iso(y, 3, 31) };
  const year = m >= 10 ? y : y - 1;
  return { from: iso(year, 4, 1), to: iso(year, 9, 30) };
}

/** The last complete financial year before `today`. */
export function lastFinancialYear(today) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const end = m >= 4 ? y : y - 1;
  return { from: iso(end - 1, 4, 1), to: iso(end, 3, 31) };
}

export const PRESETS = [
  { value: 'quarter', label: 'Last quarter', range: lastQuarter },
  { value: 'half_year', label: 'Last half-year', range: lastHalfYear },
  { value: 'financial_year', label: 'Last financial year', range: lastFinancialYear },
  { value: 'custom', label: 'Other dates', range: null },
];

export const PREPARE_ROLES = ['admin', 'compliance', 'operations'];
export const REVIEW_ROLES = ['admin', 'compliance'];

/** How a filing's status reads on screen: a draft waits for review, a reviewed pack is on its way, a filed one is done. */
export const FILING_STATUS = {
  draft: { tone: 'warning', label: 'Draft, awaiting review' },
  reviewed: { tone: 'info', label: 'Reviewed, not filed' },
  filed: { tone: 'positive', label: 'Filed' },
};
