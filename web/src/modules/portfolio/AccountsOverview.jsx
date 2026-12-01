import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Banknote, ChartPie, SearchX, Users, Wallet } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { DataTable, FilterBar, MetricCard, MetricRow, PageHeader, SearchInput } from '../../ui';
import { sortRows, withShare } from './holdingsMath.js';
import './portfolio.css';

const NUMERIC = ['market_value', 'cash', 'net_value', 'share_pct'];

/** One row per account in the coverage, with its value and its share of the total. */
export function AccountsOverview() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const navigate = useNavigate();
  const [sort, setSort] = useState({ key: 'net_value', dir: 'desc' });
  const [q, setQ] = useState('');
  const query = useQuery({
    queryKey: ['valuation', 'accounts', coverage.params],
    queryFn: () => api.get('/valuation/accounts', coverage.params),
  });

  const totals = query.data?.totals;
  const all = query.data?.rows || [];
  // The route returns the accounts unsorted and the list is short, so sorting and searching happen here.
  const needle = q.trim().toLowerCase();
  const matching = needle ? all.filter((row) => `${row.account_code} ${row.account_name}`.toLowerCase().includes(needle)) : all;
  const rows = sortRows(withShare(matching, totals?.net_value), sort.key, sort.dir, NUMERIC.includes(sort.key));
  const currency = firm.base_currency || undefined;
  const headline = (v) => <span title={formatMoney(v)}>{formatMoney(v, { currency, decimals: 0 })}</span>;
  const loading = query.isPending;

  return (
    <>
      <PageHeader title="Accounts overview" description={`Value of each account in ${coverage.scope_label}${query.data?.as_of ? ` as of ${formatDate(query.data.as_of)}` : ''}.`} />
      {!query.error ? (
        <MetricRow columns={4} className="portfolio-metrics">
          <MetricCard label="Net value" icon={Wallet} loading={loading} value={headline(totals?.net_value)} hint={query.data?.as_of ? `As of ${formatDate(query.data.as_of)}` : undefined} />
          <MetricCard label="Market value" icon={ChartPie} loading={loading} value={headline(totals?.market_value)} hint="Securities at the latest price" />
          <MetricCard label="Cash" icon={Banknote} loading={loading} value={headline(totals?.cash)} />
          <MetricCard label="Accounts" icon={Users} loading={loading} value={formatQty(all.length)} hint="In this coverage" />
        </MetricRow>
      ) : null}
      <FilterBar aria-label="Filters">
        <SearchInput className="portfolio-search" value={q} onChange={setQ} placeholder="Search accounts" aria-label="Search accounts by code or name" />
      </FilterBar>
      <DataTable
        caption="Accounts"
        rowKey="account_id"
        columns={[
          { key: 'account_code', label: 'Account', sortable: true, width: 140, mono: true },
          { key: 'account_name', label: 'Name', sortable: true },
          { key: 'market_value', label: 'Market value', format: 'money', sortable: true },
          { key: 'cash', label: 'Cash', format: 'money', sortable: true },
          { key: 'net_value', label: 'Net value', format: 'money', sortable: true },
          {
            key: 'share_pct',
            label: 'Share of total',
            align: 'right',
            sortable: true,
            width: 190,
            render: (row) =>
              row.share_pct === null ? (
                ''
              ) : (
                <span className="portfolio-share">
                  {/* Geometry only: the exact share is the figure beside the bar. */}
                  <span className="portfolio-share__bar" aria-hidden="true">
                    <span style={{ width: `${Math.min(100, Math.max(0, Number(row.share_pct)))}%` }} />
                  </span>
                  <span className="portfolio-share__figure">{formatPct(row.share_pct)}</span>
                </span>
              ),
          },
        ]}
        rows={rows}
        loading={loading}
        error={query.error}
        onRetry={query.refetch}
        sort={sort}
        onSort={(key, dir) => setSort({ key, dir })}
        onRowClick={(row) => navigate(`/clients/accounts/${row.account_id}`)}
        totals={totals && !needle ? { account_code: 'Total', market_value: totals.market_value, cash: totals.cash, net_value: totals.net_value } : undefined}
        empty={
          needle
            ? { icon: SearchX, title: 'No accounts match this search', description: 'Clear the search box, or search by another part of the code or name.' }
            : { icon: Wallet, title: 'No accounts in this coverage', description: 'Choose a wider coverage in the bar at the top, or open an account under Clients.' }
        }
      />
    </>
  );
}
