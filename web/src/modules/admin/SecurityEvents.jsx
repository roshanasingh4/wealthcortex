import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, SearchX, ShieldCheck, UserRound, Zap } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime, humanize } from '../../lib/format.js';
import { Avatar, Badge, Button, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, KeyValue, PageHeader, Pagination } from '../../ui';
import './admin.css';

// What the server records (server/src/lib/security.js). A kind it adds later still shows, in grey.
const KINDS = {
  login_failed: { label: 'Sign-in failed', tone: 'warning' },
  login_locked: { label: 'User locked', tone: 'negative' },
  rate_limited: { label: 'Rate limited', tone: 'negative' },
  permission_denied: { label: 'Permission denied', tone: 'warning' },
  password_change_failed: { label: 'Password change failed', tone: 'warning' },
};
const KIND_OPTIONS = Object.entries(KINDS).map(([value, { label }]) => ({ value, label }));

const REASONS = {
  unknown_login: 'No user has this login',
  wrong_password: 'Wrong password',
  inactive: 'The user is inactive',
  locked: 'The user was locked',
  wrong_current_password: 'Wrong current password',
  login_ip: 'Too many sign-in attempts from this address',
  login_name: 'Too many sign-in attempts for this login',
  change_password: 'Too many password changes',
};

/** A security event kind as a badge. */
export function KindBadge({ kind }) {
  const known = KINDS[kind];
  return <Badge tone={known ? known.tone : 'neutral'}>{known ? known.label : humanize(kind)}</Badge>;
}

// A sign-in can fail for a login nobody has, so the login typed is shown when there is no user.
const who = (row) => row.user_name || row.login || (row.user_id ? `User ${row.user_id}` : null);

/** One plain line for what happened, from the event's detail. */
export function eventSummary(row) {
  const detail = row.detail && typeof row.detail === 'object' ? row.detail : {};
  if (detail.reason) return REASONS[detail.reason] || humanize(detail.reason);
  if (detail.kind) return REASONS[detail.kind] || humanize(detail.kind);
  if (detail.failed_logins) return `Locked after ${detail.failed_logins} failed sign-ins`;
  if (detail.message) return detail.message;
  return '—';
}

function Actor({ row }) {
  const name = who(row);
  if (!name) return <span className="admin-quiet">Not signed in</span>;
  return (
    <span className="admin-actor">
      <Avatar name={name} size={20} />
      <span>{name}</span>
    </span>
  );
}

const Request = ({ row }) => (row.path ? <span className="mono admin-request">{row.method ? `${row.method} ` : ''}{row.path}</span> : '—');

const NO_FILTERS = { kind: '', user_id: '', from: '', to: '' };

/**
 * Failed sign-ins, lockouts, rate limits and refused actions, newest first
 * (GET /api/admin/security-events; administrators and compliance). Append-only on the
 * server: there is nothing to edit here.
 */
export function SecurityEvents() {
  const [filters, setFilters] = useState(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [open, setOpen] = useState(null);

  const users = useQuery({ queryKey: ['admin', 'users', 'lookup'], queryFn: () => api.get('/admin/users/lookup') });
  const params = { ...filters, page, pageSize };
  const events = useQuery({
    queryKey: ['admin', 'security-events', params],
    queryFn: () => api.get('/admin/security-events', params),
    placeholderData: (previous) => previous,
  });

  const set = (key) => (value) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  };
  const filtered = Object.values(filters).some(Boolean);
  const userOptions = (Array.isArray(users.data) ? users.data : []).map((u) => ({ value: u.id, label: u.label || u.login }));
  const range = filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : 'Start'} to ${filters.to ? formatDate(filters.to) : 'today'}` : null;

  return (
    <>
      <PageHeader title="Security events" description="Failed sign-ins, lockouts, rate limits and actions the server refused: who tried, from where, and what." />
      <FilterBar
        aria-label="Filters"
        onClear={filtered ? () => {
          setFilters(NO_FILTERS);
          setPage(1);
        } : undefined}
      >
        <FilterChip label="Event" icon={Zap} value={filters.kind} onChange={set('kind')} options={KIND_OPTIONS} />
        <FilterChip label="User" icon={UserRound} value={filters.user_id} onChange={set('user_id')} options={userOptions} />
        <FilterChip label="Date" aria-label="Filter by date" icon={CalendarDays} valueLabel={range} onClear={() => { setFilters((current) => ({ ...current, from: '', to: '' })); setPage(1); }} width={240}>
          <div className="admin-daterange">
            <Field label="From"><DateInput value={filters.from} max={filters.to || undefined} onChange={set('from')} /></Field>
            <Field label="To"><DateInput value={filters.to} min={filters.from || undefined} onChange={set('to')} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Security events"
        columns={[
          { key: 'at', label: 'When', format: 'datetime', width: 170 },
          { key: 'kind', label: 'Event', width: 190, format: (v) => <KindBadge kind={v} /> },
          { key: 'user_name', label: 'Who', render: (row) => <Actor row={row} /> },
          { key: 'summary', label: 'What happened', render: (row) => eventSummary(row), truncate: true },
          { key: 'path', label: 'Request', render: (row) => <Request row={row} />, truncate: true },
          { key: 'ip', label: 'Address', width: 140, mono: true },
        ]}
        rows={events.data?.rows}
        loading={events.isPending}
        error={events.error}
        onRetry={events.refetch}
        onRowClick={setOpen}
        empty={filtered
          ? { icon: SearchX, title: 'No events match these filters', description: 'Widen the dates or clear a filter.' }
          : { icon: ShieldCheck, title: 'Nothing has been refused', description: 'Failed sign-ins and refused actions appear here as they happen.' }}
        footer={(
          <Pagination
            page={page}
            pageSize={pageSize}
            total={events.data?.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        )}
      />
      <Dialog open={Boolean(open)} onClose={() => setOpen(null)} title="Event details" size="md" footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
        {open ? (
          <KeyValue
            columns={2}
            items={[
              { label: 'When', value: formatDateTime(open.at) },
              { label: 'Event', value: <KindBadge kind={open.kind} /> },
              { label: 'User', value: open.user_name || (open.user_id ? `User ${open.user_id}` : 'Not signed in') },
              { label: 'Login typed', value: open.login, mono: Boolean(open.login) },
              { label: 'What happened', value: eventSummary(open) },
              { label: 'Address', value: open.ip, mono: Boolean(open.ip) },
              { label: 'Request', value: <Request row={open} /> },
            ]}
          />
        ) : null}
      </Dialog>
    </>
  );
}
