import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Area, AreaChart, CartesianGrid, Tooltip as ChartHover, XAxis, YAxis } from 'recharts';
import { ArrowDownUp, ChartLine, RefreshCw, TrendingUp, Wallet } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatQty, today } from '../../lib/format.js';
import { Banner, Button, Card, ChartFrame, ChartTooltip, DataTable, DateInput, Delta, Dialog, EmptyState, ErrorState, Field, FormGrid, MetricCard, MetricRow, PageHeader, SegmentedControl, chartTheme, compactNumber, useToast } from '../../ui';
import { LOOKBACKS, lookbackRange } from '../transactions/lib/dates.js';
import { cmp, isZero, pct, sub } from '../transactions/lib/decimal.js';
import './portfolio.css';

/** Days on which capital came in or went out. */
export const flowDays = (rows) => (rows || []).filter((row) => !isZero(row.net_flow));

const dayMonth = (d) => formatDate(d).replace(/ \d{4}$/, '');

function ValueChart({ rows, loading }) {
  const t = chartTheme();
  // Plotting needs a pixel position, so this is the one place a decimal becomes a float.
  const data = rows.map((row) => ({ date: row.date, value: Number(row.net_value), exact: row.net_value, flow: isZero(row.net_flow) ? null : row.net_flow }));
  const hasFlows = data.some((d) => d.flow);
  // A ring on each day capital came in or went out, so a step in the line can be told from a market move.
  const flowDot = ({ cx, cy, payload, index }) => (payload.flow ? <circle key={index} cx={cx} cy={cy} r={3.5} fill="var(--surface)" stroke={t.series(0)} strokeWidth={1.75} /> : <g key={index} />);
  // The chart measures itself with ResizeObserver; without it the table below still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;
  return (
    <ChartFrame
      height={280}
      loading={loading}
      empty={!loading && data.length < 2 ? 'A chart appears once there are two or more days of values.' : undefined}
      label={data.length ? `Net value from ${formatDate(data[0].date)} to ${formatDate(data[data.length - 1].date)}` : 'Net value'}
    >
      <AreaChart data={data} margin={t.margin}>
        <CartesianGrid {...t.grid} />
        <XAxis dataKey="date" {...t.xAxis} tickFormatter={dayMonth} minTickGap={56} />
        <YAxis {...t.yAxis} domain={['auto', 'auto']} tickFormatter={compactNumber} />
        <ChartHover
          {...t.tooltip}
          content={
            <ChartTooltip
              labelFormatter={(d) => formatDate(d)}
              valueFormatter={(_v, _name, item) => `${formatMoney(item.payload.exact)}${item.payload.flow ? ` (capital flow ${formatMoney(item.payload.flow, { sign: true })})` : ''}`}
            />
          }
        />
        <Area dataKey="value" name="Net value" {...t.area(0)} type="linear" dot={hasFlows ? flowDot : false} />
      </AreaChart>
    </ChartFrame>
  );
}

