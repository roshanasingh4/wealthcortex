import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Calculator, LineChart as LineChartIcon } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, Tooltip as ChartHover, XAxis, YAxis } from 'recharts';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty } from '../../lib/format.js';
import { Badge, Button, Card, ChartFrame, ChartTooltip, ConfirmDialog, DataTable, DateInput, Dialog, Field, NumberInput, Textarea, chartTheme, useToast } from '../../ui';
import { ASKED, PendingRequest, isPendingApproval, usePendingRequests, useSecondApproval } from '../../crud/secondApproval.jsx';
import { MappedStatus } from './parts.jsx';
import { formatNav, formatUnits, NAV_COMPUTE_ROLES, NAV_PUBLISH_ROLES, NAV_STATUS } from './util.js';

// recharts needs a non-empty data key; a fund without classes plots under this one.
const keyOf = (code) => code || 'nav';
const shortDate = (d) => formatDate(d).replace(/^\d+ /, '');

/**
 * The value axis for a NAV line: the lowest and highest NAV plotted with a tenth of their
 * spread above and below (at least half a percent of the NAV, so a flat line is not drawn
 * along an edge), on round numbers. The line then never touches the top or the bottom of
 * the plot. Returns ['auto', 'auto'] when there is nothing to measure.
 */
export function headroom(points, keys) {
  let low = Infinity;
  let high = -Infinity;
  for (const point of points || []) {
    for (const key of keys) {
      const v = point[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v < low) low = v;
        if (v > high) high = v;
      }
    }
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return ['auto', 'auto'];
  const pad = Math.max((high - low) * 0.1, Math.abs(high) * 0.005, 0.01);
  // Round outwards to a step that suits the size of the spread: 0.01, 0.05, 0.1, 0.5, 1, 5...
  const rough = (high - low + 2 * pad) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = rough / power >= 5 ? 5 * power : rough / power >= 2 ? 2 * power : power;
  const fix = (n) => Number(n.toFixed(6));
  return [fix(Math.max(0, Math.floor((low - pad) / step) * step)), fix(Math.ceil((high + pad) / step) * step)];
}

/** Published NAV per unit over time. `rows` is [{ date, class_code, nav_per_unit }] from GET /funds/:id/nav-series. Put it in a Card. */
export function NavChart({ rows, loading = false, height = 248 }) {
  const classes = [...new Set((rows || []).map((r) => r.class_code ?? ''))];
  const byDate = new Map();
  for (const r of rows || []) {
    const point = byDate.get(r.date) ?? { date: r.date, exact: {} };
    // Plotting needs pixel positions, so this is the one place the NAV becomes a float.
    point[keyOf(r.class_code)] = Number(r.nav_per_unit);
    point.exact[keyOf(r.class_code)] = r.nav_per_unit;
    byDate.set(r.date, point);
  }
  const data = [...byDate.values()];
  // The chart measures itself with ResizeObserver; without it (tests) the table tells the story.
  if (typeof ResizeObserver === 'undefined') return null;
  const t = chartTheme();
  const navDomain = headroom(data, classes.map(keyOf));
  const nameOf = (code) => (code ? `Class ${code}` : 'NAV per unit');
  return (
    <ChartFrame
      height={height} loading={loading}
      label={data.length ? `NAV per unit from ${formatDate(data[0].date)} to ${formatDate(data[data.length - 1].date)}` : 'NAV per unit'}
      empty={data.length < 2 && 'A chart appears once two NAVs are published.'}
      legend={classes.length > 1 ? classes.map((code, i) => ({ label: nameOf(code), color: t.series(i) })) : undefined}
    >
      <AreaChart data={data} margin={t.margin}>
        <CartesianGrid {...t.grid} />
        <XAxis dataKey="date" {...t.xAxis} tickFormatter={shortDate} minTickGap={48} />
        <YAxis {...t.yAxis} domain={navDomain} tickFormatter={(v) => formatQty(String(v), { maxDecimals: 2 })} />
        <ChartHover {...t.tooltip} content={<ChartTooltip labelFormatter={(d) => formatDate(d)} valueFormatter={(_v, key, item) => formatNav(item.payload.exact[key])} />} />
        {classes.map((code, i) => (
          <Area key={code} dataKey={keyOf(code)} name={nameOf(code)} {...t.area(i)} fillOpacity={classes.length > 1 ? 0 : 0.08} connectNulls />
        ))}
      </AreaChart>
    </ChartFrame>
  );
}

