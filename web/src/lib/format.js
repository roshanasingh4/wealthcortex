// Formatting for everything numeric or dated. The server sends decimals as strings
// and dates as 'YYYY-MM-DD'; these helpers never pass money through a JS float.

export const EMPTY = '—';

const CURRENCY_SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const grouper = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

function isBlank(value) {
  return value === null || value === undefined || value === '';
}

/**
 * Parses a decimal (string or number) into sign, integer digits and fraction digits.
 * Returns null for anything that is not a finite number.
 */
function parseDecimal(value) {
  if (isBlank(value)) return null;
  let text = typeof value === 'string' ? value.trim().replace(/,/g, '') : String(value);
  if (/e/i.test(text)) {
    const n = Number(text);
    if (!Number.isFinite(n)) return null;
    text = n.toFixed(12);
  }
  const match = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (!match[2] && !match[3])) return null;
  return { negative: match[1] === '-', int: match[2] || '0', frac: match[3] || '' };
}

/** Rounds half away from zero to `decimals` places, on digit strings. */
function roundParts(parts, decimals) {
  const kept = parts.frac.slice(0, decimals).padEnd(decimals, '0');
  let scaled = BigInt(parts.int + kept);
  if (parts.frac.length > decimals && parts.frac.charCodeAt(decimals) >= 53) scaled += 1n;
  const digits = scaled.toString().padStart(decimals + 1, '0');
  const int = decimals ? digits.slice(0, -decimals) : digits;
  const frac = decimals ? digits.slice(-decimals) : '';
  return { negative: parts.negative && scaled !== 0n, int, frac };
}

function render(parts, { sign = false } = {}) {
  const body = grouper.format(BigInt(parts.int)) + (parts.frac ? `.${parts.frac}` : '');
  if (parts.negative) return `-${body}`;
  return sign && /[1-9]/.test(body) ? `+${body}` : body;
}

/**
 * Money with Indian digit grouping: formatMoney('1234567.5') → '12,34,567.50'.
 * Options: `decimals` (default 2), `currency` ('INR' prefixes ₹), `sign` (show + on gains).
 */
export function formatMoney(value, { decimals = 2, currency, sign = false } = {}) {
  const parts = parseDecimal(value);
  if (!parts) return EMPTY;
  const text = render(roundParts(parts, decimals), { sign });
  if (!currency) return text;
  const symbol = CURRENCY_SYMBOLS[currency] || `${currency} `;
  return /^[+-]/.test(text) ? `${text[0]}${symbol}${text.slice(1)}` : `${symbol}${text}`;
}

/**
 * Quantities: grouped, up to `maxDecimals` (default 4) places, trailing zeros dropped.
 * formatQty('1500.2500') → '1,500.25'
 */
export function formatQty(value, { maxDecimals = 4, minDecimals = 0 } = {}) {
  const parts = parseDecimal(value);
  if (!parts) return EMPTY;
  const rounded = roundParts(parts, maxDecimals);
  let frac = rounded.frac.replace(/0+$/, '');
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, '0');
  return render({ ...rounded, frac });
}

/**
 * Percentages. The value is already in percent units: formatPct('12.5') → '12.50%'.
 * Pass `{ fraction: true }` when the value is a ratio (0.125). `sign` shows + on gains.
 */
export function formatPct(value, { decimals = 2, sign = false, fraction = false } = {}) {
  let parts = parseDecimal(value);
  if (!parts) return EMPTY;
  if (fraction) {
    const frac = parts.frac.padEnd(2, '0');
    parts = { negative: parts.negative, int: (parts.int + frac.slice(0, 2)).replace(/^0+(?=\d)/, ''), frac: frac.slice(2) };
  }
  return `${render(roundParts(parts, decimals), { sign })}%`;
}

/** 'YYYY-MM-DD' (or an ISO timestamp) → '12 Mar 2026'. No timezone arithmetic. */
export function formatDate(value) {
  if (isBlank(value)) return EMPTY;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return EMPTY;
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return EMPTY;
  return `${Number(match[3])} ${month} ${match[1]}`;
}

/** ISO timestamp → '12 Mar 2026, 14:05' in the user's local time. */
export function formatDateTime(value) {
  if (isBlank(value)) return EMPTY;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return EMPTY;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Today's local date as 'YYYY-MM-DD'. */
export function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** -1, 0 or 1 for a decimal string; 0 for blanks and non-numbers. */
export function signOf(value) {
  const parts = parseDecimal(value);
  if (!parts || !/[1-9]/.test(parts.int + parts.frac)) return 0;
  return parts.negative ? -1 : 1;
}

/** CSS class that colours a figure: 'num-pos', 'num-neg' or '' for zero and blanks. */
export function signClass(value) {
  const s = signOf(value);
  if (s > 0) return 'num-pos';
  if (s < 0) return 'num-neg';
  return '';
}

/** 'awaiting_approval' → 'Awaiting approval'. */
export function humanize(value) {
  if (isBlank(value)) return '';
  const text = String(value).replace(/[_-]+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}