function RebuildDialog({ open, onClose, scope, initial }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const coverage = useCoverage();
  const [range, setRange] = useState(initial);
  const [errors, setErrors] = useState({});
  const rebuild = useMutation({
    mutationFn: () => api.post('/valuation/rebuild', { ...scope, ...range }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['valuation', 'series'] });
      toast.success(`Daily values rebuilt: ${formatQty(result.accounts)} ${result.accounts === 1 ? 'account' : 'accounts'}, ${formatQty(result.days)} days`);
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  return (
    <Dialog
      open={open}
      onClose={rebuild.isPending ? undefined : onClose}
      dismissable={!rebuild.isPending}
      title="Rebuild daily values"
      description={`Every account in ${coverage.scope_label}, for each day in the range.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={rebuild.isPending}>
            Cancel
          </Button>
          <Button variant="primary" icon={RefreshCw} busy={rebuild.isPending} disabled={!range.from || !range.to} onClick={() => rebuild.mutate()}>
            Rebuild daily values
          </Button>
        </>
      }
    >
      <div className="stack">
        <Banner tone="neutral">Works the values out again from transactions and prices and replaces what is stored. Run it after back-dated transactions or price changes. At most ten years at a time.</Banner>
        <FormGrid columns={2}>
          <Field label="From" required error={errors.from}>
            <DateInput value={range.from} max={range.to || undefined} onChange={(from) => setRange({ ...range, from })} />
          </Field>
          <Field label="To" required error={errors.to}>
            <DateInput value={range.to} min={range.from || undefined} onChange={(to) => setRange({ ...range, to })} />
          </Field>
        </FormGrid>
      </div>
    </Dialog>
  );
}

/** Daily net value of the coverage as a line, with capital flows marked. */
export function ValueOverTime() {
  const coverage = useCoverage();
  const { user } = useAuth();
  const [lookback, setLookback] = useState('3m');
  const [rebuilding, setRebuilding] = useState(false);
  const end = coverage.as_of || today();
  const range = lookbackRange(lookback, end, '2000-01-01');
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const canRebuild = hasRole(user, 'admin', 'operations');

  const series = useQuery({
    queryKey: ['valuation', 'series', scope, range],
    queryFn: () => api.get('/valuation/series', { ...scope, ...range }),
  });
  const rows = series.data?.rows || [];
  const flows = flowDays(rows);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const firm = useFirmContext();
  const currency = firm.base_currency || undefined;
  const headline = (v, extra) => <span title={formatMoney(v, extra)}>{formatMoney(v, { currency, decimals: 0, ...extra })}</span>;
  const loading = series.isPending;
  const change = rows.length ? sub(last.net_value, first.net_value) : null;
  const changePct = rows.length && cmp(first.net_value, '0') > 0 ? pct(change, first.net_value, 2) : null;
  const rangeControl = <SegmentedControl size="sm" aria-label="Period" value={lookback} onChange={setLookback} options={LOOKBACKS.map((l) => ({ value: l.id, label: l.label }))} />;

  let content;
  if (series.error) content = <ErrorState error={series.error} onRetry={series.refetch} title="Daily values could not be loaded" />;
  else if (!loading && !rows.length) {
    content = (
      <Card className="portfolio-chartcard" title="Net value" description="Daily, capital flows marked" actions={rangeControl}>
        <EmptyState
          icon={ChartLine}
          title="No daily values in this period"
          description={`Daily values appear after processing has been run for these dates. ${canRebuild ? 'Rebuild them for a date range, or pick a longer period.' : 'Ask an operations user to run it, or pick a longer period.'}`}
          action={canRebuild ? <Button variant="primary" icon={RefreshCw} onClick={() => setRebuilding(true)}>Rebuild daily values</Button> : null}
        />
      </Card>
    );
  } else {
    content = (
      <div className="portfolio-value">
        <MetricRow columns={3}>
          <MetricCard label="Net value" icon={Wallet} loading={loading} value={headline(last?.net_value)} hint={last ? `On ${formatDate(last.date)}` : undefined} />
          <MetricCard
            label="Change over the period"
            icon={TrendingUp}
            loading={loading}
            value={headline(change, { sign: true })}
            signValue={change ?? undefined}
            delta={changePct !== null ? <Delta value={changePct} /> : undefined}
            hint={first ? `since ${formatDate(first.date)}, flows included` : undefined}
          />
          <MetricCard label="Net capital flow" icon={ArrowDownUp} loading={loading} value={headline(series.data?.totals?.net_flow, { sign: true })} signValue={series.data?.totals?.net_flow} hint={`${formatQty(flows.length)} ${flows.length === 1 ? 'day' : 'days'} with a flow`} />
        </MetricRow>
        <Card className="portfolio-chartcard" title="Net value" description={flows.length ? 'Daily. Rings mark days with a capital flow.' : 'Daily, at the close'} actions={rangeControl}>
          <ValueChart rows={rows} loading={loading} />
        </Card>
        <Card title="Capital flows" description="Deposits, withdrawals and securities transferred in or out" flush>
          <DataTable
            caption="Capital flows"
            frame={false}
            density="compact"
            rowKey="date"
            maxHeight={320}
            columns={[
              { key: 'date', label: 'Date', format: 'date', width: 140 },
              { key: 'net_flow', label: 'Net capital flow', format: 'money', signed: true },
              { key: 'net_value', label: 'Net value that day', format: 'money' },
            ]}
            rows={flows}
            loading={loading}
            skeletonRows={4}
            totals={flows.length ? { date: 'Total', net_flow: series.data.totals?.net_flow } : undefined}
            empty={{ icon: ArrowDownUp, title: 'No capital came in or went out', description: 'Deposits, withdrawals and securities transferred in or out are listed here.' }}
          />
        </Card>
      </div>
    );
  }

  return (
    <>
      <PageHeader
        title="Value over time"
        description={`Daily net value of ${coverage.scope_label} up to ${formatDate(end)}.`}
        actions={canRebuild && rows.length ? <Button icon={RefreshCw} onClick={() => setRebuilding(true)}>Rebuild daily values</Button> : null}
      />
      {content}
      {rebuilding ? <RebuildDialog open onClose={() => setRebuilding(false)} scope={scope} initial={{ from: range.from < '2000-01-02' ? lookbackRange('1y', end).from : range.from, to: end }} /> : null}
    </>
  );
}
