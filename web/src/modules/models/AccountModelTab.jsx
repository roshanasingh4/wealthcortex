import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatPct } from '../../lib/format.js';
import { DataTable, EmptyState, ErrorState, KeyValue, Spinner } from '../../ui';
import './models.css';

const VIA = { account: 'Assigned to this account', family_group: 'Through its family group', strategy: 'Through its strategy' };

/** The "Model and drift" tab on the account page: which model the account follows and how far it is from it. */
export function AccountModelTab({ accountId }) {
  const coverage = useCoverage();
  const query = useQuery({
    queryKey: ['models', 'for-account', accountId, coverage.as_of],
    queryFn: () => api.get(`/models/for-account/${accountId}`, { as_of: coverage.as_of || undefined }),
  });
  if (query.isPending) return <Spinner label="Loading model and drift" />;
  if (query.error) return <ErrorState error={query.error} onRetry={query.refetch} />;
  const d = query.data;
  if (!d.model_id) {
    return <EmptyState title="No model is assigned to this account" description="Assign an approved model to the account, its family group or its strategy on the model's page." action={<Link to="/models">Open model portfolios</Link>} />;
  }
  const rows = [
    ...d.lines.map((l, i) => ({ ...l, key: l.security_id ?? `x${i}` })),
    { key: 'cash', security_name: 'Cash', in_model: true, current_pct: d.cash_pct, target_pct: d.target_cash_pct, drift_pct: d.cash_drift_pct },
  ];
  return (
    <div className="stack">
      <KeyValue
        columns={3}
        items={[
          { label: 'Model', value: <Link to={`/models/${d.model_id}`}>{d.model_name}</Link> },
          { label: 'How it applies', value: VIA[d.assigned_via] || null },
          { label: 'Version from', value: formatDate(d.effective_date) },
          { label: 'As of', value: formatDate(d.as_of) },
          { label: 'Total drift', value: formatPct(d.total_abs_drift_pct) },
          { label: 'Furthest from target', value: d.max_drift_name ? `${d.max_drift_name} (${formatPct(d.max_drift_pct, { sign: true })})` : null },
        ]}
      />
      <DataTable
        columns={[
          { key: 'security_name', label: 'Security', render: (row) => row.security_name || row.label || '–' },
          { key: 'in_model', label: 'In the model', format: 'boolean', width: 120 },
          { key: 'current_value', label: 'Value', format: 'money', width: 140 },
          { key: 'current_pct', label: 'Current', format: 'pct', width: 100 },
          { key: 'target_pct', label: 'Target', format: 'pct', width: 100 },
          { key: 'drift_pct', label: 'Drift', align: 'right', width: 100, render: (row) => <span className="num">{formatPct(row.drift_pct, { sign: true })}</span> },
        ]}
        rows={rows}
        rowKey="key"
        maxHeight="none"
      />
      <p className="models-note">
        To trade the account back to its model, choose it in the bar at the top and open <Link to="/rebalance">Rebalance</Link>.
      </p>
    </div>
  );
}
