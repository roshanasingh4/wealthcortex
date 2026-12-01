import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CircleCheck, Store } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Badge, Button, Card, DataTable, DateInput, FilterBar, MetricCard, MetricRow, PageHeader, StackedBar } from '../../ui';
import { Rupees } from './LineDetail.jsx';
import { isZero } from './util.js';
import './fees.css';

// The ageing buckets the server returns, oldest last. The colour deepens with age.
const BUCKETS = [
  { key: '0-30', label: '0 to 30 days', tone: 'neutral', color: 'var(--info)' },
  { key: '31-60', label: '31 to 60 days', tone: 'warning', color: 'var(--warning)' },
  { key: '61-90', label: '61 to 90 days', tone: 'warning', color: 'color-mix(in srgb, var(--warning) 50%, var(--negative))' },
  { key: '90+', label: 'Over 90 days', tone: 'negative', color: 'var(--negative)' },
];
const bucketOf = (key) => BUCKETS.find((b) => b.key === key);

export function FeesDue() {
  const coverage = useCoverage();
  const due = useQuery({ queryKey: ['fees', 'due', coverage.params], queryFn: () => api.get('/fees/due', coverage.params) });
  const totals = due.data?.totals;
  return (
    <>
      <PageHeader title="Fees due" description={`Posted invoices the account's cash did not cover, for ${coverage.scope_label}${due.data ? ` as of ${formatDate(due.data.as_of)}` : ''}. Aged from the day the invoice was posted.`} />
      <div className="fees-page">
        <MetricRow className="fees-metrics">
          <MetricCard label="Total due" loading={due.isPending} value={totals ? <Rupees value={totals.total} /> : '—'} hint={due.data ? `${due.data.rows.length} invoice${due.data.rows.length === 1 ? '' : 's'}` : undefined} />
          {BUCKETS.map((b) => <MetricCard key={b.key} label={b.label} loading={due.isPending} value={totals ? <Rupees value={totals[b.key]} /> : '—'} />)}
        </MetricRow>
        {totals && BUCKETS.filter((b) => !isZero(totals[b.key])).length > 1 ? (
          <Card title="Ageing" description="Share of the amount due in each age band">
            <StackedBar label="Fees due by age" legend segments={BUCKETS.map((b) => ({ key: b.key, label: b.label, value: totals[b.key], color: b.color }))} />
          </Card>
        ) : null}
        <DataTable
          caption="Invoices with fees due"
          rowKey="invoice_id"
          columns={[
            { key: 'number', label: 'Invoice', mono: true },
            { key: 'account_code', label: 'Account', render: (row) => <span className="fees-acct"><span className="fees-acct__code">{row.account_code}</span> <span>{row.account_name}</span></span> },
            { key: 'posted_on', label: 'Posted', format: 'date' },
            { key: 'total', label: 'Invoice total', format: 'money' },
            { key: 'cash', label: 'Cash balance', format: 'money', signed: true },
            { key: 'due', label: 'Due', format: 'money' },
            { key: 'days', label: 'Days', align: 'right' },
            { key: 'bucket', label: 'Age', render: (row) => <Badge tone={bucketOf(row.bucket)?.tone}>{bucketOf(row.bucket)?.label ?? `${row.bucket} days`}</Badge> },
          ]}
          rows={due.data?.rows}
          loading={due.isPending}
          error={due.error}
          onRetry={due.refetch}
          totals={totals ? { number: 'Total', due: totals.total } : undefined}
          empty={{ icon: CircleCheck, title: 'No fees are due', description: 'Every posted invoice was covered by the cash in its account.' }}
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
      <PageHeader title="Distributor shares" description={`Share of posted fees due to each distributor, for ${coverage.scope_label}. Worked out on fees before tax; credit notes reduce the share in proportion.`} />
      <FilterBar aria-label="Period">
        <span className="fees-period">
          <DateInput aria-label="Invoiced from" value={edit.from} onChange={(from) => setDraft({ ...edit, from })} />
          <span className="fees-period__to">to</span>
          <DateInput aria-label="Invoiced to" value={edit.to} onChange={(to) => setDraft({ ...edit, to })} />
          <Button disabled={!draft || !edit.from || !edit.to} onClick={() => { setRange(draft); setDraft(null); }}>Show period</Button>
        </span>
      </FilterBar>
      <div className="fees-page">
        <DataTable
          caption="Share by distributor"
          rowKey="distributor_id"
          maxHeight="none"
          columns={[
            { key: 'distributor_code', label: 'Code', width: 120, mono: true },
            { key: 'distributor_name', label: 'Distributor' },
            { key: 'accounts', label: 'Accounts', align: 'right' },
            { key: 'invoices', label: 'Invoices', align: 'right' },
            { key: 'fees', label: 'Fees', format: 'money' },
            { key: 'credited', label: 'Credited', format: 'money' },
            { key: 'share', label: 'Share', format: 'money' },
          ]}
          rows={shares.data?.rows}
          loading={shares.isPending}
          error={shares.error}
          onRetry={shares.refetch}
          skeletonRows={4}
          totals={shares.data ? { distributor_name: 'Total', fees: shares.data.totals.fees, credited: shares.data.totals.credited, share: shares.data.totals.share } : undefined}
          empty={{ icon: Store, title: 'No distributor shares in this period', description: 'No account with a distributor has a posted invoice in these dates. Widen the dates, or check the share percent on the account or the template slabs.' }}
        />
        {shares.data?.invoices?.length ? (
          <Card title="Invoices behind the shares" description={`${formatDate(period.from)} to ${formatDate(period.to)}`} flush>
            <DataTable
              caption="Invoices behind the shares"
              rowKey="invoice_id"
              frame={false}
              density="compact"
              groupBy="distributor_name"
              columns={[
                { key: 'number', label: 'Invoice', mono: true }, { key: 'invoice_date', label: 'Date', format: 'date' },
                { key: 'account_code', label: 'Account', render: (row) => <span className="fees-acct"><span className="fees-acct__code">{row.account_code}</span> <span>{row.account_name}</span></span> },
                { key: 'fees', label: 'Fees', format: 'money' },
                { key: 'credited', label: 'Credited', format: 'money' }, { key: 'share', label: 'Share', format: 'money' },
              ]}
              rows={shares.data.invoices}
            />
          </Card>
        ) : null}
      </div>
    </>
  );
}
