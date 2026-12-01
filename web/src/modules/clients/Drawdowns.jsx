import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors, lookup } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, humanize, today } from '../../lib/format.js';
import {
  Button,
  ConfirmDialog,
  DataTable,
  DateInput,
  Dialog,
  ErrorState,
  Field,
  FormGrid,
  KeyValue,
  NumberInput,
  PageHeader,
  RefPicker,
  Select,
  Spinner,
  Stat,
  StatRow,
  StatusBadge,
  Tabs,
  useToast,
} from '../../ui';
import { paymentState, ReceiptDialog } from './ReceiptDialog.jsx';
import { sumDecimals, WRITE_ROLES } from './util.js';
import './clients.css';

const SCOPES = [
  { value: 'account', label: 'One account', resource: 'accounts' },
  { value: 'strategy', label: 'Every account of a strategy', resource: 'strategies' },
];
const PURPOSES = [
  { value: 'investment', label: 'Investment' },
  { value: 'fees', label: 'Fees' },
  { value: 'penalty', label: 'Penalty' },
];
const BUCKETS = ['0-30', '31-60', '61-90', '90+'];

/** Names for the account or strategy a drawdown covers; the rows only carry ids. */
function useScopeLabels() {
  const accounts = useQuery({ queryKey: ['resource', 'accounts', 'lookup-all'], queryFn: () => lookup('accounts', '', { pageSize: 500 }), staleTime: 5 * 60 * 1000 });
  const strategies = useQuery({ queryKey: ['resource', 'strategies', 'lookup-all'], queryFn: () => lookup('strategies', '', { pageSize: 500 }), staleTime: 5 * 60 * 1000 });
  const find = (list, id) => (list || []).find((option) => String(option.id) === String(id))?.label;
  return (row) => {
    if (!row) return '';
    if (row.scope_kind === 'strategy') return `Strategy: ${find(strategies.data, row.scope_id) || `#${row.scope_id}`}`;
    return find(accounts.data, row.scope_id) || `Account #${row.scope_id}`;
  };
}

