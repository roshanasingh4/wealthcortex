import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { useFirmContext } from '../lib/firm.jsx';
import { Banner, Button, ConfirmDialog, Field, StatusBadge, Textarea, useToast } from '../ui';
import './crud.css';

/**
 * Maker-checker pieces for a purpose-built page about one row of an approval resource.
 * The same rules as the generic form: checkers and admins decide, never on their own change
 * (unless the firm's `allow_self_approval` parameter is on).
 *
 *   const approval = useApproval({ resource: 'securities', row, label: 'Security', onDone: refetch });
 *   <PageHeader status={approval.badge} actions={<>{approval.actions}{mine}</>} />
 *   {approval.notices}
 *   ...
 *   {approval.dialog}
 */
export function useApproval({ resource, row, label, onDone, approveVariant = 'primary' }) {
  const { user } = useAuth();
  const firm = useFirmContext();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState(null);
  const lower = label.toLowerCase();

  const decide = useMutation({
    mutationFn: ({ action, body }) => api.post(`/${resource}/${row.id}/${action}`, body),
    onSuccess: (_data, { action }) => {
      setAsking(false);
      setReason('');
      setFailure(null);
      toast.success(action === 'approve' ? `${label} approved` : `${label} rejected`);
      if (onDone) onDone();
    },
    onError: (error, { action }) => {
      setAsking(false);
      setFailure({ title: action === 'approve' ? `The ${lower} was not approved` : `The ${lower} was not rejected`, message: errorMessage(error) });
    },
  });

  const status = row ? row.approval_status : null;
  const makerId = row ? row.updated_by ?? row.created_by : null;
  const isChecker = hasRole(user, 'checker', 'admin');
  // The maker cannot decide on their own change, unless the firm's allow_self_approval parameter is on.
  const isMaker = !firm.allow_self_approval && Boolean(user) && makerId !== null && makerId !== undefined && String(makerId) === String(user.id);
  const canDecide = status === 'pending' && isChecker && !isMaker;

  const badge = status ? <StatusBadge status={status} label={status === 'pending' ? 'Pending approval' : undefined} /> : null;

  const actions = canDecide ? (
    <>
      <Button onClick={() => setAsking(true)} disabled={decide.isPending}>
        Reject
      </Button>
      <Button variant={approveVariant} onClick={() => decide.mutate({ action: 'approve' })} busy={decide.isPending && !asking}>
        Approve
      </Button>
    </>
  ) : null;

  // Nothing to say is null, not an empty wrapper, so `{approval.notices}` leaves no gap behind.
  const hasNotice = (status === 'pending' && (isMaker || !isChecker)) || status === 'rejected' || Boolean(failure);
  const notices = !hasNotice ? null : (
    <div className="wc-crud__notices">
      {status === 'pending' && isChecker && isMaker ? <Banner tone="warning">You made the latest change to this {lower}, so a different checker has to approve it.</Banner> : null}
      {status === 'pending' && !isChecker ? <Banner tone="warning">This {lower} is waiting for a checker. It is not used in processing until it is approved.</Banner> : null}
      {status === 'rejected' ? (
        <Banner tone="error" role="note">
          Rejected{row.rejection_reason ? `: ${row.rejection_reason}` : '.'} Correct it and save to send it for approval again.
        </Banner>
      ) : null}
      {failure ? (
        <Banner tone="error" title={`${failure.title}.`}>
          {failure.message}
        </Banner>
      ) : null}
    </div>
  );

  const dialog = (
    <ConfirmDialog
      open={asking}
      title={`Reject this ${lower}?`}
      confirmLabel={`Reject ${lower}`}
      cancelLabel="Cancel"
      destructive
      busy={decide.isPending}
      confirmDisabled={!reason.trim()}
      onConfirm={() => decide.mutate({ action: 'reject', body: { reason: reason.trim() } })}
      onCancel={() => setAsking(false)}
    >
      <Field label="Reason" required help="The maker sees this and uses it to correct the record.">
        <Textarea value={reason} onChange={setReason} rows={3} />
      </Field>
    </ConfirmDialog>
  );

  return { status, canDecide, badge, actions, notices, dialog };
}
