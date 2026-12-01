// Pure value parsing for imported files. No database access here.
//
// Every parser returns the cleaned value, `null` for a blank cell, or throws a
// ParseError whose message is fit to show against the cell.
import { Decimal } from '../../lib/money.js';

export class ParseError extends Error {}

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

// Cells come from uploaded files. Nothing longer than this can be a date or a number, so such a cell is refused
// before any pattern is run over it, and only the start of a bad value is repeated in an error message.
export const MAX_DATE_LENGTH = 40;
export const MAX_NUMBER_LENGTH = 60;
const shown = (v) => { const s = String(v); return s.length > 60 ? `${s.slice(0, 60)}...` : s; };
const pad = (n, len = 2) => String(n).padStart(len, '0');

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function ymd(y, m, d, original) {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1900 || y > 2200 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new ParseError(`"${original}" is not a real date`);
  }
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

/** Excel day serial (1900 date system) to 'YYYY-MM-DD'. Serial 1 is 1 January 1900. */
export function excelSerialToDate(serial) {
  const n = Math.floor(Number(serial));
  // 25569 is 1 January 1970. The offset already allows for Excel's phantom 29 February 1900.
  const date = new Date(Math.round((n - 25569) * 86400000));
  return date.toISOString().slice(0, 10);
}

/**
 * A date in any of: YYYY-MM-DD, YYYY/MM/DD, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD-Mon-YYYY
 * (also "DD Mon YYYY" and full month names), a JS Date, or an Excel serial number.
 * Day always comes before month in the numeric forms. Returns 'YYYY-MM-DD'.
 */
export function parseDate(value) {
  if (blank(value)) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new ParseError('Not a date');
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'number') {
    if (value >= 1 && value < 120000) return excelSerialToDate(value);
    throw new ParseError(`"${value}" is not a date`);
  }
  const s = String(value).trim();
  if (s.length > MAX_DATE_LENGTH) throw new ParseError(`"${shown(s)}" is not a date. Use YYYY-MM-DD or DD/MM/YYYY`);
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?$/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]), s);
  m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/.exec(s);
  if (m) return ymd(Number(m[4]), Number(m[3]), Number(m[1]), s);
  m = /^(\d{1,2})[-/ .]([A-Za-z]{3,9})[-/ .,]+(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS[m[2].toLowerCase()];
    if (!month) throw new ParseError(`"${s}" has an unknown month`);
    return ymd(Number(m[3]), month, Number(m[1]), s);
  }
  // A bare number in a date column is an Excel serial (the cell lost its date format).
  if (/^\d{4,6}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n >= 10000 && n < 120000) return excelSerialToDate(n);
  }
  throw new ParseError(`"${s}" is not a date. Use YYYY-MM-DD or DD/MM/YYYY`);
}

const WESTERN = /^\d{1,3}(,\d{3})+$/;
const INDIAN = /^\d{1,2}(,\d{2})*,\d{3}$/;

/**
 * A number as a plain decimal string. Accepts Indian (12,34,567.50) and Western (1,234,567.50)
 * thousands separators, (1,500.00) and a trailing minus for negatives, a trailing Dr (negative)
 * or Cr (positive), a percent sign (the figure is kept as written: "12.5%" is "12.5"), a leading
 * currency mark and exponent notation.
 */
export function parseNumber(value) {
  if (blank(value)) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ParseError('Not a number');
    return new Decimal(value).toDecimalPlaces(10).toFixed();
  }
  const original = String(value).trim();
  if (original.length > MAX_NUMBER_LENGTH) throw new ParseError(`"${shown(original)}" is not a number`);
  let s = original.replace(/[\s ]/g, '');
  let negative = false;
  const drcr = /(dr|cr)\.?$/i.exec(s);
  if (drcr) {
    if (drcr[1].toLowerCase() === 'dr') negative = !negative;
    s = s.slice(0, drcr.index);
  }
  if (/^\(.*\)$/.test(s)) {
    negative = !negative;
    s = s.slice(1, -1);
  }
  s = s.replace(/^(₹|rs\.?|inr|\$|usd|€|£)/i, '').replace(/%$/, '');
  if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) s = s.slice(1);

  const bad = () => new ParseError(`"${original}" is not a number`);
  const exp = /^(?:\d+(?:\.\d+)?|\.\d+)e([+-]?\d+)$/i.exec(s);
  if (exp) {
    // "1e999999999" is a short string that would expand to gigabytes of digits.
    if (Math.abs(Number(exp[1])) > 30) throw bad();
    const d = new Decimal(s);
    return (negative ? d.neg() : d).toFixed();
  }
  const [whole, fraction, ...rest] = s.split('.');
  if (rest.length) throw bad();
  if (fraction !== undefined && !/^\d*$/.test(fraction)) throw bad();
  let digits = whole;
  if (whole.includes(',')) {
    if (!WESTERN.test(whole) && !INDIAN.test(whole)) throw bad();
    digits = whole.replaceAll(',', '');
  }
  if (digits === '' && fraction) digits = '0';
  if (!/^\d+$/.test(digits)) throw bad();
  const d = new Decimal(fraction ? `${digits}.${fraction}` : digits);
  return (negative && !d.isZero() ? d.neg() : d).toFixed();
}

