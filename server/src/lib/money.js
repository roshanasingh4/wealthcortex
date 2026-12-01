import Decimal from 'decimal.js';

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

/** Decimal from a string/number/null (null and '' become 0). */
export const D = (v) => new Decimal(v === null || v === undefined || v === '' ? 0 : v);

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
