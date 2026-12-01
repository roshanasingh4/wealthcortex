import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, lookup } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { formatQty } from '../lib/format.js';
import { DataTable, EmptyState, ErrorState, LinkButton, PageHeader, Pagination, RefPicker, Select, Spinner, TextInput, Toolbar } from '../ui';
import { useResourceMeta } from './useResourceMeta.js';
import './crud.css';

const HIDDEN_IN_LIST = new Set(['textarea', 'json']);
const FILTERABLE = new Set(['select', 'ref', 'boolean']);
const APPROVAL_OPTIONS = [
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
];
const YES_NO = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

/** The label the server may have joined onto the row for a ref field, if any. */
function embeddedRefLabel(row, field) {
  const base = field.name.replace(/_id$/, '');
  return row[`${field.name}_label`] ?? row[`${base}_label`] ?? row[`${base}_name`] ?? null;
}

function useRefLabels(fields) {
  const resources = [...new Set(fields.filter((f) => f.type === 'ref' && f.resource).map((f) => f.resource))];
  const results = useQueries({
    queries: resources.map((resource) => ({
      queryKey: ['resource', resource, 'lookup-all'],
      queryFn: () => lookup(resource, '', { pageSize: 500 }),
      staleTime: 5 * 60 * 1000,
    })),
  });
  const maps = {};
  resources.forEach((resource, index) => {
    maps[resource] = new Map((results[index].data || []).map((option) => [String(option.id), option.label]));
  });
  return maps;
}

function columnFor(field, refLabels) {
  const column = { key: field.name, label: field.label || field.name, sortable: true };
  switch (field.type) {
    case 'integer':
      return { ...column, align: 'right', format: (v) => formatQty(v, { maxDecimals: 0 }) };
    case 'decimal':
      // Keep the scale the server sends so the decimal points line up down the column.
      return { ...column, align: 'right', format: (v) => formatQty(v, { maxDecimals: 8, minDecimals: Math.min(8, (String(v ?? '').split('.')[1] || '').length) }) };
    case 'date':
      return { ...column, format: 'date' };
    case 'boolean':
      return { ...column, format: 'boolean' };
    case 'select':
      return {
        ...column,
        format: (v) => {
          const hit = (field.options || []).find((option) => String(option.value) === String(v));
          return hit ? hit.label : v ?? '—';
        },
      };
    case 'ref':
      return {
        ...column,
        sortable: false,
        render: (row) => {
          const id = row[field.name];
          if (id === null || id === undefined) return '—';
          return embeddedRefLabel(row, field) ?? (refLabels[field.resource] && refLabels[field.resource].get(String(id))) ?? `#${id}`;
        },
      };
    default:
      return column;
  }
}

