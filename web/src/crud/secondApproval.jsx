import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api.js';
import { exactTime, relativeTime } from '../lib/format.js';
import { Banner, Button, ConfirmDialog, Field, Textarea, useToast } from '../ui';

/**
 * Second approver: the pieces a page needs for an action that one person asks for and a different
 * checker or administrator approves (server: lib/secondApproval.js, routes under /api/action-requests).
 *
 *   const second = useSecondApproval();                       // second.required: is the firm setting on?
 *   const waiting = usePendingRequests({ target_table: 'fee_run', target_id: run.id });
 *   const request = waiting.find('fee_run_cancel', run.id);   // the pending request about this object, or undefined
 *   {request ? <PendingRequest request={request} onChanged={refetch} /> : null}
 *
 *   // After posting the action itself: 202 with `pending_approval` means it now waits for someone else.
 *   onSuccess: (data) => (isPendingApproval(data) ? toast.success(ASKED) : toast.success('Done'))
 */

/** True when the server answered that the action now waits for a second approver instead of having been done. */
export const isPendingApproval = (data) => Boolean(data && data.pending_approval === true);

/** What to tell the person who asked. */
export const ASKED = 'Sent for approval. It happens when someone else approves it.';

/** Whether the firm keeps the second approver on (it is, unless an administrator switched the parameter off). */
export function useSecondApproval() {
  const query = useQuery({ queryKey: ['action-requests', 'settings'], queryFn: () => api.get('/action-requests/settings'), staleTime: 5 * 60 * 1000, retry: false });
  return { required: query.data ? query.data.required !== false : true, isLoading: query.isPending };
}

/**
 * Requests waiting for a second approver, optionally narrowed to one kind of object (`target_table`) or one
 * object (`target_id`). `find(kind, targetId)` picks the one about an object.
 */
export function usePendingRequests({ target_table: table, target_id: targetId, enabled = true } = {}) {
  const params = { status: 'pending', ...(table ? { target_table: table } : {}), ...(targetId ? { target_id: targetId } : {}) };
  const query = useQuery({ queryKey: ['action-requests', 'pending', table || null, targetId ? String(targetId) : null], queryFn: () => api.get('/action-requests', params), enabled });
  const rows = query.data?.rows || [];
  return {
    rows,
    isPending: query.isPending,
    error: query.error,
    refetch: query.refetch,
    find: (kind, id) => rows.find((r) => r.kind === kind && String(r.target_id) === String(id)),
  };
}

/**
 * Approve, reject or withdraw a request: `decide.mutate({ request, action, body })`. Refreshes every list of requests.
 * `onRefused(refusal, { request, action })` is called instead of a toast when the action was refused with a list of
 * what is in the way (`refusal = { message, details: [{ path, message }] }`, for example the rows of an import batch
 * that cannot be undone), so the page can keep the list in view.
 */
export function useRequestDecision({ onDone, onRefused } = {}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['action-requests'] });
    queryClient.invalidateQueries({ queryKey: ['approvals'] });
  };
  return useMutation({
    mutationFn: ({ request, action, body }) => api.post(`/action-requests/${request.id}/${action}`, body),
    onSuccess: (data, { request, action }) => {
      refresh();
      toast.success({ approve: `Approved and done: ${request.kind_label}`, reject: 'Request rejected', withdraw: 'Request withdrawn' }[action]);
      if (onDone) onDone(action, data);
    },
    onError: (error, variables) => {
      // It may have been decided by someone else, or closed as out of date: show what is true now.
      refresh();
      const details = Array.isArray(error?.details) ? error.details.filter((d) => d && d.message) : [];
      if (onRefused && details.length) onRefused({ message: errorMessage(error), details }, variables);
      else toast.error(errorMessage(error));
      if (onDone) onDone('failed', null);
    },
  });
}

