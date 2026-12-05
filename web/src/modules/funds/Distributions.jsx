import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, today } from '../../lib/format.js';
import { Banknote, Eye, HandCoins, Megaphone, Users } from 'lucide-react';
import { Badge, Banner, Button, Card, CardBody, CardFooter, CardHeader, ConfirmDialog, DataTable, DateInput, Dialog, Field, FormGrid, NumberInput, Section, SegmentedControl, SkeletonTable, Stepper, Textarea, useToast } from '../../ui';
import { ASKED, PendingRequest, isPendingApproval, usePendingRequests, useSecondApproval } from '../../crud/secondApproval.jsx';
import { Investor, MappedStatus } from './parts.jsx';
import { DISTRIBUTION_KINDS, DISTRIBUTION_STATUS, distributionKind, formatNav, formatUnits, isPositive, WRITE_ROLES } from './util.js';

/** Where a distribution is in its life: declared, payouts reviewed, then paid (or cancelled before any money moved). */
function flow(d) {
  if (d.status === 'cancelled') {
    return { current: 'cancelled', steps: [{ id: 'declared', label: 'Declared', description: `Record date ${formatDate(d.record_date)}` }, { id: 'cancelled', label: 'Cancelled', description: 'Nothing was paid' }] };
  }
  return {
    current: d.status === 'paid' ? 'paid' : 'review',
    steps: [
      { id: 'declared', label: 'Declared', description: `Record date ${formatDate(d.record_date)}` },
      { id: 'review', label: 'Review payouts', description: `${d.payouts.length} investor${d.payouts.length === 1 ? '' : 's'}` },
      { id: 'paid', label: d.status === 'paid' ? 'Payment made' : 'Pay', description: `Payment date ${formatDate(d.payment_date)}` },
    ],
  };
}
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
      description="Holders of units on the record date are paid the amount per unit. Declaring moves no money; you preview the payouts before paying."
      footer={<><Button variant="ghost" onClick={() => onClose(null)}>Cancel</Button><Button type="submit" form="funds-declare" variant="primary" busy={save.isPending}>Declare distribution</Button></>}
    >
      <form id="funds-declare" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Record date" required error={errors.record_date}><DateInput value={v.record_date} onChange={set('record_date')} /></Field>
          <Field label="Payment date" required error={errors.payment_date}><DateInput value={v.payment_date} onChange={set('payment_date')} /></Field>
          <Field label="Kind" span="full"><SegmentedControl value={v.kind} onChange={set('kind')} options={DISTRIBUTION_KINDS} /></Field>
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
  // Paying is asked for by one person, with a reason, and done when a different checker or administrator approves.
  const second = useSecondApproval();
  const requests = usePendingRequests({ target_table: 'fund_distribution' });
  const [reason, setReason] = useState('');
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: key });
    queryClient.invalidateQueries({ queryKey: ['action-requests'] });
  };
  const act = useMutation({
    mutationFn: (action) => api.post(`/funds/distributions/${selected}/${action}`, action === 'pay' ? { reason: reason.trim() } : undefined),
    onSuccess: (data, action) => {
      setAsking(null);
      setReason('');
      toast.success(action !== 'pay' ? 'Distribution cancelled' : isPendingApproval(data) ? ASKED : 'Distribution paid');
      refresh();
    },
    onError: (error) => { setAsking(null); toast.error(errorMessage(error)); },
  });
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const d = detail.data;
  const payRequest = d ? requests.find('distribution_pay', d.id) : undefined;

  // One primary action at a time: while a declared distribution is open for review, paying it is the primary.
  const reviewing = Boolean(selected && d && d.status === 'declared');
  const declare = canWrite ? <Button variant={reviewing ? 'secondary' : 'primary'} icon={Megaphone} onClick={() => setDeclaring(true)}>Declare distribution</Button> : null;

  return (
    <div className="funds-stack">
      <Section title="Distributions" description="Declare an amount per unit, review who is paid, then pay it from the fund account." actions={declare}>
        <DataTable
          caption="Distributions"
          columns={[
            { key: 'record_date', label: 'Record date', format: 'date' },
            { key: 'payment_date', label: 'Payment date', format: 'date' },
            { key: 'kind', label: 'Kind', format: distributionKind },
            { key: 'amount_per_unit', label: 'Per unit', align: 'right', format: (v) => formatNav(v) },
            { key: 'tds_rate', label: 'Tax deducted', format: 'pct' },
            { key: 'total_gross', label: 'Gross paid', format: 'money' },
            {
              key: 'status', label: 'Status',
              render: (row) => (row.status === 'declared' && requests.find('distribution_pay', row.id)
                ? <Badge tone="warning">Payment waiting for approval</Badge>
                : <MappedStatus status={row.status} map={DISTRIBUTION_STATUS} />),
            },
            {
              key: 'actions', label: '', align: 'right',
              render: (row) => <Button size="sm" variant={String(selected) === String(row.id) ? 'secondary' : 'ghost'} icon={Eye} onClick={() => setSelected(row.id)}>{row.status === 'declared' ? 'Preview payouts' : 'Show payouts'}</Button>,
            },
          ]}
          rows={list.data?.rows}
          loading={list.isPending}
          error={list.error}
          onRetry={list.refetch}
          onRowClick={(row) => setSelected(row.id)}
          maxHeight="none"
          empty={{ icon: HandCoins, title: 'No distributions declared', description: 'Declare one to pay income or return capital to the unit holders on a record date.' }}
        />
      </Section>

      {selected && detail.isPending ? <SkeletonTable rows={3} columns={5} label="Loading payouts" /> : null}
      {selected && d ? (
        <Card as="section" aria-label="Payouts" className="funds-payouts">
          <CardHeader
            divided
            title={`${d.preview ? 'Payouts this distribution would make' : 'Payouts'}: ${formatNav(d.amount_per_unit)} a unit, record date ${formatDate(d.record_date)}`}
            description={`${distributionKind(d.kind)} distribution`}
          />
          <CardBody>
            <Stepper label="Distribution progress" current={flow(d).current} steps={flow(d).steps} />
          </CardBody>
          {payRequest && d.status === 'declared' ? <CardBody><PendingRequest request={payRequest} onChanged={refresh} wide /></CardBody> : null}
          <CardBody flush>
            <DataTable
              caption="Distribution payouts" maxHeight="none" frame={false} density="compact"
              rowKey={(row) => `${row.investor_account_id}:${row.fund_class_id ?? 0}`}
              columns={[
                { key: 'investor_code', label: 'Investor', render: (row) => <Investor code={row.investor_code} name={row.investor_name} /> },
                { key: 'units', label: 'Units on record date', align: 'right', format: (v) => formatUnits(v) },
                { key: 'gross', label: 'Gross', format: 'money' },
                { key: 'tds', label: 'Tax deducted', format: 'money' },
                { key: 'net', label: 'Net paid', format: 'money' },
              ]}
              rows={d.payouts}
              totals={d.payouts.length ? { investor_code: 'Total', units: d.totals.units, gross: d.totals.gross, tds: d.totals.tds, net: d.totals.net } : undefined}
              empty={{ icon: Users, title: 'Nobody held units on the record date', description: 'Check the record date, or allot pending subscriptions first.' }}
            />
          </CardBody>
          {canWrite && d.status === 'declared' ? (
            <CardFooter className="funds-payouts__actions">
              <Button variant="danger" onClick={() => setAsking('cancel')}>Cancel distribution</Button>
              {payRequest ? null : <Button variant="primary" icon={Banknote} onClick={() => setAsking('pay')} disabled={!d.payouts.length}>{second.required ? 'Ask to pay distribution' : 'Pay distribution'}</Button>}
            </CardFooter>
          ) : null}
        </Card>
      ) : null}

      <DeclareDialog open={declaring} fund={fund} onClose={(saved) => { setDeclaring(false); if (saved) { refresh(); setSelected(saved.id); } }} />
      <ConfirmDialog
        open={asking === 'pay'} title={second.required ? 'Ask to pay this distribution?' : 'Pay this distribution?'}
        message={d ? `${formatMoney(d.totals.gross)} leaves the fund account on ${formatDate(d.payment_date)}: ${formatMoney(d.totals.net)} to ${d.payouts.length} investor${d.payouts.length === 1 ? '' : 's'} and ${formatMoney(d.totals.tds)} of tax deducted. The NAV falls by ${formatNav(d.amount_per_unit)} a unit from that date. This cannot be undone here.${second.required ? ' Nothing is paid until someone else with the checker or administrator role approves.' : ''}` : ''}
        confirmLabel={second.required ? 'Send for approval' : 'Pay distribution'} cancelLabel="Not yet" busy={act.isPending} confirmDisabled={second.required && !reason.trim()}
        onConfirm={() => act.mutate('pay')} onCancel={() => { setAsking(null); setReason(''); }}
      >
        {second.required ? (
          <Field label="Reason" required help="Shown to the person who approves">
            <Textarea rows={2} value={reason} onChange={setReason} />
          </Field>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'cancel'} title="Cancel this distribution?" destructive
        message="Nothing has been paid, so no account is affected. The distribution stays on record as cancelled."
        confirmLabel="Cancel distribution" cancelLabel="Keep distribution" busy={act.isPending} onConfirm={() => act.mutate('cancel')} onCancel={() => setAsking(null)}
      />
    </div>
  );
}
