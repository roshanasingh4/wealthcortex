import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, ConfirmDialog, DataTable, FilterBar, FilterChip, MetricCard, MetricRow, PageHeader, StatusBadge, useToast } from '../../ui';
import './clients.css';

const WINDOWS = [
  { value: '', label: 'Standard' },
  { value: '0', label: 'Lapsed only' },
  { value: '60', label: '60 days' },
  { value: '90', label: '90 days' },
  { value: '180', label: '180 days' },
];

const REVIEW = {
  pending: { label: 'Not verified', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'negative' },
  lapsed: { label: 'Validity passed', tone: 'negative' },
  due: { label: 'Due soon', tone: 'warning' },
};

/** 'Passed 3 days ago', 'Today', 'In 12 days' or '' when there is no validity date. */
export function dueText(daysLeft) {
  if (daysLeft === null || daysLeft === undefined) return '';
  if (daysLeft === 0) return 'Today';
  const n = Math.abs(daysLeft);
  const days = n === 1 ? '1 day' : `${n} days`;
  return daysLeft < 0 ? `Passed ${days} ago` : `In ${days}`;
}

/** Accounts whose KYC is not verified, has expired, or is about to. */
export function KycReview() {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [within, setWithin] = useState('');
  const [confirming, setConfirming] = useState(false);
  const canWrite = hasRole(user, 'admin', 'operations');

  const review = useQuery({
    queryKey: ['clients', 'kyc-review', within],
    queryFn: () => api.get('/clients/kyc-review', within === '' ? {} : { within_days: within }),
  });
  const totals = review.data?.totals || { pending: 0, expired: 0, lapsed: 0, due: 0 };

  const expire = useMutation({
    mutationFn: () => api.post('/clients/kyc-expire'),
    onSuccess: (result) => {
      const n = result.expired.length;
      toast.success(n === 1 ? '1 account marked as expired' : `${n} accounts marked as expired`);
      setConfirming(false);
      queryClient.invalidateQueries({ queryKey: ['clients', 'kyc-review'] });
    },
    onError: (error) => {
      toast.error(errorMessage(error));
      setConfirming(false);
    },
  });

  return (
    <>
      <PageHeader
        title="Identity (KYC) review"
        description={`Accounts that are not verified, have expired, or whose validity date falls within ${review.data?.within_days ?? 30} days. Closed accounts are left out.`}
        actions={
          canWrite && totals.lapsed > 0 ? (
            <Button variant="secondary" onClick={() => setConfirming(true)}>
              Mark lapsed as expired
            </Button>
          ) : null
        }
      />
      <MetricRow>
        <MetricCard label="Validity passed" value={totals.lapsed} hint="Still shown as verified" tone={totals.lapsed ? 'negative' : undefined} />
        <MetricCard label="Due soon" value={totals.due} hint="Validity date is coming up" />
        <MetricCard label="Expired" value={totals.expired} hint="Marked as expired" />
        <MetricCard label="Not verified" value={totals.pending} hint="KYC still pending" />
      </MetricRow>
      <FilterBar>
        <FilterChip label="Look ahead" value={within} onChange={(value) => setWithin(value ?? '')} options={WINDOWS} />
      </FilterBar>
      <DataTable
        caption="Accounts needing a KYC review"
        columns={[
          { key: 'code', label: 'Account', render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.code}</Link>, width: 130 },
          { key: 'name', label: 'Name' },
          { key: 'owner_name', label: 'Owner', render: (row) => `${row.owner_code} - ${row.owner_name}` },
          { key: 'review', label: 'KYC', render: (row) => <StatusBadge status={row.review} {...(REVIEW[row.review] || {})} /> },
          { key: 'kyc_verified_on', label: 'Verified on', format: 'date' },
          { key: 'kyc_valid_until', label: 'Valid until', format: 'date' },
          { key: 'days_left', label: 'Due', render: (row) => dueText(row.days_left) },
        ]}
        rows={(review.data?.rows || []).map((r) => ({ ...r, id: r.account_id }))}
        loading={review.isPending}
        error={review.error}
        onRetry={review.refetch}
        empty={{ icon: ShieldCheck, title: 'Nothing to review', description: 'Every open account is verified and inside its validity date.' }}
      />
      <ConfirmDialog
        open={confirming}
        title={totals.lapsed === 1 ? 'Mark 1 account as expired?' : `Mark ${totals.lapsed} accounts as expired?`}
        message={`Their KYC validity date has passed as of ${formatDate(review.data?.as_of)}. The status changes to expired; nothing else on the account changes, and it does not go back for approval.`}
        confirmLabel="Mark as expired"
        busy={expire.isPending}
        onConfirm={() => expire.mutate()}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