/** List screen for any CRUD resource, at /r/:resource. Filters, sort and page live in the URL. */
export function ResourceList() {
  const { resource: name } = useParams();
  const { resource, isLoading: metaLoading, error: metaError, refetch: refetchMeta } = useResourceMeta(name);
  const { user } = useAuth();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();

  const fields = useMemo(() => (resource ? resource.fields || [] : []), [resource]);
  const listFields = useMemo(() => fields.filter((f) => f.list !== false && !HIDDEN_IN_LIST.has(f.type)), [fields]);
  const filterFields = useMemo(() => fields.filter((f) => FILTERABLE.has(f.type)), [fields]);
  const refLabels = useRefLabels(listFields);

  const page = Math.max(1, Number(search.get('page')) || 1);
  const pageSize = Number(search.get('pageSize')) || 50;
  const sort = search.get('sort') || '';
  const dir = search.get('dir') === 'desc' ? 'desc' : 'asc';
  const q = search.get('q') || '';

  const patch = (changes, { keepPage = false } = {}) => {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === undefined || value === '') next.delete(key);
      else next.set(key, String(value));
    }
    if (!keepPage) next.delete('page');
    setSearch(next, { replace: true });
  };

  // The search box updates the URL shortly after typing stops.
  const [typed, setTyped] = useState(q);
  useEffect(() => setTyped(q), [q, name]);
  useEffect(() => {
    if (typed === q) return undefined;
    const timer = setTimeout(() => patch({ q: typed }), 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed]);

  const params = { q, page, pageSize };
  if (sort) {
    params.sort = sort;
    params.dir = dir;
  }
  for (const field of filterFields) {
    const value = search.get(field.name);
    if (value !== null && value !== '') params[field.name] = value;
  }
  if (resource && resource.approval && search.get('approval_status')) params.approval_status = search.get('approval_status');

  const list = useQuery({
    queryKey: ['resource', name, 'list', params],
    queryFn: () => api.get(`/${name}`, params),
    enabled: Boolean(resource),
    placeholderData: keepPreviousData,
  });

  const columns = useMemo(() => {
    const out = listFields.map((field) => columnFor(field, refLabels));
    if (resource && resource.approval) out.push({ key: 'approval_status', label: 'Approval', format: 'status', sortable: true, width: 130 });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listFields, resource, JSON.stringify(Object.fromEntries(Object.entries(refLabels).map(([k, v]) => [k, v.size])))]);

  if (metaLoading) return <Spinner label="Loading page" />;
  if (metaError) return <ErrorState error={metaError} onRetry={refetchMeta} />;
  if (!resource) {
    return (
      <>
        <PageHeader title="Page not found" />
        <EmptyState title={`There is no master called "${name}"`} description="Pick a page from the navigation on the left." action={<LinkButton to="/">Go to home</LinkButton>} />
      </>
    );
  }

  const plural = resource.labelPlural || resource.label || name;
  const singular = (resource.label || name).toLowerCase();
  const canWrite = hasRole(user, resource.writeRoles || []);
  const filtered = Object.keys(params).some((key) => !['page', 'pageSize', 'sort', 'dir'].includes(key) && params[key] !== '');
  const total = (list.data && list.data.total) || 0;

  return (
    <>
      <PageHeader
        title={plural}
        actions={
          canWrite ? (
            <LinkButton to={`/r/${name}/new`} variant="primary">
              New {singular}
            </LinkButton>
          ) : null
        }
      />
      <Toolbar aria-label="Filters">
        <TextInput type="search" className="wc-crud__search" aria-label={`Search ${plural.toLowerCase()}`} placeholder={`Search ${plural.toLowerCase()}`} value={typed} onChange={setTyped} />
        {filterFields.map((field) => {
          const label = field.label || field.name;
          const value = search.get(field.name) || '';
          if (field.type === 'ref') {
            return <RefPicker key={field.name} resource={field.resource} value={value || null} onChange={(id) => patch({ [field.name]: id })} placeholder={`${label}: any`} aria-label={`Filter by ${label.toLowerCase()}`} />;
          }
          return (
            <Select
              key={field.name}
              aria-label={`Filter by ${label.toLowerCase()}`}
              placeholder={`${label}: any`}
              value={value}
              options={field.type === 'boolean' ? YES_NO : field.options || []}
              onChange={(v) => patch({ [field.name]: v })}
            />
          );
        })}
        {resource.approval ? (
          <Select aria-label="Filter by approval" placeholder="Approval: any" value={search.get('approval_status') || ''} options={APPROVAL_OPTIONS} onChange={(v) => patch({ approval_status: v })} />
        ) : null}
      </Toolbar>
      <DataTable
        caption={plural}
        columns={columns}
        rows={list.data ? list.data.rows : []}
        loading={list.isFetching}
        error={list.error}
        onRetry={list.refetch}
        sort={sort ? { key: sort, dir } : null}
        onSort={(key, nextDir) => patch({ sort: key, dir: nextDir })}
        onRowClick={(row) => navigate(`/r/${name}/${row.id}`)}
        empty={
          filtered
            ? { title: `No ${plural.toLowerCase()} match these filters`, description: 'Clear the search box or set the filters back to "any".' }
            : {
                title: `No ${plural.toLowerCase()} yet`,
                description: canWrite ? `Add the first ${singular} to start using it elsewhere.` : `Nobody has added a ${singular} yet. Ask someone in operations to create one.`,
                action: canWrite ? (
                  <LinkButton to={`/r/${name}/new`} variant="primary">
                    New {singular}
                  </LinkButton>
                ) : null,
              }
        }
      />
      <Pagination page={page} pageSize={pageSize} total={total} onPageChange={(next) => patch({ page: next === 1 ? null : next }, { keepPage: true })} onPageSizeChange={(size) => patch({ pageSize: size === 50 ? null : size })} />
    </>
  );
}
