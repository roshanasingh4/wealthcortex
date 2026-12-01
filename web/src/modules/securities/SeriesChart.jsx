import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDate, formatQty } from '../../lib/format.js';

/**
 * A small line chart of one value over time (prices, benchmark levels).
 * `points` is [{ date: 'YYYY-MM-DD', value: '123.45' }] in any order.
 */
export function SeriesChart({ points, label }) {
  const data = [...(points || [])]
    .filter((p) => p.date && p.value !== null && p.value !== undefined)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    // Plotting needs a pixel position, so this is the one place a decimal becomes a float.
    .map((p) => ({ date: p.date, value: Number(p.value), exact: p.value }));

  if (data.length < 2) return <p className="muted securities-chart__empty">A chart appears once there are two or more values.</p>;
  // The chart measures itself with ResizeObserver; without it (old browsers, tests) the table still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;

  return (
    <figure className="securities-chart" aria-label={`${label} from ${formatDate(data[0].date)} to ${formatDate(data[data.length - 1].date)}`}>
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--wc-rule)" />
          <XAxis dataKey="date" tickFormatter={(d) => formatDate(d)} minTickGap={48} tick={{ fontSize: 12, fill: 'var(--wc-muted)' }} tickLine={false} axisLine={{ stroke: 'var(--wc-rule-strong)' }} />
          <YAxis
            domain={['auto', 'auto']}
            width={72}
            tickFormatter={(v) => formatQty(String(v), { maxDecimals: 2 })}
            tick={{ fontSize: 12, fill: 'var(--wc-muted)' }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            isAnimationActive={false}
            cursor={{ stroke: 'var(--wc-rule-strong)' }}
            labelFormatter={(d) => formatDate(d)}
            formatter={(_value, _name, item) => [formatQty(item.payload.exact, { maxDecimals: 4 }), label]}
            contentStyle={{ border: '1px solid var(--wc-rule-strong)', borderRadius: 0, background: 'var(--wc-surface)', fontSize: 13, padding: '6px 10px' }}
          />
          <Line type="linear" dataKey="value" name={label} stroke="var(--wc-green)" strokeWidth={1.5} dot={data.length <= 30 ? { r: 2, fill: 'var(--wc-green)' } : false} activeDot={{ r: 4 }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </figure>
  );
}
