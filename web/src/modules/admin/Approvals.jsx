import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { Button, ConfirmDialog, DataTable, EmptyState, ErrorState, Field, PageHeader, Spinner, Textarea, useToast } from '../../ui';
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

/** Everything waiting for a checker, across all maker-checker records. */
export function Approvals() {
  const { user } = useAuth();
  const isChecker = hasRole(user, 'checker', 'admin');
  const toast = useToast();
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(null);
  const [reason, setReason] = useState('');

  const pending = useQuery({ queryKey: ['approvals', 'pending'], queryFn: () => api.get('/approvals/pending') });
  const rows = pending.data?.rows;
  const groups = useMemo(() => groupByResource(rows || []), [rows]);

  const decide = useMutation({
    mutationFn: ({ row, action, body }) => api.post(`/${row.resource}/${row.id}/${action}`, body),
    onSuccess: (_data, { row, action }) => {
      setRejecting(null);
      setReason('');
      queryClient.invalidateQueries({ queryKey: ['approvals'] });
      queryClient.invalidateQueries({ queryKey: ['resource', row.resource] });
      toast.success(`${row.resource_label || 'Record'} ${row.label || row.id} ${action === 'approve' ? 'approved' : 'rejected'}`);
    },
    onError: (error) => {
      setRejecting(null);
      // Someone else may have decided it already; show what is waiting now.
      queryClient.invalidateQueries({ queryKey: ['approvals'] });
      toast.error(errorMessage(error));
    },
  });

  const header = <PageHeader title="Approvals" description="Changes waiting for a second person. Nothing here is used in processing until it is approved." />;

  if (pending.isPending) {
    return (
      <>
        {header}
        <Spinner label="Loading approvals" />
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
        <EmptyState title="Nothing is waiting for approval" description="When someone adds or edits a record that needs a second person, it appears here until a checker approves or rejects it." />
      </>
    );
  }

  const busyWith = (row, action) => decide.isPending && decide.variables.row === row && decide.variables.action === action;
  const total = rows.length;

  return (
    <div className="stack-lg">
      <div>
        {header}
        <p className="admin-approvals__count">
          {total === 1 ? '1 change is waiting.' : `${total} changes are waiting.`}
          {!isChecker ? ` ${NOT_CHECKER}, so you can open each record but not approve it.` : ''}
        </p>
      </div>
      {groups.map((group) => {
        const headingId = `admin-approvals-${group.resource}`;
        return (
          <section key={group.resource} aria-labelledby={headingId}>
            <h2 id={headingId} className="admin-approvals__group">
              {group.label} <span className="admin-approvals__n">{group.rows.length} waiting</span>
            </h2>
            <DataTable
              maxHeight="none"
              rowKey="id"
              columns={[
                { key: 'label', label: group.label, render: (row) => <Link to={`/r/${row.resource}/${row.id}`}>{row.label || `${group.label} ${row.id}`}</Link> },
                { key: 'changed_by', label: 'Changed by', width: 200 },
                { key: 'updated_at', label: 'Changed', format: 'datetime', width: 170 },
                {
                  key: 'actions',
                  label: '',
                  align: 'right',
                  width: 330,
                  render: (row) => {
                    const why = !isChecker ? NOT_CHECKER : row.can_decide === false ? OWN_CHANGE : '';
                    const name = row.label || `${group.label} ${row.id}`;
                    return (
                      <span className="admin-approvals__actions">
                        {why ? <span className="muted">{why}</span> : null}
                        <Button size="sm" disabled={Boolean(why) || decide.isPending} title={why || undefined} aria-label={`Reject ${name}`} onClick={() => setRejecting(row)}>
                          Reject
                        </Button>
                        <Button size="sm" disabled={Boolean(why) || (decide.isPending && !busyWith(row, 'approve'))} busy={busyWith(row, 'approve')} title={why || undefined} aria-label={`Approve ${name}`} onClick={() => decide.mutate({ row, action: 'approve' })}>
                          Approve
                        </Button>
                      </span>
                    );
                  },
                },
              ]}
              rows={group.rows}
            />
          </section>
        );
      })}

      <ConfirmDialog
        open={Boolean(rejecting)}
        title={rejecting ? `Reject ${rejecting.label || `${rejecting.resource_label} ${rejecting.id}`}?` : ''}
        confirmLabel="Reject"
        cancelLabel="Cancel"
        destructive
        busy={decide.isPending}
        confirmDisabled={!reason.trim()}
        onConfirm={() => decide.mutate({ row: rejecting, action: 'reject', body: { reason: reason.trim() } })}
        onCancel={() => {
          setRejecting(null);
          setReason('');
        }}
      >
        <Field label="Reason" required help="The person who made the change sees this and uses it to correct the record.">
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </ConfirmDialog>
    </div>
  );
}
