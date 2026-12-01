import { useQuery } from '@tanstack/react-query';
import { Landmark, Plus } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { DataTable, LinkButton, PageHeader, StatusBadge } from '../../ui';
import { formatNav, formatUnits, WRITE_ROLES } from './util.js';
import './funds.css';

export function FundList() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const funds = useQuery({ queryKey: ['funds', 'overview'], queryFn: () => api.get('/funds/overview') });
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const newFund = (variant) => (canWrite ? <LinkButton to="/r/funds/new?return_to=/funds" variant={variant} icon={Plus}>New fund</LinkButton> : null);
  return (
    <>
      <PageHeader
        title="Funds"
        description="Pooled vehicles whose assets sit in one fund account while investors hold units."
        actions={newFund('primary')}
      />
      <DataTable
        caption="Funds"
        columns={[
          {
            key: 'name', label: 'Fund',
            render: (row) => (
              <span className="funds-twoline funds-twoline--wide">
                <Link to={`/funds/${row.id}`}>{row.name}</Link>
                {row.strategy_name ? <span className="funds-rownote">{row.strategy_name}</span> : null}
              </span>
            ),
          },
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'nav_date', label: 'NAV date', format: 'date' },
          { key: 'net_assets', label: 'Net assets', format: 'money' },
          { key: 'units_outstanding', label: 'Units', align: 'right', format: (v) => formatUnits(v) },
          { key: 'investor_count', label: 'Investors', align: 'right' },
          {
            key: 'pending_transactions', label: 'Waiting',
            render: (row) => {
              const parts = [row.draft_navs ? `${row.draft_navs} draft NAV${row.draft_navs === 1 ? '' : 's'}` : null, row.pending_transactions ? `${row.pending_transactions} pending` : null].filter(Boolean);
              return parts.length ? <StatusBadge status="pending" label={parts.join(', ')} /> : null;
            },
          },
          { key: 'status', label: 'Status', format: 'status' },
        ]}
        rows={funds.data?.rows}
        loading={funds.isPending}
        error={funds.error}
        onRetry={funds.refetch}
        onRowClick={(row) => navigate(`/funds/${row.id}`)}
        empty={{ icon: Landmark, title: 'No funds yet', description: 'Create a strategy of kind AIF and a fund account for it, then add the fund here.', action: newFund('secondary') }}
      />
    </>
  );
}
