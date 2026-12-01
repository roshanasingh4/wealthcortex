import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { Button, Checkbox, ErrorState, PageHeader, Select, Spinner, Stat, StatRow, Toolbar, ToolbarSpacer } from '../../ui';
import { LedgerTable } from '../transactions/LedgerTable.jsx';
import { saveCsv, toCsv } from '../transactions/lib/csv.js';
import { AllocationBar } from './AllocationBar.jsx';
import { PositionDialog } from './PositionDialog.jsx';
import { holdingsSummary, holdingsTotals, priceFlag } from './holdingsMath.js';
import './portfolio.css';

const GROUPINGS = [
  { value: 'asset_class', label: 'Group by asset class' },
  { value: 'security_type', label: 'Group by security type' },
  { value: 'sector', label: 'Group by sector' },
  { value: 'account', label: 'Group by account' },
  { value: 'none', label: 'No grouping' },
];

const COLUMNS = [
  { key: 'security_name', label: 'Security' },
  { key: 'quantity', label: 'Quantity', type: 'quantity' },
  { key: 'avg_cost', label: 'Average cost', type: 'price' },
  { key: 'cost', label: 'Cost', type: 'money' },
  { key: 'price', label: 'Price', type: 'price' },
  { key: 'market_value', label: 'Market value', type: 'money' },
  { key: 'unrealized_gain', label: 'Unrealized gain', type: 'money' },
  { key: 'gain_pct', label: 'Gain %', type: 'percent' },
  { key: 'weight_pct', label: 'Weight %', type: 'percent' },
];

const CSV_COLUMNS = [
  { key: 'account_code', label: 'Account' }, { key: 'security_code', label: 'Code' }, { key: 'security_name', label: 'Security' }, { key: 'isin', label: 'ISIN' },
  { key: 'asset_class', label: 'Asset class' }, { key: 'security_type', label: 'Type' }, { key: 'sector', label: 'Sector' }, { key: 'quantity', label: 'Quantity' },
  { key: 'avg_cost', label: 'Average cost' }, { key: 'cost', label: 'Cost' }, { key: 'price', label: 'Price' }, { key: 'price_date', label: 'Price date' },
  { key: 'market_value', label: 'Market value' }, { key: 'unrealized_gain', label: 'Unrealized gain' }, { key: 'gain_pct', label: 'Gain %' }, { key: 'weight_pct', label: 'Weight %' }, { key: 'weight_of_total_pct', label: 'Weight of total %' },
];

/**
 * Holdings for a coverage on the as-of date. `scope` fixes the accounts
 * ({ scope_kind: 'account', scope_id }) for use inside another page; without it
 * the coverage bar decides. The as-of date always comes from the coverage bar.
 */
