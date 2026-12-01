import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, Checkbox, DateInput, EmptyState, ErrorState, Field, PageHeader, Select, Spinner, Tabs, Toolbar, useToast } from '../../ui';
import { PerformanceChart } from './PerformanceChart.jsx';
import { Notes, PeriodTable } from './PeriodTable.jsx';
import { Attribution, ByAssetClass, BySecurity, Contribution, DailyAudit, Risk } from './tabs.jsx';
import './performance.css';

export const METHODS = [
  { value: 'twr_daily', label: 'Time-weighted, daily valuation' },
  { value: 'modified_dietz', label: 'Modified Dietz' },
  { value: 'xirr', label: 'Money-weighted (XIRR)' },
  { value: 'dietz', label: 'Dietz' },
  { value: 'simple', label: 'Simple return' },
];

const TABS = [
  { id: 'asset-class', label: 'By asset class', Panel: ByAssetClass },
  { id: 'security', label: 'By security', Panel: BySecurity },
  { id: 'contribution', label: 'Contribution', Panel: Contribution },
  { id: 'attribution', label: 'Attribution', Panel: Attribution },
  { id: 'risk', label: 'Risk', Panel: Risk },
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
  const summary = useQuery({ queryKey: ['performance', 'summary', summaryParams], queryFn: () => api.get('/performance/summary', summaryParams) });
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
  return (
    <>
      <PageHeader
        title="Performance"
        description={`Returns for ${coverage.scope_label}${data?.as_of ? ` as of ${formatDate(data.as_of)}` : ''}. Change the coverage and the date in the bar at the top.`}
        actions={data && !nothing && hasRole(user, 'admin', 'operations') ? (
          <Button onClick={() => rebuild.mutate()} busy={rebuild.isPending}>Recalculate valuations</Button>
        ) : null}
      />
      <Toolbar className="performance-controls" aria-label="Return options">
        <Field label="Return method" className="performance-controls__wide">
          <Select value={method || data?.method || ''} onChange={setMethod} options={data?.methods || METHODS} />
        </Field>
        <div className="performance-controls__check">
          <Checkbox checked={beforeExpenses} onChange={setBeforeExpenses} label="Before expenses" />
        </div>
      </Toolbar>

      {summary.isPending ? <Spinner label="Loading performance" /> : null}
      {summary.error ? <ErrorState error={summary.error} title="Performance could not be loaded" onRetry={summary.refetch} /> : null}
      {nothing ? (
        <EmptyState
          title={`No performance to show for ${coverage.scope_label}`}
          description={data.notes?.[0] || 'Returns appear once an account has an inception date on or before the as-of date. Pick a later date or a wider coverage in the bar at the top.'}
        />
      ) : null}

      {data && !nothing ? (
        <>
          <section className="performance-section" aria-label="Returns by period">
            <PeriodTable data={data} loading={summary.isFetching && !data} />
            <Notes notes={data.notes} />
          </section>

          <section className="performance-section" aria-labelledby="performance-chart-title">
            <h2 id="performance-chart-title">Portfolio against benchmark</h2>
            <Toolbar className="performance-controls" aria-label="Period for the chart and the tabs below">
              <Field label="From close of">
                <DateInput value={from || data.chart.from} max={to || data.chart.to} onChange={setFrom} />
              </Field>
              <Field label="To">
                <DateInput value={to || data.chart.to} min={from || data.chart.from} onChange={setTo} />
              </Field>
              {from || to ? (
                <Button variant="quiet" onClick={() => { setFrom(''); setTo(''); }}>Reset period</Button>
              ) : null}
            </Toolbar>
            <PerformanceChart rows={data.chart.rows} benchmarkName={data.benchmark?.name} />
            <p className="performance-note">Both lines start at 100 on {formatDate(data.chart.from)} and are time-weighted. The same period applies to the tabs below.</p>
          </section>

          <section className="performance-section" aria-label="Analysis for the period">
            <Tabs label="Performance analysis" value={tab} onChange={setTab} tabs={TABS.map(({ id, label }) => ({ id, label }))} />
            <Panel params={tabParams} />
          </section>
        </>
      ) : null}
    </>
  );
}
