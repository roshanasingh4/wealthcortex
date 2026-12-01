import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';

/**
 * A count that is quietly absent when its endpoint does not answer (a module that is not
 * installed). It refreshes in the background every two minutes; `meta.background` keeps
 * those refreshes from lighting the page's progress bar.
 */
function useCount(key, path, pick) {
  const query = useQuery({ queryKey: key, queryFn: () => api.get(path), retry: false, staleTime: 60 * 1000, refetchInterval: 2 * 60 * 1000, meta: { background: true } });
  if (!query.data) return 0;
  const n = Number(pick(query.data));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Open alerts, for the bell in the top bar and the Alerts link in the sidebar. */
export function useAlertCount() {
  return useCount(['alerts', 'summary'], '/alerts/summary', (data) => data.open);
}

/** Items waiting for approval, for the top bar and the Approvals link in the sidebar. */
export function useApprovalCount() {
  return useCount(['approvals', 'summary'], '/approvals/summary', (data) => (Array.isArray(data) ? data.reduce((sum, row) => sum + (Number(row.pending) || 0), 0) : data.pending));
}

/** "7", "99+": a count short enough for a badge. */
export function badgeText(count) {
  return count > 99 ? '99+' : String(count);
}
