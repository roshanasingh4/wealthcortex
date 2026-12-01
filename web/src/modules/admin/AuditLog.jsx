import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime, humanize } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, EmptyState, KeyValue, PageHeader, Pagination, Select, Toolbar } from '../../ui';
import { diffAudit, displayValue } from './auditDiff.js';
import './admin.css';

// The actions the server records today. The filter still works for any other
// action name, but it has to be offered here to be picked.
const ACTIONS = ['create', 'update', 'delete', 'approve', 'reject', 'reset_password', 'unlock', 'set_scopes'].map((value) => ({ value, label: humanize(value) }));

const who = (row) => row.user_name || row.user_login || (row.user_id ? `User ${row.user_id}` : 'System');

const INTRO = {
  create: 'This record was created with these values.',
  update: 'Only the fields that changed are listed.',
  delete: 'This record was deleted. These were its last values.',
};

/** The before and after of one audit entry, as a list of changed fields. */
export function AuditChange({ row }) {
  const { kind, changes } = diffAudit(row.before, row.after);
  return (
    <div className="stack">
      <KeyValue
        columns={2}
        items={[
          { label: 'When', value: formatDateTime(row.at) },
          { label: 'Who', value: who(row) },
          { label: 'Record', value: `${humanize(row.entity)}${row.entity_id !== null && row.entity_id !== undefined ? ` ${row.entity_id}` : ''}` },
          { label: 'Action', value: humanize(row.action) },
        ]}
      />
      {kind === 'none' ? (
        <p className="muted">No field values were recorded for this action.</p>
      ) : !changes.length ? (
        <p className="muted">{kind === 'update' ? 'The record was saved without changing any field.' : 'No field values were recorded.'}</p>
      ) : (
        <>
          <p className="muted">{INTRO[kind]}</p>
          <table className="admin-diff">
            <thead>
              <tr>
                <th scope="col">Field</th>
                {kind !== 'create' ? <th scope="col">{kind === 'delete' ? 'Value when deleted' : 'Before'}</th> : null}
                {kind !== 'delete' ? <th scope="col">{kind === 'create' ? 'Value' : 'After'}</th> : null}
              </tr>
            </thead>
            <tbody>
              {changes.map((change) => (
                <tr key={change.field}>
                  <th scope="row">{humanize(change.field)}</th>
                  {kind !== 'create' ? <td className={kind === 'update' ? 'admin-diff__old' : undefined}>{displayValue(change.before)}</td> : null}
                  {kind !== 'delete' ? <td>{displayValue(change.after)}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

const NO_FILTERS = { entity: '', action: '', user_id: '', from: '', to: '' };

export function AuditLog() {
  const { user } = useAuth();
  const canView = hasRole(user, 'admin', 'compliance');
  const isAdmin = hasRole(user, 'admin');
  const [filters, setFilters] = useState(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [open, setOpen] = useState(null);

  const entities = useQuery({ queryKey: ['admin', 'audit-log', 'entities'], queryFn: () => api.get('/admin/audit-log/entities'), enabled: canView });
  // The list of users is for administrators only, so only they can filter by user.
  const users = useQuery({ queryKey: ['admin', 'users', { q: '' }], queryFn: () => api.get('/admin/users'), enabled: isAdmin });
  const params = { ...filters, page, pageSize };
  const log = useQuery({
    queryKey: ['admin', 'audit-log', params],
    queryFn: () => api.get('/admin/audit-log', params),
    enabled: canView,
    placeholderData: (previous) => previous,
  });

  if (!canView) {
    return (
      <>
        <PageHeader title="Audit log" />
        <EmptyState title="Only administrators and compliance can read the audit log" description="Ask an administrator if you need to see who changed a record." />
      </>
    );
  }

  const set = (key) => (value) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  };
  const filtered = Object.values(filters).some(Boolean);
  const entityOptions = (Array.isArray(entities.data) ? entities.data : []).map((value) => ({ value, label: humanize(value) }));
  const userOptions = (users.data?.rows || []).map((u) => ({ value: u.id, label: u.name ? `${u.name} (${u.login})` : u.login }));

  return (
    <>
      <PageHeader title="Audit log" description="Every change to a record: who made it, when, and what it was before and after." />
      <Toolbar>
        <Select aria-label="Filter by record type" placeholder="Record type: any" value={filters.entity} onChange={set('entity')} options={entityOptions} />
        <Select aria-label="Filter by action" placeholder="Action: any" value={filters.action} onChange={set('action')} options={ACTIONS} />
        {isAdmin ? <Select aria-label="Filter by user" placeholder="User: anyone" value={filters.user_id} onChange={set('user_id')} options={userOptions} /> : null}
        <label className="admin-daterange">
          <span>From</span>
          <DateInput value={filters.from} max={filters.to || undefined} onChange={set('from')} />
        </label>
        <label className="admin-daterange">
          <span>To</span>
          <DateInput value={filters.to} min={filters.from || undefined} onChange={set('to')} />
        </label>
        {filtered ? (
          <Button
            variant="quiet"
            size="sm"
            onClick={() => {
              setFilters(NO_FILTERS);
              setPage(1);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </Toolbar>
      <DataTable
        columns={[
          { key: 'at', label: 'When', format: 'datetime', width: 170 },
          { key: 'user_name', label: 'Who', render: who },
          { key: 'entity', label: 'Record type', format: (v) => humanize(v) },
          { key: 'entity_id', label: 'Record id', width: 110 },
          { key: 'action', label: 'Action', format: (v) => humanize(v), width: 160 },
        ]}
        rows={log.data?.rows}
        loading={log.isPending}
        error={log.error}
        onRetry={log.refetch}
        onRowClick={setOpen}
        empty={filtered ? { title: 'No changes match these filters', description: 'Widen the dates or clear a filter.' } : { title: 'Nothing has been recorded yet', description: 'Changes appear here as soon as someone adds or edits a record.' }}
      />
      <Pagination
        page={page}
        pageSize={pageSize}
        total={log.data?.total}
        onPageChange={setPage}
        onPageSizeChange={(size) => {
          setPageSize(size);
          setPage(1);
        }}
      />
      <Dialog open={Boolean(open)} onClose={() => setOpen(null)} title="Change details" size="lg" footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
        {open ? <AuditChange row={open} /> : null}
      </Dialog>
    </>
  );
}
