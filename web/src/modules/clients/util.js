import { useEffect, useState } from 'react';
import { humanize } from '../../lib/format.js';

/** The value, once it has stopped changing for `delay` ms. For search-as-you-type. */
export function useDebounced(value, delay = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

const SCALE = 8;

function toScaled(value) {
  const text = String(value ?? '').trim();
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (!match[2] && !match[3])) return 0n;
  const scaled = BigInt((match[2] || '0') + (match[3] || '').padEnd(SCALE, '0').slice(0, SCALE));
  return match[1] ? -scaled : scaled;
}

function fromScaled(scaled) {
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(SCALE + 1, '0');
  const frac = digits.slice(-SCALE).replace(/0+$/, '');
  return `${negative ? '-' : ''}${digits.slice(0, -SCALE)}${frac ? `.${frac}` : ''}`;
}

/** Adds decimal strings exactly (no floats): sumDecimals(['33.33', '66.67']) → '100'. */
export function sumDecimals(values) {
  return fromScaled(values.reduce((total, value) => total + toScaled(value), 0n));
}

/** a - b on decimal strings, exactly. */
export function subtractDecimals(a, b) {
  return fromScaled(toScaled(a) - toScaled(b));
}

/** -1, 0 or 1 comparing two decimal strings. */
export function compareDecimals(a, b) {
  const x = toScaled(a);
  const y = toScaled(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The label a resource definition gives a select value, or a readable fallback. */
export function optionLabel(resource, fieldName, value) {
  if (value === null || value === undefined || value === '') return null;
  const field = resource?.fields?.find((f) => f.name === fieldName);
  const hit = field?.options?.find((option) => String(option.value) === String(value));
  return hit ? hit.label : humanize(value);
}

export const WRITE_ROLES = ['admin', 'operations'];
