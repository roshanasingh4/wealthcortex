import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Briefcase, ChevronRight, ChevronsDownUp, ChevronsUpDown, Crosshair, Plus, SearchX, UserPlus, UserRound, Users, UsersRound, WalletCards } from 'lucide-react';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatQty } from '../../lib/format.js';
import { Avatar, Banner, Button, DataTable, FilterBar, IconButton, LinkButton, MetricCard, MetricRow, PageHeader, SearchInput, StackedBar, StatusBadge, useToast } from '../../ui';
import { useDebounced, WRITE_ROLES } from './util.js';
import './clients.css';

const HERE = '/clients';
const withReturn = (path, params = {}) => `${path}?${new URLSearchParams({ ...params, return_to: HERE })}`;
const plural = (n, one, many) => `${formatQty(n)} ${n === 1 ? one : many}`;

/** The tree as table rows, leaving out the children of collapsed nodes. */
function flatten(groups, collapsed) {
  const rows = [];
  for (const group of groups) {
    const owners = group.owners || [];
    const accountCount = owners.reduce((n, owner) => n + (owner.accounts || []).length, 0);
    const groupKey = `family_group:${group.id}`;
    rows.push({ key: groupKey, kind: 'family_group', level: 0, node: group, children: owners.length, counts: `${plural(owners.length, 'owner', 'owners')}, ${plural(accountCount, 'account', 'accounts')}` });
    if (collapsed.has(groupKey)) continue;
    for (const owner of owners) {
      const accounts = owner.accounts || [];
      const ownerKey = `owner:${owner.id}`;
      rows.push({ key: ownerKey, kind: 'owner', level: 1, node: owner, children: accounts.length, counts: plural(accounts.length, 'account', 'accounts') });
      if (collapsed.has(ownerKey)) continue;
      for (const account of accounts) rows.push({ key: `account:${account.id}`, kind: 'account', level: 2, node: account, children: 0, counts: '' });
    }
  }
  return rows;
}

// The order and the colour of each account status in the summary bar.
const STATUS_ORDER = [
  { status: 'active', label: 'Active', color: 'var(--positive)' },
  { status: 'pending', label: 'Pending', color: 'var(--warning)' },
  { status: 'suspended', label: 'Suspended', color: 'var(--info)' },
  { status: 'closed', label: 'Closed', color: 'var(--border-strong)' },
];

/** Family groups, owners and accounts by status, counted from the whole (unsearched) tree. */
function summarise(groups) {
  let owners = 0;
  let accounts = 0;
  const byStatus = {};
  for (const group of groups) {
    for (const owner of group.owners || []) {
      owners += 1;
      for (const account of owner.accounts || []) {
        accounts += 1;
        byStatus[account.status] = (byStatus[account.status] || 0) + 1;
      }
    }
  }
  return { groups: groups.length, owners, accounts, byStatus };
}

function Summary({ data, loading }) {
  const s = useMemo(() => summarise(data?.groups || []), [data]);
  const known = new Set(STATUS_ORDER.map((item) => item.status));
  const other = Object.entries(s.byStatus).reduce((n, [status, count]) => (known.has(status) ? n : n + count), 0);
  const segments = [
    ...STATUS_ORDER.map((item) => ({ key: item.status, label: item.label, value: s.byStatus[item.status] || 0, display: formatQty(s.byStatus[item.status] || 0), color: item.color })).filter((item) => item.value > 0),
    ...(other ? [{ key: 'other', label: 'Other', value: other, display: formatQty(other), color: 'var(--chart-7)' }] : []),
  ];
  return (
    <MetricRow className="clients-summary">
      <MetricCard label="Family groups" icon={UsersRound} value={formatQty(s.groups)} loading={loading} />
      <MetricCard label="Owners" icon={UserRound} value={formatQty(s.owners)} loading={loading} />
      <MetricCard label="Accounts" icon={WalletCards} value={formatQty(data?.account_count ?? s.accounts)} loading={loading} />
      <MetricCard
        className="clients-summary__status"
        label="Accounts by status"
        loading={loading}
        value={segments.length ? <StackedBar className="clients-summary__bar" label="Accounts by status" legend segments={segments} /> : <span className="clients-summary__none">No accounts yet</span>}
      />
    </MetricRow>
  );
}

