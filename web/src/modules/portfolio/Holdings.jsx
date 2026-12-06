import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { Banknote, ChartPie, Clock, Download, Layers, SlidersHorizontal, TrendingUp, Wallet } from 'lucide-react';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { Badge, Button, Delta, ErrorState, Field, FilterBar, MetricCard, MetricRow, PageHeader, Popover, Select, SkeletonTable, Switch, Tooltip } from '../../ui';
import { LedgerTable } from '../transactions/LedgerTable.jsx';
import { saveCsv, toCsv } from '../transactions/lib/csv.js';
import { AllocationBar } from './AllocationBar.jsx';
import { PositionDialog } from './PositionDialog.jsx';
import { STALE_AFTER_DAYS, holdingsSummary, holdingsTotals, priceFlag } from './holdingsMath.js';
import './portfolio.css';

const GROUPINGS = [
  { value: 'asset_class', label: 'Asset class' },
  { value: 'security_type', label: 'Security type' },
  { value: 'sector', label: 'Sector' },
  { value: 'account', label: 'Account' },
  { value: 'none', label: 'No grouping' },
];

const COLUMNS = [
  { key: 'security_name', label: 'Security' },
  { key: 'quantity', label: 'Quantity', type: 'quantity' },
  // Headings are kept short so that every figure is on screen at 1440px with the sidebar
  // open; `title` is the full name (the heading's tooltip and what a screen reader says).
  { key: 'avg_cost', label: 'Avg cost', title: 'Average cost', type: 'price' },
  { key: 'cost', label: 'Cost', type: 'money' },
  { key: 'price', label: 'Price', type: 'price' },
  { key: 'market_value', label: 'Market value', type: 'money' },
  { key: 'unrealized_gain', label: 'Gain', title: 'Unrealized gain', type: 'money' },
  { key: 'gain_pct', label: 'Gain %', title: 'Unrealized gain as a percentage of cost', type: 'percent' },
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
  // The whole firm starts combined by security: one line per account and security is tens of thousands of lines at a
  // large firm (docs/performance.md). Any narrower coverage starts with a line per account.
  const [combine, setCombine] = useState(() => !scope && coverage.scope_kind === 'firm');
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

  const firm = useFirmContext();

  if (holdings.isPending) {
    return (
      <div className="portfolio-holdings">
        <MetricRow columns={5} className="portfolio-holdings__metrics">
          {['Net value', 'Invested cost', 'Unrealized gain', 'Cash', 'Holdings'].map((label) => (
            <MetricCard key={label} label={label} loading />
          ))}
        </MetricRow>
        <SkeletonTable rows={10} columns={7} label="Loading holdings" />
      </div>
    );
  }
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
      ? [...COLUMNS.slice(0, -1), { key: 'weight_pct', label: 'Acct wt %', title: 'Weight in account %', type: 'percent' }, { key: 'weight_of_total_pct', label: 'Total wt %', title: 'Weight of total %', type: 'percent' }]
      : COLUMNS,
    signed: ['unrealized_gain', 'gain_pct'],
    format: {
      security_name: (name, row) =>
        row.synthetic ? (
          <span className="portfolio-holdings__security">
            <span>{name}</span>
            {showAccount && row.account_code ? <span className="portfolio-holdings__code"> {row.account_code}</span> : null}
          </span>
        ) : (
          // Two lines: the name, and under it the code (with the account, when accounts are listed together).
          <span className="portfolio-holdings__security portfolio-holdings__security--stacked" title={name}>
            <span className="portfolio-holdings__name">{name}</span>{' '}
            <span className="portfolio-holdings__code">{row.security_code}{showAccount && row.account_code ? ` · ${row.account_code}` : ''}{row.accounts > 1 ? ` · ${row.accounts} accounts` : ''}</span>
          </span>
        ),
      price: (price, row) => {
        const flag = priceFlag(row, asOf);
        if (row.synthetic) return '';
        if (flag === 'missing') {
          return (
            <Tooltip content="No price on record: carried at cost">
              <Badge>No price, at cost</Badge>
            </Tooltip>
          );
        }
        return (
          <span className="portfolio-holdings__price">
            {flag === 'stale' ? (
              // The mark alone, so the column stays narrow; the word is still there for a screen reader and in the tooltip.
              <Tooltip content={`Stale: last priced more than ${STALE_AFTER_DAYS} days before the as-of date`}>
                <span className="portfolio-holdings__stale" tabIndex={0}>
                  <Clock size={12} strokeWidth={2} aria-hidden="true" />
                  <span className="visually-hidden">Stale</span>
                </span>
              </Tooltip>
            ) : null}
            <span className="portfolio-holdings__pricevalue">
              <span>{formatQty(price, { minDecimals: 2 })}</span>
              {/* A price quoted on the as-of date needs no date; an older one says so on a second line. */}
              {row.price_date !== asOf ? <> <span className="portfolio-holdings__pricedate">{formatDate(row.price_date)}</span></> : null}
            </span>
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

  const currency = firm.base_currency || undefined;
  const headline = (v, extra) => <span title={formatMoney(v, extra)}>{formatMoney(v, { currency, decimals: 0, ...extra })}</span>;
  const securities = data.rows.filter((row) => !row.synthetic);
  const stale = securities.filter((row) => priceFlag(row, asOf) === 'stale').length;
  const unpriced = securities.filter((row) => priceFlag(row, asOf) === 'missing').length;
  const groupings = oneAccount ? GROUPINGS.filter((g) => g.value !== 'account') : GROUPINGS;
  const viewChanged = groupBy !== 'asset_class' || combine;

  return (
    <div className="portfolio-holdings">
      <MetricRow columns={5} className="portfolio-holdings__metrics">
        <MetricCard label="Net value" icon={Wallet} value={headline(figures.net_value)} hint={`As of ${formatDate(asOf)}`} />
        <MetricCard label="Invested cost" icon={Layers} value={headline(figures.invested_cost)} hint="Cash is not in cost" />
        <MetricCard
          label="Unrealized gain"
          icon={TrendingUp}
          value={headline(figures.unrealized_gain, { sign: true })}
          signValue={figures.unrealized_gain}
          delta={figures.unrealized_gain_pct !== null ? <Delta value={figures.unrealized_gain_pct} /> : undefined}
          hint={figures.unrealized_gain_pct !== null ? 'on cost' : undefined}
        />
        <MetricCard label="Cash" icon={Banknote} value={headline(figures.cash)} />
        <MetricCard label="Holdings" icon={ChartPie} value={formatQty(figures.holdings)} hint={figures.accounts > 1 ? `Across ${formatQty(figures.accounts)} accounts` : undefined} />
      </MetricRow>

      {showAllocation && summary.data?.rows?.length ? <AllocationBar rows={summary.data.rows} /> : null}

      <div>
        <FilterBar
          aria-label="Holdings view"
          actions={
            <>
              <Popover
                align="end"
                width={300}
                label="View options"
                trigger={
                  <Button icon={SlidersHorizontal}>
                    View
                    {viewChanged ? <span className="portfolio-holdings__viewdot" aria-hidden="true" /> : null}
                  </Button>
                }
              >
                <div className="portfolio-viewoptions">
                  <Field label="Group by">
                    <Select aria-label="Group holdings by" value={groupBy} onChange={setGroupBy} options={groupings} />
                  </Field>
                  {oneAccount ? null : <Switch checked={combine} onChange={setCombine} label="Combine accounts" description="Show a security held in several accounts as one line" />}
                </div>
              </Popover>
              <Button icon={Download} onClick={exportCsv} disabled={!data.rows.length}>
                Export CSV
              </Button>
            </>
          }
        >
          <span className="portfolio-holdings__count">
            {formatQty(figures.holdings)} {figures.holdings === 1 ? 'holding' : 'holdings'}
            {groupBy !== 'none' ? `, by ${GROUPINGS.find((g) => g.value === groupBy).label.toLowerCase()}` : ''}
          </span>
          {stale ? (
            <Badge tone="warning" icon={Clock}>
              {formatQty(stale)} stale {stale === 1 ? 'price' : 'prices'}
            </Badge>
          ) : null}
          {unpriced ? <Badge>{formatQty(unpriced)} carried at cost</Badge> : null}
        </FilterBar>
        <LedgerTable
          caption="Holdings"
          className="portfolio-holdings__table"
          data={table}
          options={options}
          loading={holdings.isFetching}
          onRowClick={(row) => !row.synthetic && setPosition(row)}
          maxHeight="calc(100dvh - 8.5rem)"
          empty={{ icon: ChartPie, title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top, or enter the first transaction.' }}
        />
        {perAccountWeights ? (
          <p className="portfolio-note">Weight in account is of that account's net value; weight of total and the subtotals are of the whole coverage.</p>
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
