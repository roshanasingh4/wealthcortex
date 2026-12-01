import { formatDate } from '../../lib/format.js';
import { DataTable } from '../../ui';

/** Label for a return method code, from the list the server sends. */
export function methodLabel(methods, value) {
  return (methods || []).find((m) => m.value === value)?.label || value || '';
}

/**
 * The standard period table: one row per period with portfolio, benchmark and excess return.
 * `data` is the response of GET /performance/summary (or anything shaped like periodTable).
 */
export function PeriodTable({ data, loading, error, onRetry }) {
  const benchmark = data?.benchmark?.name;
  return (
    <DataTable
      caption="Returns by period"
      rowKey="key"
      maxHeight="none"
      columns={[
        { key: 'label', label: 'Period' },
        { key: 'from', label: 'From close of', format: 'date', width: 130 },
        { key: 'to', label: 'To', format: 'date', width: 120 },
        { key: 'return_pct', label: 'Portfolio', format: 'pct', signed: true },
        { key: 'benchmark_return_pct', label: benchmark ? `Benchmark (${benchmark})` : 'Benchmark', format: 'pct', signed: true },
        { key: 'excess_return_pct', label: 'Excess', format: 'pct', signed: true },
        { key: 'basis', label: 'Basis', render: (p) => (!p.available ? 'Not available' : p.annualized ? 'Annualized' : 'Period return') },
      ]}
      rows={data?.periods}
      loading={loading}
      error={error}
      onRetry={onRetry}
      empty={{ title: 'No periods to show', description: 'Pick a coverage with accounts that have an inception date.' }}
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
