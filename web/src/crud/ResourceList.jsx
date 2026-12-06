import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { MoreHorizontal, Pencil, Plus, SearchX, Trash2 } from 'lucide-react';
import { api, errorMessage, lookup } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { formatLabel, formatQty } from '../lib/format.js';
import { ConfirmDialog, DataTable, DropdownMenu, EmptyState, ErrorState, FilterBar, FilterChip, IconButton, LinkButton, MenuItem, MenuSeparator, PageHeader, Pagination, PHONE_QUERY, RefPicker, RowCard, SearchInput, Skeleton, SkeletonTable, useMediaQuery, useToast } from '../ui';
import { navIcon } from '../shell/navIcons.js';
import { APPROVAL_KEY, columnItems, resolveColumns, useAvailableWidth, useColumnPrefs } from './columns.js';
import { ColumnsMenu } from './ColumnsMenu.jsx';
import { isSensitive, SensitiveValue } from './sensitive.jsx';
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

// Short identifiers read better in the monospace face.
const MONO_FIELDS = /^(code|isin|symbol|ticker|tax_id|pan|ifsc|swift|lei)$/;

function columnFor(field, refLabels, { resource, canReveal, tight = false } = {}) {
  const column = { key: field.name, label: field.label || field.name, sortable: true, mono: field.type === 'text' && MONO_FIELDS.test(field.name) };
  // Sensitive columns are masked by the server, which refuses to sort on them; they are never
  // sortable or filterable here, and the full value is one deliberate click away for editors.
  if (isSensitive(field)) {
    return { ...column, sortable: false, mono: false, render: (row) => <SensitiveValue resource={resource} id={row.id} field={field} value={row[field.name]} canReveal={canReveal} /> };
  }
  switch (field.type) {
    case 'integer':
      return { ...column, align: 'right', format: (v) => formatQty(v, { maxDecimals: 0 }) };
    case 'decimal':
      // Keep the scale the server sends so the decimal points line up down the column.
      return { ...column, align: 'right', format: (v) => formatQty(v, { maxDecimals: 8, minDecimals: Math.min(8, (String(v ?? '').split('.')[1] || '').length) }) };
    case 'date':
      // '12 Mar 2026' is never wider than this, so every date column lines up at one width.
      return { ...column, format: 'date', width: 116 };
    case 'boolean':
      return { ...column, format: 'boolean', width: 84 };
    case 'select':
      return {
        ...column,
        // Labels of a choice are short; a long one is cut rather than widening the table.
        truncate: tight ? 130 : 180,
        format: (v) => {
          const hit = (field.options || []).find((option) => String(option.value) === String(v));
          return hit ? hit.label : v ?? '—';
        },
      };
    case 'ref':
      return {
        ...column,
        sortable: false,
        // The name of another record (an owner, a strategy, a fund): cut with an ellipsis and
        // shown whole as the tooltip, so a list of ten columns still fits a 1440px screen.
        truncate: tight ? 150 : 200,
        render: (row) => {
          const id = row[field.name];
          if (id === null || id === undefined) return '—';
          return formatLabel(embeddedRefLabel(row, field) ?? (refLabels[field.resource] && refLabels[field.resource].get(String(id)))) ?? `#${id}`;
        },
      };
    default:
      // Free text: codes keep their width; names and notes are cut at 260px with a tooltip.
      return column.mono ? column : { ...column, truncate: tight ? 150 : 260 };
  }
}

/**
 * List screen for any CRUD resource, at /r/:resource: a page header, a filter bar, the
 * framed table with a pagination footer, and Edit / Delete in each row's menu.
 * Filters, sort and page live in the URL.
 *
 * Columns: by default the table shows as many columns as fit the page, the record's name and
 * codes first, then status, then the rest (see columns.js; a field's `priority` in the
 * resource metadata overrides its place). The Columns menu shows, hides and reorders them,
 * remembered per resource and user; a choice wider than the page scrolls sideways with the
 * first column pinned. Fields not shown are on the record's own page.
 */
