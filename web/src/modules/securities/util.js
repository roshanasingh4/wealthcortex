import { useEffect, useState } from 'react';

/** The value, once it has stopped changing for `delay` ms. For search-as-you-type. */
export function useDebounced(value, delay = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** '105.5000' and '105.5' are the same price. Compares decimal strings without floats. */
export function sameDecimal(a, b) {
  const norm = (v) => {
    const text = String(v ?? '').trim();
    if (!/^\d*\.?\d*$/.test(text) || text === '' || text === '.') return null;
    const [int, frac = ''] = text.split('.');
    return `${int.replace(/^0+(?=\d)/, '') || '0'}.${frac.replace(/0+$/, '')}`;
  };
  const x = norm(a);
  return x !== null && x === norm(b);
}

export const WRITE_ROLES = ['admin', 'operations'];
