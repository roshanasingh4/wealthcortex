import { Area, AreaChart, Bar, BarChart, CartesianGrid, ReferenceLine, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDate, formatMoney } from '../../lib/format.js';
import { ChartFrame, ChartTooltip, chartTheme, compactNumber } from '../../ui';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2025-05' or '2025-05-31' -> 'May 25' */
export const monthLabel = (value) => `${MONTHS[Number(String(value).slice(5, 7)) - 1]} ${String(value).slice(2, 4)}`;

/** Axis ticks in lakh and crore: 2056000 -> '21 L'. Geometry only; exact figures stay strings. */
export const compact = compactNumber;

/** Month-end net value as an area. Points are plotted from the decimal strings; the tooltip shows them exactly. */
export function ValueChart({ rows, height = 248 }) {
  const t = chartTheme();
  const data = rows.map((r) => ({ date: r.date, value: Number(r.net_value), exact: r.net_value }));
  return (
    <ChartFrame height={height} label={`Net value at month end, ${formatDate(rows[0].date)} to ${formatDate(rows[rows.length - 1].date)}`}>
      <AreaChart data={data} margin={t.margin}>
        <CartesianGrid {...t.grid} />
        <XAxis dataKey="date" {...t.xAxis} tickFormatter={monthLabel} />
        <YAxis {...t.yAxis} tickFormatter={compact} domain={['auto', 'auto']} />
        <Tooltip {...t.tooltip} content={<ChartTooltip labelFormatter={(date) => formatDate(date)} valueFormatter={(_value, _key, item) => formatMoney(item.payload.exact)} />} />
        <Area dataKey="value" name="Net value" {...t.area(0)} />
      </AreaChart>
    </ChartFrame>
  );
}

// Money in and money out are two series, not a gain and a loss: teal and red from the chart palette.
export const FLOW_IN = 'var(--chart-2)';
export const FLOW_OUT = 'var(--chart-3)';

/** Capital in (up) and out (down) by month. */
export function FlowChart({ rows, height = 200 }) {
  const t = chartTheme();
  const data = rows.map((r) => ({ month: r.month, inflow: Number(r.inflow), outflow: Number(r.outflow), exactIn: r.inflow, exactOut: r.outflow }));
  return (
    <ChartFrame height={height} label="Capital in and out by month">
      <BarChart data={data} stackOffset="sign" margin={t.margin} barCategoryGap="28%">
        <CartesianGrid {...t.grid} />
        <XAxis dataKey="month" {...t.xAxis} tickFormatter={monthLabel} minTickGap={12} />
        <YAxis {...t.yAxis} tickFormatter={compact} />
        <ReferenceLine y={0} stroke="var(--border-strong)" />
        <Tooltip
          {...t.barTooltip}
          content={<ChartTooltip labelFormatter={monthLabel} valueFormatter={(_value, key, item) => formatMoney(String(key === 'inflow' ? item.payload.exactIn : item.payload.exactOut).replace('-', ''))} />}
        />
        <Bar dataKey="inflow" name="Capital in" stackId="flow" {...t.bar(FLOW_IN)} />
        <Bar dataKey="outflow" name="Capital out" stackId="flow" {...t.bar(FLOW_OUT)} />
      </BarChart>
    </ChartFrame>
  );
}