/** Family group → owner → account, searchable. The way into every client record. */
export function ClientDirectory() {
  const [q, setQ] = useState('');
  const term = useDebounced(q.trim());
  const [collapsed, setCollapsed] = useState(() => new Set());
  const navigate = useNavigate();
  const coverage = useCoverage();
  const toast = useToast();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);

  const tree = useQuery({
    queryKey: ['clients', 'tree', term],
    queryFn: () => api.get('/clients/tree', { q: term }),
    placeholderData: keepPreviousData,
  });
  // The summary counts the whole directory. It is the same request as the unsearched tree, so it comes from the cache.
  const whole = useQuery({ queryKey: ['clients', 'tree', ''], queryFn: () => api.get('/clients/tree', { q: '' }), staleTime: 30 * 1000 });
  const groups = useMemo(() => tree.data?.groups || [], [tree.data]);
  const rows = useMemo(() => flatten(groups, collapsed), [groups, collapsed]);

  const toggle = (key) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const collapseAll = () => setCollapsed(new Set(groups.flatMap((g) => [`family_group:${g.id}`, ...(g.owners || []).map((o) => `owner:${o.id}`)])));

  const open = (row) => {
    if (row.kind === 'account') navigate(`/clients/accounts/${row.node.id}`);
    else navigate(withReturn(`/r/${row.kind === 'owner' ? 'owners' : 'family-groups'}/${row.node.id}`));
  };

  const applyCoverage = (row) => {
    const label = row.kind === 'account' ? `${row.node.code} - ${row.node.name}` : row.node.name;
    coverage.setScope(row.kind, row.node.id, label);
    toast.success(`Coverage set to ${label}`);
  };

  const columns = [
    {
      key: 'name',
      label: 'Name',
      render: (row) => (
        <span className={`clients-tree__name clients-tree__name--l${row.level}`}>
          {row.kind === 'account' ? (
            <span className="clients-tree__spacer" aria-hidden="true" />
          ) : (
            <IconButton
              icon={ChevronRight}
              size="sm"
              tooltip={false}
              className="clients-tree__toggle"
              aria-expanded={!collapsed.has(row.key)}
              label={`${collapsed.has(row.key) ? 'Expand' : 'Collapse'} ${row.node.name}`}
              disabled={!row.children}
              onClick={() => toggle(row.key)}
            />
          )}
          {row.kind === 'account' ? (
            <span className="clients-tree__glyph" aria-hidden="true">
              <Briefcase size={14} strokeWidth={1.75} />
            </span>
          ) : (
            <Avatar name={row.node.name} size={20} square={row.kind === 'family_group'} />
          )}
          <span className={row.level === 0 ? 'clients-tree__label clients-tree__label--group' : 'clients-tree__label'}>{row.node.name}</span>
        </span>
      ),
    },
    { key: 'code', label: 'Code', width: 130, mono: true, render: (row) => row.node.code },
    { key: 'counts', label: 'Contains', width: 200, className: 'clients-tree__counts', render: (row) => row.counts },
    { key: 'status', label: 'Status', width: 130, render: (row) => (row.kind === 'account' ? <StatusBadge status={row.node.status} /> : '') },
  ];

  const data = tree.data;
  const addGroup = (
    <LinkButton to={withReturn('/r/family-groups/new')} variant="primary" icon={Plus}>
      New family group
    </LinkButton>
  );
  return (
    <>
      <PageHeader
        title="Client directory"
        description="Family groups, the owners in each, and their accounts."
        actions={
          canWrite ? (
            <>
              <LinkButton to={withReturn('/r/owners/new')} icon={UserPlus}>
                New owner
              </LinkButton>
              <LinkButton to={withReturn('/r/accounts/new')} icon={Briefcase}>
                New account
              </LinkButton>
              {addGroup}
            </>
          ) : null
        }
      />
      <Summary data={whole.data} loading={whole.isPending} />
      <FilterBar
        aria-label="Search and tree controls"
        actions={
          <>
            <Button variant="ghost" size="sm" icon={ChevronsUpDown} onClick={() => setCollapsed(new Set())}>
              Expand all
            </Button>
            <Button variant="ghost" size="sm" icon={ChevronsDownUp} onClick={collapseAll}>
              Collapse all
            </Button>
          </>
        }
      >
        <SearchInput className="clients-search" aria-label="Search clients" placeholder="Search by code or name" value={q} onChange={setQ} />
      </FilterBar>
      {data?.truncated ? (
        <Banner tone="info" className="clients-banner">
          Only the first 200 accounts are shown. Search by code or name to narrow the list.
        </Banner>
      ) : null}
      <DataTable
        caption="Client directory"
        columns={columns}
        rows={rows}
        rowKey="key"
        loading={tree.isPending}
        error={tree.error}
        onRetry={tree.refetch}
        onRowClick={open}
        maxHeight="none"
        rowActions={(row) => (
          <>
            {canWrite && row.kind === 'family_group' ? <IconButton icon={UserPlus} size="sm" to={withReturn('/r/owners/new', { family_group_id: row.node.id })} label={`Add owner to ${row.node.name}`} /> : null}
            {canWrite && row.kind === 'owner' ? <IconButton icon={Plus} size="sm" to={withReturn('/r/accounts/new', { owner_id: row.node.id })} label={`Add account for ${row.node.name}`} /> : null}
            <IconButton icon={Crosshair} size="sm" onClick={() => applyCoverage(row)} label={`Use ${row.node.name} as coverage`} />
          </>
        )}
        footer={
          data && rows.length ? (
            <span className="clients-tree__foot">
              {plural(groups.length, 'family group', 'family groups')}, {plural(data.account_count ?? 0, 'account', 'accounts')}
            </span>
          ) : null
        }
        empty={
          term
            ? { icon: SearchX, title: `Nothing matches "${term}"`, description: 'Check the spelling, or search by the code instead of the name.' }
            : { icon: Users, title: 'No clients yet', description: 'Start with a family group, then add its owners and their accounts.', action: canWrite ? addGroup : undefined }
        }
      />
    </>
  );
}
