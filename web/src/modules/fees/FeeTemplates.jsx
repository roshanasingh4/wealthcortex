import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { DataTable, LinkButton, PageHeader, Select, StatusBadge, TextInput, Toolbar } from '../../ui';
import { FREQUENCIES, labelOf, trimNumber, VALUATION_BASES } from './util.js';
import './fees.css';

const rateRange = (row) => {
  if (row.min_rate_pct === null || row.min_rate_pct === undefined) return '';
  const low = trimNumber(row.min_rate_pct);
  const high = trimNumber(row.max_rate_pct);
  return low === high ? `${low}%` : `${low}% to ${high}%`;
};

export function FeeTemplates() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const templates = useQuery({
    queryKey: ['fees', 'templates', q, status],
    queryFn: () => api.get('/fees/templates', { q, approval_status: status }),
  });
  const canWrite = hasRole(user, 'admin', 'operations');
  return (
    <>
      <PageHeader
        title="Fee templates"
        description="The rules each account is billed on: management fee slabs, performance fee, loads and tax."
        actions={canWrite ? <LinkButton to="/fees/templates/new" variant="primary">New fee template</LinkButton> : null}
      />
      <Toolbar>
        <TextInput type="search" className="fees-search" aria-label="Search fee templates" placeholder="Search fee templates" value={q} onChange={setQ} />
        <Select aria-label="Filter by approval" placeholder="Approval: any" value={status} onChange={setStatus}
          options={[{ value: 'pending', label: 'Pending approval' }, { value: 'approved', label: 'Approved' }, { value: 'rejected', label: 'Rejected' }]} />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'name', label: 'Template' },
          { key: 'valid_from', label: 'Valid from', format: (v) => (v === '1900-01-01' ? 'Always' : formatDate(v)) },
          { key: 'frequency', label: 'Billed', format: (v, row) => `${labelOf(FREQUENCIES, v)}, ${row.charge_at === 'begin' ? 'in advance' : 'in arrears'}` },
          { key: 'valuation_basis', label: 'Charged on', format: (v, row) => (row.charge_at === 'begin' ? 'Value at the period start' : labelOf(VALUATION_BASES, v)) },
          { key: 'rate', label: 'Management rate', align: 'right', render: (row) => <span className="num">{rateRange(row)}</span> },
          { key: 'has_performance_fee', label: 'Performance fee', format: 'boolean' },
          { key: 'account_count', label: 'Accounts', align: 'right', render: (row) => <span className="num">{row.account_count}</span> },
          { key: 'approval_status', label: 'Approval', render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'active', label: 'Active', format: 'boolean' },
        ]}
        rows={templates.data?.rows}
        loading={templates.isPending}
        error={templates.error}
        onRetry={templates.refetch}
        onRowClick={(row) => navigate(`/fees/templates/${row.id}`)}
        empty={{
          title: q || status ? 'No fee templates match' : 'No fee templates yet',
          description: q || status ? 'Clear the search or the approval filter.' : 'Create a template, have it approved, then assign it to accounts.',
          action: canWrite && !q && !status ? <LinkButton to="/fees/templates/new" variant="primary">New fee template</LinkButton> : null,
        }}
      />
    </>
  );
}
