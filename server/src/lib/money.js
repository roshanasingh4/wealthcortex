import Decimal from 'decimal.js';

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

/** Decimal from a string/number/null (null and '' become 0). */
// A Decimal is immutable, so one that is already a Decimal is returned as it is rather than copied.
export const D = (v) => (v instanceof Decimal ? v : new Decimal(v === null || v === undefined || v === '' ? 0 : v));

export const ZERO = new Decimal(0);

/** Round to money precision (4 dp in storage). */
export const money = (v) => D(v).toDecimalPlaces(4).toFixed(4);
/** Round to 2 dp for presentation-level amounts. */
export const money2 = (v) => D(v).toDecimalPlaces(2).toFixed(2);
export const qty = (v) => D(v).toDecimalPlaces(6).toFixed(6);
export const price = (v) => D(v).toDecimalPlaces(6).toFixed(6);
export const rate = (v) => D(v).toDecimalPlaces(6).toFixed(6);

export const sum = (values) => values.reduce((acc, v) => acc.plus(D(v)), ZERO);
export const isZero = (v) => D(v).isZero();

/**
 * Money for a message a person reads: Indian digit grouping and 2 decimals, e.g. '12,34,567.50' or '-1,500.00'.
 * Use it wherever an error or summary text interpolates an amount; values in JSON stay plain decimal strings.
 */
export function formatInr(v) {
  const d = D(v).toDecimalPlaces(2);
  const [whole, frac] = d.abs().toFixed(2).split('.');
  const head = whole.length > 3 ? `${whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${whole.slice(-3)}` : whole;
  return `${d.isNegative() && !d.isZero() ? '-' : ''}${head}.${frac}`;
}
