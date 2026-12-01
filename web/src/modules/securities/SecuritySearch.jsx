import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatQty } from '../../lib/format.js';
import { ChartLine, Plus, SearchX } from 'lucide-react';
import { Badge, DataTable, FilterBar, FilterChip, LinkButton, PageHeader, SearchInput, Switch } from '../../ui';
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

  const filtered = Boolean(term || family);
  const add = hasRole(user, WRITE_ROLES) ? (
    <LinkButton to="/securities/new" variant="primary" icon={Plus}>
      Add security
    </LinkButton>
  ) : null;

  return (
    <>
      <PageHeader title="Securities" description="Find a security by code, name or ISIN. Prices are the latest on file." actions={add} />
      <FilterBar aria-label="Filters" onClear={family ? () => setFamily('') : undefined} actions={<Switch checked={all} onChange={setAll} label="Include inactive" />}>
        <SearchInput className="securities-search" aria-label="Search securities" placeholder="Code, name or ISIN" value={q} onChange={setQ} />
        <FilterChip label="Type" value={family} onChange={setFamily} options={FAMILIES} />
      </FilterBar>
      <DataTable
        caption="Securities"
        columns={[
          { key: 'code', label: 'Code', width: 160, mono: true },
          { key: 'name', label: 'Name' },
          { key: 'isin', label: 'ISIN', width: 150, mono: true },
          { key: 'family', label: 'Type', width: 150, format: (v) => (v ? <Badge>{familyLabel(v)}</Badge> : '—') },
          { key: 'price', label: 'Latest price', align: 'right', width: 130, format: price4 },
          { key: 'price_date', label: 'Price date', format: 'date', width: 120 },
        ]}
        rows={rows}
        loading={search.isPending}
        error={search.error}
        onRetry={search.refetch}
        onRowClick={(row) => navigate(`/securities/${row.id}`)}
        footer={rows && rows.length >= 25 ? <span className="securities-foot">Showing the first 25 matches. Type more of the code or name to narrow the search.</span> : null}
        empty={
          filtered
            ? { icon: SearchX, title: 'No security matches', description: 'Check the spelling, try the ISIN, or clear the type filter.' }
            : { icon: ChartLine, title: 'No securities yet', description: 'Add the first security to start recording prices and transactions.', action: add || undefined }
        }
      />
    </>
  );
}