export function NavTab({ fund }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [date, setDate] = useState('');
  const [dateError, setDateError] = useState('');
  const [publishing, setPublishing] = useState(null);
  const [superseding, setSuperseding] = useState(null);
  const [reason, setReason] = useState('');
  const [corrected, setCorrected] = useState('');
  const [reasonError, setReasonError] = useState('');

  const navs = useQuery({ queryKey: ['funds', String(fund.id), 'nav'], queryFn: () => api.get(`/funds/${fund.id}/nav`) });
  const series = useQuery({ queryKey: ['funds', String(fund.id), 'nav-series'], queryFn: () => api.get(`/funds/${fund.id}/nav-series`) });
  // Superseding a published NAV is asked for by one person and done when another approves.
  const second = useSecondApproval();
  const requests = usePendingRequests({ target_table: 'fund_nav' });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['funds', String(fund.id)] });
    queryClient.invalidateQueries({ queryKey: ['action-requests'] });
  };

  const compute = useMutation({
    mutationFn: () => api.post(`/funds/${fund.id}/nav/compute`, { date }),
    onSuccess: (data) => { toast.success(`NAV computed for ${formatDate(data.date)}`); refresh(); },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const publish = useMutation({
    mutationFn: (nav) => api.post(`/funds/navs/${nav.id}/publish`),
    onSuccess: () => { setPublishing(null); toast.success('NAV published'); refresh(); },
    onError: (error) => { setPublishing(null); toast.error(errorMessage(error)); },
  });
  const supersede = useMutation({
    mutationFn: () => api.post(`/funds/navs/${superseding.id}/supersede`, { reason, nav_per_unit: corrected || undefined }),
    onSuccess: (data) => { setSuperseding(null); toast.success(isPendingApproval(data) ? ASKED : 'NAV superseded'); refresh(); },
    onError: (error) => setReasonError(errorMessage(error)),
  });

  const canCompute = hasRole(user, ...NAV_COMPUTE_ROLES);
  const canPublish = hasRole(user, ...NAV_PUBLISH_ROLES);
  // A publisher cannot publish a draft they computed themselves; the row says so instead of offering the button.
  const ownDraft = (row) => canPublish && row.status === 'draft' && String(row.created_by) === String(user?.id);
  const submitCompute = (e) => {
    e.preventDefault();
    if (!date) { setDateError('Choose the NAV date.'); return; }
    setDateError('');
    compute.mutate();
  };
  const openSupersede = (nav) => { setSuperseding(nav); setReason(''); setCorrected(''); setReasonError(''); };
  const submitSupersede = () => {
    if (!reason.trim()) { setReasonError('Give the reason for superseding this NAV.'); return; }
    setReasonError('');
    supersede.mutate();
  };

  const waiting = (navs.data?.rows || []).map((row) => requests.find('nav_supersede', row.id)).filter(Boolean);

  return (
    <div className="funds-stack">
      {waiting.map((request) => <PendingRequest key={request.id} request={request} onChanged={refresh} wide />)}
      <div className="funds-grid">
        <Card className={canCompute ? 'funds-grid__main' : 'funds-grid__full'} title="NAV per unit" description="Published NAVs since launch">
          <NavChart rows={series.data?.rows} loading={series.isPending} />
        </Card>
        {canCompute ? (
          <Card className="funds-grid__side" title="Compute a NAV" description="Values the fund account on a date and saves a draft. Someone else publishes it.">
            <form onSubmit={submitCompute} noValidate className="funds-compute">
              <Field label="NAV date" error={dateError}><DateInput value={date} onChange={setDate} /></Field>
              <Button type="submit" variant="primary" icon={Calculator} busy={compute.isPending}>Compute NAV for date</Button>
            </form>
          </Card>
        ) : null}
      </div>
      <DataTable
        caption="NAV history"
        columns={[
          { key: 'date', label: 'NAV date', format: 'date' },
          ...(fund.classes_enabled ? [{ key: 'class_code', label: 'Class', mono: true }] : []),
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'net_assets', label: 'Net assets', format: 'money' },
          { key: 'units_outstanding', label: 'Units outstanding', align: 'right', format: (v) => formatUnits(v) },
          {
            key: 'status', label: 'Status',
            render: (row) => (requests.find('nav_supersede', row.id)
              ? <span className="funds-twoline"><MappedStatus status={row.status} map={NAV_STATUS} /><Badge tone="warning">Correction waiting for approval</Badge></span>
              : <MappedStatus status={row.status} map={NAV_STATUS} />),
          },
          {
            key: 'created_by_name', label: 'Computed by',
            render: (row) => (ownDraft(row)
              ? <span className="funds-twoline"><span>{row.created_by_name ?? ''}</span><span className="funds-rownote">Someone else has to publish</span></span>
              : row.created_by_name ?? '—'),
          },
          {
            key: 'published_by_name', label: 'Published by',
            render: (row) => (row.supersede_reason
              ? <span className="funds-twoline"><span>{row.published_by_name ?? ''}</span><span className="funds-rownote" title={row.supersede_reason}>Correction: {row.supersede_reason}</span></span>
              : row.published_by_name ?? '—'),
          },
          {
            key: 'actions', label: '', align: 'right',
            render: (row) => {
              if (!canPublish) return null;
              if (row.status === 'draft') return ownDraft(row) ? null : <Button size="sm" onClick={() => setPublishing(row)}>Publish</Button>;
              if (row.status !== 'published' || requests.find('nav_supersede', row.id)) return null;
              return <Button size="sm" variant="ghost" onClick={() => openSupersede(row)}>Supersede</Button>;
            },
          },
        ]}
        rows={navs.data?.rows}
        loading={navs.isPending}
        error={navs.error}
        onRetry={navs.refetch}
        empty={{
          icon: LineChartIcon, title: 'No NAV computed yet',
          description: canCompute ? 'Choose a date above and compute the first NAV. With no units issued it is the unit face value.' : 'The first NAV has not been computed for this fund.',
        }}
      />

      <ConfirmDialog
        open={Boolean(publishing)} title="Publish this NAV?"
        message={publishing ? `The NAV of ${formatNav(publishing.nav_per_unit)} for ${formatDate(publishing.date)} becomes final. Pending subscriptions and redemptions dated up to then can be allotted at it. A published NAV cannot be edited afterwards; a correction has to supersede it with a reason.` : ''}
        confirmLabel="Publish NAV" cancelLabel="Not yet" busy={publish.isPending} onConfirm={() => publish.mutate(publishing)} onCancel={() => setPublishing(null)}
      />
      <Dialog
        open={Boolean(superseding)} onClose={() => setSuperseding(null)} title={second.required ? 'Ask to supersede this NAV' : 'Supersede this NAV'} size="md"
        footer={<><Button variant="ghost" onClick={() => setSuperseding(null)}>Cancel</Button><Button variant="primary" busy={supersede.isPending} onClick={submitSupersede}>{second.required ? 'Send for approval' : 'Supersede NAV'}</Button></>}
      >
        <div className="stack">
          <p>
            {superseding ? `The published NAV of ${formatNav(superseding.nav_per_unit)} for ${formatDate(superseding.date)} is kept as superseded and a corrected NAV is published in its place.` : ''}
            {' '}Nothing is re-priced: unit transactions already allotted keep the NAV they were dealt at.
            {second.required ? ' The correction is made when someone else with the checker or administrator role approves it.' : ''}
          </p>
          <Field label="Reason" required error={reasonError}><Textarea rows={2} value={reason} onChange={setReason} /></Field>
          <Field label="Corrected NAV per unit" help="Leave empty to recompute it from the books as they stand now">
            <NumberInput value={corrected} onChange={setCorrected} allowNegative={false} />
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
