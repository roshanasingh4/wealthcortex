import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, humanize, today } from '../../lib/format.js';
import { useFirmContext } from '../../lib/firm.jsx';
import { CalendarClock, CircleCheck, HandCoins, MoreHorizontal, Plus, Receipt, Send, Trash2 } from 'lucide-react';
import {
  Badge,
  Banner,
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  DateInput,
  Dialog,
  DropdownMenu,
  ErrorState,
  Field,
  FormGrid,
  IconButton,
  KeyValue,
  MenuItem,
  MetricCard,
  MetricRow,
  NumberInput,
  PageHeader,
  ProgressBar,
  RefPicker,
  SegmentedControl,
  Select,
  SkeletonTable,
  StackedBar,
  StatusBadge,
  Tabs,
  useToast,
} from '../../ui';
import { paymentState, ReceiptDialog } from './ReceiptDialog.jsx';
import { subtractDecimals, sumDecimals, WRITE_ROLES } from './util.js';
import './clients.css';

const SCOPES = [
  { value: 'account', label: 'One account', resource: 'accounts' },
  { value: 'strategy', label: 'A whole strategy', resource: 'strategies' },
];
const PURPOSES = [
  { value: 'investment', label: 'Investment' },
  { value: 'fees', label: 'Fees' },
  { value: 'penalty', label: 'Penalty' },
];
const BUCKETS = ['0-30', '31-60', '61-90', '90+'];

/** What a drawdown covers, in words. The server sends `scope_label` (the strategy's name, or the account's code and name). */
function scopeLabel(row) {
  if (!row) return '';
  if (row.scope_kind === 'strategy') return `Strategy: ${row.scope_label || `#${row.scope_id}`}`;
  return row.scope_label || `Account #${row.scope_id}`;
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
      description="Calls a percentage of the capital committed by one account, or by every account of a strategy."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-drawdown-form" variant="primary" busy={save.isPending}>
            Create drawdown
          </Button>
        </>
      }
    >
      <form id="clients-drawdown-form" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Applies to" required error={errors.scope_kind}>
            <SegmentedControl value={v.scope_kind} onChange={(kind) => setV((current) => ({ ...current, scope_kind: kind, scope_id: null }))} options={SCOPES} />
          </Field>
          <Field label={scope.value === 'strategy' ? 'Strategy' : 'Account'} required error={errors.scope_id}>
            <RefPicker key={scope.resource} resource={scope.resource} value={v.scope_id} onChange={set('scope_id')} clearable={false} />
          </Field>
          <Field label="Drawdown date" required error={errors.date}>
            <DateInput value={v.date} onChange={set('date')} />
          </Field>
          <Field label="Notice date" optional help="When the notice goes to the client. Not after the drawdown date." error={errors.notice_date}>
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

const purposeBadge = (v) => (v ? <Badge>{humanize(v)}</Badge> : '—');

function DrawdownList({ canWrite, onCreate }) {
  const navigate = useNavigate();
  const drawdowns = useQuery({ queryKey: ['resource', 'drawdowns', 'all'], queryFn: () => api.get('/drawdowns', { pageSize: 500, sort: 'date', dir: 'desc' }) });
  return (
    <DataTable
      caption="Drawdowns"
      columns={[
        { key: 'date', label: 'Drawdown date', format: 'date', width: 150 },
        { key: 'scope', label: 'Applies to', render: (row) => scopeLabel(row) },
        { key: 'pct', label: 'Of commitment', format: 'pct', width: 140 },
        { key: 'purpose', label: 'Purpose', format: purposeBadge, width: 140 },
        { key: 'notice_date', label: 'Notice date', format: 'date', width: 150 },
      ]}
      rows={drawdowns.data?.rows}
      loading={drawdowns.isPending}
      error={drawdowns.error}
      onRetry={drawdowns.refetch}
      onRowClick={(row) => navigate(`/clients/drawdowns/${row.id}`)}
      empty={{
        icon: HandCoins,
        title: 'No drawdowns yet',
        description: canWrite ? 'Create a drawdown to call a percentage of committed capital.' : 'Drawdowns appear here once they are created.',
        action: canWrite ? (
          <Button variant="primary" icon={Plus} onClick={onCreate}>
            New drawdown
          </Button>
        ) : undefined,
      }}
    />
  );
}

// Older debt reads hotter: the buckets run from the grey series colour to the loss colour.
const BUCKET_COLORS = ['var(--chart-7)', 'var(--chart-6)', 'var(--warning)', 'var(--negative)'];

