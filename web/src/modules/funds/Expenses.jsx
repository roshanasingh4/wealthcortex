import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Banknote, CalendarX, Plus, Receipt } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, formatPct, today } from '../../lib/format.js';
import { Badge, Banner, Button, ConfirmDialog, DataTable, DateInput, Dialog, Field, FormGrid, IconButton, NumberInput, Section, SegmentedControl, TextInput, Textarea, useToast } from '../../ui';
import { NAV_COMPUTE_ROLES, WRITE_ROLES, isPositive } from './util.js';

const BASES = [{ value: 'fixed', label: 'Fixed amount a year' }, { value: 'pct_net_assets', label: '% of net assets a year' }];
const isAmount = (v) => /^\d+(\.\d+)?$/.test(String(v ?? '').trim());

/** How an expense is charged, in words: '₹36,500.00 a year' or '0.73% of net assets a year'. */
export function describeExpense(e) {
  return e.basis === 'fixed' ? `${formatMoney(e.annual_amount)} a year` : `${formatPct(e.rate_pct)} of net assets a year`;
}

function ExpenseDialog({ fund, expense, onClose }) {
  const toast = useToast();
  const editing = Boolean(expense);
  const blank = () => (expense
    ? { name: expense.name, basis: expense.basis, annual_amount: expense.annual_amount ?? '', rate_pct: expense.rate_pct ?? '', accrue_from: expense.accrue_from, accrue_to: expense.accrue_to ?? '', notes: expense.notes ?? '' }
    : { name: '', basis: 'fixed', annual_amount: '', rate_pct: '', accrue_from: today(), accrue_to: '', notes: '' });
  const [v, setV] = useState(blank);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => { setV(blank()); setErrors({}); setFailure(''); }, [expense?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    mutationFn: () => (editing ? api.put(`/funds/${fund.id}/expenses/${expense.id}`, v) : api.post(`/funds/${fund.id}/expenses`, v)),
    onSuccess: () => { toast.success(editing ? 'Expense saved' : 'Expense added. It is included from the next NAV computed'); onClose(true); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!v.name.trim()) found.name = 'Enter a name, for example Audit fee.';
    if (v.basis === 'fixed' && !isAmount(v.annual_amount)) found.annual_amount = 'Enter the amount a year.';
    if (v.basis === 'pct_net_assets' && !isAmount(v.rate_pct)) found.rate_pct = 'Enter the percentage a year.';
    if (!v.accrue_from) found.accrue_from = 'Enter the first day.';
    if (v.accrue_to && v.accrue_from && v.accrue_to < v.accrue_from) found.accrue_to = 'The last day cannot be before the first.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <Dialog
      open onClose={() => onClose(false)} size="md" title={editing ? `Edit ${expense.name}` : 'Add fund expense'}
      description={editing
        ? 'A published NAV already includes what this expense accrued up to its date. To change the amount or rate, set a last day here and add a new expense from the next day.'
        : 'The expense accrues every day from its first day and is deducted in each NAV until it is paid.'}
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="funds-expense" variant="primary" busy={save.isPending}>{editing ? 'Save expense' : 'Add expense'}</Button></>}
    >
      <form id="funds-expense" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Name" required span="full" error={errors.name}><TextInput value={v.name} onChange={set('name')} /></Field>
          <Field label="Charged as" span="full"><SegmentedControl value={v.basis} onChange={set('basis')} options={BASES} /></Field>
          {v.basis === 'fixed'
            ? <Field label="Amount a year" required error={errors.annual_amount} help="A 365th of it accrues each day"><NumberInput value={v.annual_amount} onChange={set('annual_amount')} allowNegative={false} /></Field>
            : <Field label="Percentage a year" required error={errors.rate_pct} help="Of the net assets of the latest NAV before each day"><NumberInput value={v.rate_pct} onChange={set('rate_pct')} allowNegative={false} /></Field>}
          <div />
          <Field label="First day" required error={errors.accrue_from}><DateInput value={v.accrue_from} onChange={set('accrue_from')} /></Field>
          <Field label="Last day" error={errors.accrue_to} help="Leave empty while it goes on"><DateInput value={v.accrue_to} onChange={set('accrue_to')} /></Field>
          <Field label="Notes" span="full" error={errors.notes}><Textarea rows={2} value={v.notes} onChange={set('notes')} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

function PayDialog({ fund, expense, onClose }) {
  const toast = useToast();
  const [v, setV] = useState({ date: today(), amount: isPositive(expense.payable) ? expense.payable : '', narration: '' });
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const save = useMutation({
    mutationFn: () => api.post(`/funds/${fund.id}/expenses/${expense.id}/payments`, v),
    onSuccess: () => { toast.success(`${formatMoney(v.amount)} paid from the fund account`); onClose(true); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!v.date) found.date = 'Enter the payment date.';
    if (!isPositive(v.amount)) found.amount = 'Enter an amount greater than zero.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <Dialog
      open onClose={() => onClose(false)} size="sm" title={`Pay ${expense.name}`}
      description="The amount leaves the fund account as an expense. What the fund owes falls by the same amount, so the NAV does not change."
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="funds-expense-pay" variant="primary" icon={Banknote} busy={save.isPending}>Pay</Button></>}
    >
      <form id="funds-expense-pay" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Payment date" required error={errors.date}><DateInput value={v.date} onChange={set('date')} /></Field>
          <Field label="Amount" required error={errors.amount}><NumberInput value={v.amount} onChange={set('amount')} allowNegative={false} /></Field>
          <Field label="Narration" span="full" error={errors.narration}><TextInput value={v.narration} onChange={set('narration')} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

/** Fund expenses (audit, trustee, administration ...) accrued into the NAV, and what has been paid against them. */
export function Expenses({ fund, asOf = null }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(null);
  const [paying, setPaying] = useState(null);
  const [cancelling, setCancelling] = useState(null);
  const [reason, setReason] = useState('');
  const key = ['funds', String(fund.id), 'expenses', asOf ?? ''];
  const list = useQuery({ queryKey: key, queryFn: () => api.get(`/funds/${fund.id}/expenses`, asOf ? { as_of: asOf } : undefined) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['funds', String(fund.id)] });
  const cancel = useMutation({
    mutationFn: () => api.post(`/funds/${fund.id}/expense-payments/${cancelling.id}/cancel`, { reason: reason.trim() }),
    onSuccess: () => { toast.success('Payment cancelled and its transaction reversed'); setCancelling(null); setReason(''); refresh(); },
    onError: (error) => { toast.error(errorMessage(error)); },
  });
  const canDefine = hasRole(user, ...NAV_COMPUTE_ROLES);
  const canPay = hasRole(user, ...WRITE_ROLES);
  const data = list.data;
  const payments = (data?.rows ?? []).flatMap((e) => e.payments.map((p) => ({ ...p, expense_name: e.name })));
  return (
    <div className="funds-stack">
      <Section
        title="Fund expenses"
        description={data ? `Accrued, paid and still owed on ${formatDate(data.as_of)}. What is owed is deducted from net assets in every NAV.` : 'Expenses the fund bears, accrued into the NAV every day.'}
        actions={canDefine ? <Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>Add expense</Button> : null}
      >
        {data?.rows.some((r) => r.days_without_base) ? (
          <Banner tone="warning" title="Some days carry nothing">
            A percentage expense needs a published NAV before each day to work from. Days before the first published NAV accrue nothing.
          </Banner>
        ) : null}
        <DataTable
          caption="Fund expenses"
          columns={[
            { key: 'name', label: 'Expense', render: (row) => <span title={row.notes || undefined}>{row.name}</span> },
            { key: 'basis', label: 'Charged as', render: (row) => describeExpense(row) },
            { key: 'accrue_from', label: 'From', format: 'date' },
            { key: 'accrue_to', label: 'To', render: (row) => (row.accrue_to ? formatDate(row.accrue_to) : <Badge>Ongoing</Badge>) },
            { key: 'accrued', label: 'Accrued', format: 'money' },
            { key: 'paid', label: 'Paid', format: 'money' },
            { key: 'payable', label: 'Owed', format: 'money' },
          ]}
          rows={data?.rows}
          totals={data?.rows.length ? { name: 'Total', accrued: data.accrued, paid: data.paid, payable: data.payable } : undefined}
          loading={list.isPending}
          error={list.error}
          onRetry={list.refetch}
          maxHeight="none"
          rowActions={canDefine || canPay ? (row) => (
            <>
              {canPay ? <IconButton size="sm" icon={Banknote} label={`Pay ${row.name}`} onClick={() => setPaying(row)} /> : null}
              {canDefine ? <IconButton size="sm" icon={CalendarX} label={`Edit ${row.name}`} onClick={() => setEditing(row)} /> : null}
            </>
          ) : undefined}
          empty={{ icon: Receipt, title: 'No fund expenses', description: 'Add audit, trustee or administration expenses so that each NAV carries them as they accrue.' }}
        />
      </Section>
      {payments.length ? (
        <Section title="Payments" description="Each payment is an expense transaction on the fund account. Cancelling one reverses it.">
          <DataTable
            caption="Expense payments"
            columns={[
              { key: 'date', label: 'Date', format: 'date' },
              { key: 'expense_name', label: 'Expense' },
              { key: 'amount', label: 'Amount', format: 'money' },
              { key: 'narration', label: 'Narration' },
              { key: 'status', label: 'Status', render: (row) => (row.status === 'cancelled' ? <Badge tooltip={row.cancel_reason || undefined}>Cancelled</Badge> : <Badge tone="positive">Paid</Badge>) },
            ]}
            rows={payments}
            maxHeight="none"
            rowActions={canPay ? (row) => (row.status === 'paid' ? <IconButton size="sm" icon={Ban} label={`Cancel payment of ${formatDate(row.date)}`} onClick={() => setCancelling(row)} /> : null) : undefined}
          />
        </Section>
      ) : null}
      {editing ? <ExpenseDialog fund={fund} expense={editing === 'new' ? null : editing} onClose={(saved) => { setEditing(null); if (saved) refresh(); }} /> : null}
      {paying ? <PayDialog fund={fund} expense={paying} onClose={(saved) => { setPaying(null); if (saved) refresh(); }} /> : null}
      <ConfirmDialog
        open={Boolean(cancelling)} destructive title="Cancel this payment?"
        message={cancelling ? `${formatMoney(cancelling.amount)} paid on ${formatDate(cancelling.date)} for ${cancelling.expense_name} goes back to the fund account and is owed again. The payment stays on record as cancelled.` : ''}
        confirmLabel="Cancel payment" cancelLabel="Keep payment" busy={cancel.isPending} confirmDisabled={!reason.trim()}
        onConfirm={() => cancel.mutate()} onCancel={() => { setCancelling(null); setReason(''); }}
      >
        <Field label="Reason" required><Textarea rows={2} value={reason} onChange={setReason} /></Field>
      </ConfirmDialog>
    </div>
  );
}
