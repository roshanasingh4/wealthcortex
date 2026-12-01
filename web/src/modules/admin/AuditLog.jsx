import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { CalendarDays, Database, GitCompareArrows, ScrollText, SearchX, ShieldAlert, UserRound, Zap } from 'lucide-react';
import { formatDate, formatDateTime, humanize } from '../../lib/format.js';
import { Avatar, Badge, Button, DataTable, DateInput, Dialog, EmptyState, Field, FilterBar, FilterChip, IconButton, KeyValue, PageHeader, Pagination } from '../../ui';
import { diffAudit, displayValue } from './auditDiff.js';
import './admin.css';

// Offered until the server's list of recorded actions arrives (GET /admin/audit-log/actions), and if it cannot be read.
const COMMON_ACTIONS = ['create', 'update', 'delete', 'approve', 'reject'];

const who = (row) => row.user_name || row.user_login || (row.user_id ? `User ${row.user_id}` : 'System');

const INTRO = {
  create: 'This record was created with these values.',
  update: 'Only the fields that changed are listed.',
  delete: 'This record was deleted. These were its last values.',
};

const ACTION_TONES = { create: 'positive', approve: 'positive', update: 'info', delete: 'negative', reject: 'negative' };

/** An audit action as a badge: green for create and approve, blue for update, red for delete and reject. */
export function ActionBadge({ action }) {
  return <Badge tone={ACTION_TONES[action] || 'neutral'}>{humanize(action)}</Badge>;
}

function Actor({ row }) {
  const name = who(row);
  return (
    <span className="admin-actor">
      <Avatar name={name} size={20} />
      <span>{name}</span>
    </span>
  );
}

/** The before and after of one audit entry, as a list of changed fields. */
export function AuditChange({ row }) {
  const { kind, changes } = diffAudit(row.before, row.after);
  return (
    <div className="admin-change">
      <KeyValue
        columns={4}
        className="admin-change__facts"
        items={[
          { label: 'When', value: formatDateTime(row.at) },
          { label: 'Who', value: who(row) },
          { label: 'Record', value: `${humanize(row.entity)}${row.entity_id !== null && row.entity_id !== undefined ? ` ${row.entity_id}` : ''}` },
          { label: 'Action', value: <ActionBadge action={row.action} /> },
        ]}
      />
      {kind === 'none' ? (
        <p className="admin-quiet">No field values were recorded for this action.</p>
      ) : !changes.length ? (
        <p className="admin-quiet">{kind === 'update' ? 'The record was saved without changing any field.' : 'No field values were recorded.'}</p>
      ) : (
        <>
          <p className="admin-quiet">{INTRO[kind]}</p>
          <div className="admin-diff">
            <table>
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
                    {kind !== 'delete' ? <td className={kind === 'update' ? 'admin-diff__new' : undefined}>{displayValue(change.after)}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
  // Names only, readable by compliance as well as administrators.
  const users = useQuery({ queryKey: ['admin', 'users', 'lookup'], queryFn: () => api.get('/admin/users/lookup'), enabled: canView });
  // The actions actually recorded, for the chosen record type when there is one.
  const actions = useQuery({ queryKey: ['admin', 'audit-log', 'actions', filters.entity || null], queryFn: () => api.get('/admin/audit-log/actions', { entity: filters.entity || undefined }), enabled: canView });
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
        <EmptyState icon={ShieldAlert} title="Only administrators and compliance can read the audit log" description="Ask an administrator if you need to see who changed a record." />
      </>
    );
  }

  const set = (key) => (value) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  };
  const filtered = Object.values(filters).some(Boolean);
  const entityOptions = (Array.isArray(entities.data) ? entities.data : []).map((value) => ({ value, label: humanize(value) }));
  const userOptions = (Array.isArray(users.data) ? users.data : []).map((u) => ({ value: u.id, label: u.label || u.login }));
  const actionNames = Array.isArray(actions.data) && actions.data.length ? actions.data : COMMON_ACTIONS;
  // Keep the chosen action in the list even when the record type just picked has no such action.
  const actionOptions = [...new Set([...actionNames, ...(filters.action ? [filters.action] : [])])].map((value) => ({ value, label: humanize(value) }));
  const range = filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : 'Start'} to ${filters.to ? formatDate(filters.to) : 'today'}` : null;

  return (
    <>
      <PageHeader title="Audit log" description="Every change to a record: who made it, when, and what it was before and after." />
      <FilterBar
        aria-label="Filters"
        onClear={filtered ? () => {
          setFilters(NO_FILTERS);
          setPage(1);
        } : undefined}
      >
        <FilterChip label="Record type" icon={Database} value={filters.entity} onChange={set('entity')} options={entityOptions} />
        <FilterChip label="Action" icon={Zap} value={filters.action} onChange={set('action')} options={actionOptions} />
        <FilterChip label="User" icon={UserRound} value={filters.user_id} onChange={set('user_id')} options={userOptions} />
        <FilterChip label="Date" aria-label="Filter by date" icon={CalendarDays} valueLabel={range} onClear={() => { setFilters((current) => ({ ...current, from: '', to: '' })); setPage(1); }} width={240}>
          <div className="admin-daterange">
            <Field label="From"><DateInput value={filters.from} max={filters.to || undefined} onChange={set('from')} /></Field>
            <Field label="To"><DateInput value={filters.to} min={filters.from || undefined} onChange={set('to')} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Audit log"
        columns={[
          { key: 'at', label: 'When', format: 'datetime', width: 170 },
          { key: 'user_name', label: 'Who', render: (row) => <Actor row={row} /> },
          { key: 'action', label: 'Action', width: 180, format: (v) => <ActionBadge action={v} /> },
          { key: 'entity', label: 'Record type', format: (v) => humanize(v) },
          { key: 'entity_id', label: 'Record id', width: 110, mono: true },
        ]}
        rows={log.data?.rows}
        loading={log.isPending}
        error={log.error}
        onRetry={log.refetch}
        onRowClick={setOpen}
        rowActions={(row) => <IconButton size="sm" icon={GitCompareArrows} label={`Compare before and after, change ${row.id}`} tooltip={false} onClick={() => setOpen(row)} />}
        empty={filtered
          ? { icon: SearchX, title: 'No changes match these filters', description: 'Widen the dates or clear a filter.' }
          : { icon: ScrollText, title: 'Nothing has been recorded yet', description: 'Changes appear here as soon as someone adds or edits a record.' }}
        footer={(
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
        )}
      />
      <Dialog open={Boolean(open)} onClose={() => setOpen(null)} title="Change details" size="lg" footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
        {open ? <AuditChange row={open} /> : null}
      </Dialog>
    </>
  );
}