function Ageing() {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const ageing = useQuery({ queryKey: ['drawdowns', 'ageing', coverage.params], queryFn: () => api.get('/drawdowns/ageing', coverage.params) });
  const data = ageing.data;
  if (ageing.error) return <ErrorState error={ageing.error} title="The ageing could not be loaded" onRetry={ageing.refetch} />;
  const loading = ageing.isPending;
  const currency = firm.base_currency || undefined;
  const whole = (v) => <span title={formatMoney(v)}>{formatMoney(v, { currency, decimals: 0 })}</span>;
  const totals = data?.totals || {};
  const hasUnpaid = /[1-9]/.test(String(totals.total ?? ''));
  return (
    <div className="stack">
      <MetricRow>
        <MetricCard label="Total unpaid" icon={HandCoins} loading={loading} value={whole(totals.total)} hint={data ? `as of ${formatDate(data.as_of)}` : undefined} />
        {BUCKETS.map((bucket) => (
          <MetricCard key={bucket} label={`${bucket} days`} loading={loading} value={whole(totals[bucket])} />
        ))}
      </MetricRow>
      <Card
        title="Unpaid by age"
        description={data ? `${coverage.scope_label}, by days since the drawdown date. Balances are current.` : undefined}
        flush
        className="clients-ageing"
      >
        {hasUnpaid ? (
          <div className="clients-ageing__bar">
            <StackedBar
              label="Unpaid by age"
              legend
              segments={BUCKETS.map((bucket, index) => ({ key: bucket, label: `${bucket} days`, value: totals[bucket] || 0, display: formatMoney(totals[bucket], { decimals: 0 }), color: BUCKET_COLORS[index] }))}
            />
          </div>
        ) : null}
        <DataTable
          caption="Unpaid drawdown amounts"
          frame={false}
          columns={[
            {
              key: 'account_code',
              label: 'Account',
              render: (row) =>
                row.account_id ? (
                  <Link to={`/clients/accounts/${row.account_id}?tab=commitments`}>
                    {row.account_code} - {row.account_name}
                  </Link>
                ) : (
                  row.account_code
                ),
            },
            { key: 'drawdown_date', label: 'Drawdown date', width: 140, render: (row) => (row.drawdown_id ? <Link to={`/clients/drawdowns/${row.drawdown_id}`}>{formatDate(row.drawdown_date)}</Link> : null) },
            { key: 'purpose', label: 'Purpose', format: (v) => (v ? purposeBadge(v) : null), width: 120 },
            { key: 'amount_due', label: 'Amount due', format: 'money' },
            { key: 'amount_paid', label: 'Received', format: 'money' },
            { key: 'balance', label: 'Unpaid', format: 'money' },
            { key: 'days_past', label: 'Days', align: 'right', width: 70 },
            { key: 'bucket', label: 'Bucket', width: 100, format: (v) => (v ? <Badge tone={v === '90+' ? 'negative' : v === '61-90' ? 'warning' : 'neutral'}>{v}</Badge> : null) },
          ]}
          rows={data?.rows}
          rowKey="drawdown_payment_id"
          loading={loading}
          totals={data?.rows?.length ? { account_code: 'Total', balance: totals.total } : undefined}
          empty={{ icon: CircleCheck, title: 'Nothing is unpaid', description: 'Every drawdown amount in this coverage has been received, or none was due by this date.' }}
        />
      </Card>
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
            <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
              New drawdown
            </Button>
          ) : null
        }
      >
        <Tabs
          label="Drawdown views"
          value={tab}
          onChange={(next) => setSearchParams(next === 'ageing' ? { tab: 'ageing' } : {}, { replace: true })}
          tabs={[
            { id: 'drawdowns', label: 'Drawdowns', icon: HandCoins },
            { id: 'ageing', label: 'Ageing', icon: CalendarClock },
          ]}
        />
      </PageHeader>
      <div role="tabpanel">{tab === 'ageing' ? <Ageing /> : <DrawdownList canWrite={canWrite} onCreate={() => setCreating(true)} />}</div>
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
  const firm = useFirmContext();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);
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

  if (drawdown.isPending) {
    return (
      <>
        <PageHeader title="Drawdown" />
        <SkeletonTable rows={5} columns={4} label="Loading drawdown" />
      </>
    );
  }
  if (drawdown.error) {
    const missing = drawdown.error.status === 404;
    return (
      <>
        <PageHeader title="Drawdown" />
        <ErrorState error={drawdown.error} title={missing ? 'This drawdown no longer exists' : 'The drawdown could not be loaded'} onRetry={missing ? undefined : drawdown.refetch} />
      </>
    );
  }

  const row = drawdown.data;
  const rows = payments.data?.rows || [];
  const due = sumDecimals(rows.map((r) => r.amount_due));
  const paid = sumDecimals(rows.map((r) => r.amount_paid));
  const unpaid = subtractDecimals(due, paid);
  const settled = rows.filter((r) => paymentState(r).label === 'Paid').length;
  const currency = firm.base_currency || undefined;
  const whole = (v) => <span title={formatMoney(v)}>{formatMoney(v, { currency, decimals: 0 })}</span>;
  const loading = payments.isPending;
  const generateButton = (
    <Button variant="primary" icon={Send} onClick={() => generate.mutate()} busy={generate.isPending}>
      Generate payment requests
    </Button>
  );
  return (
    <>
      <PageHeader
        title={`Drawdown of ${formatDate(row.date)}`}
        description={`${formatPct(row.pct)} of commitment · ${scopeLabel(row)}`}
        status={<Badge>{humanize(row.purpose)}</Badge>}
        actions={
          canWrite ? (
            <>
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                <MenuItem icon={Trash2} danger onSelect={() => setDeleting(true)}>
                  Delete drawdown
                </MenuItem>
              </DropdownMenu>
              {generateButton}
            </>
          ) : null
        }
      />
      {generated ? (
        <Banner tone="success" role="status" className="clients-banner" onDismiss={() => setGenerated(null)}>
          {generated.created} created. {generated.skipped_existing} already had a request. {generated.skipped_no_commitment} had no capital committed by the drawdown date.
        </Banner>
      ) : null}
      <MetricRow className="clients-metrics">
        <MetricCard label="Called" icon={HandCoins} loading={loading} value={whole(due)} hint={rows.length === 1 ? '1 payment request' : `${rows.length} payment requests`} />
        <MetricCard label="Received" icon={Receipt} loading={loading} value={whole(paid)} hint={rows.length ? `${settled} of ${rows.length} paid in full` : undefined} />
        <MetricCard label="Unpaid" loading={loading} value={whole(unpaid)} />
        <MetricCard
          label="Collected"
          loading={loading}
          value={rows.length ? <ProgressBar className="clients-collected" value={Number(paid)} max={Number(due)} label="of the call" showValue tone="positive" /> : '—'}
        />
      </MetricRow>
      <div className="clients-drawdown">
        <KeyValue
          card
          title="Terms"
          layout="rows"
          columns={1}
          items={[
            { label: row.scope_kind === 'strategy' ? 'Strategy' : 'Account', value: row.scope_label || `#${row.scope_id}` },
            { label: 'Of commitment', value: formatPct(row.pct) },
            { label: 'Purpose', value: humanize(row.purpose) },
            { label: 'Drawdown date', value: formatDate(row.date) },
            { label: 'Notice date', value: formatDate(row.notice_date) },
          ]}
        />
        <Card title="Payment requests" description="One per covered account with capital committed by the drawdown date." flush>
          <DataTable
            caption="Payment requests"
            frame={false}
            columns={[
              { key: 'account_id_label', label: 'Account', render: (p) => <Link to={`/clients/accounts/${p.account_id}?tab=commitments`}>{p.account_id_label || `#${p.account_id}`}</Link> },
              { key: 'amount_due', label: 'Amount due', format: 'money' },
              { key: 'amount_paid', label: 'Received', format: 'money' },
              { key: 'paid_date', label: 'Last received on', format: 'date' },
              { key: 'state', label: 'Status', render: (p) => <StatusBadge {...paymentState(p)} /> },
            ]}
            rows={rows}
            loading={payments.isPending}
            error={payments.error}
            onRetry={payments.refetch}
            maxHeight="none"
            skeletonRows={4}
            rowActions={
              canWrite
                ? (p) =>
                    paymentState(p).label !== 'Paid' ? <IconButton icon={Receipt} size="sm" onClick={() => setReceiving(p)} label={`Record receipt for ${p.account_id_label || p.account_id}`} /> : null
                : undefined
            }
            totals={rows.length ? { account_id_label: 'Total', amount_due: due, amount_paid: paid } : undefined}
            empty={{ icon: Send, title: 'No payment requests yet', description: canWrite ? 'Generate them to work out what each covered account owes.' : 'They appear here once the drawdown is generated.' }}
          />
        </Card>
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
