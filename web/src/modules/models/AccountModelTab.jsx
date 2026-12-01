import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Check, Scale, SlidersHorizontal } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatPct } from '../../lib/format.js';
import { Badge, Card, DataTable, EmptyState, ErrorState, LinkButton, MetricCard, MetricRow, SkeletonTable } from '../../ui';
import { WeightBar } from './RunView.jsx';
import './models.css';

const VIA = { account: 'Assigned to this account', family_group: 'Through its family group', strategy: 'Through its strategy' };

/** The "Model and drift" tab on the account page: which model the account follows and how far it is from it. */
export function AccountModelTab({ accountId }) {
  const coverage = useCoverage();
  const query = useQuery({
    queryKey: ['models', 'for-account', accountId, coverage.as_of],
    queryFn: () => api.get(`/models/for-account/${accountId}`, { as_of: coverage.as_of || undefined }),
  });
  if (query.isPending) {
    return (
      <div className="stack">
        <MetricRow>
          <MetricCard label="Model" loading loadingFoot />
          <MetricCard label="Total drift" loading loadingFoot />
          <MetricCard label="Furthest from target" loading loadingFoot />
          <MetricCard label="Cash" loading loadingFoot />
        </MetricRow>
        <SkeletonTable rows={6} columns={5} label="Loading model and drift" />
      </div>
    );
  }
  if (query.error) return <ErrorState error={query.error} onRetry={query.refetch} />;
  const d = query.data;
  if (!d.model_id) {
    return (
      <EmptyState
        icon={Scale}
        title="No model is assigned to this account"
        description="Assign an approved model to the account, its family group or its strategy on the model's page."
        action={<LinkButton to="/models">Open model portfolios</LinkButton>}
      />
    );
  }
  const rows = [
    ...d.lines.map((l, i) => ({ ...l, key: l.security_id ?? `x${i}` })),
    { key: 'cash', security_name: 'Cash', in_model: true, current_pct: d.cash_pct, target_pct: d.target_cash_pct, drift_pct: d.cash_drift_pct },
  ];
  const scale = Math.max(1, ...rows.flatMap((r) => [r.current_pct, r.target_pct]).map((v) => Number(v) || 0));
  return (
    <div className="stack">
      <MetricRow>
        <MetricCard label="Model" icon={Scale} value={<Link className="models-modelname" to={`/models/${d.model_id}`}>{d.model_name}</Link>} hint={[VIA[d.assigned_via], d.effective_date ? `version from ${formatDate(d.effective_date)}` : null].filter(Boolean).join(', ')} />
        <MetricCard label="Total drift" value={formatPct(d.total_abs_drift_pct)} hint={`As of ${formatDate(d.as_of)}`} />
        <MetricCard label="Furthest from target" value={d.max_drift_name ? formatPct(d.max_drift_pct, { sign: true }) : '–'} hint={d.max_drift_name || 'Everything is on target'} />
        <MetricCard label="Cash" value={formatPct(d.cash_pct)} hint={`Target ${formatPct(d.target_cash_pct)}`} />
      </MetricRow>
      <Card
        title="Holdings against the model"
        description="Drift is the current weight less the target, in percentage points."
        flush
        actions={<LinkButton size="sm" variant="ghost" to="/rebalance" icon={SlidersHorizontal}>Rebalance</LinkButton>}
        footer="To trade the account back to its model, choose it in the top bar and open Rebalance."
      >
        <DataTable
          caption="Holdings against the model"
          frame={false}
          density="compact"
          columns={[
            { key: 'security_name', label: 'Security', truncate: 320, render: (row) => row.security_name || row.label || '–' },
            { key: 'in_model', label: 'In the model', width: 130, render: (row) => (row.in_model ? <Badge tone="positive" icon={Check}>In model</Badge> : <Badge>Not in model</Badge>) },
            { key: 'current_value', label: 'Value', format: 'money', width: 150 },
            { key: 'current_pct', label: 'Current', align: 'right', width: 110, render: (row) => <WeightBar value={row.current_pct} scale={scale} /> },
            { key: 'target_pct', label: 'Target', align: 'right', width: 110, render: (row) => <WeightBar value={row.target_pct} scale={scale} tone="target" /> },
            { key: 'drift_pct', label: 'Drift', align: 'right', width: 100, render: (row) => <span className="num">{formatPct(row.drift_pct, { sign: true })}</span> },
          ]}
          rows={rows}
          rowKey="key"
          maxHeight="none"
        />
      </Card>
    </div>
  );
}
