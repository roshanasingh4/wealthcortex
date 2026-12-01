import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney } from '../../lib/format.js';
import {
  Button, DataTable, DateInput, Dialog, ErrorState, Field, FormGrid, KeyValue, NumberInput, PageHeader, Pagination, Select, Spinner, StatusBadge, TextInput, Toolbar, useToast,
} from '../../ui';
import { downloadInvoice } from './FeeRun.jsx';
import { InvoiceLines } from './LineDetail.jsx';
import { isZero, trimNumber } from './util.js';
import './fees.css';

const STATUSES = ['draft', 'approved', 'posted', 'cancelled'].map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }));

function CreditNoteForm({ invoice, onDone }) {
  const toast = useToast();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState({});
  const issue = useMutation({
    mutationFn: () => api.post(`/fees/invoices/${invoice.id}/credit-notes`, { amount, reason }),
    onSuccess: (note) => {
      toast.success(`Credit note ${note.number} issued`);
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
    <section className="stack">
      <h3 className="fees-subhead">Issue a credit note</h3>
      <p className="fees-section__help">Returns part of the fee to the account's bank, with GST at {trimNumber(invoice.tax_rate_pct)}% in proportion. Up to {formatMoney(invoice.open_to_credit)} of fees can still be credited.</p>
      <FormGrid columns={2}>
        <Field label="Fee to credit, before tax" required error={errors.amount}><NumberInput allowNegative={false} value={amount} onChange={setAmount} /></Field>
        <Field label="Reason" required error={errors.reason}><TextInput value={reason} onChange={setReason} /></Field>
      </FormGrid>
      <div><Button disabled={!amount || !reason.trim()} busy={issue.isPending} onClick={() => issue.mutate()}>Issue credit note</Button></div>
    </section>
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
  const refresh = () => {
    invoice.refetch();
    queryClient.invalidateQueries({ queryKey: ['fees', 'invoices'] });
  };
  return (
    <Dialog open onClose={onClose} size="lg" title={inv ? `Invoice ${inv.number}` : 'Invoice'}
      footer={<><Button onClick={onClose}>Close</Button>{inv ? <Button variant="primary" busy={pdf.isPending} onClick={() => pdf.mutate(inv)}>Download PDF</Button> : null}</>}>
      {invoice.isPending ? <Spinner label="Loading invoice" /> : null}
      {invoice.error ? <ErrorState error={invoice.error} onRetry={invoice.refetch} /> : null}
      {inv ? (
        <div className="stack-lg">
          <KeyValue columns={3} items={[
            { label: 'Account', value: `${inv.account_code} ${inv.account_name}` },
            { label: 'Client', value: inv.owner_name },
            { label: 'Status', value: <StatusBadge status={inv.status} /> },
            { label: 'Period', value: `${formatDate(inv.period_from)} to ${formatDate(inv.period_to)}` },
            { label: 'Invoice date', value: formatDate(inv.invoice_date) },
            { label: 'Fee run', value: <Link to={`/fees/runs/${inv.fee_run_id}`}>Run {inv.fee_run_id}</Link> },
            { label: 'Fee template', value: inv.fee_template_name },
            { label: 'Distributor share', value: `${formatMoney(inv.distributor_share)}${inv.distributor_name ? ` to ${inv.distributor_name}` : ''}`, hidden: isZero(inv.distributor_share) },
          ]} />
          <InvoiceLines invoice={inv} />
          {inv.credit_notes.length ? (
            <section>
              <h3 className="fees-subhead">Credit notes</h3>
              <DataTable maxHeight="none" columns={[
                { key: 'number', label: 'Credit note' }, { key: 'date', label: 'Date', format: 'date' }, { key: 'reason', label: 'Reason' },
                { key: 'amount', label: 'Fee', format: 'money' }, { key: 'tax', label: 'Tax', format: 'money' }, { key: 'total', label: 'Returned', format: 'money' },
              ]} rows={inv.credit_notes} totals={{ number: 'Total', total: inv.credited_total }} />
            </section>
          ) : null}
          {inv.status === 'posted' && hasRole(user, 'admin', 'operations')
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
  const [openId, setOpenId] = useState(null);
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
  return (
    <>
      <PageHeader title="Invoices" description={`Fee invoices for ${coverage.scope_label}. Open one to see how it was worked out or to issue a credit note.`} />
      <Toolbar>
        <TextInput type="search" className="fees-search" aria-label="Search invoices" placeholder="Invoice number or account" value={filters.q} onChange={(q) => set({ q })} />
        <Select aria-label="Filter by status" placeholder="Status: any" value={filters.status} onChange={(status) => set({ status })} options={STATUSES} />
        <DateInput aria-label="Invoiced from" value={filters.from} onChange={(from) => set({ from })} />
        <DateInput aria-label="Invoiced to" value={filters.to} onChange={(to) => set({ to })} />
        {filtered ? <Button variant="quiet" size="sm" onClick={() => set({ q: '', status: '', from: '', to: '' })}>Clear filters</Button> : null}
      </Toolbar>
      <DataTable
        columns={[
          { key: 'number', label: 'Invoice', width: 160 },
          { key: 'invoice_date', label: 'Date', format: 'date' },
          { key: 'account_code', label: 'Account' },
          { key: 'account_name', label: 'Name' },
          { key: 'period', label: 'Period', render: (row) => `${formatDate(row.period_from)} to ${formatDate(row.period_to)}` },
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
        empty={{ title: filtered ? 'No invoices match' : 'No invoices yet', description: filtered ? 'Clear the filters or widen the dates.' : 'Invoices appear here when a fee run is created.' }}
      />
      <Pagination page={page} pageSize={pageSize} total={invoices.data?.total} onPageChange={setPage} onPageSizeChange={setPageSize} />
      {openId ? <InvoiceDialog invoiceId={openId} onClose={() => setOpenId(null)} /> : null}
    </>
  );
}
