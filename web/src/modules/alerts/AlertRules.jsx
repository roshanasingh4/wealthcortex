import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { humanize } from '../../lib/format.js';
import { DataTable, LinkButton, PageHeader } from '../../ui';
import { ALERT_ROLES } from './Alerts.jsx';
import { describeCondition } from './sentence.js';

/** Every alert rule with what it watches for, read back as a sentence. */
export function AlertRules() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const rules = useQuery({ queryKey: ['alerts', 'rules'], queryFn: () => api.get('/alert-rules') });
  return (
    <>
      <PageHeader
        title="Alert rules"
        description="What the system watches for during daily processing. Each rule covers a set of accounts and is checked daily, weekly or monthly."
        actions={hasRole(user, ...ALERT_ROLES) ? <LinkButton to="/alerts/rules/new" variant="primary">New alert rule</LinkButton> : null}
      />
      <DataTable
        columns={[
          { key: 'name', label: 'Rule', width: 220 },
          { key: 'condition', label: 'Watches for', render: (row) => describeCondition(row.condition) },
          { key: 'scope_label', label: 'Coverage', width: 180 },
          { key: 'frequency', label: 'Checked', width: 100, format: (v) => humanize(v) },
          { key: 'active', label: 'Active', width: 80, format: 'boolean' },
          { key: 'open_events', label: 'Open alerts', width: 110, format: 'qty' },
        ]}
        rows={rules.data?.rows}
        loading={rules.isPending}
        error={rules.error}
        onRetry={rules.refetch}
        onRowClick={(row) => navigate(`/alerts/rules/${row.id}`)}
        empty={{ title: 'No alert rules yet', description: 'Create a rule to be told when a portfolio, a price or an account needs a look.' }}
      />
    </>
  );
}
