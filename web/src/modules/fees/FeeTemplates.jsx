import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { FileStack, Plus, SearchX } from 'lucide-react';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatPct } from '../../lib/format.js';
import { Badge, DataTable, FilterBar, FilterChip, LinkButton, PageHeader, SearchInput, StatusBadge, Tooltip } from '../../ui';
import { FREQUENCIES, labelOf, VALUATION_BASES } from './util.js';
import './fees-templates.css';

const APPROVALS = [
  { value: 'pending', label: 'Pending approval' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
];

const rateRange = (row) => {
  if (row.min_rate_pct === null || row.min_rate_pct === undefined) return '';
  // Two decimals, like every other percentage in a table.
  const low = formatPct(row.min_rate_pct);
  const high = formatPct(row.max_rate_pct);
  return low === high ? low : `${low} to ${high}`;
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
  const filtered = Boolean(q || status);
  const count = templates.data?.rows?.length ?? 0;
  return (
    <>
      <PageHeader
        title="Fee templates"
        description="The rules each account is billed on: management fee slabs, performance fee, loads and tax."
        actions={canWrite ? <LinkButton to="/fees/templates/new" variant="primary" icon={Plus}>New fee template</LinkButton> : null}
      />
      <FilterBar aria-label="Filters" onClear={status ? () => setStatus('') : undefined}>
        <SearchInput className="fees-list__search" aria-label="Search fee templates" placeholder="Search fee templates" value={q} onChange={setQ} />
        <FilterChip label="Approval" value={status} onChange={setStatus} options={APPROVALS} />
      </FilterBar>
      <DataTable
        caption="Fee templates"
        columns={[
          { key: 'name', label: 'Template', render: (row) => (
            <span className="fees-list__name">
              <span className="fees-list__nametext">{row.name}</span>
              {row.active === false ? <Badge>Inactive</Badge> : null}
            </span>
          ) },
          { key: 'approval_status', label: 'Approval', render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'frequency', label: 'Billed', format: (v, row) => `${labelOf(FREQUENCIES, v)}, ${row.charge_at === 'begin' ? 'in advance' : 'in arrears'}` },
          { key: 'valuation_basis', label: 'Charged on', format: (v, row) => (row.charge_at === 'begin' ? 'Value at the period start' : labelOf(VALUATION_BASES, v)) },
          { key: 'rate', label: 'Management rate', align: 'right', render: (row) => <span className="num">{rateRange(row) || <span className="fees-list__none">None</span>}</span> },
          { key: 'has_performance_fee', label: 'Performance fee', render: (row) => (row.has_performance_fee ? 'Yes' : <span className="fees-list__none">No</span>) },
          { key: 'valid_from', label: 'Valid from', format: (v) => (v === '1900-01-01' ? 'Always' : formatDate(v)) },
          { key: 'account_count', label: 'Accounts', align: 'right', render: (row) => (
            <Tooltip content="See accounts on this template">
              <Link className="num" to={`/fees/assignments?fee_template_id=${row.id}`} aria-label={`${row.account_count} ${row.account_count === 1 ? 'account' : 'accounts'} on ${row.name}`}>{row.account_count}</Link>
            </Tooltip>
          ) },
        ]}
        rows={templates.data?.rows}
        loading={templates.isPending}
        error={templates.error}
        onRetry={templates.refetch}
        onRowClick={(row) => navigate(`/fees/templates/${row.id}`)}
        empty={filtered
          ? { icon: SearchX, title: 'No fee templates match', description: 'Clear the search or the approval filter.' }
          : {
            icon: FileStack,
            title: 'No fee templates yet',
            description: 'Create a template, have it approved, then assign it to accounts.',
            action: canWrite ? <LinkButton to="/fees/templates/new" variant="primary" icon={Plus}>New fee template</LinkButton> : null,
          }}
        footer={count ? <span className="fees-list__count">{count === 1 ? '1 fee template' : `${count} fee templates`}</span> : null}
      />
    </>
  );
}
