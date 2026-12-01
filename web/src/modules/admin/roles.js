import { humanize } from '../../lib/format.js';

// One plain line per role, shown beside its checkbox. A role the server adds later
// still appears, without a description.
const DESCRIPTIONS = {
  admin: 'Manages users, parameters and every master. Can do everything the other roles can.',
  operations: 'Enters and corrects masters, transactions, prices and corporate actions.',
  checker: 'Approves or rejects changes that other users have made.',
  fund_manager: 'Manages strategies and model portfolios and reviews the accounts that follow them.',
  dealer: 'Places and executes orders with brokers.',
  relationship_manager: 'Looks after clients: views their accounts and runs their reports.',
  compliance: 'Reviews the audit log, limits and breaches.',
  viewer: 'Can look at everything they have access to but change nothing.',
};

export const roleLabel = (role) => (role === 'admin' ? 'Administrator' : humanize(role));
export const roleDescription = (role) => DESCRIPTIONS[role] || '';

/** A user is locked while `locked_until` is still in the future. */
export function isLocked(user, now = new Date()) {
  return Boolean(user && user.locked_until && new Date(user.locked_until) > now);
}

/** 'locked' | 'active' | 'inactive' for the status badge. */
export function userStatus(user) {
  if (!user.active) return 'inactive';
  return isLocked(user) ? 'locked' : 'active';
}
