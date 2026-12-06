// Parameter changes: who changed which parameter, from what to what. Read from the audit log.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CalendarDays, History, SearchX, UserRound } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { Avatar, DataTable, DateInput, Field, FilterBar, FilterChip, LinkButton, PageHeader, Pagination, SearchInput } from '../../ui';
import './admin.css';
import './reviews.css';

const NO_FILTERS = { q: '', user_id: '', from: '', to: '' };
const shown = (value) => (value === null || value === undefined || value === '' ? <span className="admin-quiet">empty</span> : String(value));

export function ParameterHistory() {
  const [filters, setFilters] = useState(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const users = useQuery({ queryKey: ['admin', 'users', 'lookup'], queryFn: () => api.get('/admin/users/lookup') });
  const params = { ...filters, q: filters.q.trim(), page, pageSize };
  const history = useQuery({ queryKey: ['admin', 'parameter-history', params], queryFn: () => api.get('/admin/parameter-history', params), placeholderData: (previous) => previous });
  const set = (key) => (value) => { setFilters((current) => ({ ...current, [key]: value ?? '' })); setPage(1); };
  const filtered = Object.values(filters).some(Boolean);
  const userOptions = (Array.isArray(users.data) ? users.data : []).map((u) => ({ value: u.id, label: u.label || u.login }));
  const range = filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : 'Start'} to ${filters.to ? formatDate(filters.to) : 'today'}` : null;
  return (
    <>
      <PageHeader title="Parameter changes" description="Every change to a parameter value: who made it, when, and the value before and after."
        actions={<LinkButton to="/admin/parameters">Parameters</LinkButton>} />
      <FilterBar aria-label="Filters" onClear={filtered ? () => { setFilters(NO_FILTERS); setPage(1); } : undefined}>
        <SearchInput className="admin-search" aria-label="Search parameters" placeholder="Search by parameter, area or description" value={filters.q} onChange={set('q')} />
        <FilterChip label="User" icon={UserRound} value={filters.user_id} onChange={set('user_id')} options={userOptions} />
        <FilterChip label="Date" aria-label="Filter by date" icon={CalendarDays} valueLabel={range} onClear={() => { setFilters((current) => ({ ...current, from: '', to: '' })); setPage(1); }} width={240}>
          <div className="admin-daterange">
            <Field label="From"><DateInput value={filters.from} max={filters.to || undefined} onChange={set('from')} /></Field>
            <Field label="To"><DateInput value={filters.to} min={filters.from || undefined} onChange={set('to')} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Parameter changes"
        columns={[
          { key: 'at', label: 'When', format: 'datetime', width: 170 },
          { key: 'key', label: 'Parameter', render: (row) => (
            <span className="admin-paramkey">
              <span className="mono">{row.key || `Parameter ${row.parameter_id}`}</span>
              {row.description ? <span className="admin-quiet">{row.description}</span> : null}
            </span>
          ) },
          { key: 'category', label: 'Area', width: 140 },
          { key: 'new_value', label: 'Change', render: (row) => (
            <span className="admin-paramchange" aria-label={`From ${row.old_value ?? 'empty'} to ${row.new_value ?? 'empty'}`}>
              <span className="admin-paramchange__old">{shown(row.old_value)}</span>
              <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
              <span className="admin-paramchange__new">{shown(row.new_value)}</span>
            </span>
          ) },
          { key: 'user_name', label: 'Who', width: 200, render: (row) => {
            const name = row.user_name || row.user_login || 'System';
            return <span className="admin-actor"><Avatar name={name} size={20} /><span>{name}</span></span>;
          } },
        ]}
        rows={history.data?.rows}
        loading={history.isPending}
        error={history.error}
        onRetry={history.refetch}
        empty={filtered
          ? { icon: SearchX, title: 'No changes match these filters', description: 'Widen the dates or clear a filter.' }
          : { icon: History, title: 'No parameter has been changed yet', description: 'Changes appear here as soon as an administrator saves a new value.' }}
        footer={<Pagination page={page} pageSize={pageSize} total={history.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
      />
    </>
  );
}