export function ResourceList() {
  const { resource: name } = useParams();
  const { resource, isLoading: metaLoading, error: metaError, refetch: refetchMeta } = useResourceMeta(name);
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [deleting, setDeleting] = useState(null);

  const fields = useMemo(() => (resource ? resource.fields || [] : []), [resource]);
  const listFields = useMemo(() => fields.filter((f) => f.list !== false && !HIDDEN_IN_LIST.has(f.type)), [fields]);
  const filterFields = useMemo(() => fields.filter((f) => FILTERABLE.has(f.type) && !isSensitive(f)), [fields]);
  const refFields = useMemo(() => [...listFields, ...filterFields.filter((f) => !listFields.includes(f))], [listFields, filterFields]);
  const refLabels = useRefLabels(refFields);

  const phone = useMediaQuery(PHONE_QUERY);
  const [tableArea, available] = useAvailableWidth();
  const [columnPrefs, setColumnPrefs] = useColumnPrefs(name, user ? user.id : null);
  const items = useMemo(() => columnItems(resource, listFields), [resource, listFields]);
  const layout = useMemo(() => resolveColumns(items, columnPrefs, available), [items, columnPrefs, available]);

  const page = Math.max(1, Number(search.get('page')) || 1);
  const pageSize = Number(search.get('pageSize')) || 50;
  // A sort on a sensitive column (an old link, a typed URL) is ignored rather than sent.
  const sortField = search.get('sort') || '';
  const sort = fields.some((f) => f.name === sortField && isSensitive(f)) ? '' : sortField;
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

  const remove = useMutation({
    mutationFn: (row) => api.del(`/${name}/${row.id}`),
    onSuccess: () => {
      setDeleting(null);
      queryClient.invalidateQueries({ queryKey: ['resource', name] });
      toast.success(`${resource.label || name} deleted`);
    },
    onError: (error) => {
      setDeleting(null);
      toast.error(errorMessage(error));
    },
  });

  const columns = useMemo(() => {
    // On a phone the rows are cards, which pick their own few fields: without a choice of the
    // user's they draw from every column, as before, not from what would fit a table that narrow.
    const keys = phone && !layout.custom ? layout.order : layout.order.filter((key) => layout.visible.has(key));
    // A list with many columns gives each name less room, so that the last columns (status, approval) stay on screen.
    const tight = keys.length >= 8;
    const byName = new Map(listFields.map((field) => [field.name, field]));
    const out = [];
    for (const key of keys) {
      if (key === APPROVAL_KEY) out.push({ key: APPROVAL_KEY, label: 'Approval', format: 'status', sortable: true, width: 130 });
      else if (byName.has(key)) out.push(columnFor(byName.get(key), refLabels, { resource: name, canReveal: hasRole(user, (resource && resource.writeRoles) || []), tight }));
    }
    // The first column stays in view when a wide choice of columns makes the table scroll sideways.
    if (out.length > 1) out[0] = { ...out[0], pin: 'left' };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listFields, resource, user, layout, phone, JSON.stringify(Object.fromEntries(Object.entries(refLabels).map(([k, v]) => [k, v.size])))]);

  if (metaLoading) {
    return (
      <div role="status" aria-label="Loading page">
        <div className="wc-crud__headskeleton">
          <Skeleton width={180} height={24} />
          <Skeleton width={110} height={32} radius="var(--radius-md)" />
        </div>
        <Skeleton width={240} height={32} radius="var(--radius-md)" style={{ marginBottom: 12 }} />
        <SkeletonTable rows={10} columns={5} label="Loading page" />
      </div>
    );
  }
  if (metaError) return <ErrorState error={metaError} onRetry={refetchMeta} />;
  if (!resource) {
    return (
      <>
        <PageHeader title="Page not found" />
        <EmptyState icon={SearchX} title={`There is no master called "${name}"`} description="Pick a page from the navigation on the left." action={<LinkButton to="/">Go to home</LinkButton>} />
      </>
    );
  }

  const plural = resource.labelPlural || resource.label || name;
  const singular = (resource.label || name).toLowerCase();
  const canWrite = hasRole(user, resource.writeRoles || []);
  const filterKeys = Object.keys(params).filter((key) => !['page', 'pageSize', 'sort', 'dir'].includes(key) && params[key] !== '');
  const filtered = filterKeys.length > 0;
  const chipsSet = filterKeys.some((key) => key !== 'q');
  const total = (list.data && list.data.total) || 0;
  const nameOf = (row) => String(formatLabel(row[resource.labelField] ?? row.name ?? row.code) ?? `${resource.label || name} ${row.id}`);
  const newButton = canWrite ? (
    <LinkButton to={`/r/${name}/new`} variant="primary" icon={Plus}>
      New {singular}
    </LinkButton>
  ) : null;

  return (
    <>
      <PageHeader title={plural} description={resource.description} actions={newButton} />
      <FilterBar
        aria-label="Filters"
        onClear={chipsSet ? () => patch(Object.fromEntries(filterKeys.filter((key) => key !== 'q').map((key) => [key, null]))) : undefined}
        actions={items.length > 1 ? <ColumnsMenu items={items} layout={layout} onChange={setColumnPrefs} /> : null}
      >
        <SearchInput className="wc-crud__search" aria-label={`Search ${plural.toLowerCase()}`} placeholder={`Search ${plural.toLowerCase()}`} value={typed} onChange={setTyped} />
        {filterFields.map((field) => {
          const label = field.label || field.name;
          const value = search.get(field.name) || '';
          if (field.type === 'ref') {
            const known = value && refLabels[field.resource] ? refLabels[field.resource].get(String(value)) : null;
            return (
              <FilterChip key={field.name} label={label} valueLabel={value ? known || `#${value}` : null} onClear={() => patch({ [field.name]: null })}>
                {({ close }) => (
                  <RefPicker
                    resource={field.resource}
                    value={value || null}
                    label={known || undefined}
                    data-autofocus=""
                    aria-label={`Filter by ${label.toLowerCase()}`}
                    placeholder={`Search ${label.toLowerCase()}`}
                    onChange={(id) => {
                      patch({ [field.name]: id });
                      close();
                    }}
                  />
                )}
              </FilterChip>
            );
          }
          return <FilterChip key={field.name} label={label} value={value} options={field.type === 'boolean' ? YES_NO : field.options || []} onChange={(v) => patch({ [field.name]: v })} />;
        })}
        {resource.approval ? <FilterChip label="Approval" value={search.get('approval_status') || ''} options={APPROVAL_OPTIONS} onChange={(v) => patch({ approval_status: v })} /> : null}
      </FilterBar>
      <div ref={tableArea} className="wc-crud__tablearea">
        <DataTable
          caption={plural}
          columns={columns}
          scrollHint
          rows={list.data ? list.data.rows : []}
          loading={list.isFetching}
          error={list.error}
          onRetry={list.refetch}
          sort={sort ? { key: sort, dir } : null}
          onSort={(key, nextDir) => patch({ sort: key, dir: nextDir })}
          onRowClick={(row) => navigate(`/r/${name}/${row.id}`)}
          rowActions={(row) => (
            <DropdownMenu align="end" label={`Actions for ${nameOf(row)}`} trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${nameOf(row)}`} size="sm" tooltip={false} />}>
              <MenuItem icon={Pencil} to={`/r/${name}/${row.id}`}>
                {canWrite ? 'Edit' : 'Open'}
              </MenuItem>
              {canWrite ? (
                <>
                  <MenuSeparator />
                  <MenuItem icon={Trash2} danger onSelect={() => setDeleting(row)}>
                    Delete
                  </MenuItem>
                </>
              ) : null}
            </DropdownMenu>
          )}
          mobileCard={(row, { cell }) => {
            // On a phone each row is a card: its name, its code, the approval badge, and the first few other columns.
            const titleKey = columns.some((column) => column.key === resource.labelField) ? resource.labelField : columns.some((column) => column.key === 'name') ? 'name' : null;
            const rest = columns.filter((column) => column.key !== titleKey && column.key !== 'code' && column.key !== 'approval_status');
            return (
              <RowCard
                title={nameOf(row)}
                subtitle={row.code && String(row.code) !== nameOf(row) ? <span className="mono">{row.code}</span> : null}
                status={resource.approval && row.approval_status ? cell('approval_status') : null}
                fields={rest.slice(0, 4).map((column) => ({ label: column.label, value: cell(column.key) }))}
              />
            );
          }}
          empty={
            filtered
              ? { icon: SearchX, title: `No ${plural.toLowerCase()} match these filters`, description: 'Clear the search box or remove a filter.' }
              : {
                  icon: navIcon(`/r/${name}`, resource.group),
                  title: `No ${plural.toLowerCase()} yet`,
                  description: canWrite ? `Add the first ${singular} to start using it elsewhere.` : `Nobody has added a ${singular} yet. Ask someone in operations to create one.`,
                  // The header already holds the page's one primary button.
                  action: canWrite ? (
                    <LinkButton to={`/r/${name}/new`} icon={Plus}>
                      New {singular}
                    </LinkButton>
                  ) : null,
                }
          }
          footer={<Pagination page={page} pageSize={pageSize} total={total} onPageChange={(next) => patch({ page: next === 1 ? null : next }, { keepPage: true })} onPageSizeChange={(size) => patch({ pageSize: size === 50 ? null : size })} />}
        />
      </div>
      <ConfirmDialog
        open={Boolean(deleting)}
        title={deleting ? `Delete ${nameOf(deleting)}?` : ''}
        message={`This removes the ${singular} for everyone and cannot be undone. Records that still refer to it will block the delete.`}
        confirmLabel={`Delete ${singular}`}
        cancelLabel={`Keep ${singular}`}
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}