function NewDrawdownDialog({ open, onClose, onSaved }) {
  const toast = useToast();
  const blank = { scope_kind: 'account', scope_id: null, date: today(), notice_date: '', pct: '', purpose: 'investment' };
  const [v, setV] = useState(blank);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const set = (key) => (value) => setV((current) => ({ ...current, [key]: value }));
  const scope = SCOPES.find((s) => s.value === v.scope_kind);

  const save = useMutation({
    mutationFn: () => api.post('/drawdowns', { ...v, notice_date: v.notice_date || null }),
    onSuccess: (row) => {
      toast.success('Drawdown created');
      setV(blank);
      onSaved(row);
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFailure(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!v.scope_id) found.scope_id = scope.value === 'strategy' ? 'Choose a strategy.' : 'Choose an account.';
    if (!v.date) found.date = 'Enter the drawdown date.';
    if (!v.pct) found.pct = 'Enter the percentage of commitment to call.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New drawdown"
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-drawdown-form" variant="primary" busy={save.isPending}>
            Create drawdown
          </Button>
        </>
      }
    >
      <form id="clients-drawdown-form" onSubmit={submit} noValidate className="stack">
        {failure ? (
          <p className="clients-alert" role="alert">
            {failure}
          </p>
        ) : null}
        <FormGrid columns={2}>
          <Field label="Applies to" required error={errors.scope_kind}>
            <Select value={v.scope_kind} onChange={(kind) => setV((current) => ({ ...current, scope_kind: kind, scope_id: null }))} options={SCOPES} />
          </Field>
          <Field label={scope.value === 'strategy' ? 'Strategy' : 'Account'} required error={errors.scope_id}>
            <RefPicker key={scope.resource} resource={scope.resource} value={v.scope_id} onChange={set('scope_id')} clearable={false} />
          </Field>
          <Field label="Drawdown date" required error={errors.date}>
            <DateInput value={v.date} onChange={set('date')} />
          </Field>
          <Field label="Notice date" help="When the notice goes to the client. Not after the drawdown date." error={errors.notice_date}>
            <DateInput value={v.notice_date} onChange={set('notice_date')} max={v.date || undefined} />
          </Field>
          <Field label="Percentage of commitment" required help="More than 0, at most 100." error={errors.pct}>
            <NumberInput value={v.pct} onChange={set('pct')} allowNegative={false} />
          </Field>
          <Field label="Purpose" error={errors.purpose}>
            <Select value={v.purpose} onChange={set('purpose')} options={PURPOSES} />
          </Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

function DrawdownList({ canWrite }) {
  const navigate = useNavigate();
  const scopeLabel = useScopeLabels();
  const drawdowns = useQuery({ queryKey: ['resource', 'drawdowns', 'all'], queryFn: () => api.get('/drawdowns', { pageSize: 500, sort: 'date', dir: 'desc' }) });
  return (
    <DataTable
      columns={[
        { key: 'date', label: 'Drawdown date', format: 'date', width: 140 },
        { key: 'scope', label: 'Applies to', render: (row) => scopeLabel(row) },
        { key: 'pct', label: 'Of commitment', format: 'pct', width: 130 },
        { key: 'purpose', label: 'Purpose', format: (v) => humanize(v), width: 130 },
        { key: 'notice_date', label: 'Notice date', format: 'date', width: 140 },
      ]}
      rows={drawdowns.data?.rows}
      loading={drawdowns.isPending}
      error={drawdowns.error}
      onRetry={drawdowns.refetch}
      onRowClick={(row) => navigate(`/clients/drawdowns/${row.id}`)}
      empty={{ title: 'No drawdowns yet', description: canWrite ? 'Create a drawdown to call a percentage of committed capital.' : 'Drawdowns appear here once they are created.' }}
    />
  );
}

function Ageing() {
  const coverage = useCoverage();
  const ageing = useQuery({ queryKey: ['drawdowns', 'ageing', coverage.params], queryFn: () => api.get('/drawdowns/ageing', coverage.params) });
  const data = ageing.data;
  if (ageing.isPending) return <Spinner label="Loading ageing" />;
  if (ageing.error) return <ErrorState error={ageing.error} title="The ageing could not be loaded" onRetry={ageing.refetch} />;
  return (
    <div className="stack">
      <p className="muted">
        Unpaid drawdown amounts for {coverage.scope_label} as of {formatDate(data.as_of)}, by days since the drawdown date. Balances are current.
      </p>
      <StatRow>
        {BUCKETS.map((bucket) => (
          <Stat key={bucket} label={`${bucket} days`} value={formatMoney(data.totals?.[bucket])} />
        ))}
        <Stat label="Total unpaid" value={formatMoney(data.totals?.total)} />
      </StatRow>
      <DataTable
        columns={[
          { key: 'account_code', label: 'Account', render: (row) => <Link to={`/clients/accounts/${row.account_id}?tab=commitments`}>{row.account_code} - {row.account_name}</Link> },
          { key: 'drawdown_date', label: 'Drawdown date', width: 130, render: (row) => <Link to={`/clients/drawdowns/${row.drawdown_id}`}>{formatDate(row.drawdown_date)}</Link> },
          { key: 'purpose', label: 'Purpose', format: (v) => humanize(v), width: 110 },
          { key: 'amount_due', label: 'Amount due', format: 'money' },
          { key: 'amount_paid', label: 'Received', format: 'money' },
          { key: 'balance', label: 'Unpaid', format: 'money' },
          { key: 'days_past', label: 'Days', align: 'right', width: 70 },
          { key: 'bucket', label: 'Bucket', width: 90 },
        ]}
        rows={data.rows}
        rowKey="drawdown_payment_id"
        totals={data.rows.length ? { account_code: 'Total', balance: data.totals?.total } : undefined}
        empty={{ title: 'Nothing is unpaid', description: 'Every drawdown amount in this coverage has been received, or none was due by this date.' }}
      />
    </div>
  );
}

/** Capital calls: the drawdowns themselves, and what is still unpaid. */
export function Drawdowns() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'ageing' ? 'ageing' : 'drawdowns';
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);
  const [creating, setCreating] = useState(false);

  return (
    <>
      <PageHeader
        title="Drawdowns"
        description="Calls on committed capital, the payment requests they produce and what has been received."
        actions={
          canWrite ? (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New drawdown
            </Button>
          ) : null
        }
      />
      <Tabs
        label="Drawdown views"
        value={tab}
        onChange={(next) => setSearchParams(next === 'ageing' ? { tab: 'ageing' } : {}, { replace: true })}
        tabs={[
          { id: 'drawdowns', label: 'Drawdowns' },
          { id: 'ageing', label: 'Ageing' },
        ]}
      />
      <div className="clients-tabpanel">{tab === 'ageing' ? <Ageing /> : <DrawdownList canWrite={canWrite} />}</div>
      <NewDrawdownDialog
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={(row) => {
          queryClient.invalidateQueries({ queryKey: ['resource', 'drawdowns'] });
          if (row?.id) navigate(`/clients/drawdowns/${row.id}`);
        }}
      />
    </>
  );
}

/** One drawdown: its terms, its payment requests and the receipts against them. */
export function DrawdownPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);
  const scopeLabel = useScopeLabels();
  const [receiving, setReceiving] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [generated, setGenerated] = useState(null);

  const drawdown = useQuery({ queryKey: ['resource', 'drawdowns', 'row', String(id)], queryFn: () => api.get(`/drawdowns/${id}`) });
  const paymentsKey = ['resource', 'drawdown-payments', 'drawdown', String(id)];
  const payments = useQuery({ queryKey: paymentsKey, queryFn: () => api.get('/drawdown-payments', { drawdown_id: id, pageSize: 500 }) });
  const reload = () => {
    queryClient.invalidateQueries({ queryKey: ['resource', 'drawdown-payments'] });
    queryClient.invalidateQueries({ queryKey: ['drawdowns', 'ageing'] });
  };

  const generate = useMutation({
    mutationFn: () => api.post(`/drawdowns/${id}/generate`),
    onSuccess: (result) => {
      setGenerated(result);
      toast.success(result.created === 1 ? '1 payment request generated' : `${result.created} payment requests generated`);
      reload();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/drawdowns/${id}`),
    onSuccess: () => {
      toast.success('Drawdown deleted');
      queryClient.invalidateQueries({ queryKey: ['resource', 'drawdowns'] });
      navigate('/clients/drawdowns');
    },
    onError: (error) => {
      setDeleting(false);
      toast.error(errorMessage(error));
    },
  });

  const back = { to: '/clients/drawdowns', label: 'drawdowns' };
  if (drawdown.isPending) {
    return (
      <>
        <PageHeader title="Drawdown" back={back} />
        <Spinner label="Loading drawdown" />
      </>
    );
  }
  if (drawdown.error) {
    const missing = drawdown.error.status === 404;
    return (
      <>
        <PageHeader title="Drawdown" back={back} />
        <ErrorState error={drawdown.error} title={missing ? 'This drawdown no longer exists' : 'The drawdown could not be loaded'} onRetry={missing ? undefined : drawdown.refetch} />
      </>
    );
  }

  const row = drawdown.data;
  const rows = payments.data?.rows || [];
  return (
    <>
      <PageHeader
        title={`Drawdown of ${formatDate(row.date)}`}
        back={back}
        actions={
          canWrite ? (
            <>
              <Button variant="danger" onClick={() => setDeleting(true)}>
                Delete drawdown
              </Button>
              <Button variant="primary" onClick={() => generate.mutate()} busy={generate.isPending}>
                Generate payment requests
              </Button>
            </>
          ) : null
        }
      />
      <div className="stack-lg">
        <KeyValue
          columns={3}
          items={[
            { label: 'Applies to', value: scopeLabel(row) },
            { label: 'Percentage of commitment', value: formatPct(row.pct) },
            { label: 'Purpose', value: humanize(row.purpose) },
            { label: 'Drawdown date', value: formatDate(row.date) },
            { label: 'Notice date', value: formatDate(row.notice_date) },
          ]}
        />
        {generated ? (
          <p className="clients-note" role="status">
            {generated.created} created. {generated.skipped_existing} already had a request. {generated.skipped_no_commitment} had no capital committed by the drawdown date.
          </p>
        ) : null}
        <section aria-label="Payment requests">
          <h2 className="clients-sectionhead">Payment requests</h2>
          <DataTable
            columns={[
              { key: 'account_id_label', label: 'Account', render: (p) => <Link to={`/clients/accounts/${p.account_id}?tab=commitments`}>{p.account_id_label || `#${p.account_id}`}</Link> },
              { key: 'amount_due', label: 'Amount due', format: 'money' },
              { key: 'amount_paid', label: 'Received', format: 'money' },
              { key: 'paid_date', label: 'Last received on', format: 'date' },
              { key: 'state', label: 'Status', render: (p) => <StatusBadge status="state" {...paymentState(p)} /> },
              {
                key: 'actions',
                label: '',
                align: 'right',
                render: (p) =>
                  canWrite && paymentState(p).label !== 'Paid' ? (
                    <Button size="sm" variant="quiet" onClick={() => setReceiving(p)} aria-label={`Record receipt for ${p.account_id_label || p.account_id}`}>
                      Record receipt
                    </Button>
                  ) : null,
              },
            ]}
            rows={rows}
            loading={payments.isPending}
            error={payments.error}
            onRetry={payments.refetch}
            maxHeight="none"
            totals={rows.length ? { account_id_label: 'Total', amount_due: sumDecimals(rows.map((r) => r.amount_due)), amount_paid: sumDecimals(rows.map((r) => r.amount_paid)) } : undefined}
            empty={{ title: 'No payment requests yet', description: canWrite ? 'Use "Generate payment requests" to work out what each covered account owes.' : undefined }}
          />
        </section>
      </div>
      <ReceiptDialog payment={receiving} onClose={() => setReceiving(null)} onSaved={reload} />
      <ConfirmDialog
        open={deleting}
        title="Delete this drawdown?"
        message="Its payment requests go with it. A drawdown with money received against it cannot be deleted."
        confirmLabel="Delete drawdown"
        cancelLabel="Keep drawdown"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setDeleting(false)}
      />
    </>
  );
}
