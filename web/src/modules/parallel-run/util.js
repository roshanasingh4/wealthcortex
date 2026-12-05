// Shared rules and words for the parallel run screens: who may do what, how figures are
// formatted by kind, and the labels used for statuses and lot-matching methods.
import { hasRole } from '../../lib/auth.jsx';
import { formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { ACTIONS } from '../../lib/permissions.js';

/** Who may open the pages (the server's READ roles; a workspace is outside every client's coverage rules). */
export const READ_RULE = { roles: ['operations', 'checker', 'compliance'], firmWide: true };

/**
 * The name the nav link and the routes use for that rule. It is added to the shared table here, when
 * the module is loaded, so that the sidebar, the command menu and the route guard all find it.
 * It belongs in ACTIONS in lib/permissions.js with the other modules' entries; move it there and
 * delete this registration.
 */
export const READ = 'parallelRun.read';
if (!ACTIONS[READ]) ACTIONS[READ] = READ_RULE;

/** Loading files, changing settings and running the comparison. */
export const canWrite = (user) => hasRole(user, 'admin', 'operations');
/** Signing a comparison off. */
export const canSign = (user) => hasRole(user, 'admin', 'checker');

export const MAX_BYTES = 10 * 1024 * 1024;
export const TOO_LARGE = 'This file is larger than 10 MB. Split it into smaller files and upload them one by one.';

const LOT_METHOD_LABELS = {
  fifo: 'First in, first out (FIFO)',
  lifo: 'Last in, first out (LIFO)',
  average: 'Average cost',
  highest_cost: 'Highest cost first',
};
export const lotMethodLabel = (code) => LOT_METHOD_LABELS[code] || String(code || '').replace(/_/g, ' ');
export const lotMethodOptions = (codes) => (codes && codes.length ? codes : Object.keys(LOT_METHOD_LABELS)).map((code) => ({ value: code, label: lotMethodLabel(code) }));

const RUN_STATUS = {
  draft: { label: 'Not compared yet', tone: 'warning' },
  compared: { label: 'Compared', tone: 'info' },
  signed_off: { label: 'Signed off', tone: 'positive' },
};
export const runStatus = (status) => RUN_STATUS[status] || { label: String(status || ''), tone: 'neutral' };

export const RESULT_STATUSES = [
  { value: 'breaks', label: 'Differences' },
  { value: 'match', label: 'Matched' },
  { value: 'break', label: 'Differs' },
  { value: 'not_in_reference', label: 'Not in the other system' },
  { value: 'not_computed', label: 'Not computed here' },
];
const RESULT_TONES = { match: 'positive', break: 'negative', not_in_reference: 'warning', not_computed: 'warning' };
export const resultLabel = (status) => (RESULT_STATUSES.find((s) => s.value === status) || {}).label || String(status || '');
export const resultTone = (status) => RESULT_TONES[status] || 'neutral';

const PCT_METRICS = new Set(['twr', 'xirr']);

/** A compared figure in the format of its kind: quantities, percentages, NAV per unit to 4 places, money otherwise. */
export function formatFigure(metric, value, { sign = false } = {}) {
  if (metric === 'quantity') return formatQty(value);
  if (PCT_METRICS.has(metric)) return formatPct(value, { sign });
  if (metric === 'nav_per_unit') return formatMoney(value, { decimals: 4, sign });
  return formatMoney(value, { sign });
}

/** 'BANK_INTEREST' -> 'Bank interest'. */
export const typeLabel = (code) => {
  const words = String(code || '').toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const plural = (n, one, many = `${one}s`) => `${n} ${Number(n) === 1 ? one : many}`;

/** { reason: count } for the rows a file skipped, most frequent first. */
export function skippedReasons(skipped) {
  const counts = new Map();
  for (const s of skipped || []) counts.set(s.reason, (counts.get(s.reason) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/** Only the fields that have a heading chosen, as the server expects them: { field: heading }. */
export function cleanMapping(choices) {
  return Object.fromEntries(Object.entries(choices || {}).filter(([, heading]) => heading));
}

/** The wordings of transaction types the last comparison could not place, without repeats. */
export function unmappedTypes(issues) {
  const seen = new Map();
  for (const issue of issues || []) {
    if (!issue || !issue.unmapped_type) continue;
    const key = String(issue.unmapped_type).trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, String(issue.unmapped_type).trim());
  }
  return seen;
}

export const keys = {
  meta: ['parallel-run', 'meta'],
  list: ['parallel-run', 'list'],
  run: (id) => ['parallel-run', 'run', String(id)],
  results: (id, filters) => ['parallel-run', 'results', String(id), filters],
  result: (id, resultId) => ['parallel-run', 'result', String(id), String(resultId)],
  profiles: (dataset) => ['parallel-run', 'profiles', dataset],
};
