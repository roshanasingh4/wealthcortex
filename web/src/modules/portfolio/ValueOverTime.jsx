import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatQty, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, EmptyState, ErrorState, Field, FormGrid, PageHeader, Spinner, Stat, StatRow, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { LOOKBACKS, lookbackRange } from '../transactions/lib/dates.js';
import { isZero, sub } from '../transactions/lib/decimal.js';
import './portfolio.css';

/** Days on which capital came in or went out. */
export const flowDays = (rows) => (rows || []).filter((row) => !isZero(row.net_flow));

function ValueChart({ rows }) {
  // Plotting needs a pixel position, so this is the one place a decimal becomes a float.
  const data = rows.map((row) => ({ date: row.date, value: Number(row.net_value), exact: row.net_value, flow: isZero(row.net_flow) ? null : row.net_flow }));
  // The chart measures itself with ResizeObserver; without it the table below still tells the story.
  if (typeof ResizeObserver === 'undefined') return null;
  const flowDot = ({ cx, cy, payload, index }) =>
    payload.flow ? <rect key={index} x={cx - 4} y={cy - 4} width={8} height={8} fill="var(--wc-surface)" stroke="var(--wc-ink)" strokeWidth={1.5} /> : <g key={index} />;
  return (
    <figure className="portfolio-chart" aria-label={`Net value from ${formatDate(data[0].date)} to ${formatDate(data[data.length - 1].date)}`}>
      <ResponsiveContainer width="100%" height={300}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--wc-rule)" />
          <XAxis dataKey="date" tickFormatter={(d) => formatDate(d)} minTickGap={56} tick={{ fontSize: 12, fill: 'var(--wc-muted)' }} tickLine={false} axisLine={{ stroke: 'var(--wc-rule-strong)' }} />
          <YAxis domain={['auto', 'auto']} width={96} tickFormatter={(v) => formatMoney(String(v), { decimals: 0 })} tick={{ fontSize: 12, fill: 'var(--wc-muted)' }} tickLine={false} axisLine={false} />
          <Tooltip
            isAnimationActive={false}
            cursor={{ stroke: 'var(--wc-rule-strong)' }}
            labelFormatter={(d) => formatDate(d)}
            formatter={(_value, _name, item) => [`${formatMoney(item.payload.exact)}${item.payload.flow ? ` (capital flow ${formatMoney(item.payload.flow, { sign: true })})` : ''}`, 'Net value']}
            contentStyle={{ border: '1px solid var(--wc-rule-strong)', borderRadius: 0, background: 'var(--wc-surface)', fontSize: 13, padding: '6px 10px' }}
          />
          <Line type="linear" dataKey="value" name="Net value" stroke="var(--wc-green)" strokeWidth={1.5} dot={flowDot} activeDot={{ r: 4 }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
      <figcaption className="muted">Square markers are days with a capital flow.</figcaption>
    </figure>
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
      footer={
        <>
          <Button onClick={onClose} disabled={rebuild.isPending}>
            Cancel
          </Button>
          <Button variant="primary" busy={rebuild.isPending} disabled={!range.from || !range.to} onClick={() => rebuild.mutate()}>
            Rebuild daily values
          </Button>
        </>
      }
    >
      <div className="stack">
        <p>
          Works out the value of every account in {coverage.scope_label} for each day in the range from transactions and prices, replacing what is stored. Run it after back-dated transactions or price changes. At most ten years at a time.
        </p>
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
  const rebuildButton = canRebuild ? <Button onClick={() => setRebuilding(true)}>Rebuild daily values</Button> : null;

  let content;
  if (series.isPending) content = <Spinner label="Loading daily values" />;
  else if (series.error) content = <ErrorState error={series.error} onRetry={series.refetch} title="Daily values could not be loaded" />;
  else if (!rows.length) {
    content = (
      <EmptyState
        title="No daily values in this period"
        description={`Daily values appear after processing has been run for these dates. ${canRebuild ? 'Run it now for a date range, or pick a longer period.' : 'Ask an operations user to run it, or pick a longer period.'}`}
        action={canRebuild ? <Button variant="primary" onClick={() => setRebuilding(true)}>Rebuild daily values</Button> : null}
      />
    );
  } else {
    const change = sub(last.net_value, first.net_value);
    content = (
      <div className="stack">
        <StatRow>
          <Stat label="Net value" value={formatMoney(last.net_value)} hint={`On ${formatDate(last.date)}`} />
          <Stat label="Change over the period" value={formatMoney(change, { sign: true })} signValue={change} hint={`Since ${formatDate(first.date)}, capital flows included`} />
          <Stat label="Net capital flow" value={formatMoney(series.data.totals?.net_flow, { sign: true })} signValue={series.data.totals?.net_flow} />
        </StatRow>
        {rows.length > 1 ? <ValueChart rows={rows} /> : <p className="muted">A chart appears once there are two or more days of values.</p>}
        <section className="stack" aria-labelledby="value-flows">
          <h2 id="value-flows">Capital flows in this period</h2>
          <DataTable
            caption="Capital flows"
            rowKey="date"
            maxHeight={320}
            columns={[
              { key: 'date', label: 'Date', format: 'date', width: 140 },
              { key: 'net_flow', label: 'Net capital flow', format: 'money', signed: true },
              { key: 'net_value', label: 'Net value that day', format: 'money' },
            ]}
            rows={flows}
            totals={flows.length ? { date: 'Total', net_flow: series.data.totals?.net_flow } : undefined}
            empty={{ title: 'No capital came in or went out', description: 'Deposits, withdrawals and securities transferred in or out are listed here.' }}
          />
        </section>
      </div>
    );
  }

  return (
    <>
      <PageHeader title="Value over time" description={`Daily net value of ${coverage.scope_label} up to ${formatDate(end)}.`} />
      <Toolbar aria-label="Period">
        <div className="portfolio-presets" role="group" aria-label="Period">
          {LOOKBACKS.map((l) => (
            <Button key={l.id} size="sm" variant={l.id === lookback ? 'primary' : 'quiet'} aria-pressed={l.id === lookback} onClick={() => setLookback(l.id)}>
              {l.label}
            </Button>
          ))}
        </div>
        <ToolbarSpacer />
        {rows.length ? rebuildButton : null}
      </Toolbar>
      {content}
      {rebuilding ? <RebuildDialog open onClose={() => setRebuilding(false)} scope={scope} initial={{ from: range.from < '2000-01-02' ? lookbackRange('1y', end).from : range.from, to: end }} /> : null}
    </>
  );
}
