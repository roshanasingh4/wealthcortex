import { ResponsiveContainer } from 'recharts';
import { cx } from './cx.js';
import { EmptyState, Skeleton, seriesColor } from './feedback.jsx';
import './charts.css';

// Chart helpers for recharts. Charts have no border of their own (they sit in a Card),
// horizontal grid lines only, 11px axis text, and a small card for a tooltip.
//
//   const t = chartTheme();
//   <ChartFrame height={240} label="Net value by month">
//     <AreaChart data={data} margin={t.margin}>
//       <CartesianGrid {...t.grid} />
//       <XAxis dataKey="date" {...t.xAxis} tickFormatter={monthLabel} />
//       <YAxis {...t.yAxis} tickFormatter={compactNumber} />
//       <Tooltip {...t.tooltip} content={<ChartTooltip valueFormatter={(v, name, item) => formatMoney(item.payload.exact)} />} />
//       <Area dataKey="value" name="Net value" {...t.area(0)} />
//       <Line dataKey="benchmark" name="Benchmark" {...t.benchmark} />
//     </AreaChart>
//   </ChartFrame>

/**
 * Colours and ready-made props for recharts, taken from the design tokens. Every colour
 * is a CSS variable reference, so a chart follows the light or dark theme without being
 * rendered again. Never pass a hex to a chart.
 *
 * colors          the seven series colours, in order; `series(i)` cycles past seven
 * positive / negative / neutral   for gain and loss, in and out
 * grid            props for <CartesianGrid>: horizontal lines only
 * xAxis / yAxis   props for <XAxis> / <YAxis>: 11px quiet ticks, no axis lines
 * tooltip         props for <Tooltip> on line and area charts (a hairline cursor)
 * barTooltip      props for <Tooltip> on bar charts (a band cursor)
 * line(i)         props for the i-th <Line>
 * area(i)         props for the i-th <Area>: the line plus an 8% fill
 * bar(i)          props for the i-th <Bar>; pass a colour instead of an index if you like
 * benchmark       props for a benchmark <Line>: always the grey series, dashed
 * margin          the chart margin that lines the plot up with the card padding
 */
export function chartTheme() {
  const tick = { fontSize: 11, fill: 'var(--text-tertiary)' };
  const colorOf = (i) => (typeof i === 'string' ? i : seriesColor(i || 0));
  const lineBase = { strokeWidth: 1.75, dot: false, isAnimationActive: false };
  return {
    colors: [0, 1, 2, 3, 4, 5, 6].map(seriesColor),
    series: seriesColor,
    positive: 'var(--positive)',
    negative: 'var(--negative)',
    neutral: 'var(--chart-7)',
    margin: { top: 8, right: 8, bottom: 0, left: 0 },
    grid: { stroke: 'var(--border)', strokeWidth: 1, vertical: false },
    xAxis: { tick, tickLine: false, axisLine: false, tickMargin: 8, minTickGap: 24 },
    yAxis: { tick, tickLine: false, axisLine: false, tickMargin: 4, width: 52 },
    tooltip: { cursor: { stroke: 'var(--border-strong)', strokeWidth: 1 }, isAnimationActive: false, content: <ChartTooltip /> },
    barTooltip: { cursor: { fill: 'var(--bg-muted)', opacity: 0.7 }, isAnimationActive: false, content: <ChartTooltip /> },
    line: (i) => ({ ...lineBase, type: 'monotone', stroke: colorOf(i), activeDot: { r: 3.5, fill: colorOf(i), stroke: 'var(--surface)', strokeWidth: 2 } }),
    area: (i) => ({ ...lineBase, type: 'monotone', stroke: colorOf(i), fill: colorOf(i), fillOpacity: 0.08, activeDot: { r: 3.5, fill: colorOf(i), stroke: 'var(--surface)', strokeWidth: 2 } }),
    bar: (i) => ({ fill: colorOf(i), radius: [3, 3, 0, 0], maxBarSize: 28, isAnimationActive: false }),
    benchmark: { ...lineBase, type: 'monotone', stroke: 'var(--chart-7)', strokeDasharray: '4 4', activeDot: { r: 3, fill: 'var(--chart-7)', stroke: 'var(--surface)', strokeWidth: 2 } },
  };
}

