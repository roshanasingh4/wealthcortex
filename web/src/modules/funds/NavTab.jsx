import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty } from '../../lib/format.js';
import { Button, ConfirmDialog, DataTable, DateInput, Dialog, Field, NumberInput, StatusBadge, Textarea, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { formatNav, formatUnits, NAV_COMPUTE_ROLES, NAV_PUBLISH_ROLES, NAV_STATUS } from './util.js';

/** Published NAV per unit over time. `rows` is [{ date, class_code, nav_per_unit }] from GET /funds/:id/nav-series. */
export function NavChart({ rows }) {
  const classes = [...new Set((rows || []).map((r) => r.class_code ?? ''))];
  const byDate = new Map();
  for (const r of rows || []) {
    const point = byDate.get(r.date) ?? { date: r.date, exact: {} };
    // Plotting needs pixel positions, so this is the one place the NAV becomes a float.
    point[r.class_code ?? ''] = Number(r.nav_per_unit);
    point.exact[r.class_code ?? ''] = r.nav_per_unit;
    byDate.set(r.date, point);
  }
  const data = [...byDate.values()];
  if (data.length < 2) return <p className="muted">A chart appears once two NAVs are published.</p>;
  // The chart measures itself with ResizeObserver; without it (tests) the table tells the story.
  if (typeof ResizeObserver === 'undefined') return null;
  const tick = { fontSize: 12, fill: 'var(--wc-muted)' };
  const strokes = ['var(--wc-green)', 'var(--wc-ink)', 'var(--wc-muted)'];
  return (
    <figure className="funds-chart" aria-label={`NAV per unit from ${formatDate(data[0].date)} to ${formatDate(data[data.length - 1].date)}`}>
      <ResponsiveContainer width="100%" height={260}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--wc-rule)" />
          <XAxis dataKey="date" tickFormatter={(d) => formatDate(d)} minTickGap={56} tick={tick} tickLine={false} axisLine={{ stroke: 'var(--wc-rule-strong)' }} />
          <YAxis domain={['auto', 'auto']} width={64} tickFormatter={(v) => formatQty(String(v), { maxDecimals: 2 })} tick={tick} tickLine={false} axisLine={false} />
          <Tooltip
            isAnimationActive={false} cursor={{ stroke: 'var(--wc-rule-strong)' }} labelFormatter={(d) => formatDate(d)}
            formatter={(_value, name, item) => [formatNav(item.payload.exact[item.dataKey]), name]}
            contentStyle={{ border: '1px solid var(--wc-rule-strong)', borderRadius: 0, background: 'var(--wc-surface)', fontSize: 13, padding: '6px 10px' }}
          />
          {classes.map((code, i) => (
            <Line key={code} type="linear" dataKey={code} name={code ? `Class ${code}` : 'NAV per unit'} stroke={strokes[i % strokes.length]} strokeWidth={1.75} dot={false} activeDot={{ r: 3 }} connectNulls isAnimationActive={false} />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </figure>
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
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['funds', String(fund.id)] });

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
    onSuccess: () => { setSuperseding(null); toast.success('NAV superseded'); refresh(); },
    onError: (error) => setReasonError(errorMessage(error)),
  });

  const canCompute = hasRole(user, ...NAV_COMPUTE_ROLES);
  const canPublish = hasRole(user, ...NAV_PUBLISH_ROLES);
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

  return (
    <div className="stack-lg">
      <NavChart rows={series.data?.rows} />
      {canCompute ? (
        <form onSubmit={submitCompute} noValidate>
          <Toolbar>
            <Field label="NAV date" error={dateError}><DateInput value={date} onChange={setDate} /></Field>
            <Button type="submit" variant="primary" busy={compute.isPending}>Compute NAV for date</Button>
            <ToolbarSpacer />
          </Toolbar>
        </form>
      ) : null}
      <DataTable
        caption="NAV history"
        columns={[
          { key: 'date', label: 'NAV date', format: 'date' },
          ...(fund.classes_enabled ? [{ key: 'class_code', label: 'Class' }] : []),
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'net_assets', label: 'Net assets', format: 'money' },
          { key: 'units_outstanding', label: 'Units outstanding', align: 'right', format: (v) => formatUnits(v) },
          { key: 'status', label: 'Status', render: (row) => <StatusBadge status={row.status} tone={NAV_STATUS[row.status]?.tone} label={NAV_STATUS[row.status]?.label} /> },
          { key: 'created_by_name', label: 'Computed by' },
          { key: 'published_by_name', label: 'Published by', format: (v, row) => (row.supersede_reason ? `${v ?? ''} (correction: ${row.supersede_reason})` : v) },
          {
            key: 'actions', label: '', align: 'right',
            render: (row) => {
              if (!canPublish) return null;
              if (row.status === 'draft') {
                return String(row.created_by) === String(user?.id)
                  ? <span className="muted">Someone else has to publish</span>
                  : <Button size="sm" onClick={() => setPublishing(row)}>Publish</Button>;
              }
              return row.status === 'published' ? <Button size="sm" variant="quiet" onClick={() => openSupersede(row)}>Supersede</Button> : null;
            },
          },
        ]}
        rows={navs.data?.rows}
        loading={navs.isPending}
        error={navs.error}
        onRetry={navs.refetch}
        empty={{ title: 'No NAV computed yet', description: 'Choose a date above and compute the first NAV. With no units issued it is the unit face value.' }}
      />

      <ConfirmDialog
        open={Boolean(publishing)} title="Publish this NAV?"
        message={publishing ? `The NAV of ${formatNav(publishing.nav_per_unit)} for ${formatDate(publishing.date)} becomes final. Pending subscriptions and redemptions dated up to then can be allotted at it. A published NAV cannot be edited afterwards; a correction has to supersede it with a reason.` : ''}
        confirmLabel="Publish NAV" cancelLabel="Not yet" busy={publish.isPending} onConfirm={() => publish.mutate(publishing)} onCancel={() => setPublishing(null)}
      />
      <Dialog
        open={Boolean(superseding)} onClose={() => setSuperseding(null)} title="Supersede this NAV" size="md"
        footer={<><Button onClick={() => setSuperseding(null)}>Cancel</Button><Button variant="primary" busy={supersede.isPending} onClick={submitSupersede}>Supersede NAV</Button></>}
      >
        <div className="stack">
          <p>
            {superseding ? `The published NAV of ${formatNav(superseding.nav_per_unit)} for ${formatDate(superseding.date)} is kept as superseded and a corrected NAV is published in its place.` : ''}
            {' '}Nothing is re-priced: unit transactions already allotted keep the NAV they were dealt at.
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