/** "Asha Rao asked 12 min ago" with the exact time on hover. */
export function AskedBy({ request }) {
  // 'Just now' and 'Yesterday' read on in a sentence; a date ('12 Mar 2026') keeps its capitals.
  const when = relativeTime(request.requested_at);
  const said = /^\d/.test(when) ? when : when.charAt(0).toLowerCase() + when.slice(1);
  return (
    <>
      {request.requested_by_name || 'Someone'} asked <span title={exactTime(request.requested_at)}>{/^\d+ [A-Z]/.test(when) ? `on ${when}` : said}</span>
    </>
  );
}

/** The list a refused action came back with, one line each: "Row 4: a later sale depends on this purchase". */
export function RefusalList({ details, className }) {
  return (
    <ul className={className}>
      {details.map((d, i) => {
        const path = d.path ? String(d.path) : '';
        return <li key={`${path}:${i}`}>{path ? `${path[0].toUpperCase()}${path.slice(1)}: ` : ''}{d.message}</li>;
      })}
    </ul>
  );
}

/**
 * The "Waiting for approval" state of an object: who asked, when and why, with Withdraw for the person who asked
 * and Approve and Reject for a checker or administrator who did not. `onChanged` runs after any decision;
 * `onRefused` as in useRequestDecision.
 */
export function PendingRequest({ request, onChanged, onRefused, wide = false, className }) {
  const [asking, setAsking] = useState(null);
  const [reason, setReason] = useState('');
  const close = () => {
    setAsking(null);
    setReason('');
  };
  const decide = useRequestDecision({
    onDone: (action, data) => {
      close();
      if (onChanged) onChanged(action, data);
    },
    onRefused,
  });
  if (!request) return null;
  const busy = decide.isPending;
  const actions = request.can_decide ? (
    <>
      <Button size="sm" onClick={() => setAsking('reject')} disabled={busy}>Reject</Button>
      <Button size="sm" variant="primary" onClick={() => setAsking('approve')} disabled={busy}>Approve</Button>
    </>
  ) : request.can_withdraw ? (
    <Button size="sm" onClick={() => setAsking('withdraw')} disabled={busy}>Withdraw request</Button>
  ) : null;
  const next = request.can_decide
    ? 'Nothing has changed yet. It is done as soon as you approve.'
    : request.can_withdraw
      ? 'Nothing has changed yet. Someone else with the checker or administrator role has to approve it.'
      : 'Nothing has changed yet. A checker or an administrator who did not ask for it has to approve it.';
  return (
    <>
      <Banner tone="warning" title={`Waiting for approval: ${request.kind_label.toLowerCase()}`} actions={actions} wide={wide} className={className}>
        <AskedBy request={request} />{request.summary ? `: ${request.summary}.` : '.'} Reason: {request.reason} {next}
      </Banner>
      <ConfirmDialog
        open={asking === 'approve'} title="Approve this request?"
        message={`${request.summary || request.kind_label}. This is done as soon as you approve, and recorded with your name and ${request.requested_by_name || 'the person who asked'}'s.`}
        confirmLabel="Approve and do it" cancelLabel="Not yet" busy={busy} onConfirm={() => decide.mutate({ request, action: 'approve' })} onCancel={close}
      />
      <ConfirmDialog
        open={asking === 'reject'} title="Reject this request?" destructive
        message="Nothing is changed. The person who asked sees your reason and can ask again."
        confirmLabel="Reject request" cancelLabel="Cancel" busy={busy} confirmDisabled={!reason.trim()}
        onConfirm={() => decide.mutate({ request, action: 'reject', body: { reason: reason.trim() } })} onCancel={close}
      >
        <Field label="Reason" required>
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'withdraw'} title="Withdraw this request?"
        message="Nothing is changed and nobody has to decide. You can ask again later."
        confirmLabel="Withdraw request" cancelLabel="Keep request" busy={busy} onConfirm={() => decide.mutate({ request, action: 'withdraw' })} onCancel={close}
      />
    </>
  );
}
