// Presentation of report values by column type. Pure functions over decimal strings; no floats for money.

import { Decimal } from '../../lib/money.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const NUMERIC_TYPES = ['money', 'quantity', 'price', 'percent', 'integer'];
export const isNumericType = (type) => NUMERIC_TYPES.includes(type);
export const isBlank = (v) => v === null || v === undefined || v === '';

function toDecimal(v) {
  if (isBlank(v)) return null;
  // Nothing a report prints has more digits than this. Longer text, or an exponent that would expand to
  // thousands of digits ("1e9000000"), is not a figure.
  if (typeof v === 'string' && v.length > 80) return null;
  if (typeof v !== 'string' && typeof v !== 'number' && !(v instanceof Decimal)) return null;
  try {
    const d = new Decimal(typeof v === 'string' ? v.trim() : v);
    return d.isFinite() && Math.abs(d.e) <= 60 ? d : null;
  } catch {
    return null;
  }
}

/** Indian digit grouping of a string of digits: 1234567 -> 12,34,567. */
export function groupIndian(digits) {
  if (digits.length <= 3) return digits;
  const head = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${head},${digits.slice(-3)}`;
}

/** Fixed-point text with Indian grouping. `minDp` to `maxDp` decimals; trailing zeros beyond minDp are trimmed. */
export function formatNumber(value, { minDp = 2, maxDp = minDp } = {}) {
  const d = toDecimal(value);
  if (d === null) return '';
  const rounded = d.toDecimalPlaces(maxDp);
  let [whole, frac = ''] = rounded.abs().toFixed(maxDp).split('.');
  while (frac.length > minDp && frac.endsWith('0')) frac = frac.slice(0, -1);
  const negative = rounded.isNegative() && !rounded.isZero();
  return `${negative ? '-' : ''}${groupIndian(whole)}${frac ? `.${frac}` : ''}`;
}

/** 1234567.5 -> 12,34,567.50 */
export const formatMoney = (v) => formatNumber(v, { minDp: 2, maxDp: 2 });
/** Up to 4 decimals, trailing zeros trimmed: 1500.250000 -> 1,500.25 */
export const formatQuantity = (v) => formatNumber(v, { minDp: 0, maxDp: 4 });
/** 2 to 4 decimals: 251.400000 -> 251.40, 10.123456 -> 10.1235 */
export const formatPrice = (v) => formatNumber(v, { minDp: 2, maxDp: 4 });
/** The value is already in percent: 12.5 -> 12.50% */
export const formatPercent = (v) => (toDecimal(v) === null ? '' : `${formatNumber(v, { minDp: 2, maxDp: 2 })}%`);
export const formatInteger = (v) => formatNumber(v, { minDp: 0, maxDp: 0 });

/** '2026-03-12' -> '12 Mar 2026'. Anything else is returned as text. */
export function formatDate(v) {
  if (isBlank(v)) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v instanceof Date ? v.toISOString() : String(v));
  if (!m || !MONTHS[Number(m[2]) - 1]) return String(v);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** Every bare ISO date inside a sentence -> '12 Mar 2026' ('2026-04-01 to 2026-06-30' -> '1 Apr 2026 to 30 Jun 2026'). */
export function formatDatesInText(v) {
  if (typeof v !== 'string') return v;
  return v.replace(/(?<![\w./-])\d{4}-\d{2}-\d{2}(?![\w/-]|\.\w)/g, (iso) => formatDate(iso));
}

/** Timestamp -> '12 Mar 2026, 14:05' (UTC). */
export function formatDateTime(v) {
  if (isBlank(v)) return '';
  const iso = v instanceof Date ? v.toISOString() : String(v);
  return `${formatDate(iso)}, ${iso.slice(11, 16)}`;
}

/** Text for one cell, by column type. */
export function formatCell(value, type = 'text') {
  if (isBlank(value)) return '';
  switch (type) {
    case 'money': return formatMoney(value);
    case 'quantity': return formatQuantity(value);
    case 'price': return formatPrice(value);
    case 'percent': return formatPercent(value);
    case 'integer': return formatInteger(value);
    case 'date': return formatDate(value);
    default: return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  }
}

/** Plain machine-readable text for CSV: fixed decimals without grouping, ISO dates. */
export function plainCell(value, type = 'text') {
  if (isBlank(value)) return '';
  const fixed = (dp, trim = false) => {
    const d = toDecimal(value);
    if (d === null) return String(value);
    const s = d.toDecimalPlaces(dp).toFixed(dp);
    return trim && s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  };
  switch (type) {
    case 'money': return fixed(2);
    case 'quantity': return fixed(4, true);
    case 'price': return fixed(4);
    case 'percent': return fixed(2);
    case 'integer': return fixed(0);
    case 'date': return String(value).slice(0, 10);
    default: return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  }
}

/** A name safe for a file: lower-case words joined by dashes. */
export const slug = (s) => String(s ?? '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').toLowerCase().slice(0, 60);

/**
 * The totals of a section ready to print: when no text column already carries a label (for example "Net profit"),
 * the first column is given the word "Total", provided it holds no figure itself.
 */
export function labelledTotals(section) {
  if (!section.totals) return null;
  const first = section.columns[0];
  const hasLabel = section.columns.some((c) => !isNumericType(c.type) && c.type !== 'date' && !isBlank(section.totals[c.key]));
  return !first || hasLabel || !isBlank(section.totals[first.key]) ? section.totals : { ...section.totals, [first.key]: 'Total' };
}
