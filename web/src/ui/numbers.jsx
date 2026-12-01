import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import { formatMoney, formatPct, formatQty, signClass, signOf } from '../lib/format.js';
import { cx } from './cx.js';
import './numbers.css';

function Arrow({ value }) {
  const s = signOf(value);
  if (!s) return null;
  const Icon = s > 0 ? ArrowUpRight : ArrowDownRight;
  return <Icon className="wc-num__arrow" size={14} strokeWidth={2} aria-hidden="true" />;
}

/**
 * <Money value={row.market_value} />                 12,34,567.50
 * <Money value={row.unrealized_gain} signed />       positive green, negative red
 * <Money value={row.gain} signed showPlus arrow />   ↗ +6,000.00
 * <Money value={total} currency="INR" />             ₹12,34,567.50 (headline figures only)
 */
export function Money({ value, signed = false, currency, decimals = 2, showPlus = false, arrow = false, className }) {
  const cls = cx('num', signed && signClass(value), arrow && 'wc-num--arrow', className);
  return (
    <span className={cls}>
      {arrow ? <Arrow value={value} /> : null}
      {formatMoney(value, { currency, decimals, sign: showPlus })}
    </span>
  );
}

/**
 * <Num value={row.quantity} />                        quantity (default)
 * <Num value={row.return_pct} format="pct" signed />  percentage with sign colouring
 * <Num value={row.return_pct} format="pct" signed showPlus arrow />
 * format: 'qty' | 'pct' | 'money', or a function (value, options) => string
 */
export function Num({ value, format = 'qty', signed = false, showPlus = false, arrow = false, className, ...options }) {
  const fn = typeof format === 'function' ? format : format === 'pct' ? formatPct : format === 'money' ? formatMoney : formatQty;
  const opts = showPlus && format !== 'qty' ? { ...options, sign: true } : options;
  const cls = cx('num', signed && signClass(value), arrow && 'wc-num--arrow', className);
  return (
    <span className={cls}>
      {arrow ? <Arrow value={value} /> : null}
      {fn(value, opts)}
    </span>
  );
}

/**
 * A small coloured chip for a change: an arrow and a figure.
 * <Delta value="2.39" />                      ↗ 2.39%    (format defaults to 'pct')
 * <Delta value="-48000" format="money" />     ↘ 48,000.00
 * <Delta value="1.2" label="vs last month" />
 * The sign of `value` picks the tone and the arrow; the figure is shown without its sign.
 * `invert` is for measures where down is good (costs, breaks). `tone` overrides
 * ('positive' | 'negative' | 'neutral'). `plain` drops the tinted background.
 * `children` replaces the formatted figure.
 */
export function Delta({ value, format = 'pct', tone, invert = false, plain = false, label, className, children }) {
  const s = signOf(value);
  const resolved = tone || (s === 0 ? 'neutral' : (s > 0) !== invert ? 'positive' : 'negative');
  const Icon = s > 0 ? ArrowUpRight : s < 0 ? ArrowDownRight : Minus;
  const fn = typeof format === 'function' ? format : format === 'money' ? formatMoney : format === 'qty' ? formatQty : formatPct;
  const magnitude = value === null || value === undefined ? value : String(value).replace(/^[-+]/, '');
  const direction = s > 0 ? 'Up ' : s < 0 ? 'Down ' : '';
  return (
    <span className={cx('wc-delta', `wc-delta--${resolved}`, plain && 'wc-delta--plain', className)}>
      <Icon size={12} strokeWidth={2.25} aria-hidden="true" />
      <span className="visually-hidden">{direction}</span>
      {children ?? fn(magnitude)}
      {label ? <span className="wc-delta__label">{label}</span> : null}
    </span>
  );
}
