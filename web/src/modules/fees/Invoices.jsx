import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Download, Receipt, SearchX } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney } from '../../lib/format.js';
import {
  Button, Card, DataTable, DateInput, Dialog, ErrorState, Field, FilterBar, FilterChip, FormGrid, KeyValue, LinkButton, NumberInput, PageHeader, Pagination, SearchInput,
  Skeleton, SkeletonTable, StatusBadge, TextInput, useToast,
} from '../../ui';
import { ASKED, PendingRequest, isPendingApproval, usePendingRequests, useSecondApproval } from '../../crud/secondApproval.jsx';
import { downloadInvoice } from './FeeRun.jsx';
import { InvoiceLines } from './LineDetail.jsx';
import { isZero, trimNumber } from './util.js';
import './fees.css';

const STATUSES = ['draft', 'approved', 'posted', 'cancelled'].map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }));

function CreditNoteForm({ invoice, onDone }) {
  const toast = useToast();
  // One person asks for the credit note; it is issued when a different checker or administrator approves.
  const second = useSecondApproval();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState({});
  const issue = useMutation({
    mutationFn: () => api.post(`/fees/invoices/${invoice.id}/credit-notes`, { amount, reason }),
    onSuccess: (note) => {
      toast.success(isPendingApproval(note) ? ASKED : `Credit note ${note.number} issued`);
      setAmount('');
      setReason('');
      setErrors({});
      onDone();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  return (
    <Card title={second.required ? 'Ask for a credit note' : 'Issue a credit note'} description={`Returns part of the fee to the account's bank, with GST at ${trimNumber(invoice.tax_rate_pct)}% in proportion. Up to ${formatMoney(invoice.open_to_credit)} of fees can still be credited.${second.required ? ' The note is issued when someone else with the checker or administrator role approves it.' : ''}`}>
      <FormGrid columns={2}>
        <Field label="Fee to credit, before tax" required error={errors.amount}><NumberInput allowNegative={false} value={amount} onChange={setAmount} /></Field>
        <Field label="Reason" required error={errors.reason} help={second.required ? 'Shown to the person who approves, and printed on the note' : undefined}><TextInput value={reason} onChange={setReason} /></Field>
      </FormGrid>
      <div className="fees-creditnote__actions"><Button disabled={!amount || !reason.trim()} busy={issue.isPending} onClick={() => issue.mutate()}>{second.required ? 'Send for approval' : 'Issue credit note'}</Button></div>
    </Card>
  );
}

/** One invoice with its lines, credit notes and (for a posted invoice) the credit note form. */
export function InvoiceDialog({ invoiceId, onClose }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const invoice = useQuery({ queryKey: ['fees', 'invoice', invoiceId], queryFn: () => api.get(`/fees/invoices/${invoiceId}`) });
  const pdf = useMutation({ mutationFn: downloadInvoice, onError: (error) => toast.error(errorMessage(error)) });
  const inv = invoice.data;
  const requests = usePendingRequests({ target_table: 'invoice', target_id: invoiceId });
  const creditRequest = requests.find('fee_credit_note', invoiceId);
  const refresh = () => {
    invoice.refetch();
    requests.refetch();
    queryClient.invalidateQueries({ queryKey: ['fees', 'invoices'] });
  };
  return (
    <Dialog open onClose={onClose} size="xl" title={inv ? `Invoice ${inv.number}` : 'Invoice'}
      description={inv ? `${inv.account_code} ${inv.account_name}, ${formatDate(inv.period_from)} to ${formatDate(inv.period_to)}` : undefined}
      footer={<><Button variant="ghost" onClick={onClose}>Close</Button>{inv ? <Button variant="primary" icon={Download} busy={pdf.isPending} onClick={() => pdf.mutate(inv)}>Download PDF</Button> : null}</>}>
      {invoice.isPending ? (
        <div className="fees-invoice" role="status">
          <span className="visually-hidden">Loading invoice</span>
          <Skeleton width="55%" height={16} />
          <Skeleton width="80%" height={16} />
          <SkeletonTable rows={4} columns={5} label="Loading invoice lines" />
        </div>
      ) : null}
      {invoice.error ? <ErrorState error={invoice.error} onRetry={invoice.refetch} /> : null}
      {inv ? (
        <div className="fees-invoice">
          <KeyValue columns={3} items={[
            { label: 'Status', value: <StatusBadge status={inv.status} /> },
            { label: 'Client', value: inv.owner_name },
            { label: 'Invoice date', value: formatDate(inv.invoice_date) },
            { label: 'Fee run', value: <Link to={`/fees/runs/${inv.fee_run_id}`}>Run {inv.fee_run_id}</Link> },
            { label: 'Fee template', value: inv.fee_template_name },
            { label: 'Distributor share', value: `${formatMoney(inv.distributor_share)}${inv.distributor_name ? ` to ${inv.distributor_name}` : ''}`, hidden: isZero(inv.distributor_share) },
          ]} />
          <InvoiceLines invoice={inv} />
          {inv.credit_notes.length ? (
            <Card title="Credit notes" flush>
              <DataTable frame={false} density="compact" maxHeight="none" caption="Credit notes" columns={[
                { key: 'number', label: 'Credit note', mono: true }, { key: 'date', label: 'Date', format: 'date' }, { key: 'reason', label: 'Reason' },
                { key: 'amount', label: 'Fee', format: 'money' }, { key: 'tax', label: 'Tax', format: 'money' }, { key: 'total', label: 'Returned', format: 'money' },
              ]} rows={inv.credit_notes} totals={{ number: 'Total', total: inv.credited_total }} />
            </Card>
          ) : null}
          {creditRequest ? <PendingRequest request={creditRequest} onChanged={refresh} wide /> : null}
          {inv.status === 'posted' && hasRole(user, 'admin', 'operations') && !creditRequest
            ? <CreditNoteForm invoice={inv} onDone={refresh} /> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

export function Invoices() {
  const coverage = useCoverage();
  const [filters, setFilters] = useState({ q: '', status: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  // /fees/invoices?invoice=12 opens that invoice (the approvals inbox links here).
  const [searchParams, setSearchParams] = useSearchParams();
  const [openId, setOpenId] = useState(() => Number(searchParams.get('invoice')) || null);
  const closeInvoice = () => {
    setOpenId(null);
    if (searchParams.has('invoice')) setSearchParams({}, { replace: true });
  };
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const set = (patch) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const invoices = useQuery({
    queryKey: ['fees', 'invoices', scope, filters, page, pageSize],
    queryFn: () => api.get('/fees/invoices', { ...scope, ...filters, page, pageSize }),
  });
  const filtered = Object.values(filters).some(Boolean);
  const clear = () => set({ q: '', status: '', from: '', to: '' });
  return (
    <>
      <PageHeader title="Invoices" description={`Fee invoices for ${coverage.scope_label}. Open one to see how it was worked out or to issue a credit note.`} />
      <FilterBar aria-label="Filters" onClear={filtered ? clear : undefined}>
        <SearchInput className="fees-search" aria-label="Search invoices" placeholder="Invoice number or account" value={filters.q} onChange={(q) => set({ q })} />
        <FilterChip label="Status" value={filters.status} onChange={(status) => set({ status })} options={STATUSES} />
        <FilterChip label="Invoiced from" valueLabel={filters.from ? formatDate(filters.from) : undefined} onClear={() => set({ from: '' })} width={240}>
          <Field label="Invoiced on or after"><DateInput value={filters.from} onChange={(from) => set({ from })} /></Field>
        </FilterChip>
        <FilterChip label="Invoiced to" valueLabel={filters.to ? formatDate(filters.to) : undefined} onClear={() => set({ to: '' })} width={240}>
          <Field label="Invoiced on or before"><DateInput value={filters.to} onChange={(to) => set({ to })} /></Field>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Fee invoices"
        columns={[
          { key: 'number', label: 'Invoice', mono: true },
          { key: 'invoice_date', label: 'Invoiced', format: 'date' },
          { key: 'account_code', label: 'Account', render: (row) => <span className="fees-acct"><span className="fees-acct__code">{row.account_code}</span> <span>{row.account_name}</span></span> },
          { key: 'subtotal', label: 'Fees', format: 'money' },
          { key: 'tax', label: 'Tax', format: 'money' },
          { key: 'total', label: 'Total', format: 'money' },
          { key: 'credited_total', label: 'Credited', format: 'money' },
          { key: 'status', label: 'Status', format: 'status' },
        ]}
        rows={invoices.data?.rows}
        loading={invoices.isPending}
        error={invoices.error}
        onRetry={invoices.refetch}
        onRowClick={(row) => setOpenId(row.id)}
        totals={invoices.data ? { number: 'All matching', subtotal: invoices.data.totals.subtotal, tax: invoices.data.totals.tax, total: invoices.data.totals.total } : undefined}
        empty={filtered
          ? { icon: SearchX, title: 'No invoices match these filters', description: 'Clear the search box, remove a filter or widen the dates.', action: <Button onClick={clear}>Clear filters</Button> }
          : { icon: Receipt, title: 'No invoices yet', description: 'Invoices appear here when a fee run is created.', action: <LinkButton to="/fees/runs">Open fee runs</LinkButton> }}
        footer={<Pagination page={page} pageSize={pageSize} total={invoices.data?.total} onPageChange={setPage} onPageSizeChange={setPageSize} />}
      />
      {openId ? <InvoiceDialog invoiceId={openId} onClose={closeInvoice} /> : null}
    </>
  );
}
