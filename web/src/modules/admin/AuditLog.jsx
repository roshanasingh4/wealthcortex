import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { ArrowUpRight, CalendarDays, Database, Download, GitCompareArrows, Hash, ScrollText, SearchX, UserRound, Zap } from 'lucide-react';
import { formatDate, formatDateTime, humanize } from '../../lib/format.js';
import { Avatar, Badge, Button, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, IconButton, KeyValue, LinkButton, NoAccess, NumberInput, PageHeader, Pagination, useToast } from '../../ui';
import { diffAudit, displayValue } from './auditDiff.js';
import { auditRoute, entityLabel } from './auditRoutes.js';
import './admin.css';
import './reviews.css';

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

/** The record an entry is about: a link to its page where it has one (see auditRoutes.js), else its id. */
function RecordLink({ row, resources }) {
  const id = row.entity_id;
  if (id === null || id === undefined) return '—';
  const to = auditRoute(row, resources);
  if (!to) return <span className="mono">{id}</span>;
  return (
    <Link className="admin-record" to={to} onClick={(event) => event.stopPropagation()} aria-label={`Open ${entityLabel(row.entity).toLowerCase()} ${id}`}>
      <span className="mono">{id}</span>
      <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
    </Link>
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
          { label: 'Record', value: `${entityLabel(row.entity)}${row.entity_id !== null && row.entity_id !== undefined ? ` ${row.entity_id}` : ''}` },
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

const NO_FILTERS = { entity: '', action: '', user_id: '', entity_id: '', from: '', to: '' };

export function AuditLog() {
  const { user } = useAuth();
  const canView = hasRole(user, 'admin', 'compliance');
  const isAdmin = hasRole(user, 'admin');
  const [filters, setFilters] = useState(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [open, setOpen] = useState(null);
  const { resources } = useResourceMeta();
  const toast = useToast();
  // The same filters as the list, as a file (the server caps it and says so in the file).
  const exportCsv = useMutation({
    mutationFn: (query) => download('/admin/audit-log.csv', query),
    onError: (error) => toast.error(`The file was not made: ${errorMessage(error)}`),
  });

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
        <NoAccess title="You do not have access to the audit log" reason="Only compliance and administrators can read it." />
      </>
    );
  }

  const set = (key) => (value) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  };
  const filtered = Object.values(filters).some(Boolean);
  const entityOptions = (Array.isArray(entities.data) ? entities.data : []).map((value) => ({ value, label: entityLabel(value) }));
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
        actions={<Button icon={Download} busy={exportCsv.isPending} onClick={() => exportCsv.mutate(Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== '' && v !== null && v !== undefined)))}>Export CSV</Button>}
        onClear={filtered ? () => {
          setFilters(NO_FILTERS);
          setPage(1);
        } : undefined}
      >
        <FilterChip label="Record type" icon={Database} value={filters.entity} onChange={set('entity')} options={entityOptions} />
        <FilterChip label="Action" icon={Zap} value={filters.action} onChange={set('action')} options={actionOptions} />
        <FilterChip label="User" icon={UserRound} value={filters.user_id} onChange={set('user_id')} options={userOptions} />
        <FilterChip label="Record" aria-label="Filter by record number" icon={Hash} valueLabel={filters.entity_id ? String(filters.entity_id) : null} onClear={() => set('entity_id')('')} width={200}>
          <Field label="Record number" help="The number shown in the Record column.">
            <NumberInput integer allowNegative={false} value={filters.entity_id} onChange={(value) => set('entity_id')(value ?? '')} />
          </Field>
        </FilterChip>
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
          { key: 'entity', label: 'Record type', format: (v) => entityLabel(v) },
          { key: 'entity_id', label: 'Record', width: 110, render: (row) => <RecordLink row={row} resources={resources} /> },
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
      <Dialog open={Boolean(open)} onClose={() => setOpen(null)} title="Change details" size="lg" footer={(
          <>
            {open && auditRoute(open, resources) ? <LinkButton variant="ghost" to={auditRoute(open, resources)} iconRight={ArrowUpRight}>Open record</LinkButton> : null}
            <Button onClick={() => setOpen(null)}>Close</Button>
          </>
        )}
      >
        {open ? <AuditChange row={open} /> : null}
      </Dialog>
    </>
  );
}
