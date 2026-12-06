// Who may do what, in one place. The server is the judge: every entry here mirrors the
// roles on a route (print the server's table with `node src/lib/routeTable.js` in server/),
// so that a button the server would refuse is disabled with the reason, or not drawn, rather
// than failing with a toast. When a route's roles change, change them here.
//
//   const evaluate = usePermission('alerts.evaluate');
//   <Button onClick={run} disabledReason={evaluate.reason}>Check alerts now</Button>
//   {usePermission('reports.schedules').allowed ? <Schedules /> : <NoAccess reason={...} />}
//
// `roles` never needs to list 'admin' (administrators pass every role check on the server),
// but it may. `firmWide` marks work the server refuses to users limited to some clients.
import { useSyncExternalStore } from 'react';
import { FIRM_WIDE_REASON, isRestricted, learntRestricted, subscribeAccess } from './access.js';
import { useAuth } from './auth.jsx';

const EVERY_WRITER = ['operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance'];

export const ACTIONS = {
  // Alerts
  'alerts.evaluate': { roles: ['operations'], firmWide: true },
  'alerts.decide': { roles: EVERY_WRITER },
  // Fees
  'fees.calculate': { roles: ['operations', 'checker', 'fund_manager', 'relationship_manager', 'compliance'] },
  'fees.runs.write': { roles: ['operations'] },
  // Reports
  'reports.schedules': { roles: ['operations'] },
  'reports.schedules.runDue': { roles: ['operations'], firmWide: true },
  'reports.runs.delete': { roles: EVERY_WRITER },
  'reports.packs.write': { roles: ['operations', 'relationship_manager', 'fund_manager', 'compliance'] },
  'reports.packs.run': { roles: ['operations', 'relationship_manager', 'fund_manager', 'compliance'] },
  // Operations
  'processing.run': { roles: ['operations'], firmWide: true },
  'valuation.rebuild': { roles: ['operations'] },
  'performance.batch': { roles: ['operations'], firmWide: true },
  'imports.read': { roles: null, firmWide: true },
  'imports.write': { roles: ['operations'], firmWide: true },
  'recon.read': { roles: null, firmWide: true },
  'recon.run': { roles: ['operations'], firmWide: true },
  // A parallel-run workspace is outside every client's coverage rules, so the pages are firm-wide.
  'parallelRun.read': { roles: ['operations', 'checker', 'compliance'], firmWide: true },
  'corporateActions.apply': { roles: ['operations'], firmWide: true },
  'plans.runDue': { roles: ['operations', 'fund_manager'], firmWide: true },
  // Compliance
  'constraints.review': { roles: ['compliance', 'operations'], firmWide: true },
  'regulatory.filings.read': { roles: ['compliance', 'operations', 'checker', 'fund_manager'], firmWide: true },
  'regulatory.complaints.read': { roles: ['compliance', 'operations', 'checker', 'fund_manager'] },
  'regulatory.complaints.write': { roles: ['compliance', 'operations'] },
  'regulatory.filings.write': { roles: ['compliance', 'operations'], firmWide: true },
  'regulatory.filings.review': { roles: ['compliance'], firmWide: true },
  // Models
  'models.write': { roles: ['fund_manager', 'operations'], firmWide: true },
  'models.approve': { roles: ['checker'], firmWide: true },
  // Administration
  'admin.auditLog': { roles: ['compliance'], firmWide: true },
  'admin.securityEvents': { roles: ['compliance'], firmWide: true },
  'admin.jobs': { roles: null, firmWide: true },
  'admin.users': { roles: [] },
};

const ROLE_NAMES = {
  admin: 'administrators',
  operations: 'operations',
  checker: 'checkers',
  fund_manager: 'fund managers',
  dealer: 'dealers',
  relationship_manager: 'relationship managers',
  compliance: 'compliance',
  viewer: 'viewers',
};

function list(words) {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "Only operations and administrators can do this." `what` replaces "do this" ("open this page"). */
export function rolesReason(roles, what = 'do this') {
  const names = [...new Set([...(roles || []).filter((role) => role !== 'admin'), 'admin'])].map((role) => ROLE_NAMES[role] || role.replace(/_/g, ' '));
  return `Only ${list(names)} can ${what}.`;
}

/**
 * `{ allowed, reason, why }` for an action name from ACTIONS (or an inline `{ roles, firmWide }`).
 * `reason` is a sentence for a tooltip or an empty state, undefined when allowed; `why` is
 * 'role' or 'coverage'. `restricted` is whether the user is limited to some clients; `what`
 * words the reason for something other than an action ("open this page").
 */
export function can(user, action, { restricted = false, what } = {}) {
  const rule = typeof action === 'string' ? ACTIONS[action] : action;
  if (!rule) return { allowed: true };
  const held = (user && Array.isArray(user.roles) && user.roles) || [];
  if (rule.roles && !held.includes('admin') && !rule.roles.some((role) => held.includes(role))) {
    return { allowed: false, why: 'role', reason: rolesReason(rule.roles, what) };
  }
  if (rule.firmWide && restricted) return { allowed: false, why: 'coverage', reason: FIRM_WIDE_REASON };
  return { allowed: true };
}

/** Whether a firm-wide refusal has been seen in this session (re-renders when it is). */
export function useRestricted() {
  const { user } = useAuth();
  const learnt = useSyncExternalStore(subscribeAccess, learntRestricted, learntRestricted);
  return isRestricted(user, learnt);
}

/** `can` for the signed-in user. `usePermission('admin.auditLog', { what: 'open this page' })` words the reason for a page. */
export function usePermission(action, { what } = {}) {
  const { user } = useAuth();
  const restricted = useRestricted();
  return can(user, action, { restricted, what });
}
