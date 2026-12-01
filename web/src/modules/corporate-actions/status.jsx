import { StatusBadge } from '../../ui';

/**
 * One badge for a corporate action: its approval state while it is a draft, then its own status.
 * Ochre is only ever "waiting for a checker".
 */
export function ActionStatus({ row }) {
  if (!row) return null;
  if (row.status === 'draft') {
    if (row.approval_status === 'rejected') return <StatusBadge status="rejected" />;
    if (row.approval_status === 'pending') return <StatusBadge status="pending" label="Pending approval" />;
    return <StatusBadge status="draft" />;
  }
  if (row.status === 'applied') return <StatusBadge status="applied" tone="good" label="Applied" />;
  if (row.status === 'approved') return <StatusBadge status="approved" label={row.accounts_applied ? 'Partly applied' : 'Approved'} />;
  return <StatusBadge status={row.status} />;
}

/** The result of applying to one account. */
export function ApplicationStatus({ status }) {
  if (!status) return <span className="muted">Not applied</span>;
  if (status === 'applied') return <StatusBadge status="applied" tone="good" label="Applied" />;
  if (status === 'skipped') return <StatusBadge status="skipped" tone="neutral" label="Nothing due" />;
  return <StatusBadge status={status} />;
}
