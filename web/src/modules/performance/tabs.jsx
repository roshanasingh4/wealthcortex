// The panels under the tabs of the Performance page. Each takes `params`: coverage, period,
// method and the expenses switch, already shaped for the query string.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate, formatPct, formatQty } from '../../lib/format.js';
import { Button, DataTable, EmptyState, ErrorState, KeyValue, NumberInput, RefPicker, Spinner, Stat, StatRow, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { Notes } from './PeriodTable.jsx';

const usePerformance = (path, params, extra) =>
  useQuery({ queryKey: ['performance', path, params, extra ?? null], queryFn: () => api.get(`/performance/${path}`, { ...params, ...extra }) });

const periodNote = (data) => (data?.from ? `From the close of ${formatDate(data.from)} to ${formatDate(data.to)}.` : null);

const SEGMENT_COLUMNS = (first) => [
  first,
  { key: 'begin_value', label: 'Opening value', format: 'money' },
  { key: 'net_flow', label: 'Net purchases', format: 'money', signed: true },
  { key: 'end_value', label: 'Closing value', format: 'money' },
  { key: 'gain', label: 'Gain', format: 'money', signed: true },
  { key: 'return_pct', label: 'Return', format: 'pct', signed: true },
  { key: 'avg_weight_pct', label: 'Average weight', format: 'pct' },
  { key: 'contribution_pct', label: 'Contribution', format: 'pct', signed: true },
];
const SEGMENT_NOTE = 'Modified Dietz per segment. Cash and other net assets holds everything that is not a security position, and bears the expenses.';

function SegmentTable({ path, params, first, emptyTitle }) {
  const q = usePerformance(path, params);
  return (
    <>
      <DataTable
        rowKey="key"
        columns={SEGMENT_COLUMNS(first)}
        rows={q.data?.rows}
        loading={q.isPending}
        error={q.error}
        onRetry={q.refetch}
        totals={q.data ? { label: 'Portfolio', ...q.data.totals } : undefined}
        empty={{ title: emptyTitle, description: 'Widen the period or change the coverage.' }}
      />
      <Notes notes={[periodNote(q.data), SEGMENT_NOTE].filter(Boolean)} />
    </>
  );
}

export const ByAssetClass = ({ params }) => <SegmentTable path="by-asset-class" params={params} first={{ key: 'label', label: 'Asset class' }} emptyTitle="No holdings in this period" />;
export const BySecurity = ({ params }) => (
  <SegmentTable path="by-security" params={params} emptyTitle="No holdings in this period"
    first={{ key: 'label', label: 'Security', render: (r) => (r.code && r.code !== 'CASH' ? `${r.label} (${r.code})` : r.label) }} />
);

/** Sortable contribution table with a bar per row. */
export function Contribution({ params }) {
  const q = usePerformance('contribution', params);
  const [sort, setSort] = useState({ key: 'contribution_pct', dir: 'desc' });
  const rows = useMemo(() => {
    const list = [...(q.data?.rows || [])];
    const numeric = sort.key !== 'label';
    // Ordering and bar lengths only; the figures shown stay the server's decimal strings.
    const value = (r) => (numeric ? (r[sort.key] === null ? -Infinity : Number(r[sort.key])) : String(r.label).toLowerCase());
    list.sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) * (sort.dir === 'asc' ? 1 : -1));
    return list;
  }, [q.data, sort]);
  const largest = Math.max(0, ...rows.map((r) => Math.abs(Number(r.contribution_pct ?? 0))));
  const t = q.data?.totals;
  return (
    <>
      {t ? (
        <StatRow>
          <Stat label="Portfolio return" value={formatPct(t.portfolio_return_pct)} signValue={t.portfolio_return_pct} />
          <Stat label="Sum of contributions" value={formatPct(t.contribution_sum_pct)} signValue={t.contribution_sum_pct} />
          <Stat label="Residual" value={formatPct(t.residual_pct)} hint="Return less the sum of contributions" />
        </StatRow>
      ) : null}
      <DataTable
        rowKey="key"
        sort={sort}
        onSort={(key, dir) => setSort({ key, dir })}
        columns={[
          { key: 'label', label: 'Security', sortable: true },
          { key: 'avg_weight_pct', label: 'Average weight', format: 'pct', sortable: true },
          { key: 'return_pct', label: 'Return', format: 'pct', signed: true, sortable: true },
          { key: 'contribution_pct', label: 'Contribution', format: 'pct', signed: true, sortable: true },
          {
            key: 'bar', label: '', width: 180,
            render: (r) => {
              const v = Number(r.contribution_pct ?? 0);
              const width = largest ? `${(Math.abs(v) / largest) * 50}%` : '0%';
              return (
                <div className="performance-bar" aria-hidden="true">
                  <div className={['performance-bar__fill', v < 0 && 'is-negative'].filter(Boolean).join(' ')} style={{ width }} />
                </div>
              );
            },
          },
        ]}
        rows={rows}
        loading={q.isPending}
        error={q.error}
        onRetry={q.refetch}
        empty={{ title: 'No holdings in this period', description: 'Widen the period or change the coverage.' }}
      />
      <Notes notes={[periodNote(q.data), 'Contribution is average weight times modified Dietz return. The residual is the gap between the sum and the return by the chosen method.'].filter(Boolean)} />
    </>
  );
}

