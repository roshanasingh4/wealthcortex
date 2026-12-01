import { CartesianGrid, Line, LineChart, Tooltip as ChartHover, XAxis, YAxis } from 'recharts';
import { formatDate, formatQty } from '../../lib/format.js';
import { ChartFrame, ChartTooltip, chartTheme } from '../../ui';

const dayMonth = (d) => formatDate(d).replace(/ \d{4}$/, '');
const monthYear = (d) => formatDate(d).replace(/^\d+ /, '');

/**
 * Portfolio against benchmark, both rebased to 100 at the start: the portfolio in the first
 * series colour, the benchmark as the grey dashed line. Put it in a Card.
 * `rows` is [{ date, portfolio_index, benchmark_index }] from GET /performance/summary.
 */
export function PerformanceChart({ rows, benchmarkName, loading = false, height = 280 }) {
  const t = chartTheme();
  // Plotting needs pixel positions, so this is the one place the decimals become floats.
  const data = (rows || []).map((r) => ({
    date: r.date,
    portfolio: r.portfolio_index === null ? null : Number(r.portfolio_index),
    benchmark: r.benchmark_index === null || r.benchmark_index === undefined ? null : Number(r.benchmark_index),
    exact: r,
  }));
  const hasBenchmark = data.some((d) => d.benchmark !== null);
  const benchmark = benchmarkName || 'Benchmark';
  // The chart measures itself with ResizeObserver; without it (old browsers, tests) the table still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;

  const first = data[0]?.date;
  const last = data[data.length - 1]?.date;
  const long = first && last && Number(last.slice(0, 4)) * 12 + Number(last.slice(5, 7)) - (Number(first.slice(0, 4)) * 12 + Number(first.slice(5, 7))) > 9;
  return (
    <ChartFrame
      height={height}
      loading={loading}
      empty={!loading && data.length < 2 ? 'A chart appears once the period has two or more days.' : undefined}
      label={first ? `Portfolio${hasBenchmark ? ' and benchmark' : ''} index from ${formatDate(first)} to ${formatDate(last)}, starting at 100` : 'Portfolio index'}
      legend={[{ label: 'Portfolio', color: t.series(0) }, ...(hasBenchmark ? [{ label: benchmark, color: t.neutral, dashed: true }] : [])]}
    >
      <LineChart data={data} margin={t.margin}>
        <CartesianGrid {...t.grid} />
        <XAxis dataKey="date" {...t.xAxis} tickFormatter={long ? monthYear : dayMonth} minTickGap={56} />
        <YAxis {...t.yAxis} domain={['auto', 'auto']} tickFormatter={(v) => formatQty(String(v), { maxDecimals: 1 })} />
        <ChartHover
          {...t.tooltip}
          content={
            <ChartTooltip
              labelFormatter={(d) => formatDate(d)}
              valueFormatter={(_value, name, item) => formatQty(name === 'Portfolio' ? item.payload.exact.portfolio_index : item.payload.exact.benchmark_index, { maxDecimals: 2, minDecimals: 2 })}
            />
          }
        />
        {hasBenchmark ? <Line dataKey="benchmark" name={benchmark} {...t.benchmark} type="linear" connectNulls /> : null}
        <Line dataKey="portfolio" name="Portfolio" {...t.line(0)} type="linear" strokeWidth={2} />
      </LineChart>
    </ChartFrame>
  );
}
