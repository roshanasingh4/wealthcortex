import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDate, formatQty } from '../../lib/format.js';

/**
 * Portfolio against benchmark, both rebased to 100 at the start.
 * `rows` is [{ date, portfolio_index, benchmark_index }] from GET /performance/summary.
 */
export function PerformanceChart({ rows, benchmarkName }) {
  // Plotting needs pixel positions, so this is the one place the decimals become floats.
  const data = (rows || []).map((r) => ({
    date: r.date,
    portfolio: r.portfolio_index === null ? null : Number(r.portfolio_index),
    benchmark: r.benchmark_index === null || r.benchmark_index === undefined ? null : Number(r.benchmark_index),
    exact: r,
  }));
  const hasBenchmark = data.some((d) => d.benchmark !== null);
  if (data.length < 2) return <p className="muted">A chart appears once the period has two or more days.</p>;
  // The chart measures itself with ResizeObserver; without it (old browsers, tests) the table still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;

  const first = data[0].date;
  const last = data[data.length - 1].date;
  const tick = { fontSize: 12, fill: 'var(--wc-muted)' };
  return (
    <figure className="performance-chart" aria-label={`Portfolio${hasBenchmark ? ' and benchmark' : ''} index from ${formatDate(first)} to ${formatDate(last)}, starting at 100`}>
      <figcaption className="performance-chart__legend">
        <span className="performance-chart__key">Portfolio</span>
        {hasBenchmark ? <span className="performance-chart__key performance-chart__key--benchmark">{benchmarkName || 'Benchmark'}</span> : null}
      </figcaption>
      <ResponsiveContainer width="100%" height={280}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--wc-rule)" />
          <XAxis dataKey="date" tickFormatter={(d) => formatDate(d)} minTickGap={56} tick={tick} tickLine={false} axisLine={{ stroke: 'var(--wc-rule-strong)' }} />
          <YAxis domain={['auto', 'auto']} width={56} tickFormatter={(v) => formatQty(String(v), { maxDecimals: 1 })} tick={tick} tickLine={false} axisLine={false} />
          <Tooltip
            isAnimationActive={false}
            cursor={{ stroke: 'var(--wc-rule-strong)' }}
            labelFormatter={(d) => formatDate(d)}
            formatter={(_value, name, item) => [
              formatQty(name === 'Portfolio' ? item.payload.exact.portfolio_index : item.payload.exact.benchmark_index, { maxDecimals: 2, minDecimals: 2 }),
              name,
            ]}
            contentStyle={{ border: '1px solid var(--wc-rule-strong)', borderRadius: 0, background: 'var(--wc-surface)', fontSize: 13, padding: '6px 10px' }}
          />
          {hasBenchmark ? (
            <Line type="linear" dataKey="benchmark" name={benchmarkName || 'Benchmark'} stroke="var(--wc-muted)" strokeWidth={1.25} dot={false} connectNulls isAnimationActive={false} />
          ) : null}
          <Line type="linear" dataKey="portfolio" name="Portfolio" stroke="var(--wc-green)" strokeWidth={1.75} dot={false} activeDot={{ r: 3 }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </figure>
  );
}
