import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { CalendarDays, ChartLine, RefreshCw } from 'lucide-react';
import { formatDate } from '../../lib/format.js';
import { Button, Card, DateInput, EmptyState, ErrorState, Field, FilterBar, IconButton, PageHeader, Popover, SegmentedControl, Select, Skeleton, Switch, Tabs, useToast } from '../../ui';
import { lookbackRange } from '../transactions/lib/dates.js';
import { PerformanceChart } from './PerformanceChart.jsx';
import { Notes, PeriodTable } from './PeriodTable.jsx';
import { Attribution, ByAssetClass, BySecurity, ByYear, Contribution, DailyAudit, Risk } from './tabs.jsx';
import './performance.css';

export const METHODS = [
  { value: 'twr_daily', label: 'Time-weighted, daily valuation' },
  { value: 'modified_dietz', label: 'Modified Dietz' },
  { value: 'xirr', label: 'Money-weighted (XIRR)' },
  { value: 'dietz', label: 'Dietz' },
  { value: 'simple', label: 'Simple return' },
];

const RANGES = [
  { value: '3m', label: '3M' },
  { value: '6m', label: '6M' },
  { value: '1y', label: '1Y' },
  { value: 'fytd', label: 'FYTD' },
  { value: 'all', label: 'All' },
];

const TABS = [
  { id: 'asset-class', label: 'By asset class', Panel: ByAssetClass },
  { id: 'security', label: 'By security', Panel: BySecurity },
  { id: 'contribution', label: 'Contribution', Panel: Contribution },
  { id: 'attribution', label: 'Attribution', Panel: Attribution },
  { id: 'risk', label: 'Risk', Panel: Risk },
  { id: 'year', label: 'By year', Panel: ByYear },
  { id: 'audit', label: 'Daily audit', Panel: DailyAudit },
];

/** Portfolio performance for the coverage and date in the bar at the top. */
export function Performance() {
  const coverage = useCoverage();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [method, setMethod] = useState('');
  const [beforeExpenses, setBeforeExpenses] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [tab, setTab] = useState('asset-class');

  const options = { method: method || undefined, before_expenses: beforeExpenses || undefined };
  const summaryParams = { ...coverage.params, ...options, chart_from: from || undefined, chart_to: to || undefined };
  const summary = useQuery({ queryKey: ['performance', 'summary', summaryParams], queryFn: () => api.get('/performance/summary', summaryParams), placeholderData: keepPreviousData });
  const data = summary.data;

  // The tabs cover the same period as the chart.
  const period = { from: from || data?.chart?.from, to: to || data?.chart?.to };
  const tabParams = { scope_kind: coverage.params.scope_kind, scope_id: coverage.params.scope_id, ...options, ...period };
  const Panel = TABS.find((t) => t.id === tab).Panel;

  const rebuild = useMutation({
    mutationFn: () => api.post('/valuation/rebuild', {
      scope_kind: coverage.params.scope_kind, scope_id: coverage.params.scope_id,
      from: data.periods.find((p) => p.key === 'si')?.from || period.from, to: data.as_of,
    }),
    onSuccess: () => {
      toast.success('Daily valuations recalculated');
      queryClient.invalidateQueries({ queryKey: ['performance'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const nothing = data && !data.periods.some((p) => p.available);
  const benchmark = data?.benchmark?.name;

  // Range tabs set the same from and to as the two date fields; "All" starts at inception.
  const inception = data?.periods.find((p) => p.key === 'si')?.from;
  const rangeFor = (id) => (data ? lookbackRange(id, data.as_of, inception || data.chart.from) : null);
  const activeRange = data ? RANGES.find((r) => { const x = rangeFor(r.value); return x.from === period.from && x.to === period.to; })?.value : undefined;
  const chooseRange = (id) => {
    const next = rangeFor(id);
    setFrom(next.from);
    setTo(next.to);
  };

  return (
    <>
      <PageHeader
        title="Performance"
        description={`Returns for ${coverage.scope_label}${data?.as_of ? ` as of ${formatDate(data.as_of)}` : ''}.`}
        actions={data && !nothing && hasRole(user, 'admin', 'operations') ? (
          <Button icon={RefreshCw} onClick={() => rebuild.mutate()} busy={rebuild.isPending}>Recalculate valuations</Button>
        ) : null}
      />
      <FilterBar aria-label="Return options">
        <Select className="performance-method" aria-label="Return method" value={method || data?.method || ''} onChange={setMethod} options={data?.methods || METHODS} />
        <Switch checked={beforeExpenses} onChange={setBeforeExpenses} label="Before expenses" />
        <span className="performance-hint">The switch sets which return the excess, the chart and the analysis use. The table shows both.</span>
      </FilterBar>

      {summary.isPending ? (
        <div className="performance-stack" aria-busy="true">
          <span className="visually-hidden" role="status">Loading performance</span>
          <Card title="Returns by period" flush>
            <PeriodTable loading frame={false} />
          </Card>
          <Card title="Portfolio against benchmark">
            <Skeleton width="100%" height={280} radius="var(--radius-md)" />
          </Card>
        </div>
      ) : null}
      {summary.error ? <ErrorState error={summary.error} title="Performance could not be loaded" onRetry={summary.refetch} /> : null}
      {nothing ? (
        <EmptyState
          icon={ChartLine}
          title={`No performance to show for ${coverage.scope_label}`}
          description={data.notes?.[0] || 'Returns appear once an account has an inception date on or before the as-of date. Pick a later date or a wider coverage in the bar at the top.'}
        />
      ) : null}

      {data && !nothing ? (
        <div className="performance-stack">
          <Card title="Returns by period" description={benchmark ? `Portfolio against ${benchmark}, with the excess return` : 'Portfolio return for each standard period'} flush footer={data.notes?.length ? <Notes notes={data.notes} /> : undefined}>
            <PeriodTable data={data} loading={summary.isFetching && !data} frame={false} />
          </Card>

          <Card
            className="performance-chartcard"
            title="Portfolio against benchmark"
            description={`Both lines start at 100 on ${formatDate(data.chart.from)}. The period also applies to the analysis below.`}
            actions={
              <div className="performance-range">
                <SegmentedControl size="sm" aria-label="Period for the chart and the analysis" value={activeRange} onChange={chooseRange} options={RANGES} />
                <Popover
                  align="end"
                  width={300}
                  label="Custom period"
                  trigger={<IconButton icon={CalendarDays} label="Custom period" variant={from || to ? 'secondary' : 'ghost'} size="sm" />}
                >
                  <div className="performance-custom">
                    <Field label="From close of">
                      <DateInput value={from || data.chart.from} max={to || data.chart.to} onChange={setFrom} />
                    </Field>
                    <Field label="To">
                      <DateInput value={to || data.chart.to} min={from || data.chart.from} onChange={setTo} />
                    </Field>
                    <Button variant="ghost" size="sm" disabled={!from && !to} onClick={() => { setFrom(''); setTo(''); }}>Reset period</Button>
                  </div>
                </Popover>
              </div>
            }
          >
            <PerformanceChart rows={data.chart.rows} benchmarkName={benchmark} />
          </Card>

          <section className="performance-analysis" aria-label="Analysis for the period">
            <Tabs label="Performance analysis" value={tab} onChange={setTab} tabs={TABS.map(({ id, label }) => ({ id, label }))} />
            <div className="performance-panel" role="tabpanel" aria-label={TABS.find((t) => t.id === tab).label}>
              <Panel params={tabParams} />
            </div>
          </section>
        </div>
      ) : null}
    </>
  );
}
