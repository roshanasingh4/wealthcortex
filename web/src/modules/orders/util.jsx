import { useEffect, useState } from 'react';
import { formatMoney, formatQty } from '../../lib/format.js';
import { StatusBadge } from '../../ui';

export const ORDER_ROLES = ['admin', 'fund_manager', 'dealer', 'operations', 'relationship_manager'];
export const VERIFY_ROLES = ['admin', 'fund_manager', 'operations', 'checker'];
export const DEAL_ROLES = ['admin', 'dealer', 'operations'];

// Ochre is reserved for "waiting for approval", so no order or deal status uses the pending tone.
const STATUS = {
  draft: ['Draft', 'neutral'], verified: ['Verified', 'good'], blocked: ['In a block', 'neutral'], sent: ['Sent to broker', 'neutral'], part_filled: ['Part filled', 'neutral'],
  filled: ['Filled', 'good'], cancelled: ['Cancelled', 'neutral'], rejected: ['Rejected', 'bad'], open: ['Open', 'neutral'],
  entered: ['Entered', 'neutral'], allocated: ['Allocated', 'neutral'], posted: ['Posted', 'good'],
  active: ['Active', 'good'], paused: ['Paused', 'neutral'], completed: ['Completed', 'neutral'],
};

export function TradeStatus({ status }) {
  const [label, tone] = STATUS[status] || [undefined, 'neutral'];
  return <StatusBadge status={status} label={label} tone={tone} />;
}

export const sideLabel = (side) => (side === 'buy' ? 'Buy' : side === 'sell' ? 'Sell' : '–');

/** "100" for a quantity order, "5,000.00 (amount)" for an amount order. */
export function orderSize(order) {
  if (order.quantity !== null && order.quantity !== undefined) return formatQty(order.quantity);
  return `${formatMoney(order.amount)} (amount)`;
}

/**
 * The stored pre-trade check of an order, inline. Errors are brick. Warnings are ordinary
 * muted text with a "Warning" label (never ochre, which means waiting for approval).
 */
export function CheckResult({ result, compact = false }) {
  const errors = result?.errors || [];
  const warnings = result?.warnings || [];
  const overridden = result?.overridden;
  if (!errors.length && !warnings.length) return compact ? <span className="muted">Passed</span> : <p className="orders-check__ok">All pre-trade checks passed.</p>;
  return (
    <ul className="orders-check">
      {errors.map((e, i) => (
        <li key={`e${i}`} className={overridden && e.overridable ? 'orders-check__overridden' : 'orders-check__error'}>
          <span className="orders-check__label">{overridden && e.overridable ? 'Overridden' : 'Error'}:</span> {e.message}
        </li>
      ))}
      {overridden ? (
        <li className="orders-check__overridden">
          <span className="orders-check__label">Override{overridden.by_name ? ` by ${overridden.by_name}` : ''}:</span> {overridden.reason}
        </li>
      ) : null}
      {warnings.map((w, i) => (
        <li key={`w${i}`} className="orders-check__warning">
          <span className="orders-check__label">Warning:</span> {w.message}
        </li>
      ))}
    </ul>
  );
}

/** The value, once it has stopped changing for `delay` ms. */
export function useDebounced(value, delay = 300) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}