export function HoldingsView({ scope, showAllocation = true }) {
  const coverage = useCoverage();
  const [groupBy, setGroupBy] = useState('asset_class');
  const [combine, setCombine] = useState(false);
  const [position, setPosition] = useState(null);

  const where = scope || { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const params = { ...where, as_of: coverage.as_of || undefined };
  const holdings = useQuery({
    queryKey: ['valuation', 'holdings', params, groupBy, combine],
    queryFn: () => api.get('/valuation/holdings', { ...params, group_by: groupBy, consolidate: combine ? true : undefined }),
    placeholderData: keepPreviousData,
  });
  const summary = useQuery({
    queryKey: ['valuation', 'summary', params],
    queryFn: () => api.get('/valuation/summary', params),
    enabled: showAllocation,
  });

  if (holdings.isPending) return <Spinner label="Loading holdings" />;
  if (holdings.error) return <ErrorState error={holdings.error} onRetry={holdings.refetch} title="Holdings could not be loaded" />;

  const data = holdings.data; // rows and groups arrive with gain_pct and both weights
  const asOf = data.as_of;
  const figures = holdingsSummary(data);
  const totals = holdingsTotals(data);
  const perAccountWeights = !combine && figures.accounts > 1;
  // A subtotal's weight is of the whole coverage, so with both weight columns it belongs under "Weight of total".
  const groups = perAccountWeights ? (data.groups || []).map((g) => ({ ...g, weight_of_total_pct: g.weight_pct, weight_pct: null })) : data.groups;
  const table = groupBy === 'none' ? { ...data, groups: undefined } : { ...data, groups };
  const oneAccount = where.scope_kind === 'account';

  const showAccount = !oneAccount && groupBy !== 'account';

  const options = {
    // With several accounts listed separately, show the weight in the whole coverage beside the weight in the account.
    columns: perAccountWeights
      ? [...COLUMNS.slice(0, -1), { key: 'weight_pct', label: 'Weight in account %', type: 'percent' }, { key: 'weight_of_total_pct', label: 'Weight of total %', type: 'percent' }]
      : COLUMNS,
    signed: ['unrealized_gain', 'gain_pct'],
    format: {
      security_name: (name, row) =>
        row.synthetic ? (
          <span>
            {name}
            {showAccount && row.account_code ? <span className="muted"> {row.account_code}</span> : null}
          </span>
        ) : (
          <span>
            {name} <span className="muted">{row.security_code}{showAccount && row.account_code ? ` · ${row.account_code}` : ''}{row.accounts > 1 ? ` · ${row.accounts} accounts` : ''}</span>
          </span>
        ),
      price: (price, row) => {
        const flag = priceFlag(row, asOf);
        if (row.synthetic) return '';
        if (flag === 'missing') return <span className="muted">No price, at cost</span>;
        return (
          <span>
            {formatQty(price, { minDecimals: 2 })} <span className="muted">{formatDate(row.price_date)}{flag === 'stale' ? ', stale' : ''}</span>
          </span>
        );
      },
      gain_pct: (v, row) => (row.synthetic || v === null ? '' : formatPct(v, { sign: true })),
      unrealized_gain: (v, row) => (row.synthetic ? '' : formatMoney(v, { sign: true })),
      avg_cost: (v) => (v === null || v === undefined ? '' : formatQty(v, { minDecimals: 2 })),
      quantity: (v) => (v === null || v === undefined ? '' : formatQty(v)),
    },
    closingLabel: 'Subtotal',
    totals: { label: 'Total', values: () => totals },
  };

  const exportCsv = () => saveCsv(`holdings-${asOf}.csv`, toCsv(CSV_COLUMNS, data.rows));

  return (
    <div className="stack">
      <StatRow>
        <Stat label="Net value" value={formatMoney(figures.net_value)} hint={`As of ${formatDate(asOf)}`} />
        <Stat label="Invested cost" value={formatMoney(figures.invested_cost)} />
        <Stat
          label="Unrealized gain"
          value={formatMoney(figures.unrealized_gain, { sign: true })}
          signValue={figures.unrealized_gain}
          hint={figures.unrealized_gain_pct !== null ? `${formatPct(figures.unrealized_gain_pct, { sign: true })} of cost` : undefined}
        />
        <Stat label="Cash" value={formatMoney(figures.cash)} />
        <Stat label="Holdings" value={formatQty(figures.holdings)} />
      </StatRow>

      {showAllocation && summary.data?.rows?.length ? <AllocationBar rows={summary.data.rows} /> : null}

      <div>
        <Toolbar aria-label="Holdings layout">
          <Select aria-label="Group holdings by" value={groupBy} onChange={setGroupBy} options={oneAccount ? GROUPINGS.filter((g) => g.value !== 'account') : GROUPINGS} />
          {oneAccount ? null : <Checkbox checked={combine} onChange={setCombine} label="Combine the same security across accounts" />}
          <ToolbarSpacer />
          <Button onClick={exportCsv} disabled={!data.rows.length}>
            Download CSV
          </Button>
        </Toolbar>
        <LedgerTable
          caption="Holdings"
          data={table}
          options={options}
          loading={holdings.isFetching}
          onRowClick={(row) => !row.synthetic && setPosition(row)}
          maxHeight="none"
          empty={{ title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top, or enter the first transaction.' }}
        />
        {perAccountWeights ? (
          <p className="muted portfolio-note">Weight in account is of that account's net value; weight of total and the subtotals are of the whole coverage.</p>
        ) : null}
      </div>

      <PositionDialog row={position} scope={where} asOf={asOf} onClose={() => setPosition(null)} />
    </div>
  );
}

export function Holdings() {
  const coverage = useCoverage();
  return (
    <>
      <PageHeader title="Holdings" description={`What ${coverage.scope_label} holds, valued at the latest price on or before the as-of date.`} />
      <HoldingsView />
    </>
  );
}
