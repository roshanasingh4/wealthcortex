// Exact decimal arithmetic on the strings the server sends, for the few sums the
// screens work out themselves (gross = quantity x price, a share of a total).
// Values are BigInt-scaled; nothing passes through a float.

const SHAPE = /^([+-])?(\d*)(?:\.(\d*))?$/;

/** '12.50' -> { n: 1250n, s: 2 }; null for blanks and non-numbers. */
function parse(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim().replace(/,/g, '');
  const m = SHAPE.exec(text);
  if (!m || (!m[2] && !m[3])) return null;
  const frac = m[3] || '';
  const n = BigInt((m[2] || '0') + frac);
  return { n: m[1] === '-' ? -n : n, s: frac.length };
}

function text({ n, s }) {
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(s + 1, '0');
  const out = s ? `${digits.slice(0, -s)}.${digits.slice(-s)}` : digits;
  return neg ? `-${out}` : out;
}

function align(a, b) {
  const s = Math.max(a.s, b.s);
  return [a.n * 10n ** BigInt(s - a.s), b.n * 10n ** BigInt(s - b.s), s];
}

/** True when the value parses as a decimal. */
export const isNumber = (v) => parse(v) !== null;

/** a + b. Blanks count as zero. */
export function add(a, b) {
  const [x, y, s] = align(parse(a) || { n: 0n, s: 0 }, parse(b) || { n: 0n, s: 0 });
  return text({ n: x + y, s });
}

/** a - b. Blanks count as zero. */
export function sub(a, b) {
  const [x, y, s] = align(parse(a) || { n: 0n, s: 0 }, parse(b) || { n: 0n, s: 0 });
  return text({ n: x - y, s });
}

/** Sum of a list of decimals (or of `key` on a list of rows). */
export function sum(list, key) {
  return (list || []).reduce((total, item) => add(total, key ? item[key] : item), '0');
}

/** Round half away from zero to `places` decimals. */
export function round(value, places = 2) {
  const p = parse(value);
  if (!p) return '';
  if (p.s <= places) return text({ n: p.n * 10n ** BigInt(places - p.s), s: places });
  const unit = 10n ** BigInt(p.s - places);
  const neg = p.n < 0n;
  const abs = neg ? -p.n : p.n;
  const q = (abs + unit / 2n) / unit;
  return text({ n: neg ? -q : q, s: places });
}

/** a x b, exact; '' if either is blank. Pass `places` to round the product. */
export function mul(a, b, places) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return '';
  const out = text({ n: x.n * y.n, s: x.s + y.s });
  return places === undefined ? out : round(out, places);
}

/** a / b to `places` decimals; null when b is zero or either is blank. */
export function div(a, b, places = 4) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y || y.n === 0n) return null;
  // (x.n / 10^x.s) / (y.n / 10^y.s), carried two places past the answer and then rounded.
  const extra = places + 2;
  const num = x.n * 10n ** BigInt(y.s + extra);
  const den = y.n * 10n ** BigInt(x.s);
  return round(text({ n: num / den, s: extra }), places);
}

/** part as a percentage of whole, e.g. pct('25', '200') -> '12.5000'; null when whole is zero. */
export function pct(part, whole, places = 4) {
  const ratio = div(mul(part, '100'), whole, places);
  return ratio;
}

/** -1, 0 or 1 comparing a with b. Blanks count as zero. */
export function cmp(a, b) {
  const [x, y] = align(parse(a) || { n: 0n, s: 0 }, parse(b) || { n: 0n, s: 0 });
  return x < y ? -1 : x > y ? 1 : 0;
}

export const isZero = (v) => cmp(v, '0') === 0;

/** The value with its sign flipped. */
export const neg = (v) => sub('0', v);

/** The value without its sign. */
export const abs = (v) => (cmp(v, '0') < 0 ? neg(v) : add(v, '0'));
