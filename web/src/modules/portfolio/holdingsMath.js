// The few figures the holdings screen works out from what the valuation routes send.
import { add, cmp, pct, sub, sum } from '../transactions/lib/decimal.js';
import { daysBetween } from '../transactions/lib/dates.js';

/** A price older than this many days before the as-of date is flagged as stale. */
export const STALE_AFTER_DAYS = 5;

/** Unrealized gain as a percentage of cost; null when there is no cost to compare with. */
export const gainPct = (gain, cost) => (cmp(cost, '0') > 0 ? pct(gain, cost, 2) : null);

/** 'missing' (carried at cost), 'stale', or null for a usable price. Cash lines have no price to judge. */
export function priceFlag(row, asOf) {
  if (row.synthetic) return null;
  if (row.priced === false || !row.price_date) return 'missing';
  if (asOf && daysBetween(row.price_date, asOf) > STALE_AFTER_DAYS) return 'stale';
  return null;
}

/**
 * Summary strip figures from a GET /api/valuation/holdings response. The server's
 * `totals.cost`, `unrealized_gain` and `gain_pct` are of the holdings only (cash is
 * never in cost), so they are shown as sent.
 */
export function holdingsSummary(data) {
  const rows = data?.rows || [];
  const securities = rows.filter((row) => !row.synthetic);
  return {
    net_value: data?.totals?.net_value ?? null,
    invested_cost: data?.totals?.cost ?? null,
    unrealized_gain: data?.totals?.unrealized_gain ?? null,
    unrealized_gain_pct: data?.totals?.gain_pct ?? null,
    cash: data?.totals?.cash ?? null,
    holdings: securities.length,
    accounts: new Set(rows.map((row) => row.account_id).filter((id) => id !== null && id !== undefined)).size,
  };
}

/** What the totals line shows: every line's cost and value (cash included), so it ties to net value. */
export function holdingsTotals(data) {
  const rows = data?.rows || [];
  const cost = sum(rows, 'cost');
  const marketValue = sum(rows, 'market_value');
  return { cost, market_value: marketValue, unrealized_gain: sub(marketValue, cost) };
}

/** Each account's share of the total net value, in percent (null when the total is not positive). */
export function withShare(rows, totalNet) {
  return (rows || []).map((row) => ({ ...row, share_pct: cmp(totalNet, '0') > 0 ? pct(row.net_value, totalNet, 2) : null }));
}

/** Client-side sort for the short lists the valuation routes return unsorted. */
export function sortRows(rows, key, dir, numeric) {
  const sign = dir === 'desc' ? -1 : 1;
  return [...(rows || [])].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    if (numeric) return sign * cmp(x ?? '0', y ?? '0');
    return sign * String(x ?? '').localeCompare(String(y ?? ''));
  });
}

export { add };
