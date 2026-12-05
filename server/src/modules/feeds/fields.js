// Strict readers for single cells. Each returns the cleaned value, null for an empty cell where that is
// allowed, or throws a FieldError that says what was expected. Pure.
import { Decimal } from '../../lib/money.js';

export class FieldError extends Error {}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n, len = 2) => String(n).padStart(len, '0');
const shown = (v) => (String(v).length > 40 ? `${String(v).slice(0, 40)}...` : String(v));

function ymd(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1950 || y > 2150 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

// Each format: a pattern and how its groups make a date. Two-digit years are read as 20YY: the layouts that
// use them (the old BSE bhavcopy) did not exist before 2000.
const DATE_FORMATS = {
  'YYYY-MM-DD': { example: '2026-12-04', re: /^(\d{4})-(\d{2})-(\d{2})$/, make: (m) => ymd(+m[1], +m[2], +m[3]) },
  YYYYMMDD: { example: '20261204', re: /^(\d{4})(\d{2})(\d{2})$/, make: (m) => ymd(+m[1], +m[2], +m[3]) },
  'DD-MMM-YYYY': { example: '04-Dec-2026', re: /^(\d{1,2})[- ]([A-Za-z]{3})[- ](\d{4})$/, make: (m) => (MONTHS[m[2].toLowerCase()] ? ymd(+m[3], MONTHS[m[2].toLowerCase()], +m[1]) : null) },
  'DD-MMM-YY': { example: '04-Dec-26', re: /^(\d{1,2})[- ]([A-Za-z]{3})[- ](\d{2})$/, make: (m) => (MONTHS[m[2].toLowerCase()] ? ymd(2000 + +m[3], MONTHS[m[2].toLowerCase()], +m[1]) : null) },
  'DD/MM/YYYY': { example: '04/12/2026', re: /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/, make: (m) => ymd(+m[3], +m[2], +m[1]) },
  'MM/DD/YYYY': { example: '12/04/2026', re: /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/, make: (m) => ymd(+m[3], +m[1], +m[2]) },
  'YYYY/MM/DD': { example: '2026/12/04', re: /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/, make: (m) => ymd(+m[1], +m[2], +m[3]) },
};

/** A date in one of the named formats (tried in order), as 'YYYY-MM-DD'. A time of day after the date is dropped. */
export function date(value, formats, { blank = false } = {}) {
  const raw = String(value ?? '').trim();
  if (raw === '' || raw === '-') {
    if (blank) return null;
    throw new FieldError(`expected a date like ${DATE_FORMATS[formats[0]].example}, found nothing`);
  }
  if (raw.length <= 40) {
    const s = raw.replace(/[T ]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?( ?[AP]M)?$/i, '');
    for (const name of formats) {
      const f = DATE_FORMATS[name];
      const m = f.re.exec(s);
      const out = m && f.make(m);
      if (out) return out;
    }
  }
  throw new FieldError(`expected a date like ${formats.map((f) => DATE_FORMATS[f].example).join(' or ')}, found "${shown(raw)}"`);
}

/**
 * A number as a plain decimal string. Digits and one decimal point only, unless `commas` allows thousands
 * separators (registrar reports). No exponent, no currency mark.
 */
export function decimal(value, { blank = false, commas = false, min = null, positive = false, what = 'a number' } = {}) {
  let s = String(value ?? '').trim();
  if (s === '') {
    if (blank) return null;
    throw new FieldError(`expected ${what}, found nothing`);
  }
  if (commas) s = s.replace(/,/g, '');
  if (s.length > 30 || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) throw new FieldError(`expected ${what}, found "${shown(value)}"`);
  const d = new Decimal(s);
  if (positive && !d.gt(0)) throw new FieldError(`expected ${what} above zero, found "${shown(value)}"`);
  if (min !== null && d.lt(min)) throw new FieldError(`expected ${what} of ${min} or more, found "${shown(value)}"`);
  return d.toFixed();
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
export const isIsin = (value) => ISIN.test(String(value ?? '').trim().toUpperCase());

/** An ISIN, upper case. */
export function isin(value, { blank = false } = {}) {
  const s = String(value ?? '').trim().toUpperCase();
  if (s === '' || s === '-') {
    if (blank) return null;
    throw new FieldError('expected an ISIN (12 characters), found nothing');
  }
  if (!ISIN.test(s)) throw new FieldError(`expected an ISIN (12 characters, such as INE000A01010), found "${shown(value)}"`);
  return s;
}

/** Text that must be present, at most `max` characters. */
export function text(value, { blank = false, max = 200, what = 'a value' } = {}) {
  const s = String(value ?? '').trim();
  if (s === '') {
    if (blank) return null;
    throw new FieldError(`expected ${what}, found nothing`);
  }
  if (s.length > max) throw new FieldError(`expected ${what} of at most ${max} characters`);
  return s;
}

/**
 * Collects the problems of one row. `read(field, fn)` runs a reader and records its FieldError against the
 * field (returning undefined), so one pass reports every bad cell of the row.
 */
export function rowReader(line, errors) {
  let bad = false;
  return {
    read(field, fn) {
      try {
        return fn();
      } catch (err) {
        if (!(err instanceof FieldError)) throw err;
        bad = true;
        errors.push({ line, field, message: err.message });
        return undefined;
      }
    },
    fail(field, message) {
      bad = true;
      errors.push({ line, field, message });
    },
    get ok() {
      return !bad;
    },
  };
}

/** Smallest whole-number ratio of two positive decimals: ('10', '2') -> ['5', '1']; ('10', '4') -> ['5', '2']. */
export function ratio(a, b) {
  let x = new Decimal(a);
  let y = new Decimal(b);
  const scale = Decimal.pow(10, Math.max(x.decimalPlaces(), y.decimalPlaces()));
  x = x.times(scale);
  y = y.times(scale);
  const gcd = (p, q) => (q.isZero() ? p : gcd(q, p.mod(q)));
  const g = gcd(x, y);
  return [x.div(g).toFixed(), y.div(g).toFixed()];
}
