import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Check } from 'lucide-react';
import { RefusalList, useRequestDecision } from '../../crud/secondApproval.jsx';
import { Avatar, Badge, Banner, Button, Card, ConfirmDialog, DataTable, Field, LinkButton, Textarea } from '../../ui';
import { approvalLabel } from './approvalLabel.js';
import { exactTime, relativeTime } from './relativeTime.js';
import './admin.css';
import './action-requests.css';

/**
 * The part of the approvals inbox for actions that need a second approver (a fee credit note, cancelling a posted
 * fee run, superseding a NAV, deleting a posted import batch, paying a fund distribution). `requests` is the
 * result of usePendingRequests(). A checker or administrator who did not ask approves or rejects here; the person
 * who asked can withdraw. Renders nothing when nothing is waiting.
 */
export function ActionRequests({ requests }) {
  const [asking, setAsking] = useState(null); // { request, action }
  const [reason, setReason] = useState('');
  const close = () => {
    setAsking(null);
    setReason('');
  };
  // An approval that was refused with a list of what is in the way (rows of an import batch that cannot be undone):
  // the list stays on the page, with a link to the object, instead of passing by in a toast.
  const [refusal, setRefusal] = useState(null); // { message, details, request }
  const decide = useRequestDecision({ onDone: close, onRefused: (refused, { request }) => setRefusal({ ...refused, request }) });

  if (requests.error) {
    return (
      <Banner tone="error" title="The actions waiting for a second approver could not be loaded." actions={<Button size="sm" onClick={() => requests.refetch()}>Try again</Button>}>
        Fee credit notes, cancelled fee runs, NAV corrections, deleted imports and distribution payments that wait for approval are missing from this page.
      </Banner>
    );
  }
  const rows = requests.rows;
  const nameOf = (r) => approvalLabel(r.target_label) || `${r.kind_label} ${r.target_id}`;
  const target = (r) => (r.target_path ? <Link to={r.target_path}>{nameOf(r)}</Link> : nameOf(r));
  const refused = refusal ? (
    <Banner
      tone="error" title={`Not done: ${refusal.request.kind_label.toLowerCase()}, ${nameOf(refusal.request)}`} onDismiss={() => setRefusal(null)}
      actions={refusal.request.target_path ? <LinkButton size="sm" to={refusal.request.target_path}>Open</LinkButton> : null}
    >
      <p className="admin-request__refusal">{refusal.message}</p>
      <RefusalList details={refusal.details} className="admin-request__refusal-list" />
    </Banner>
  ) : null;
  // The refused request is closed, so it may have been the last one waiting: the list of rows still has to show.
  if (!rows.length) return refused;

  const current = asking?.request;

  return (
    <>
      {refused}
      <Card title="Actions waiting for a second approver" description="Asked for by one person. Nothing happens until a different checker or administrator approves." flush actions={<Badge tone="warning">{rows.length} waiting</Badge>}>
        <DataTable
          frame={false}
          maxHeight="none"
          rowKey="id"
          caption="Actions waiting for a second approver"
          columns={[
            { key: 'kind_label', label: 'Action', render: (r) => <span className="admin-request__what admin-request__what--action"><strong>{r.kind_label}</strong><span>{target(r)}</span></span> },
            {
              key: 'reason', label: 'What and why', wrap: true, width: '100%',
              render: (r) => <span className="admin-request__what">{r.summary ? <span>{approvalLabel(r.summary)}</span> : null}<span className="admin-request__reason">Reason: {r.reason}</span></span>,
            },
            {
              key: 'requested_by_name', label: 'Asked by', className: 'admin-approvals__extra',
              render: (r) => <span className="admin-actor admin-approvals__who">{r.requested_by_name ? <><Avatar name={r.requested_by_name} size={20} /><span>{r.requested_by_name}</span></> : '—'}</span>,
            },
            { key: 'requested_at', label: 'Asked', className: 'admin-approvals__extra', render: (r) => <span className="admin-approvals__when" title={exactTime(r.requested_at)}>{relativeTime(r.requested_at)}</span> },
            {
              key: 'actions',
              label: <span className="visually-hidden">Decide</span>,
              align: 'right',
              render: (r) => {
                const name = `${r.kind_label.toLowerCase()}, ${nameOf(r)}`;
                if (r.can_decide) {
                  return (
                    <span className="admin-approvals__actions">
                      <Button size="sm" variant="ghost" disabled={decide.isPending} aria-label={`Reject ${name}`} onClick={() => setAsking({ request: r, action: 'reject' })}>Reject</Button>
                      <Button size="sm" className="admin-approvals__approve" icon={Check} disabled={decide.isPending} aria-label={`Approve ${name}`} onClick={() => setAsking({ request: r, action: 'approve' })}>Approve</Button>
                    </span>
                  );
                }
                if (r.can_withdraw) {
                  return (
                    <span className="admin-approvals__actions">
                      <span className="admin-approvals__why">You asked for this</span>
                      <Button size="sm" variant="ghost" disabled={decide.isPending} aria-label={`Withdraw ${name}`} onClick={() => setAsking({ request: r, action: 'withdraw' })}>Withdraw</Button>
                    </span>
                  );
                }
                return r.target_path ? (
                  <span className="admin-approvals__actions">
                    <LinkButton size="sm" variant="ghost" to={r.target_path} aria-label={`Open ${name}`}>Open</LinkButton>
                  </span>
                ) : null;
              },
            },
          ]}
          rows={rows}
        />
      </Card>

      <ConfirmDialog
        open={asking?.action === 'approve'} title={current ? `Approve: ${current.kind_label.toLowerCase()}?` : ''}
        message={current ? `${nameOf(current)}. ${approvalLabel(current.summary) || current.kind_label}. This is done as soon as you approve, and recorded with your name and ${current.requested_by_name || 'the person who asked'}'s.` : ''}
        confirmLabel="Approve and do it" cancelLabel="Not yet" busy={decide.isPending} onConfirm={() => decide.mutate({ request: current, action: 'approve' })} onCancel={close}
      />
      <ConfirmDialog
        open={asking?.action === 'reject'} title="Reject this request?" destructive
        message="Nothing is changed. The person who asked sees your reason and can ask again."
        confirmLabel="Reject request" cancelLabel="Cancel" busy={decide.isPending} confirmDisabled={!reason.trim()}
        onConfirm={() => decide.mutate({ request: current, action: 'reject', body: { reason: reason.trim() } })} onCancel={close}
      >
        <Field label="Reason" required>
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking?.action === 'withdraw'} title="Withdraw this request?"
        message="Nothing is changed and nobody has to decide. You can ask again later."
        confirmLabel="Withdraw request" cancelLabel="Keep request" busy={decide.isPending} onConfirm={() => decide.mutate({ request: current, action: 'withdraw' })} onCancel={close}
      />
    </>
  );
}
