import { ChartNoAxesColumn } from 'lucide-react';
import { formatDate } from '../../lib/format.js';
import { Badge, DataTable, Delta } from '../../ui';

/** Label for a return method code, from the list the server sends. */
export function methodLabel(methods, value) {
  return (methods || []).find((m) => m.value === value)?.label || value || '';
}

/**
 * The standard period table: one row per period with portfolio, benchmark and excess return.
 * `data` is the response of GET /performance/summary (or anything shaped like periodTable).
 * `frame={false}` and `density` pass through for a table inside a card.
 * The return after expenses and the return before expenses are shown side by side when the data has both.
 */
export function PeriodTable({ data, loading, error, onRetry, frame = true, density }) {
  const benchmark = data?.benchmark?.name;
  // When the server sends the return after and before expenses, both are shown; the excess is against the one chosen.
  const both = Boolean(data?.periods?.some((p) => p.net_return_pct !== undefined && p.gross_return_pct !== undefined));
  const chosen = data?.before_expenses ? 'gross_return_pct' : 'net_return_pct';
  const returns = both
    ? [
        { key: 'net_return_pct', label: 'After expenses', format: 'pct', signed: true, className: chosen === 'net_return_pct' ? undefined : 'performance-benchmark' },
        { key: 'gross_return_pct', label: 'Before expenses', format: 'pct', signed: true, className: chosen === 'gross_return_pct' ? undefined : 'performance-benchmark' },
      ]
    : [{ key: 'return_pct', label: 'Portfolio', format: 'pct', signed: true }];
  return (
    <DataTable
      caption="Returns by period"
      rowKey="key"
      maxHeight="none"
      frame={frame}
      density={density}
      skeletonRows={6}
      columns={[
        { key: 'label', label: 'Period', render: (p) => <span className="performance-period">{p.label}</span> },
        { key: 'from', label: 'From close of', format: 'date', width: 130 },
        { key: 'to', label: 'To', format: 'date', width: 120 },
        ...returns,
        { key: 'benchmark_return_pct', label: benchmark ? `Benchmark (${benchmark})` : 'Benchmark', format: 'pct', className: 'performance-benchmark' },
        {
          key: 'excess_return_pct',
          label: both ? `Excess, ${data.before_expenses ? 'before' : 'after'} expenses` : 'Excess',
          align: 'right',
          width: 120,
          render: (p) => (p.excess_return_pct === null || p.excess_return_pct === undefined ? <span className="subtle">—</span> : <Delta value={p.excess_return_pct} />),
        },
        {
          key: 'basis',
          label: 'Basis',
          width: 140,
          render: (p) => (!p.available ? <Badge variant="outline">Not available</Badge> : p.annualized ? <Badge tone="info">Annualized</Badge> : <Badge>Period return</Badge>),
        },
      ]}
      rows={data?.periods}
      loading={loading}
      error={error}
      onRetry={onRetry}
      empty={{ icon: ChartNoAxesColumn, title: 'No periods to show', description: 'Pick a coverage with accounts that have an inception date.' }}
    />
  );
}

/** Footnotes under a performance table. */
export function Notes({ notes, asOf }) {
  const list = [...(asOf ? [`As of ${formatDate(asOf)}.`] : []), ...(notes || [])];
  if (!list.length) return null;
  return (
    <ul className="performance-note">
      {list.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}
