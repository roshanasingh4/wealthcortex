import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, today } from '../../lib/format.js';
import { Button, ConfirmDialog, DataTable, DateInput, Dialog, Field, FormGrid, NumberInput, Select, StatusBadge, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { formatNav, formatUnits, isPositive, WRITE_ROLES } from './util.js';

const STATUS = { declared: { tone: 'neutral', label: 'Declared, not paid' }, paid: { tone: 'good', label: 'Paid' }, cancelled: { tone: 'neutral', label: 'Cancelled' } };
const KINDS = [{ value: 'income', label: 'Income' }, { value: 'capital', label: 'Return of capital' }];
const blank = () => ({ record_date: today(), payment_date: today(), kind: 'income', amount_per_unit: '', tds_rate: '' });

function DeclareDialog({ open, onClose, fund }) {
  const toast = useToast();
  const [v, setV] = useState(blank);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => { if (open) { setV(blank()); setErrors({}); setFailure(''); } }, [open]);
  const save = useMutation({
    mutationFn: () => api.post(`/funds/${fund.id}/distributions`, { ...v, tds_rate: v.tds_rate || '0' }),
    onSuccess: (data) => { toast.success('Distribution declared'); onClose(data); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!v.record_date) found.record_date = 'Enter the record date.';
    if (!v.payment_date) found.payment_date = 'Enter the payment date.';
    else if (v.record_date && v.payment_date < v.record_date) found.payment_date = 'The payment date cannot be before the record date.';
    if (!isPositive(v.amount_per_unit)) found.amount_per_unit = 'Enter an amount per unit greater than zero.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <Dialog
      open={open} onClose={() => onClose(null)} title="Declare distribution" size="md"
      footer={<><Button onClick={() => onClose(null)}>Cancel</Button><Button type="submit" form="funds-declare" variant="primary" busy={save.isPending}>Declare distribution</Button></>}
    >
      <form id="funds-declare" onSubmit={submit} noValidate className="stack">
        {failure ? <p className="funds-alert" role="alert">{failure}</p> : null}
        <p className="muted">Holders of units on the record date are paid the amount per unit. Declaring moves no money; you preview the payouts before paying.</p>
        <FormGrid columns={2}>
          <Field label="Record date" required error={errors.record_date}><DateInput value={v.record_date} onChange={set('record_date')} /></Field>
          <Field label="Payment date" required error={errors.payment_date}><DateInput value={v.payment_date} onChange={set('payment_date')} /></Field>
          <Field label="Kind"><Select value={v.kind} onChange={set('kind')} options={KINDS} /></Field>
          <Field label="Amount per unit" required error={errors.amount_per_unit}><NumberInput value={v.amount_per_unit} onChange={set('amount_per_unit')} allowNegative={false} /></Field>
          <Field label="Tax deducted %" help="Deducted from each payout" error={errors.tds_rate}><NumberInput value={v.tds_rate} onChange={set('tds_rate')} allowNegative={false} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

export function Distributions({ fund }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [declaring, setDeclaring] = useState(false);
  const [selected, setSelected] = useState(null);
  const [asking, setAsking] = useState(null);
  const key = ['funds', String(fund.id)];
  const list = useQuery({ queryKey: [...key, 'distributions'], queryFn: () => api.get(`/funds/${fund.id}/distributions`) });
  const detail = useQuery({ queryKey: [...key, 'distribution', selected], queryFn: () => api.get(`/funds/distributions/${selected}`), enabled: Boolean(selected) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const act = useMutation({
    mutationFn: (action) => api.post(`/funds/distributions/${selected}/${action}`),
    onSuccess: (_data, action) => { setAsking(null); toast.success(action === 'pay' ? 'Distribution paid' : 'Distribution cancelled'); refresh(); },
    onError: (error) => { setAsking(null); toast.error(errorMessage(error)); },
  });
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const d = detail.data;

  return (
    <div className="stack-lg">
      <Toolbar>
        <ToolbarSpacer />
        {canWrite ? <Button variant="primary" onClick={() => setDeclaring(true)}>Declare distribution</Button> : null}
      </Toolbar>
      <DataTable
        caption="Distributions"
        columns={[
          { key: 'record_date', label: 'Record date', format: 'date' },
          { key: 'payment_date', label: 'Payment date', format: 'date' },
          { key: 'kind', label: 'Kind', format: (v) => (v === 'capital' ? 'Return of capital' : 'Income') },
          { key: 'amount_per_unit', label: 'Per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'tds_rate', label: 'Tax deducted', format: 'pct' },
          { key: 'total_gross', label: 'Gross paid', format: 'money' },
          { key: 'status', label: 'Status', render: (row) => <StatusBadge status={row.status} tone={STATUS[row.status]?.tone} label={STATUS[row.status]?.label} /> },
          { key: 'actions', label: '', align: 'right', render: (row) => <Button size="sm" onClick={() => setSelected(row.id)}>{row.status === 'declared' ? 'Preview payouts' : 'Show payouts'}</Button> },
        ]}
        rows={list.data?.rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        maxHeight="none"
        empty={{ title: 'No distributions declared', description: 'Declare one to pay income or return capital to the unit holders on a record date.' }}
      />

      {selected && d ? (
        <section className="funds-section" aria-label="Payouts">
          <h2>{d.preview ? 'Payouts this distribution would make' : 'Payouts'}: {formatNav(d.amount_per_unit)} a unit, record date {formatDate(d.record_date)}</h2>
          <DataTable
            caption="Distribution payouts" maxHeight="none"
            rowKey={(row) => `${row.investor_account_id}:${row.fund_class_id ?? 0}`}
            columns={[
              { key: 'investor_code', label: 'Investor', format: (v, row) => `${v} ${row.investor_name}` },
              { key: 'units', label: 'Units on record date', align: 'right', format: (v) => formatUnits(v) },
              { key: 'gross', label: 'Gross', format: 'money' },
              { key: 'tds', label: 'Tax deducted', format: 'money' },
              { key: 'net', label: 'Net paid', format: 'money' },
            ]}
            rows={d.payouts}
            totals={d.payouts.length ? { investor_code: 'Total', units: d.totals.units, gross: d.totals.gross, tds: d.totals.tds, net: d.totals.net } : undefined}
            empty={{ title: 'Nobody held units on the record date', description: 'Check the record date, or allot pending subscriptions first.' }}
          />
          {canWrite && d.status === 'declared' ? (
            <Toolbar>
              <ToolbarSpacer />
              <Button onClick={() => setAsking('cancel')}>Cancel distribution</Button>
              <Button variant="primary" onClick={() => setAsking('pay')} disabled={!d.payouts.length}>Pay distribution</Button>
            </Toolbar>
          ) : null}
        </section>
      ) : null}

      <DeclareDialog open={declaring} fund={fund} onClose={(saved) => { setDeclaring(false); if (saved) { refresh(); setSelected(saved.id); } }} />
      <ConfirmDialog
        open={asking === 'pay'} title="Pay this distribution?"
        message={d ? `${formatMoney(d.totals.gross)} leaves the fund account on ${formatDate(d.payment_date)}: ${formatMoney(d.totals.net)} to ${d.payouts.length} investor${d.payouts.length === 1 ? '' : 's'} and ${formatMoney(d.totals.tds)} of tax deducted. The NAV falls by ${formatNav(d.amount_per_unit)} a unit from that date. This cannot be undone here.` : ''}
        confirmLabel="Pay distribution" cancelLabel="Not yet" busy={act.isPending} onConfirm={() => act.mutate('pay')} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'cancel'} title="Cancel this distribution?" destructive
        message="Nothing has been paid, so no account is affected. The distribution stays on record as cancelled."
        confirmLabel="Cancel distribution" cancelLabel="Keep distribution" busy={act.isPending} onConfirm={() => act.mutate('cancel')} onCancel={() => setAsking(null)}
      />
    </div>
  );
}
