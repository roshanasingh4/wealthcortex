import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { humanize } from '../../lib/format.js';
import { BellRing, ChevronRight, Plus, Repeat } from 'lucide-react';
import { Badge, DataTable, IconButton, LinkButton, PageHeader, StatusBadge } from '../../ui';
import { ALERT_ROLES, kindIcon } from './Alerts.jsx';
import './alerts.css';
import { describeCondition } from './sentence.js';

/** Every alert rule with what it watches for, read back as a sentence. */
export function AlertRules() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const rules = useQuery({ queryKey: ['alerts', 'rules'], queryFn: () => api.get('/alert-rules') });
  const canWrite = hasRole(user, ...ALERT_ROLES);
  const newButton = <LinkButton to="/alerts/rules/new" variant="primary" icon={Plus}>New alert rule</LinkButton>;
  return (
    <>
      <PageHeader
        title="Alert rules"
        description="What is watched during daily processing. Each rule covers a set of accounts and is checked daily, weekly or monthly."
        actions={canWrite ? newButton : null}
      />
      <DataTable
        caption="Alert rules"
        columns={[
          {
            key: 'name', label: 'Rule',
            render: (row) => {
              const Icon = kindIcon(row.kind);
              return (
                <span className="alerts-rule">
                  <span className="alerts-rule__icon" title={`${humanize(row.kind)} alert`}><Icon size={14} strokeWidth={1.75} aria-hidden="true" /></span>
                  <span className="alerts-rule__text">
                    <span className="alerts-rule__name">{row.name}</span>
                    <span className="alerts-rule__what">{describeCondition(row.condition)}</span>
                  </span>
                </span>
              );
            },
          },
          { key: 'scope_label', label: 'Coverage', width: 180 },
          { key: 'frequency', label: 'Checked', width: 110, format: (v) => <Badge icon={Repeat}>{humanize(v)}</Badge> },
          { key: 'open_events', label: 'Open alerts', width: 110, align: 'right', render: (row) => (Number(row.open_events) > 0 ? <Badge tone="warning">{row.open_events}</Badge> : <span className="alerts-quiet">0</span>) },
          { key: 'active', label: 'Status', width: 110, format: (v) => <StatusBadge status={v ? 'active' : 'inactive'} /> },
        ]}
        rows={rules.data?.rows}
        loading={rules.isPending}
        error={rules.error}
        onRetry={rules.refetch}
        onRowClick={(row) => navigate(`/alerts/rules/${row.id}`)}
        rowActions={(row) => <IconButton size="sm" icon={ChevronRight} label={`Open ${row.name}`} tooltip={false} to={`/alerts/rules/${row.id}`} />}
        empty={{ icon: BellRing, title: 'No alert rules yet', description: 'Create a rule to be told when a portfolio, a price or an account needs a look.', action: canWrite ? newButton : undefined }}
      />
    </>
  );
}