/** Brinson attribution by asset class. Benchmark weights are entered here; nothing is stored. */
export function Attribution({ params }) {
  const [draft, setDraft] = useState({}); // asset_class_code -> { weight, benchmark_id }
  const [applied, setApplied] = useState(null);
  const q = usePerformance('attribution', params, applied ? { benchmark_weights: applied } : null);
  const classes = q.data?.rows || [];
  const set = (code, patch) => setDraft((d) => ({ ...d, [code]: { ...d[code], ...patch } }));
  const entered = classes.filter((c) => draft[c.asset_class_code]?.weight).map((c) => ({
    asset_class_code: c.asset_class_code, weight: draft[c.asset_class_code].weight, benchmark_id: draft[c.asset_class_code].benchmark_id ?? undefined,
  }));
  const pct = (key, label) => ({ key, label, format: 'pct', signed: true });
  return (
    <>
      {classes.length ? (
        <>
          <div className="performance-weights" role="group" aria-label="Benchmark weights by asset class">
            <span className="performance-weights__head">Asset class</span>
            <span className="performance-weights__head">Benchmark weight</span>
            <span className="performance-weights__head">Benchmark for its return</span>
            {classes.map((c) => (
              <div key={c.asset_class_code} style={{ display: 'contents' }}>
                <span>{c.asset_class}</span>
                <NumberInput aria-label={`Benchmark weight for ${c.asset_class}`} allowNegative={false} value={draft[c.asset_class_code]?.weight ?? ''} onChange={(weight) => set(c.asset_class_code, { weight })} />
                <RefPicker aria-label={`Benchmark for ${c.asset_class}`} resource="benchmarks" value={draft[c.asset_class_code]?.benchmark_id ?? null} onChange={(benchmark_id) => set(c.asset_class_code, { benchmark_id })} />
              </div>
            ))}
          </div>
          <Toolbar>
            <Button variant="primary" disabled={!entered.length} onClick={() => setApplied(JSON.stringify(entered))}>Run attribution</Button>
            {applied ? <Button variant="quiet" onClick={() => setApplied(null)}>Clear benchmark weights</Button> : null}
          </Toolbar>
        </>
      ) : null}
      <DataTable
        rowKey="asset_class_code"
        columns={[
          { key: 'asset_class', label: 'Asset class' },
          { key: 'portfolio_weight_pct', label: 'Portfolio weight', format: 'pct' },
          { key: 'benchmark_weight_pct', label: 'Benchmark weight', format: 'pct' },
          pct('portfolio_return_pct', 'Portfolio return'), pct('benchmark_return_pct', 'Benchmark return'),
          pct('allocation_pct', 'Allocation'), pct('selection_pct', 'Selection'), pct('interaction_pct', 'Interaction'), pct('total_effect_pct', 'Total effect'),
        ]}
        rows={q.data?.rows}
        loading={q.isPending}
        error={q.error}
        onRetry={q.refetch}
        totals={q.data ? { asset_class: 'Total', ...q.data.totals } : undefined}
        empty={{ title: 'No holdings in this period', description: 'Widen the period or change the coverage.' }}
      />
      <Notes notes={[periodNote(q.data), ...(q.data?.notes || []), 'Weights are scaled to add up to 100. An asset class without a benchmark for its return leaves the effects empty.'].filter(Boolean)} />
    </>
  );
}