/**
 * The tooltip of every chart: a small raised card with the label and one row per series.
 * <Tooltip {...t.tooltip} content={<ChartTooltip labelFormatter={formatDate} valueFormatter={(v) => formatMoney(v)} />} />
 *
 * labelFormatter(label, payload)       text of the heading
 * valueFormatter(value, name, item)    text of a figure; use item.payload to show the exact string
 * names                                { dataKey: 'Shown name' } for series without a `name`
 * recharts passes `active`, `payload` and `label`.
 */
export function ChartTooltip({ active, payload, label, labelFormatter, valueFormatter, names, hideLabel = false }) {
  if (!active || !payload || !payload.length) return null;
  const heading = labelFormatter ? labelFormatter(label, payload) : label;
  return (
    <div className="wc-charttip">
      {!hideLabel && heading !== undefined && heading !== null && heading !== '' ? <div className="wc-charttip__label">{heading}</div> : null}
      {payload.map((item) => {
        const name = (names && names[item.dataKey]) || item.name || item.dataKey;
        return (
          <div className="wc-charttip__row" key={String(item.dataKey)}>
            <span className="wc-swatch" style={{ background: item.color || item.stroke || item.fill }} aria-hidden="true" />
            <span className="wc-charttip__name">{name}</span>
            <span className="wc-charttip__value">{valueFormatter ? valueFormatter(item.value, item.dataKey, item) : String(item.value)}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The box a chart is drawn in: sets the height, makes the chart responsive, names it for
 * screen readers, and shows a skeleton or an empty line instead when there is nothing to draw.
 *
 * <ChartFrame height={240} label="Net value at month end, Apr 2025 to Mar 2026"
 *             loading={query.isPending} empty={!rows.length && 'No values on these dates.'}
 *             legend={[{ label: 'Portfolio', color: t.series(0) }, { label: 'Benchmark', color: t.neutral, dashed: true }]}>
 *   <AreaChart …>…</AreaChart>
 * </ChartFrame>
 *
 * The child must be one recharts chart. Put the frame in a Card; it has no border itself.
 */
export function ChartFrame({ height = 240, label, loading = false, empty, legend, className, children }) {
  return (
    <figure className={cx('wc-chart', className)}>
      {legend && legend.length ? (
        <ul className="wc-chart__legend">
          {legend.map((item) => (
            <li key={item.label}>
              <span className={cx('wc-chart__key', item.dashed && 'is-dashed')} style={{ '--key': item.color }} aria-hidden="true" />
              {item.label}
            </li>
          ))}
        </ul>
      ) : null}
      {loading ? (
        <Skeleton width="100%" height={height} radius="var(--radius-md)" />
      ) : empty ? (
        <div className="wc-chart__empty" style={{ height }}>
          {typeof empty === 'string' ? <p>{empty}</p> : empty === true ? <EmptyState compact title="Nothing to chart yet" /> : empty}
        </div>
      ) : (
        <div className="wc-chart__plot" style={{ height }} role="img" aria-label={label}>
          <ResponsiveContainer width="100%" height="100%">
            {children}
          </ResponsiveContainer>
        </div>
      )}
    </figure>
  );
}

/** Axis ticks in lakh and crore: 2056000 → '21 L', 125000000 → '13 Cr'. Geometry only; exact figures stay strings. */
export function compactNumber(n) {
  const abs = Math.abs(n);
  if (abs >= 1e7) return `${(n / 1e7).toFixed(abs >= 1e8 ? 0 : 1)} Cr`;
  if (abs >= 1e5) return `${(n / 1e5).toFixed(abs >= 1e6 ? 0 : 1)} L`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(0)} K`;
  return String(Math.round(n));
}
