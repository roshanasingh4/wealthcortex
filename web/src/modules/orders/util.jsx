import { useEffect, useState } from 'react';
import { CircleCheck, CircleX, ShieldCheck, TriangleAlert } from 'lucide-react';
import { formatMoney, formatQty } from '../../lib/format.js';
import { Badge, Popover, StatusBadge } from '../../ui';

export const ORDER_ROLES = ['admin', 'fund_manager', 'dealer', 'operations', 'relationship_manager'];
export const VERIFY_ROLES = ['admin', 'fund_manager', 'operations', 'checker'];
export const DEAL_ROLES = ['admin', 'dealer', 'operations'];

// Label and tone of every order, block, deal and plan status. Amber is kept for what waits on
// somebody (a draft to verify, a partial fill); blue is for what is on its way.
const STATUS = {
  draft: ['Draft', 'warning'], verified: ['Verified', 'info'], blocked: ['In a block', 'info'], sent: ['Sent to broker', 'info'], part_filled: ['Part filled', 'warning'],
  filled: ['Filled', 'positive'], cancelled: ['Cancelled', 'neutral'], rejected: ['Rejected', 'negative'], open: ['Open', 'neutral'],
  entered: ['Entered', 'warning'], allocated: ['Allocated', 'info'], posted: ['Posted', 'positive'],
  active: ['Active', 'positive'], paused: ['Paused', 'neutral'], completed: ['Completed', 'neutral'],
};

export function TradeStatus({ status }) {
  const [label, tone] = STATUS[status] || [undefined, 'neutral'];
  return <StatusBadge status={status} label={label} tone={tone} />;
}

export const sideLabel = (side) => (side === 'buy' ? 'Buy' : side === 'sell' ? 'Sell' : '–');

/** Buy in the positive tone, sell in the negative tone. `children` replaces the word ("Buy 298"). */
export function SideBadge({ side, children }) {
  if (side !== 'buy' && side !== 'sell') return <span className="muted">–</span>;
  return <Badge tone={side === 'buy' ? 'positive' : 'negative'}>{children || sideLabel(side)}</Badge>;
}

/** "100" for a quantity order, "5,000.00 (amount)" for an amount order. */
export function orderSize(order) {
  if (order.quantity !== null && order.quantity !== undefined) return formatQty(order.quantity);
  return `${formatMoney(order.amount)} (amount)`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The full list of a stored pre-trade check: errors, the override if there is one, then warnings. */
function CheckList({ result }) {
  const errors = result?.errors || [];
  const warnings = result?.warnings || [];
  const overridden = result?.overridden;
  return (
    <ul className="orders-check">
      {errors.map((e, i) => {
        const waived = overridden && e.overridable;
        const Icon = waived ? ShieldCheck : CircleX;
        return (
          <li key={`e${i}`} className={waived ? 'orders-check__overridden' : 'orders-check__error'}>
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              <span className="orders-check__label">{waived ? 'Overridden' : 'Error'}:</span> {e.message}
            </span>
          </li>
        );
      })}
      {overridden ? (
        <li className="orders-check__overridden">
          <ShieldCheck size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            <span className="orders-check__label">Override{overridden.by_name ? ` by ${overridden.by_name}` : ''}:</span> {overridden.reason}
          </span>
        </li>
      ) : null}
      {warnings.map((w, i) => (
        <li key={`w${i}`} className="orders-check__warning">
          <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            <span className="orders-check__label">Warning:</span> {w.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The stored pre-trade check of an order. In full it is the list of errors and warnings.
 * `compact` (a table cell) is one icon with the counts; it opens a popover with the list.
 */
export function CheckResult({ result, compact = false }) {
  const errors = result?.errors || [];
  const warnings = result?.warnings || [];
  const overridden = result?.overridden;
  if (!errors.length && !warnings.length) {
    return compact ? (
      <span className="orders-checksum orders-checksum--ok">
        <CircleCheck size={14} strokeWidth={1.75} aria-hidden="true" />
        Passed
      </span>
    ) : (
      <p className="orders-check__ok">
        <CircleCheck size={14} strokeWidth={1.75} aria-hidden="true" />
        All pre-trade checks passed.
      </p>
    );
  }
  if (!compact) return <CheckList result={result} />;
  const open = errors.filter((e) => !(overridden && e.overridable)).length;
  const waived = errors.length - open;
  const parts = [open ? plural(open, 'error') : null, waived ? `${waived} overridden` : null, warnings.length ? plural(warnings.length, 'warning') : null].filter(Boolean);
  const Icon = open ? CircleX : waived ? ShieldCheck : TriangleAlert;
  return (
    <Popover
      label="Pre-trade check"
      width={380}
      trigger={
        <button type="button" className={`orders-checksum orders-checksum--btn ${open ? 'orders-checksum--error' : waived ? 'orders-checksum--waived' : 'orders-checksum--warn'}`} aria-label={`Pre-trade check: ${parts.join(', ')}. Show details`}>
          <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
          {parts.join(' · ')}
        </button>
      }
    >
      <p className="orders-check__title">Pre-trade check</p>
      <CheckList result={result} />
    </Popover>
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
