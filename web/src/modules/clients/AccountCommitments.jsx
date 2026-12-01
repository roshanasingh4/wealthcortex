import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatMoney } from '../../lib/format.js';
import { HandCoins, Receipt } from 'lucide-react';
import { Button, DataTable, Section, StatusBadge } from '../../ui';
import { paymentState, ReceiptDialog } from './ReceiptDialog.jsx';
import { sumDecimals } from './util.js';

/** The Commitments and drawdowns tab: capital committed, and what has been called and received. */
export function AccountCommitments({ account, canWrite }) {
  const queryClient = useQueryClient();
  const [receiving, setReceiving] = useState(null);
  const parent = { account_id: account.id };

  const commitments = useQuery({
    queryKey: ['resource', 'commitments', 'children', parent, { sort: 'date' }],
    queryFn: () => api.get('/commitments', { pageSize: 500, sort: 'date', ...parent }),
  });
  const payments = useQuery({
    queryKey: ['resource', 'drawdown-payments', 'account', account.id],
    queryFn: () => api.get('/drawdown-payments', { account_id: account.id, pageSize: 500 }),
  });

  const committed = commitments.data?.rows || [];
  const rows = payments.data?.rows || [];
  const reload = () => queryClient.invalidateQueries({ queryKey: ['resource', 'drawdown-payments'] });

  return (
    <div className="stack-lg">
      <ChildTable
        resource="commitments"
        parent={parent}
        query={{ sort: 'date' }}
        title="Commitments"
        itemLabel="commitment"
        footer={
          committed.length ? (
            <p className="clients-tablefoot">
              Total committed <strong>{formatMoney(sumDecimals(committed.map((c) => c.amount)))}</strong>
            </p>
          ) : null
        }
        empty={{ icon: HandCoins, title: 'No capital committed', description: 'Drawdowns call a percentage of what is committed here.' }}
      />
      <Section title="Drawdown payments" description="What each drawdown called from this account, and what has been received.">
        <DataTable
          caption="Drawdown payments"
          columns={[
            { key: 'drawdown_id_label', label: 'Drawdown date', width: 150, render: (row) => <Link to={`/clients/drawdowns/${row.drawdown_id}`}>{formatDate(row.drawdown_id_label)}</Link> },
            { key: 'amount_due', label: 'Amount due', format: 'money' },
            { key: 'amount_paid', label: 'Received', format: 'money' },
            { key: 'paid_date', label: 'Last received on', format: 'date' },
            { key: 'state', label: 'Status', render: (row) => <StatusBadge {...paymentState(row)} /> },
          ]}
          rows={rows}
          loading={payments.isPending}
          error={payments.error}
          onRetry={payments.refetch}
          maxHeight="none"
          skeletonRows={3}
          rowActions={
            canWrite
              ? (row) =>
                  paymentState(row).label !== 'Paid' ? (
                    <Button size="sm" variant="ghost" icon={Receipt} onClick={() => setReceiving(row)}>
                      Record receipt
                    </Button>
                  ) : null
              : undefined
          }
          totals={rows.length ? { drawdown_id_label: 'Total', amount_due: sumDecimals(rows.map((r) => r.amount_due)), amount_paid: sumDecimals(rows.map((r) => r.amount_paid)) } : undefined}
          empty={{ icon: Receipt, title: 'Nothing has been called from this account', description: 'Payment requests appear here once a drawdown covering the account is generated.' }}
        />
      </Section>
      <ReceiptDialog payment={receiving} onClose={() => setReceiving(null)} onSaved={reload} />
    </div>
  );
}
