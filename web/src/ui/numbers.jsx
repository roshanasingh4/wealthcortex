import { formatMoney, formatPct, formatQty, signClass } from '../lib/format.js';

/**
 * <Money value={row.market_value} />            12,34,567.50
 * <Money value={row.unrealized_gain} signed />  green when positive, brick when negative
 * <Money value={total} currency="INR" />        ₹12,34,567.50
 */
export function Money({ value, signed = false, currency, decimals = 2, showPlus = false, className }) {
  const cls = ['num', signed && signClass(value), className].filter(Boolean).join(' ');
  return <span className={cls}>{formatMoney(value, { currency, decimals, sign: showPlus })}</span>;
}

/**
 * <Num value={row.quantity} />                        quantity (default)
 * <Num value={row.return_pct} format="pct" signed />  percentage with sign colouring
 * format: 'qty' | 'pct' | 'money', or a function (value) => string
 */
export function Num({ value, format = 'qty', signed = false, className, ...options }) {
  const fn = typeof format === 'function' ? format : format === 'pct' ? formatPct : format === 'money' ? formatMoney : formatQty;
  const cls = ['num', signed && signClass(value), className].filter(Boolean).join(' ');
  return <span className={cls}>{fn(value, options)}</span>;
}
