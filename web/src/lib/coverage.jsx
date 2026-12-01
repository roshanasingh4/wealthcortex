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

const CoverageContext = createContext(null);

/**
 * Provides the current coverage. `storageKey` lets the shell keep one saved
 * coverage per user, so signing in as someone else never inherits a scope
 * that user may not be entitled to.
 */
export function CoverageProvider({ children, storageKey = 'wc_coverage' }) {
  const [state, setState] = useState(() => read(storageKey));

  useEffect(() => {
    setState(read(storageKey));
  }, [storageKey]);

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
    return { ...state, params, setScope, setAsOf };
  }, [state, setScope, setAsOf]);

  return <CoverageContext.Provider value={value}>{children}</CoverageContext.Provider>;
}

/**
 * `{ scope_kind, scope_id, scope_label, as_of, setScope, setAsOf, params }`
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
