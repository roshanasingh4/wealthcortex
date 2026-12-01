import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { DataTable, LinkButton, PageHeader, StatusBadge } from '../../ui';
import { formatNav, formatUnits, WRITE_ROLES } from './util.js';

export function FundList() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const funds = useQuery({ queryKey: ['funds', 'overview'], queryFn: () => api.get('/funds/overview') });
  return (
    <>
      <PageHeader
        title="Funds"
        description="Unitized pooled vehicles: each fund's assets sit in one fund account and investors hold units."
        actions={hasRole(user, ...WRITE_ROLES) ? <LinkButton to="/r/funds/new?return_to=/funds" variant="primary">New fund</LinkButton> : null}
      />
      <DataTable
        caption="Funds"
        columns={[
          { key: 'name', label: 'Fund' },
          { key: 'strategy_name', label: 'Strategy' },
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'nav_date', label: 'NAV date', format: 'date' },
          { key: 'net_assets', label: 'Net assets', format: 'money' },
          { key: 'units_outstanding', label: 'Units', align: 'right', format: (v) => formatUnits(v) },
          { key: 'investor_count', label: 'Investors', align: 'right' },
          {
            key: 'pending_transactions', label: 'Waiting',
            render: (row) => {
              const parts = [row.draft_navs ? `${row.draft_navs} draft NAV${row.draft_navs === 1 ? '' : 's'}` : null, row.pending_transactions ? `${row.pending_transactions} pending` : null].filter(Boolean);
              return parts.length ? <StatusBadge status="pending" tone="pending" label={parts.join(', ')} /> : null;
            },
          },
          { key: 'status', label: 'Status', format: 'status' },
        ]}
        rows={funds.data?.rows}
        loading={funds.isPending}
        error={funds.error}
        onRetry={funds.refetch}
        onRowClick={(row) => navigate(`/funds/${row.id}`)}
        empty={{ title: 'No funds yet', description: 'Create a strategy of kind AIF and a fund account for it, then add the fund here.' }}
      />
    </>
  );
}
