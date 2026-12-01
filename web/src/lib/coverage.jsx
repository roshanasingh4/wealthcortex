import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

// Coverage is "which accounts am I looking at, and as of when". It is chosen once in
// the context bar and read by every page:
//
//   const coverage = useCoverage();
//   useQuery({
//     queryKey: ['holdings', coverage.params],
//     queryFn: () => api.get('/holdings', coverage.params),
//   });

/** Scope kinds in the order the picker shows them. `resource` is the lookup endpoint. */
export const SCOPE_KINDS = [
  { kind: 'firm', label: 'Whole firm', resource: null },
  { kind: 'account', label: 'Account', resource: 'accounts' },
  { kind: 'owner', label: 'Owner', resource: 'owners' },
  { kind: 'family_group', label: 'Family group', resource: 'family-groups' },
  { kind: 'list', label: 'Client list', resource: 'client-lists' },
  { kind: 'advisor', label: 'Advisor', resource: 'staff' },
  { kind: 'relationship_manager', label: 'Relationship manager', resource: 'staff' },
  { kind: 'strategy', label: 'Strategy', resource: 'strategies' },
  { kind: 'fund_manager', label: 'Fund manager', resource: 'staff' },
  { kind: 'pool', label: 'Pool', resource: 'pools' },
];

export const FIRM_LABEL = 'All clients';

const DEFAULT = { scope_kind: 'firm', scope_id: null, scope_label: FIRM_LABEL, as_of: null };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function scopeKind(kind) {
  return SCOPE_KINDS.find((item) => item.kind === kind) || null;
}

function sanitize(raw) {
  if (!raw || typeof raw !== 'object') return DEFAULT;
  const as_of = typeof raw.as_of === 'string' && DATE.test(raw.as_of) ? raw.as_of : null;
  const known = scopeKind(raw.scope_kind);
  if (!known || known.kind === 'firm' || raw.scope_id === null || raw.scope_id === undefined || raw.scope_id === '') {
    return { ...DEFAULT, as_of };
  }
  return {
    scope_kind: known.kind,
    scope_id: raw.scope_id,
    scope_label: raw.scope_label ? String(raw.scope_label) : `${known.label} ${raw.scope_id}`,
    as_of,
  };
}

function read(storageKey) {
  try {
    return sanitize(JSON.parse(window.localStorage.getItem(storageKey)));
  } catch {
    return DEFAULT;
  }
}

const RECENT_MAX = 5;
const recentKey = (storageKey) => `${storageKey}:recent`;

function readRecent(storageKey) {
  try {
    const list = JSON.parse(window.localStorage.getItem(recentKey(storageKey)));
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => sanitize(item))
      .filter((item) => item.scope_kind !== 'firm')
      .map(({ scope_kind, scope_id, scope_label }) => ({ scope_kind, scope_id, scope_label }))
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

const CoverageContext = createContext(null);

/**
 * Provides the current coverage. `storageKey` lets the shell keep one saved
 * coverage per user, so signing in as someone else never inherits a scope
 * that user may not be entitled to.
 */
export function CoverageProvider({ children, storageKey = 'wc_coverage' }) {
  const [state, setState] = useState(() => read(storageKey));
  const [recent, setRecent] = useState(() => readRecent(storageKey));

  useEffect(() => {
    setState(read(storageKey));
    setRecent(readRecent(storageKey));
  }, [storageKey]);

  // Every coverage other than the whole firm goes to the front of the recent list.
  useEffect(() => {
    if (state.scope_kind === 'firm' || state.scope_id === null) return;
    setRecent((list) => {
      if (list[0] && list[0].scope_kind === state.scope_kind && String(list[0].scope_id) === String(state.scope_id) && list[0].scope_label === state.scope_label) return list;
      const entry = { scope_kind: state.scope_kind, scope_id: state.scope_id, scope_label: state.scope_label };
      const next = [entry, ...list.filter((item) => !(item.scope_kind === entry.scope_kind && String(item.scope_id) === String(entry.scope_id)))].slice(0, RECENT_MAX);
      try {
        window.localStorage.setItem(recentKey(storageKey), JSON.stringify(next));
      } catch {
        // Not persisted.
      }
      return next;
    });
  }, [state.scope_kind, state.scope_id, state.scope_label, storageKey]);

  const update = useCallback(
    (patch) => {
      setState((current) => {
        const next = sanitize({ ...current, ...patch });
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          // Not persisted; the choice still holds for this page load.
        }
        return next;
      });
    },
    [storageKey],
  );

  /** setScope('account', 42, 'Example account')  or  setScope('firm') */
  const setScope = useCallback(
    (scope_kind, scope_id = null, scope_label = '') => update({ scope_kind, scope_id, scope_label }),
    [update],
  );

  /** setAsOf('2026-03-12'), or setAsOf(null) for the latest processed date. */
  const setAsOf = useCallback((as_of) => update({ as_of: as_of || null }), [update]);

  const value = useMemo(() => {
    const params = { scope_kind: state.scope_kind };
    if (state.scope_id !== null) params.scope_id = state.scope_id;
    if (state.as_of) params.as_of = state.as_of;
    return { ...state, params, recent, setScope, setAsOf };
  }, [state, recent, setScope, setAsOf]);

  return <CoverageContext.Provider value={value}>{children}</CoverageContext.Provider>;
}

/**
 * `{ scope_kind, scope_id, scope_label, as_of, setScope, setAsOf, params, recent }`
 *
 * `recent` is the last few coverages this user chose (not the whole firm), newest first:
 * `[{ scope_kind, scope_id, scope_label }]`.
 *
 * `params` is ready to spread into an API query: `{ scope_kind, scope_id?, as_of? }`.
 * `as_of` is null when the user wants the latest processed date; it is then left out
 * of `params` so the server applies its processing date. `params` keeps the same
 * identity until the coverage changes, so it is safe inside a query key.
 */
export function useCoverage() {
  const value = useContext(CoverageContext);
  if (!value) throw new Error('useCoverage must be used inside <CoverageProvider>.');
  return value;
}
