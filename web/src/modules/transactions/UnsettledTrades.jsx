import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { CalendarClock } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, today } from '../../lib/format.js';
import { DataTable, DateInput, Field, MetricCard, MetricRow, Money, PageHeader, Toolbar } from '../../ui';
import './transactions.css';

/** Trades done but not yet settled on a date: the securities and cash still to change hands. */
export function UnsettledTrades() {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const [asOf, setAsOf] = useState(coverage.as_of || today());
  const scope = { scope_kind: coverage.params?.scope_kind, scope_id: coverage.params?.scope_id };
  const query = useQuery({
    queryKey: ['transactions', 'unsettled', scope, asOf],
    queryFn: () => api.get('/transactions/unsettled', { ...scope, as_of: asOf }),
    enabled: Boolean(asOf),
  });
  const totals = query.data?.totals;

  return (
    <>
      <PageHeader title="Unsettled trades" description="Trades done on or before the date that settle after it. Their cash is already in the cash balance; this is what has not yet moved at the bank." />
      <Toolbar>
        <Field label="As of">
          <DateInput value={asOf} onChange={setAsOf} />
        </Field>
      </Toolbar>
      <MetricRow>
        <MetricCard label="Cash to receive" value={<Money value={totals?.cash_to_receive ?? '0'} />} hint="Sales awaiting settlement" />
        <MetricCard label="Cash to pay" value={<Money value={totals?.cash_to_pay ?? '0'} />} hint="Purchases awaiting settlement" />
        <MetricCard label="Net" value={<Money value={totals?.net ?? '0'} signed />} signValue={totals?.net} hint={`${totals?.trades ?? 0} ${totals?.trades === 1 ? 'trade' : 'trades'}`} />
      </MetricRow>
      <DataTable
        caption="Unsettled trades"
        columns={[
          { key: 'settle_date', label: 'Settles on', format: 'date', width: 120 },
          { key: 'trade_date', label: 'Traded', format: 'date', width: 120 },
          { key: 'account_code', label: 'Account', render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code}</Link> },
          { key: 'type_name', label: 'Type' },
          { key: 'security_name', label: 'Security', render: (row) => (row.security_id ? `${row.security_code} - ${row.security_name}` : '') },
          { key: 'quantity', label: 'Quantity', format: 'qty' },
          { key: 'net_amount', label: 'Cash', format: 'money' },
        ]}
        rows={query.data?.rows || []}
        loading={query.isPending}
        error={query.error}
        onRetry={query.refetch}
        onRowClick={(row) => navigate(`/transactions/${row.id}`)}
        empty={{ icon: CalendarClock, title: 'Everything has settled', description: `No trade done up to ${formatDate(asOf)} is waiting for its settlement date.` }}
      />
    </>
  );
}
