import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatQty } from '../../lib/format.js';
import { Checkbox, DataTable, LinkButton, PageHeader, Select, TextInput, Toolbar } from '../../ui';
import { FAMILIES, familyLabel } from './families.js';
import { useDebounced, WRITE_ROLES } from './util.js';
import './securities.css';

export const price4 = (v) => formatQty(v, { maxDecimals: 4, minDecimals: 2 });

/** Find a security by code, name or ISIN. */
export function SecuritySearch() {
  const [q, setQ] = useState('');
  const [family, setFamily] = useState('');
  const [all, setAll] = useState(false);
  const term = useDebounced(q.trim());
  const navigate = useNavigate();
  const { user } = useAuth();

  const search = useQuery({
    queryKey: ['securities', 'search', term, family, all],
    queryFn: () => api.get('/securities/search', { q: term, family, all: all ? 1 : undefined }),
    placeholderData: keepPreviousData,
  });
  const rows = search.data;

  return (
    <>
      <PageHeader
        title="Security search"
        description="Search by code, name or ISIN. The price shown is the latest on file."
        actions={
          hasRole(user, WRITE_ROLES) ? (
            <LinkButton to="/securities/new" variant="primary">
              Add security
            </LinkButton>
          ) : null
        }
      />
      <Toolbar>
        <TextInput type="search" className="securities-search" aria-label="Search securities" placeholder="Code, name or ISIN" value={q} onChange={setQ} />
        <Select aria-label="Filter by family" placeholder="Family: any" value={family} onChange={setFamily} options={FAMILIES} />
        <Checkbox checked={all} onChange={setAll} label="Include inactive" />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'code', label: 'Code', width: 150 },
          { key: 'name', label: 'Name' },
          { key: 'isin', label: 'ISIN', width: 150 },
          { key: 'family', label: 'Type', width: 150, format: familyLabel },
          { key: 'price', label: 'Latest price', align: 'right', width: 130, format: price4 },
          { key: 'price_date', label: 'Price date', format: 'date', width: 120 },
        ]}
        rows={rows}
        loading={search.isPending}
        error={search.error}
        onRetry={search.refetch}
        onRowClick={(row) => navigate(`/securities/${row.id}`)}
        empty={
          term || family
            ? { title: 'No security matches', description: 'Check the spelling, try the ISIN, or clear the family filter.' }
            : { title: 'No securities yet', description: 'Add the first security to start recording prices and transactions.' }
        }
      />
      {rows && rows.length >= 25 ? <p className="muted securities-foot">Showing the first 25 matches. Type more of the code or name to narrow the search.</p> : null}
    </>
  );
}
