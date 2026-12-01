import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDate, formatMoney } from '../../lib/format.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2025-05' or '2025-05-31' -> 'May 25' */
export const monthLabel = (value) => `${MONTHS[Number(String(value).slice(5, 7)) - 1]} ${String(value).slice(2, 4)}`;

/** Axis ticks in lakh and crore: 2056000 -> '20.6 L', 125000000 -> '12.5 Cr'. Geometry only; exact figures stay strings. */
export function compact(n) {
  const abs = Math.abs(n);
  if (abs >= 1e7) return `${(n / 1e7).toFixed(abs >= 1e8 ? 0 : 1)} Cr`;
  if (abs >= 1e5) return `${(n / 1e5).toFixed(abs >= 1e6 ? 0 : 1)} L`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(0)} K`;
  return String(Math.round(n));
}

const AXIS = { fontSize: 12, fill: 'var(--wc-muted)' };
const tooltipStyle = { border: '1px solid var(--wc-rule-strong)', borderRadius: 0, background: 'var(--wc-surface)', fontSize: 13, boxShadow: 'none' };

/** Month-end net value as one line. Points are plotted from the decimal strings; the tooltip shows them exactly. */
export function ValueChart({ rows }) {
  const data = rows.map((r) => ({ date: r.date, value: Number(r.net_value), exact: r.net_value }));
  return (
    <div className="overview-chart" role="img" aria-label={`Net value at month end, ${formatDate(rows[0].date)} to ${formatDate(rows[rows.length - 1].date)}`}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--wc-rule)" strokeWidth={1} vertical={false} />
          <XAxis dataKey="date" tickFormatter={monthLabel} tick={AXIS} tickLine={false} axisLine={{ stroke: 'var(--wc-rule-strong)' }} minTickGap={24} />
          <YAxis tickFormatter={compact} tick={AXIS} tickLine={false} axisLine={false} width={56} domain={['auto', 'auto']} />
          <Tooltip
            contentStyle={tooltipStyle}
            cursor={{ stroke: 'var(--wc-rule-strong)' }}
            labelFormatter={(date) => formatDate(date)}
            formatter={(_value, _name, item) => [formatMoney(item.payload.exact), 'Net value']}
            isAnimationActive={false}
          />
          <Line type="linear" dataKey="value" stroke="var(--wc-green)" strokeWidth={1.75} dot={false} activeDot={{ r: 3, fill: 'var(--wc-green)', stroke: 'var(--wc-surface)' }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Capital in (green, up) and out (brick, down) by month as thin bars. */
export function FlowChart({ rows }) {
  const data = rows.map((r) => ({ month: r.month, inflow: Number(r.inflow), outflow: Number(r.outflow), exactIn: r.inflow, exactOut: r.outflow }));
  return (
    <div className="overview-chart overview-chart--short" role="img" aria-label="Capital in and out by month">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} stackOffset="sign" margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="30%">
          <CartesianGrid stroke="var(--wc-rule)" strokeWidth={1} vertical={false} />
          <XAxis dataKey="month" tickFormatter={monthLabel} tick={AXIS} tickLine={false} axisLine={false} minTickGap={16} />
          <YAxis tickFormatter={compact} tick={AXIS} tickLine={false} axisLine={false} width={56} />
          <ReferenceLine y={0} stroke="var(--wc-rule-strong)" />
          <Tooltip
            contentStyle={tooltipStyle}
            cursor={{ fill: 'var(--wc-hover)' }}
            labelFormatter={monthLabel}
            formatter={(_value, name, item) => (name === 'inflow' ? [formatMoney(item.payload.exactIn), 'Capital in'] : [formatMoney(item.payload.exactOut), 'Capital out'])}
            isAnimationActive={false}
          />
          <Bar dataKey="inflow" stackId="flow" fill="var(--wc-green)" maxBarSize={6} isAnimationActive={false} />
          <Bar dataKey="outflow" stackId="flow" fill="var(--wc-brick)" maxBarSize={6} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
