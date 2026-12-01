import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatQty } from '../../lib/format.js';
import { Button, DataTable, LinkButton, PageHeader, StatusBadge, TextInput, Toolbar, ToolbarSpacer, useToast } from '../../ui';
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

const KIND_LABEL = { family_group: 'Family group', owner: 'Owner', account: 'Account' };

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
            <span className="clients-tree__toggle" aria-hidden="true" />
          ) : (
            <button
              type="button"
              className="clients-tree__toggle"
              aria-expanded={!collapsed.has(row.key)}
              aria-label={`${collapsed.has(row.key) ? 'Expand' : 'Collapse'} ${row.node.name}`}
              disabled={!row.children}
              onClick={() => toggle(row.key)}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M3 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
          )}
          <span className={row.level === 0 ? 'clients-tree__group' : undefined}>{row.node.name}</span>
        </span>
      ),
    },
    { key: 'code', label: 'Code', width: 140, render: (row) => row.node.code },
    { key: 'kind', label: 'Level', width: 120, render: (row) => KIND_LABEL[row.kind] },
    { key: 'counts', label: 'Contains', width: 190 },
    { key: 'status', label: 'Status', width: 120, render: (row) => (row.kind === 'account' ? <StatusBadge status={row.node.status} /> : '') },
    {
      key: 'actions',
      label: '',
      align: 'right',
      render: (row) => (
        <span className="clients-rowactions">
          {canWrite && row.kind === 'family_group' ? (
            <LinkButton size="sm" variant="quiet" to={withReturn('/r/owners/new', { family_group_id: row.node.id })} aria-label={`Add owner to ${row.node.name}`}>
              Add owner
            </LinkButton>
          ) : null}
          {canWrite && row.kind === 'owner' ? (
            <LinkButton size="sm" variant="quiet" to={withReturn('/r/accounts/new', { owner_id: row.node.id })} aria-label={`Add account for ${row.node.name}`}>
              Add account
            </LinkButton>
          ) : null}
          <Button size="sm" variant="quiet" onClick={() => applyCoverage(row)} aria-label={`Use ${row.node.name} as coverage`}>
            Use as coverage
          </Button>
        </span>
      ),
    },
  ];

  const data = tree.data;
  return (
    <>
      <PageHeader
        title="Client directory"
        description="Family groups, the owners in each, and their accounts."
        actions={
          canWrite ? (
            <>
              <LinkButton to={withReturn('/r/accounts/new')}>Add account</LinkButton>
              <LinkButton to={withReturn('/r/owners/new')}>Add owner</LinkButton>
              <LinkButton to={withReturn('/r/family-groups/new')} variant="primary">
                Add family group
              </LinkButton>
            </>
          ) : null
        }
      />
      <Toolbar>
        <TextInput type="search" className="clients-search" aria-label="Search clients" placeholder="Search by code or name" value={q} onChange={setQ} />
        {data ? (
          <span className="muted">
            {plural(groups.length, 'family group', 'family groups')}, {plural(data.account_count ?? 0, 'account', 'accounts')}
          </span>
        ) : null}
        <ToolbarSpacer />
        <Button variant="quiet" size="sm" onClick={() => setCollapsed(new Set())}>
          Expand all
        </Button>
        <Button variant="quiet" size="sm" onClick={collapseAll}>
          Collapse all
        </Button>
      </Toolbar>
      {data?.truncated ? <p className="clients-note">Only the first 200 accounts are shown. Search by code or name to narrow the list.</p> : null}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey="key"
        loading={tree.isPending}
        error={tree.error}
        onRetry={tree.refetch}
        onRowClick={open}
        maxHeight="none"
        empty={
          term
            ? { title: `Nothing matches "${term}"`, description: 'Check the spelling, or search by the code instead of the name.' }
            : { title: 'No clients yet', description: 'Start with a family group, then add its owners and their accounts.' }
        }
      />
    </>
  );
}
