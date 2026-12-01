import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { DataTable, PageHeader } from '../../ui';
import { sortRows, withShare } from './holdingsMath.js';

const NUMERIC = ['market_value', 'cash', 'net_value', 'share_pct'];

/** One row per account in the coverage, with its value and its share of the total. */
export function AccountsOverview() {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const [sort, setSort] = useState({ key: 'net_value', dir: 'desc' });
  const query = useQuery({
    queryKey: ['valuation', 'accounts', coverage.params],
    queryFn: () => api.get('/valuation/accounts', coverage.params),
  });

  const totals = query.data?.totals;
  // The route returns the accounts unsorted and the list is short, so sorting happens here.
  const rows = sortRows(withShare(query.data?.rows, totals?.net_value), sort.key, sort.dir, NUMERIC.includes(sort.key));

  return (
    <>
      <PageHeader title="Accounts overview" description={`Value of each account in ${coverage.scope_label}${query.data?.as_of ? ` as of ${formatDate(query.data.as_of)}` : ''}.`} />
      <DataTable
        caption="Accounts"
        rowKey="account_id"
        columns={[
          { key: 'account_code', label: 'Account', sortable: true, width: 140 },
          { key: 'account_name', label: 'Name', sortable: true },
          { key: 'market_value', label: 'Market value', format: 'money', sortable: true },
          { key: 'cash', label: 'Cash', format: 'money', sortable: true },
          { key: 'net_value', label: 'Net value', format: 'money', sortable: true },
          { key: 'share_pct', label: 'Share of total', format: 'pct', sortable: true },
        ]}
        rows={rows}
        loading={query.isPending}
        error={query.error}
        onRetry={query.refetch}
        sort={sort}
        onSort={(key, dir) => setSort({ key, dir })}
        onRowClick={(row) => navigate(`/clients/accounts/${row.account_id}`)}
        totals={totals ? { account_code: 'Total', market_value: totals.market_value, cash: totals.cash, net_value: totals.net_value } : undefined}
        empty={{ title: 'No accounts in this coverage', description: 'Choose a wider coverage in the bar at the top, or open an account under Clients.' }}
      />
    </>
  );
}
