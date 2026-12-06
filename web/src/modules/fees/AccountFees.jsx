import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Receipt } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDate, formatQty } from '../../lib/format.js';
import { Card, DataTable, ErrorState, KeyValue, LinkButton, MetricCard, MetricRow, SkeletonTable, SkeletonText, StatusBadge } from '../../ui';
import { FeeExceptions } from './FeeExceptions.jsx';
import { InvoiceDialog } from './Invoices.jsx';
import { Rupees } from './LineDetail.jsx';
import { FREQUENCIES, labelOf } from './util.js';
import './fees.css';

/** The "Fees" tab of the account page: template in effect, accrued fee, recent invoices. */
export function AccountFees({ accountId }) {
  const [openId, setOpenId] = useState(null);
  const summary = useQuery({ queryKey: ['fees', 'account-summary', accountId], queryFn: () => api.get(`/fees/accounts/${accountId}/summary`) });
  if (summary.isPending) {
    return (
      <div className="fees-account" role="status">
        <span className="visually-hidden">Loading fees</span>
        <Card title="Fee template" className="fees-account__template"><SkeletonText lines={3} /></Card>
        <MetricRow className="fees-account__figures">
          <MetricCard label="Fee accrued, not yet billed" loading />
          <MetricCard label="High-water mark" loading />
        </MetricRow>
        <SkeletonTable rows={4} columns={6} label="Loading invoices" />
      </div>
    );
  }
  if (summary.error) return <ErrorState error={summary.error} onRetry={summary.refetch} />;
  const s = summary.data;
  const t = s.template;
  return (
    <div className="fees-account">
      <KeyValue card title="Fee template" className="fees-account__template" layout="rows" items={[
        { label: 'Template', value: t
          ? <><Link to={`/fees/templates/${t.id}`}>{t.name}</Link>{t.approval_status === 'pending' ? <> <StatusBadge status="pending" label="Pending approval" /></> : null}</>
          : 'None: this account is not billed' },
        { label: 'Billed', value: t ? `${labelOf(FREQUENCIES, t.frequency)}, ${t.charge_at === 'begin' ? 'in advance' : 'in arrears'}` : null, hidden: !t },
        { label: 'On this template since', value: formatDate(s.assignments[0]?.valid_from), hidden: !s.assignments.length },
      ]} />
      <MetricRow className="fees-account__figures">
        <MetricCard
          label="Fee accrued, not yet billed"
          value={s.accrued.days ? <Rupees value={s.accrued.amount} /> : 'Nothing accrued'}
          hint={s.accrued.days ? `Over ${s.accrued.days} days from ${formatDate(s.accrued.from)}, as of ${formatDate(s.as_of)}` : `As of ${formatDate(s.as_of)}`}
        />
        {s.high_water_mark ? (
          <MetricCard label="High-water mark" value={`${formatQty(s.high_water_mark.value_per_unit)} a unit`} hint={`Set on ${formatDate(s.high_water_mark.date)}`} />
        ) : null}
      </MetricRow>
      <Card title="Recent invoices" flush>
        <DataTable
          caption="Recent invoices"
          frame={false}
          density="compact"
          maxHeight="none"
          columns={[
            { key: 'number', label: 'Invoice', mono: true }, { key: 'invoice_date', label: 'Date', format: 'date' },
            { key: 'period', label: 'Period', render: (row) => `${formatDate(row.period_from)} to ${formatDate(row.period_to)}` },
            { key: 'subtotal', label: 'Fees', format: 'money' }, { key: 'tax', label: 'Tax', format: 'money' }, { key: 'total', label: 'Total', format: 'money' },
            { key: 'status', label: 'Status', format: 'status' },
          ]}
          rows={s.invoices}
          onRowClick={(row) => setOpenId(row.id)}
          empty={{ icon: Receipt, title: 'No invoices for this account yet', description: t ? 'Invoices appear after the next fee run.' : 'Assign a fee template first.', action: t ? null : <LinkButton to="/fees/assignments">Assign fee templates</LinkButton> }}
        />
      </Card>
      <FeeExceptions accountId={accountId} />
      {openId ? <InvoiceDialog invoiceId={openId} onClose={() => { setOpenId(null); summary.refetch(); }} /> : null}
    </div>
  );
}
