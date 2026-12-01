import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, DataTable, DateInput, LinkButton, PageHeader, Pagination, RefPicker, Select, Toolbar, ToolbarSpacer } from '../../ui';
import { KINDS, STATUSES, termsSummary } from './kinds.js';
import { ActionStatus } from './status.jsx';
import './corporate-actions.css';

const NO_FILTERS = { kind: '', status: '', security_id: null, from: '', to: '' };

/** Every corporate action, newest first, filtered by kind, status, security and date. */
export function CorporateActions() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [filters, setFilters] = useState(NO_FILTERS);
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

  return (
    <>
      <PageHeader
        title="Corporate actions"
        description="Dividends, bonuses, splits, mergers and redemptions: defined once per security, approved, then applied to every account that holds it."
        actions={canWrite ? <LinkButton to="/corporate-actions/new" variant="primary">New corporate action</LinkButton> : null}
      />
      <Toolbar>
        <Select aria-label="Filter by kind" placeholder="Kind: any" value={filters.kind} onChange={(kind) => set({ kind })} options={KINDS} />
        <Select aria-label="Filter by status" placeholder="Status: any" value={filters.status} onChange={(status) => set({ status })} options={STATUSES} />
        <RefPicker className="corporate-actions__security" aria-label="Filter by security" placeholder="Security: any" resource="securities" value={filters.security_id} onChange={(id) => set({ security_id: id })} />
        <DateInput aria-label="From date" value={filters.from} max={filters.to || undefined} onChange={(from) => set({ from })} />
        <DateInput aria-label="To date" value={filters.to} min={filters.from || undefined} onChange={(to) => set({ to })} />
        <ToolbarSpacer />
        {filtered ? <Button variant="quiet" onClick={() => { setFilters(NO_FILTERS); setPage(1); }}>Clear filters</Button> : null}
      </Toolbar>
      <DataTable
        columns={[
          { key: 'ex_date', label: 'Ex-date', width: 120, render: (row) => <span className="num">{formatDate(row.ex_date || row.record_date || row.effective_date || row.payment_date)}</span> },
          { key: 'kind_label', label: 'Kind' },
          { key: 'security_name', label: 'Security', render: (row) => `${row.security_code} ${row.security_name}` },
          { key: 'terms', label: 'Terms', render: (row) => termsSummary(row) || '—' },
          { key: 'posting_date', label: 'Posts on', format: 'date', width: 120 },
          { key: 'status', label: 'Status', width: 170, render: (row) => <ActionStatus row={row} /> },
          { key: 'accounts_applied', label: 'Accounts applied', align: 'right', width: 140, render: (row) => <Applied row={row} /> },
        ]}
        rows={list.data?.rows}
        rowKey="id"
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/corporate-actions/${row.id}`)}
        empty={filtered
          ? { title: 'No corporate actions match these filters', description: 'Widen the dates or clear a filter.' }
          : { title: 'No corporate actions yet', description: 'Create one when a company you hold announces a dividend, bonus, split or other event.' }}
      />
      <Pagination page={page} pageSize={pageSize} total={list.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />
    </>
  );
}

function Applied({ row }) {
  if (!row.accounts_applied && !row.accounts_failed) return '—';
  return (
    <span className="num">
      {row.accounts_applied}
      {row.accounts_failed ? <span className="corporate-actions__error">, {row.accounts_failed} failed</span> : null}
    </span>
  );
}
