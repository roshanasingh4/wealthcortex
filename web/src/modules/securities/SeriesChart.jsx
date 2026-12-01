import { useMemo, useState } from 'react';
import { Area, AreaChart, CartesianGrid, Tooltip as ChartHover, XAxis, YAxis } from 'recharts';
import { formatDate, formatQty } from '../../lib/format.js';
import { Card, ChartFrame, ChartTooltip, chartTheme, SegmentedControl } from '../../ui';

const RANGES = [
  { value: '1m', label: '1M', months: 1 },
  { value: '3m', label: '3M', months: 3 },
  { value: '6m', label: '6M', months: 6 },
  { value: 'all', label: 'All', months: null },
];

/** 'YYYY-MM-DD' moved back by whole months, clamped to the end of a shorter month. */
function monthsBefore(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

const shortDate = (d) => formatDate(d).replace(/ \d{4}$/, '');

/**
 * One value over time (prices, benchmark levels) as an area chart in a card, with a
 * range switch. `points` is [{ date: 'YYYY-MM-DD', value: '123.45' }] in any order.
 */
export function SeriesChart({ points, label, title = label, loading = false, decimals = 4 }) {
  const [range, setRange] = useState('all');
  const data = useMemo(
    () =>
      [...(points || [])]
        .filter((p) => p.date && p.value !== null && p.value !== undefined)
        .sort((a, b) => (a.date < b.date ? -1 : 1))
        // Plotting needs a pixel position, so this is the one place a decimal becomes a float.
        .map((p) => ({ date: p.date, value: Number(p.value), exact: p.value })),
    [points],
  );

  // The chart measures itself with ResizeObserver; without it (old browsers, tests) the table still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;

  const months = RANGES.find((r) => r.value === range)?.months;
  const from = months && data.length ? monthsBefore(data[data.length - 1].date, months) : null;
  const shown = from ? data.filter((p) => p.date >= from) : data;
  const t = chartTheme();
  const spansYears = shown.length > 1 && shown[0].date.slice(0, 4) !== shown[shown.length - 1].date.slice(0, 4);

  return (
    <Card
      title={title}
      description={shown.length > 1 ? `${formatDate(shown[0].date)} to ${formatDate(shown[shown.length - 1].date)}` : undefined}
      actions={data.length > 1 ? <SegmentedControl size="sm" aria-label="Range" value={range} onChange={setRange} options={RANGES} /> : null}
    >
      <ChartFrame
        height={data.length < 2 && !loading ? 96 : 240}
        label={shown.length > 1 ? `${label} from ${formatDate(shown[0].date)} to ${formatDate(shown[shown.length - 1].date)}` : label}
        loading={loading}
        empty={shown.length < 2 && (data.length < 2 ? 'A chart appears once there are two or more values.' : 'Fewer than two values in this range.')}
      >
        <AreaChart data={shown} margin={t.margin}>
          <CartesianGrid {...t.grid} />
          <XAxis dataKey="date" {...t.xAxis} minTickGap={56} tickFormatter={(d) => (spansYears ? formatDate(d) : shortDate(d))} />
          <YAxis {...t.yAxis} width={60} domain={['auto', 'auto']} tickFormatter={(v) => formatQty(String(v), { maxDecimals: 2 })} />
          <ChartHover {...t.tooltip} content={<ChartTooltip labelFormatter={(d) => formatDate(d)} valueFormatter={(_v, _key, item) => formatQty(item.payload.exact, { maxDecimals: decimals, minDecimals: 2 })} />} />
          <Area dataKey="value" name={label} {...t.area(0)} />
        </AreaChart>
      </ChartFrame>
    </Card>
  );
}
