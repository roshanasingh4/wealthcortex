import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { formatDate, formatMoney, formatQty } from '../../lib/format.js';
import { DataTable, ErrorState, KeyValue, LinkButton, Spinner, StatusBadge } from '../../ui';
import { InvoiceDialog } from './Invoices.jsx';
import { FREQUENCIES, labelOf } from './util.js';
import './fees.css';

/** The "Fees" tab of the account page: template in effect, accrued fee, recent invoices. */
export function AccountFees({ accountId }) {
  const [openId, setOpenId] = useState(null);
  const summary = useQuery({ queryKey: ['fees', 'account-summary', accountId], queryFn: () => api.get(`/fees/accounts/${accountId}/summary`) });
  if (summary.isPending) return <Spinner label="Loading fees" />;
  if (summary.error) return <ErrorState error={summary.error} onRetry={summary.refetch} />;
  const s = summary.data;
  const t = s.template;
  return (
    <div className="stack-lg">
      <KeyValue columns={3} items={[
        { label: 'Fee template', value: t
          ? <><Link to={`/fees/templates/${t.id}`}>{t.name}</Link>{t.approval_status === 'pending' ? <> <StatusBadge status="pending" label="Pending approval" /></> : null}</>
          : 'None: this account is not billed' },
        { label: 'Billed', value: t ? `${labelOf(FREQUENCIES, t.frequency)}, ${t.charge_at === 'begin' ? 'in advance' : 'in arrears'}` : null, hidden: !t },
        { label: 'On this template since', value: formatDate(s.assignments[0]?.valid_from), hidden: !s.assignments.length },
        { label: `Fee accrued, not yet billed (as of ${formatDate(s.as_of)})`, value: s.accrued.days ? `${formatMoney(s.accrued.amount)} over ${s.accrued.days} days from ${formatDate(s.accrued.from)}` : 'Nothing accrued' },
        { label: 'High-water mark', value: s.high_water_mark ? `${formatQty(s.high_water_mark.value_per_unit)} a unit, set on ${formatDate(s.high_water_mark.date)}` : null, hidden: !s.high_water_mark },
      ]} />
      <section>
        <h3 className="fees-subhead">Recent invoices</h3>
        <DataTable
          maxHeight="none"
          columns={[
            { key: 'number', label: 'Invoice' }, { key: 'invoice_date', label: 'Date', format: 'date' },
            { key: 'period', label: 'Period', render: (row) => `${formatDate(row.period_from)} to ${formatDate(row.period_to)}` },
            { key: 'subtotal', label: 'Fees', format: 'money' }, { key: 'tax', label: 'Tax', format: 'money' }, { key: 'total', label: 'Total', format: 'money' },
            { key: 'status', label: 'Status', format: 'status' },
          ]}
          rows={s.invoices}
          onRowClick={(row) => setOpenId(row.id)}
          empty={{ title: 'No invoices for this account yet', description: t ? 'Invoices appear after the next fee run.' : 'Assign a fee template first.', action: t ? null : <LinkButton to="/fees/assignments">Assign fee templates</LinkButton> }}
        />
      </section>
      {openId ? <InvoiceDialog invoiceId={openId} onClose={() => { setOpenId(null); summary.refetch(); }} /> : null}
    </div>
  );
}
