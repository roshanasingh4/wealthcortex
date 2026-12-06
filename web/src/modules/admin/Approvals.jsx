import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { Check, CircleCheck } from 'lucide-react';
import { LinkButton, Avatar, Badge, Button, Card, DataTable, EmptyState, ErrorState, Field, PageHeader, Popover, SkeletonTable, Textarea, useToast } from '../../ui';
import { exactTime, relativeTime } from './relativeTime.js';
import { approvalLabel } from './approvalLabel.js';
import { usePendingRequests } from '../../crud/secondApproval.jsx';
import { ActionRequests } from './ActionRequests.jsx';
import './admin.css';

const NOT_CHECKER = 'Only a checker or an administrator can decide';
const OWN_CHANGE = 'You made this change';

function groupByResource(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.resource)) groups.set(row.resource, { resource: row.resource, label: row.resource_label || row.resource, rows: [] });
    groups.get(row.resource).rows.push(row);
  }
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** The Reject button of one row: a popover that asks for the reason before anything is sent. */
function RejectButton({ name, disabled, why, busy, onReject }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <Popover
      label={`Reject ${name}`}
      align="end"
      width={320}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setReason('');
      }}
      trigger={
        <Button size="sm" variant="ghost" disabled={disabled} title={why || undefined} aria-label={`Reject ${name}`}>
          Reject
        </Button>
      }
    >
      {({ close }) => (
        <form
          className="admin-reject"
          onSubmit={(e) => {
            e.preventDefault();
            if (reason.trim()) onReject(reason.trim());
          }}
        >
          <Field label="Reason" required help="The person who made the change sees this and uses it to correct the record.">
            <Textarea value={reason} onChange={setReason} rows={3} data-autofocus />
          </Field>
          <div className="admin-reject__actions">
            <Button size="sm" variant="ghost" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" type="submit" variant="danger" busy={busy} disabled={!reason.trim()}>
              Reject
            </Button>
          </div>
        </form>
      )}
    </Popover>
  );
}

/** Everything waiting for a checker, across all maker-checker records. */
export function Approvals() {
  const { user } = useAuth();
  const isChecker = hasRole(user, 'checker', 'admin');
  const toast = useToast();
  const queryClient = useQueryClient();

  const pending = useQuery({ queryKey: ['approvals', 'pending'], queryFn: () => api.get('/approvals/pending') });
  const rows = pending.data?.rows;
  const groups = useMemo(() => groupByResource(rows || []), [rows]);
  // Actions that wait for a second approver (credit notes, cancelled fee runs, NAV corrections...) share this inbox.
  const requests = usePendingRequests();

  const decide = useMutation({
    mutationFn: ({ row, action, body }) => api.post(`/${row.resource}/${row.id}/${action}`, body),
    onSuccess: (_data, { row, action }) => {
      queryClient.invalidateQueries({ queryKey: ['approvals'] });
      queryClient.invalidateQueries({ queryKey: ['resource', row.resource] });
      toast.success(`${row.resource_label || 'Record'} ${approvalLabel(row.label) || row.id} ${action === 'approve' ? 'approved' : 'rejected'}`);
    },
    onError: (error) => {
      // Someone else may have decided it already; show what is waiting now.
      queryClient.invalidateQueries({ queryKey: ['approvals'] });
      toast.error(errorMessage(error));
    },
  });

  const header = <PageHeader title="Approvals" description="Changes waiting for a second person. Nothing here is used in processing until it is approved." />;

  if (pending.isPending || requests.isPending) {
    return (
      <>
        {header}
        <SkeletonTable rows={6} columns={4} label="Loading approvals" />
      </>
    );
  }
  if (pending.error) {
    return (
      <>
        {header}
        <ErrorState error={pending.error} title="The approvals could not be loaded" onRetry={pending.refetch} />
      </>
    );
  }
  if (!groups.length) {
    return (
      <>
        {header}
        {/* Always mounted: it keeps the list of what stopped an approval after the request itself has closed. */}
        <div className="admin-approvals"><ActionRequests requests={requests} /></div>
        {requests.rows.length ? null : <EmptyState icon={CircleCheck} title="Nothing is waiting for approval" description="When someone adds or edits a record that needs a second person, it appears here until a checker approves or rejects it." />}
      </>
    );
  }

  const busyWith = (row, action) => decide.isPending && decide.variables.row === row && decide.variables.action === action;
  const total = rows.length;

  return (
    <>
      {header}
      <p className="admin-approvals__count">
        {total === 1 ? '1 change is waiting.' : `${total} changes are waiting.`}
        {!isChecker ? ` ${NOT_CHECKER}, so you can open each record but not approve it.` : ''}
      </p>
      <div className="admin-approvals">
        <ActionRequests requests={requests} />
        {groups.map((group) => (
          <Card key={group.resource} title={group.label} flush actions={<Badge tone="warning">{group.rows.length} waiting</Badge>}>
            <DataTable
              frame={false}
              maxHeight="none"
              rowKey="id"
              caption={`${group.label}: changes waiting for approval`}
              columns={[
                { key: 'label', label: group.label, width: '100%', render: (row) => <Link to={`/r/${row.resource}/${row.id}`}>{approvalLabel(row.label) || `${group.label} ${row.id}`}</Link> },
                {
                  key: 'changed_by', label: 'Changed by', className: 'admin-approvals__extra',
                  render: (row) => <span className="admin-actor admin-approvals__who">{row.changed_by ? <><Avatar name={row.changed_by} size={20} /><span>{row.changed_by}</span></> : '—'}</span>,
                },
                { key: 'updated_at', label: 'Changed', className: 'admin-approvals__extra', render: (row) => <span className="admin-approvals__when" title={exactTime(row.updated_at)}>{relativeTime(row.updated_at)}</span> },
                {
                  key: 'actions',
                  label: <span className="visually-hidden">Decide</span>,
                  align: 'right',
                  render: (row) => {
                    const name = approvalLabel(row.label) || `${group.label} ${row.id}`;
                    // Someone who is not a checker cannot decide anything here (the line above the
                    // cards says so once): the row offers the record, not two dead buttons.
                    if (!isChecker) {
                      return (
                        <span className="admin-approvals__actions">
                          <LinkButton size="sm" variant="ghost" to={`/r/${row.resource}/${row.id}`} aria-label={`Open ${name}`}>Open</LinkButton>
                        </span>
                      );
                    }
                    const why = row.can_decide === false ? OWN_CHANGE : '';
                    return (
                      <span className="admin-approvals__actions">
                        {why ? <span className="admin-approvals__why">{why}</span> : null}
                        <RejectButton name={name} why={why} disabled={Boolean(why) || decide.isPending} busy={busyWith(row, 'reject')} onReject={(reason) => decide.mutate({ row, action: 'reject', body: { reason } })} />
                        <Button size="sm" className="admin-approvals__approve" icon={Check} disabled={Boolean(why) || (decide.isPending && !busyWith(row, 'approve'))} busy={busyWith(row, 'approve')} title={why || undefined} aria-label={`Approve ${name}`} onClick={() => decide.mutate({ row, action: 'approve' })}>
                          Approve
                        </Button>
                      </span>
                    );
                  },
                },
              ]}
              rows={group.rows}
            />
          </Card>
        ))}
      </div>
    </>
  );
}
