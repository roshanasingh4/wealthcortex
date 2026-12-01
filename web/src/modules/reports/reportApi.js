import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';

/** The catalogue: `{ categories: [{ category, reports }], defaults, consolidate_levels, formats }`. */
export function useCatalogue() {
  return useQuery({ queryKey: ['reports', 'catalogue'], queryFn: () => api.get('/reports'), staleTime: 60000 });
}

/** Every report of a catalogue response as one flat list. */
export const allReports = (catalogue) => (catalogue?.categories || []).flatMap((c) => c.reports);

export const FORMAT_LABELS = { pdf: 'PDF', xlsx: 'Excel', csv: 'CSV' };

export const CONSOLIDATE_OPTIONS = [
  { value: 'account', label: 'Each account' },
  { value: 'owner', label: 'Each owner' },
  { value: 'family_group', label: 'Each family group' },
  { value: 'strategy', label: 'Each strategy' },
];

/** Write roles, matching the server. Admin is always allowed. */
export const PACK_ROLES = ['admin', 'operations', 'relationship_manager', 'fund_manager', 'compliance'];
export const SCHEDULE_ROLES = ['admin', 'operations'];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const WEEKDAY_OPTIONS = WEEKDAYS.map((label, value) => ({ value, label }));

/** "Every week on Monday", "Every month on day 5" ... */
export function describeFrequency({ frequency, run_day: day }) {
  switch (frequency) {
    case 'daily': return 'Every day';
    case 'weekly': return `Every week on ${WEEKDAYS[Number(day)] ?? 'the chosen day'}`;
    case 'monthly': return `Every month on day ${day}`;
    case 'quarterly': return `Every quarter on day ${day} of January, April, July and October`;
    default: return frequency || '';
  }
}

/** Drop blank values so they are neither sent nor put in the address bar. */
export function compact(values) {
  const out = {};
  for (const [key, value] of Object.entries(values || {})) {
    if (value === '' || value === null || value === undefined || value === false) continue;
    out[key] = value;
  }
  return out;
}

/** '14.2 KB' */
export function formatSize(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
