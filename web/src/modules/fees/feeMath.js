// The management-fee rules of the server (server/src/modules/fees/calc.js), mirrored for the
// live worked example in the template editor. Decimal strings in, decimal strings out; the
// arithmetic is on scaled integers so nothing passes through a float.

const SCALE = 10n ** 10n;

/** '1250.75' -> scaled integer, or null when the text is not a non-negative number. */
export function parse(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().replace(/,/g, '');
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (!m[1] && !m[2])) return null;
  return BigInt(m[1] || '0') * SCALE + BigInt((m[2] || '').slice(0, 10).padEnd(10, '0'));
}

const divRound = (num, den) => (2n * num + den) / (2n * den);
const cents = (scaled) => divRound(scaled * 100n, SCALE);
const centsText = (c) => `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;

/** Slabs with their numbers parsed, lowest first; rows that are not complete are left out. */
function usable(slabs) {
  return slabs
    .map((s) => ({ from: parse(s.from_value === '' || s.from_value === undefined ? '0' : s.from_value), to: s.to_value === '' || s.to_value === null || s.to_value === undefined ? null : parse(s.to_value), rate: parse(s.rate_pct) }))
    .filter((s) => s.from !== null && s.rate !== null)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

/**
 * Fee for a year on a value, as a scaled integer.
 * stepped: each tranche at the rate of its slab. flat: the whole value at the rate of the slab
 * it falls in (from included, to excluded).
 */
export function annualFee(basis, slabs, mode) {
  const value = parse(basis);
  if (value === null || value <= 0n) return 0n;
  const list = usable(slabs);
  if (mode === 'flat') {
    const slab = list.find((s) => value >= s.from && (s.to === null || value < s.to));
    return slab ? (value * slab.rate) / (100n * SCALE) : 0n;
  }
  let total = 0n;
  for (const s of list) {
    const top = s.to === null || value < s.to ? value : s.to;
    if (top > s.from) total += ((top - s.from) * s.rate) / (100n * SCALE);
  }
  return total;
}

/**
 * What a template charges on a level value for a number of days (of a 365-day year):
 * slab fee, top-up to the pro-rated minimum, reduction to the pro-rated maximum, pro-rated fixed charge, GST on top.
 * Every amount is rounded half up to 2 decimals, as on the server.
 * @returns { fee, top_up, reduction, fixed, subtotal, tax, total } as '0.00' strings, or null when basis or days are not usable
 */
export function workedExample({ basis, days, slabs = [], slab_mode = 'stepped', min_annual, max_annual, fixed_annual, tax_rate_pct }) {
  const n = Number(days);
  if (parse(basis) === null || !Number.isInteger(n) || n < 1 || n > 365) return null;
  const prorate = (annualScaled) => divRound(annualScaled * BigInt(n) * 100n, 365n * SCALE);
  const fee = prorate(annualFee(basis, slabs.filter((s) => !s.asset_class_id), slab_mode));
  const minimum = prorate(parse(min_annual) ?? 0n);
  const topUp = minimum > fee ? minimum - fee : 0n;
  // The maximum, like the minimum, is pro-rated and compared with the slab fee only; empty or zero means none.
  const maximum = prorate(parse(max_annual) ?? 0n);
  const reduction = maximum > 0n && fee > maximum ? fee - maximum : 0n;
  const fixed = prorate(parse(fixed_annual) ?? 0n);
  const subtotal = fee + topUp - reduction + fixed;
  const tax = divRound(subtotal * (parse(tax_rate_pct) ?? 0n), 100n * SCALE);
  return { fee: centsText(fee), top_up: centsText(topUp), reduction: centsText(reduction), fixed: centsText(fixed), subtotal: centsText(subtotal), tax: centsText(tax), total: centsText(subtotal + tax) };
}

/** Problems with a set of slab rows that the server would also reject: [{ index, field, message }]. */
export function slabProblems(slabs) {
  const problems = [];
  const groups = new Map();
  slabs.forEach((s, index) => {
    const key = `${s.component}|${s.asset_class_id ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ index, from: parse(s.from_value === '' ? '0' : s.from_value), to: s.to_value === '' || s.to_value === null || s.to_value === undefined ? null : parse(s.to_value), rate: parse(s.rate_pct), raw: s });
  });
  for (const group of groups.values()) {
    for (const s of group) {
      if (s.from === null) problems.push({ index: s.index, field: 'from_value', message: 'Enter a number' });
      if (s.rate === null) problems.push({ index: s.index, field: 'rate_pct', message: 'Enter a rate' });
      if (s.raw.to_value !== '' && s.raw.to_value !== null && s.raw.to_value !== undefined && s.to === null) problems.push({ index: s.index, field: 'to_value', message: 'Enter a number or leave empty' });
      if (s.from !== null && s.to !== null && s.to <= s.from) problems.push({ index: s.index, field: 'to_value', message: 'Must be more than from' });
    }
    const sorted = group.filter((s) => s.from !== null).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    sorted.forEach((s, i) => {
      const prev = sorted[i - 1];
      if (!prev) return;
      if (prev.to === null) problems.push({ index: prev.index, field: 'to_value', message: 'Only the last slab can be open ended' });
      else if (s.from < prev.to) problems.push({ index: s.index, field: 'from_value', message: 'Overlaps the slab before it' });
    });
  }
  return problems;
}
