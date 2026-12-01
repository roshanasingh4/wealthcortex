import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { CalendarRange, Plus, SearchX, Split } from 'lucide-react';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Badge, DataTable, DateInput, Field, FilterBar, FilterChip, LinkButton, PageHeader, Pagination, RefPicker } from '../../ui';
import { KINDS, STATUSES, termsSummary } from './kinds.js';
import { ActionStatus, KindBadge } from './status.jsx';
import './corporate-actions.css';

const NO_FILTERS = { kind: '', status: '', security_id: null, from: '', to: '' };

function datesLabel({ from, to }) {
  if (from && to) return `${formatDate(from)} to ${formatDate(to)}`;
  if (from) return `from ${formatDate(from)}`;
  if (to) return `until ${formatDate(to)}`;
  return undefined;
}

/** Every corporate action, newest first, filtered by kind, status, security and date. */
export function CorporateActions() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [filters, setFilters] = useState(NO_FILTERS);
  // Only what the security chip shows; the filter itself is the id.
  const [securityLabel, setSecurityLabel] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const set = (patch) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  };
  const params = { ...filters, page, pageSize };
  const list = useQuery({
    queryKey: ['corporate-actions', 'search', params],
    queryFn: () => api.get('/corporate-actions/search', params),
    placeholderData: keepPreviousData,
  });
  const filtered = Object.keys(NO_FILTERS).some((k) => filters[k] !== NO_FILTERS[k]);
  const canWrite = hasRole(user, 'admin', 'operations');
  const newButton = canWrite ? <LinkButton to="/corporate-actions/new" variant="primary" icon={Plus}>New corporate action</LinkButton> : null;

  return (
    <>
      <PageHeader
        title="Corporate actions"
        description="Dividends, bonuses, splits and other events: defined once per security, approved, then applied to every account that holds it."
        actions={newButton}
      />
      <FilterBar aria-label="Filters" onClear={filtered ? () => { setFilters(NO_FILTERS); setSecurityLabel(''); setPage(1); } : undefined}>
        <FilterChip label="Kind" value={filters.kind} onChange={(kind) => set({ kind })} options={KINDS} />
        <FilterChip label="Status" value={filters.status} onChange={(status) => set({ status })} options={STATUSES} />
        <FilterChip label="Security" valueLabel={filters.security_id ? securityLabel || `#${filters.security_id}` : undefined} width={320}
          onClear={() => { set({ security_id: null }); setSecurityLabel(''); }}>
          {({ close }) => (
            <RefPicker aria-label="Security" placeholder="Search securities" resource="securities" value={filters.security_id} label={securityLabel || undefined}
              onChange={(id, option) => { set({ security_id: id }); setSecurityLabel(option?.label || ''); if (id) close(); }} />
          )}
        </FilterChip>
        <FilterChip label="Dates" icon={CalendarRange} valueLabel={datesLabel(filters)} width={260} onClear={() => set({ from: '', to: '' })}>
          <div className="corporate-actions-dates">
            <Field label="From"><DateInput value={filters.from} max={filters.to || undefined} onChange={(from) => set({ from })} /></Field>
            <Field label="To"><DateInput value={filters.to} min={filters.from || undefined} onChange={(to) => set({ to })} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Corporate actions"
        columns={[
          { key: 'ex_date', label: 'Ex-date', width: 116, render: (row) => <span className="num">{formatDate(row.ex_date || row.record_date || row.effective_date || row.payment_date)}</span> },
          { key: 'kind_label', label: 'Kind', width: 210, render: (row) => <KindBadge kind={row.kind} label={row.kind_label} /> },
          { key: 'security_name', label: 'Security', render: (row) => <span className="corporate-actions-security"><span className="mono">{row.security_code}</span>{row.security_name}</span> },
          { key: 'terms', label: 'Terms', render: (row) => termsSummary(row) || '—' },
          { key: 'posting_date', label: 'Posts on', format: 'date', width: 116 },
          { key: 'status', label: 'Status', width: 160, render: (row) => <ActionStatus row={row} /> },
          { key: 'accounts_applied', label: 'Accounts applied', align: 'right', width: 170, render: (row) => <Applied row={row} /> },
        ]}
        rows={list.data?.rows}
        rowKey="id"
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/corporate-actions/${row.id}`)}
        empty={filtered
          ? { icon: SearchX, title: 'No corporate actions match these filters', description: 'Widen the dates or clear a filter.' }
          : { icon: Split, title: 'No corporate actions yet', description: 'Create one when a company you hold announces a dividend, bonus, split or other event.', action: newButton }}
        footer={<Pagination page={page} pageSize={pageSize} total={list.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
      />
    </>
  );
}

function Applied({ row }) {
  if (!row.accounts_applied && !row.accounts_failed) return '—';
  return (
    <span className="corporate-actions-applied">
      {row.accounts_failed ? <Badge tone="negative">{row.accounts_failed} failed</Badge> : null}
      <span className="num">{row.accounts_applied}</span>
    </span>
  );
}
