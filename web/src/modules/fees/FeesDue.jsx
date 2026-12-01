import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, PageHeader, Stat, StatRow, Toolbar } from '../../ui';
import './fees.css';

export function FeesDue() {
  const coverage = useCoverage();
  const due = useQuery({ queryKey: ['fees', 'due', coverage.params], queryFn: () => api.get('/fees/due', coverage.params) });
  const totals = due.data?.totals;
  return (
    <>
      <PageHeader title="Fees due" description={`Posted invoices that ${coverage.scope_label} did not hold enough cash for${due.data ? `, as of ${formatDate(due.data.as_of)}` : ''}. Aged from the day the invoice was posted.`} />
      <div className="stack-lg">
        {totals ? (
          <StatRow>
            <Stat label="Total due" value={formatMoney(totals.total)} />
            <Stat label="0 to 30 days" value={formatMoney(totals['0-30'])} />
            <Stat label="31 to 60 days" value={formatMoney(totals['31-60'])} />
            <Stat label="61 to 90 days" value={formatMoney(totals['61-90'])} />
            <Stat label="Over 90 days" value={formatMoney(totals['90+'])} />
          </StatRow>
        ) : null}
        <DataTable
          rowKey="invoice_id"
          columns={[
            { key: 'number', label: 'Invoice' },
            { key: 'account_code', label: 'Account' },
            { key: 'account_name', label: 'Name' },
            { key: 'posted_on', label: 'Posted', format: 'date' },
            { key: 'total', label: 'Invoice total', format: 'money' },
            { key: 'cash', label: 'Cash balance', format: 'money', signed: true },
            { key: 'due', label: 'Due', format: 'money' },
            { key: 'days', label: 'Days', align: 'right', render: (row) => <span className="num">{row.days}</span> },
            { key: 'bucket', label: 'Age', render: (row) => (row.bucket === '90+' ? 'Over 90 days' : `${row.bucket.replace('-', ' to ')} days`) },
          ]}
          rows={due.data?.rows}
          loading={due.isPending}
          error={due.error}
          onRetry={due.refetch}
          totals={totals ? { number: 'Total', due: totals.total } : undefined}
          empty={{ title: 'No fees are due', description: 'Every posted invoice was covered by the cash in its account.' }}
        />
      </div>
    </>
  );
}

const fyStartOf = (date) => (date.slice(5) >= '04-01' ? `${date.slice(0, 4)}-04-01` : `${Number(date.slice(0, 4)) - 1}-04-01`);

export function DistributorShares() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const end = coverage.as_of || firm.processing_date || today();
  const [range, setRange] = useState(null);
  const [draft, setDraft] = useState(null);
  const period = range ?? { from: fyStartOf(end), to: end };
  const edit = draft ?? period;
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const shares = useQuery({ queryKey: ['fees', 'distributor-shares', scope, period], queryFn: () => api.get('/fees/distributor-shares', { ...scope, ...period }) });
  return (
    <>
      <PageHeader title="Distributor shares" description={`Share of posted fees due to each distributor, for ${coverage.scope_label}. On fees before tax; credit notes reduce the share in proportion.`} />
      <Toolbar>
        <Field label="Invoiced from"><DateInput value={edit.from} onChange={(from) => setDraft({ ...edit, from })} /></Field>
        <Field label="Invoiced to"><DateInput value={edit.to} onChange={(to) => setDraft({ ...edit, to })} /></Field>
        <Button disabled={!draft || !edit.from || !edit.to} onClick={() => { setRange(draft); setDraft(null); }}>Show period</Button>
      </Toolbar>
      <div className="stack-lg">
        <DataTable
          rowKey="distributor_id"
          maxHeight="none"
          columns={[
            { key: 'distributor_code', label: 'Code', width: 120 },
            { key: 'distributor_name', label: 'Distributor' },
            { key: 'accounts', label: 'Accounts', align: 'right', render: (row) => <span className="num">{row.accounts}</span> },
            { key: 'invoices', label: 'Invoices', align: 'right', render: (row) => <span className="num">{row.invoices}</span> },
            { key: 'fees', label: 'Fees', format: 'money' },
            { key: 'credited', label: 'Credited', format: 'money' },
            { key: 'share', label: 'Share', format: 'money' },
          ]}
          rows={shares.data?.rows}
          loading={shares.isPending}
          error={shares.error}
          onRetry={shares.refetch}
          totals={shares.data ? { distributor_name: 'Total', fees: shares.data.totals.fees, credited: shares.data.totals.credited, share: shares.data.totals.share } : undefined}
          empty={{ title: 'No distributor shares in this period', description: 'Shares arise when an account with a distributor has a posted invoice. Widen the dates or check the share percent on the account or the template slabs.' }}
        />
        {shares.data?.invoices?.length ? (
          <section>
            <h2 className="fees-subhead">Invoices behind the shares</h2>
            <DataTable
              rowKey="invoice_id"
              columns={[
                { key: 'distributor_name', label: 'Distributor' }, { key: 'number', label: 'Invoice' }, { key: 'invoice_date', label: 'Date', format: 'date' },
                { key: 'account_code', label: 'Account' }, { key: 'account_name', label: 'Name' }, { key: 'fees', label: 'Fees', format: 'money' },
                { key: 'credited', label: 'Credited', format: 'money' }, { key: 'share', label: 'Share', format: 'money' },
              ]}
              rows={shares.data.invoices}
            />
          </section>
        ) : null}
      </div>
    </>
  );
}