export function Risk({ params }) {
  const q = usePerformance('risk', params);
  if (q.isPending) return <Spinner label="Loading risk measures" />;
  if (q.error) return <ErrorState error={q.error} title="The risk measures could not be loaded" onRetry={q.refetch} />;
  const { portfolio: p, benchmark_stats: b, relative: r, benchmark } = q.data;
  if (!q.data.observations) return <EmptyState title="No returns in this period" description="Widen the period or pick a coverage with invested accounts." />;
  const ratio = (v) => formatQty(v, { maxDecimals: 2, minDecimals: 2 });
  return (
    <div className="stack-lg">
      <StatRow>
        <Stat label="Return" value={formatPct(p.return_pct)} signValue={p.return_pct} hint={p.annualized_return_pct ? `${formatPct(p.annualized_return_pct)} annualized` : undefined} />
        <Stat label="Volatility" value={formatPct(p.volatility_pct)} hint="Annualized" />
        <Stat label="Maximum drawdown" value={formatPct(p.max_drawdown_pct)} signValue={p.max_drawdown_pct}
          hint={p.drawdown_trough_date ? `${formatDate(p.drawdown_peak_date)} to ${formatDate(p.drawdown_trough_date)}` : undefined} />
        <Stat label="Sharpe ratio" value={ratio(p.sharpe)} />
        <Stat label="Sortino ratio" value={ratio(p.sortino)} />
      </StatRow>
      <KeyValue columns={2} items={[
        { label: 'Benchmark', value: benchmark?.name },
        { label: 'Benchmark return', value: b ? formatPct(b.return_pct) : null },
        { label: 'Excess return', value: r ? formatPct(r.excess_return_pct, { sign: true }) : null },
        { label: 'Benchmark volatility', value: b ? formatPct(b.volatility_pct) : null },
        { label: 'Beta', value: r ? ratio(r.beta) : null },
        { label: 'Benchmark maximum drawdown', value: b ? formatPct(b.max_drawdown_pct) : null },
        { label: 'Tracking error', value: r ? formatPct(r.tracking_error_pct) : null },
        { label: 'Risk-free rate', value: formatPct(q.data.risk_free_rate_pct) },
        { label: 'Information ratio', value: r ? ratio(r.information_ratio) : null },
        { label: 'Daily returns used', value: formatQty(q.data.observations) },
      ]} />
      <Notes notes={[periodNote(q.data), ...q.data.notes].filter(Boolean)} />
    </div>
  );
}

/** Daily valuation audit: enough to check a time-weighted return by hand. */
export function DailyAudit({ params }) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const q = usePerformance('audit', params);
  const save = async () => {
    setSaving(true);
    try {
      await download('/performance/audit', { ...params, format: 'csv' }, { filename: 'performance-audit.csv' });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <Toolbar>
        <span className="muted">Daily return is closing value over opening value plus flow, less one. The index links the days from 100.</span>
        <ToolbarSpacer />
        <Button onClick={save} busy={saving} disabled={!q.data?.rows?.length}>Download CSV</Button>
      </Toolbar>
      <DataTable
        rowKey="date"
        columns={[
          { key: 'date', label: 'Date', format: 'date', width: 120 },
          { key: 'opening_value', label: 'Opening value', format: 'money' },
          { key: 'flow', label: 'Capital flow', format: 'money', signed: true },
          { key: 'expenses', label: 'Expenses', format: 'money' },
          { key: 'closing_value', label: 'Closing value', format: 'money' },
          { key: 'daily_return_pct', label: 'Daily return', format: (v) => <span className="num">{formatPct(v, { decimals: 4 })}</span>, align: 'right', signed: true },
          { key: 'linked_index', label: 'Linked index', format: (v) => <span className="num">{formatQty(v, { maxDecimals: 4, minDecimals: 4 })}</span>, align: 'right' },
          { key: 'flagged', label: '', render: (r) => (r.flagged ? 'No capital at start of day' : '') },
        ]}
        rows={q.data?.rows}
        loading={q.isPending}
        error={q.error}
        onRetry={q.refetch}
        totals={q.data ? { date: 'Total', flow: q.data.totals.net_flow, expenses: q.data.totals.expenses, daily_return_pct: q.data.totals.return_pct, linked_index: q.data.totals.linked_index } : undefined}
        empty={{ title: 'No days in this period', description: 'Choose a from date before the to date.' }}
      />
      <Notes notes={[periodNote(q.data), 'The first row is the opening valuation. Flows count from the start of their day.'].filter(Boolean)} />
    </>
  );
}
