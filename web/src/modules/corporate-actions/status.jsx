import { ArrowDownToLine, Banknote, Coins, GitFork, Gift, Landmark, Merge, PenLine, Percent, Scissors, Split, Ticket } from 'lucide-react';
import { Badge, StatusBadge } from '../../ui';

const KIND_ICONS = {
  dividend: Coins,
  bonus: Gift,
  split: Split,
  merger: Merge,
  demerger: GitFork,
  rights: Ticket,
  name_change: PenLine,
  fund_dividend: Banknote,
  capital_reduction: Scissors,
  cost_reduction: ArrowDownToLine,
  redemption: Landmark,
  coupon: Percent,
};

/** The kind of a corporate action as a quiet badge with its icon. */
export function KindBadge({ kind, label }) {
  if (!label) return '—';
  return <Badge variant="outline" icon={KIND_ICONS[kind]}>{label}</Badge>;
}

/**
 * One badge for a corporate action: its approval state while it is a draft, then its own status.
 * Amber is only ever "waiting for a checker".
 */
export function ActionStatus({ row }) {
  if (!row) return null;
  if (row.status === 'draft') {
    if (row.approval_status === 'rejected') return <StatusBadge status="rejected" />;
    if (row.approval_status === 'pending') return <StatusBadge status="pending" label="Pending approval" />;
    return <StatusBadge status="draft" />;
  }
  if (row.status === 'applied') return <StatusBadge status="applied" />;
  if (row.status === 'approved') return <StatusBadge status="approved" label={row.accounts_applied ? 'Partly applied' : 'Approved'} />;
  return <StatusBadge status={row.status} />;
}

/** The result of applying to one account. */
export function ApplicationStatus({ status }) {
  if (!status) return <span className="muted">Not applied</span>;
  if (status === 'applied') return <StatusBadge status="applied" />;
  if (status === 'skipped') return <StatusBadge status="skipped" label="Nothing due" />;
  return <StatusBadge status={status} />;
}