/** A whole number as a JS number. */
export function parseInteger(value) {
  const s = parseNumber(value);
  if (s === null) return null;
  const d = new Decimal(s);
  if (!d.isInteger()) throw new ParseError(`"${String(value).trim()}" is not a whole number`);
  return d.toNumber();
}

const TRUE = new Set(['y', 'yes', 'true', '1', 't']);
const FALSE = new Set(['n', 'no', 'false', '0', 'f']);

/** y / n / yes / no / true / false / 1 / 0 in any case. */
export function parseBoolean(value) {
  if (blank(value)) return null;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (TRUE.has(s)) return true;
  if (FALSE.has(s)) return false;
  throw new ParseError(`"${shown(String(value).trim())}" is not yes or no`);
}

/** One of the allowed option values, matched without regard to case, spaces or punctuation. */
export function parseChoice(value, options) {
  if (blank(value)) return null;
  if (String(value).length > 200) throw new ParseError(`"${shown(String(value).trim())}" is not one of: ${options.map((o) => (typeof o === 'object' ? o.value : o)).join(', ')}`);
  const wanted = normalizeHeader(value);
  for (const option of options) {
    const o = typeof option === 'object' ? option : { value: option, label: String(option) };
    if (normalizeHeader(o.value) === wanted || normalizeHeader(o.label ?? '') === wanted) return o.value;
  }
  throw new ParseError(`"${shown(String(value).trim())}" is not one of: ${options.map((o) => (typeof o === 'object' ? o.value : o)).join(', ')}`);
}

/** Lower-case letters and digits only: "Trade Date", "trade_date" and "TRADE-DATE" are the same heading. */
export function normalizeHeader(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Parse one cell by column type. Code columns are returned trimmed; they are resolved separately. */
export function parseValue(column, value) {
  switch (column.type) {
    case 'date': return parseDate(value);
    case 'number': return parseNumber(value);
    case 'integer': return parseInteger(value);
    case 'boolean': return parseBoolean(value);
    case 'select': return parseChoice(value, column.options || []);
    default: {
      if (blank(value)) return null;
      const s = String(value).trim();
      return column.upper ? s.toUpperCase() : s;
    }
  }
}

/**
 * Work out which heading of the file feeds which template column.
 *
 * `explicit` is a saved or user-supplied { heading: key } map; it wins over automatic matching,
 * and a heading mapped to '' or null is left out on purpose. Other headings are matched to a
 * column by key, label or alias, ignoring case, spaces and punctuation. A column takes the first
 * heading that matches it.
 *
 * Returns { mapping: { heading: key }, missing_required: [column], unmapped_headers: [heading] }.
 */
export function matchHeaders(headers, columns, explicit = null) {
  const mapping = {};
  const taken = new Set();
  const decided = new Set();
  const byKey = new Map(columns.map((c) => [c.key, c]));

  if (explicit && typeof explicit === 'object') {
    const wanted = new Map(Object.entries(explicit).filter(([, key]) => key === null || typeof key === 'string').map(([heading, key]) => [normalizeHeader(heading), key]));
    for (const heading of headers) {
      const norm = normalizeHeader(heading);
      if (!wanted.has(norm)) continue;
      const key = wanted.get(norm);
      decided.add(heading);
      if (key && byKey.has(key) && !taken.has(key)) {
        mapping[heading] = key;
        taken.add(key);
      }
    }
  }

  const names = new Map();
  for (const c of columns) {
    for (const name of [c.key, c.label, ...(c.aliases || [])]) {
      const norm = normalizeHeader(name);
      if (norm && !names.has(norm)) names.set(norm, c.key);
    }
  }
  for (const heading of headers) {
    if (decided.has(heading)) continue;
    const key = names.get(normalizeHeader(heading));
    if (key && !taken.has(key)) {
      mapping[heading] = key;
      taken.add(key);
    }
  }

  return {
    mapping,
    missing_required: columns.filter((c) => c.required && !taken.has(c.key)),
    unmapped_headers: headers.filter((h) => !Object.prototype.hasOwnProperty.call(mapping, h)),
  };
}
