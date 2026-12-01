import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, formatMoney, formatPct, today } from '../../lib/format.js';
import { Banknote, CirclePause, CirclePlay, Crosshair, History, Lock, MoreHorizontal, Pencil, RotateCcw, Star, TrendingUp, Wallet } from 'lucide-react';
import {
  Avatar,
  Banner,
  Button,
  DataTable,
  DateInput,
  Dialog,
  DropdownMenu,
  ErrorState,
  Field,
  IconButton,
  LinkButton,
  MenuItem,
  MenuSeparator,
  MetricCard,
  MetricRow,
  PageHeader,
  Skeleton,
  SkeletonText,
  StatusBadge,
  Tabs,
  Textarea,
  useToast,
} from '../../ui';
import { AccountCommitments } from './AccountCommitments.jsx';
import { AccountDocuments } from './AccountDocuments.jsx';
import { AccountOverview } from './AccountOverview.jsx';
import { getAccountTabs } from './accountTabs.js';
import { compareDecimals, subtractDecimals, sumDecimals, WRITE_ROLES } from './util.js';
import './clients.css';

// Which lifecycle actions the server allows from each status.
const LIFECYCLE = {
  pending: ['activate'],
  active: ['suspend', 'close'],
  suspended: ['activate', 'close'],
  closed: ['reopen'],
};
const ACTIONS = {
  activate: { icon: CirclePlay, button: 'Activate', title: 'Activate account', confirm: 'Activate account', done: 'Account activated', help: 'The account becomes active from this date.' },
  suspend: { icon: CirclePause, button: 'Suspend', title: 'Suspend account', confirm: 'Suspend account', done: 'Account suspended', help: 'No new transactions are accepted while the account is suspended.' },
  close: { icon: Lock, button: 'Close', title: 'Close account', confirm: 'Close account', done: 'Account closed', help: 'The account must have nothing left in it. It can be reopened later.', destructive: true },
  reopen: { icon: RotateCcw, button: 'Reopen', title: 'Reopen account', confirm: 'Reopen account', done: 'Account reopened', help: 'The account becomes active again and its closing date is cleared.' },
};

function LifecycleDialog({ account, action, onClose, onDone }) {
  const toast = useToast();
  const [effectiveDate, setEffectiveDate] = useState(today());
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const text = ACTIONS[action];

  const change = useMutation({
    mutationFn: () => api.post(`/accounts/${account.id}/${action}`, { effective_date: effectiveDate, reason: reason.trim() || null }),
    onSuccess: () => {
      toast.success(text.done);
      onDone();
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFailure(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    setFailure('');
    if (!effectiveDate) {
      setErrors({ effective_date: 'Enter the effective date.' });
      return;
    }
    setErrors({});
    change.mutate();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={text.title}
      description={text.help}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-lifecycle" variant={text.destructive ? 'danger-solid' : 'primary'} busy={change.isPending}>
            {text.confirm}
          </Button>
        </>
      }
    >
      <form id="clients-lifecycle" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        <Field label="Effective date" required error={errors.effective_date}>
          <DateInput value={effectiveDate} onChange={setEffectiveDate} />
        </Field>
        <Field label="Reason" optional help="Kept in the account's status history." error={errors.reason}>
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </form>
    </Dialog>
  );
}

/** "Nominee shares total 80% of 100%", exact on the decimal strings. */
export function NomineeTotal({ nominees }) {
  if (!nominees || !nominees.length) return null;
  const total = sumDecimals(nominees.map((n) => n.share_pct));
  const complete = compareDecimals(total, '100') === 0;
  return (
    <p className="clients-tablefoot">
      Nominee shares total <strong className="num">{formatPct(total)}</strong> of 100.00%.
      {complete ? '' : ` ${formatPct(subtractDecimals('100', total))} is not assigned to anyone.`}
    </p>
  );
}

function MakeDefault({ resource, row, label, onDone }) {
  const toast = useToast();
  const set = useMutation({
    mutationFn: () => api.put(`/${resource}/${row.id}`, { is_default: true }),
    onSuccess: () => {
      toast.success(`Default ${label} changed`);
      onDone();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  if (row.is_default) return null;
  return (
    <Button size="sm" variant="ghost" icon={Star} busy={set.isPending} onClick={() => set.mutate()}>
      Make default
    </Button>
  );
}

function builtInTabs(canWrite) {
  return [
    { key: 'overview', label: 'Overview', order: 10, render: ({ account }) => <AccountOverview account={account} /> },
    {
      key: 'holders',
      label: 'Holders and nominees',
      order: 20,
      count: (a) => a.holders.length + a.nominees.length || undefined,
      render: ({ account, refetch }) => (
        <div className="stack-lg">
          <ChildTable
            resource="account-holders"
            parent={{ account_id: account.id }}
            rows={account.holders}
            onChanged={refetch}
            title="Joint holders"
            itemLabel="joint holder"
            empty={{ title: 'No joint holders', description: account.holding_mode === 'joint' ? 'A joint account needs at least one joint holder before it can be activated.' : 'The owner is the only holder of this account.' }}
          />
          <ChildTable
            resource="account-nominees"
            parent={{ account_id: account.id }}
            rows={account.nominees}
            onChanged={refetch}
            title="Nominees"
            itemLabel="nominee"
            footer={<NomineeTotal nominees={account.nominees} />}
            empty={{ title: 'No nominees', description: 'Nominee shares can add up to at most 100%.' }}
          />
        </div>
      ),
    },
    {
      key: 'bank',
      label: 'Bank and custody',
      order: 30,
      count: (a) => (a.banks?.length || 0) + (a.custody?.length || 0) + (a.brokers?.length || 0) || undefined,
      render: ({ account, refetch }) => (
        <div className="stack-lg">
          <ChildTable
            resource="account-banks"
            parent={{ account_id: account.id }}
            rows={account.banks}
            onChanged={refetch}
            title="Bank accounts"
            itemLabel="bank account"
            rowActions={canWrite ? (row) => <MakeDefault resource="account-banks" row={row} label="bank account" onDone={refetch} /> : undefined}
          />
          <ChildTable
            resource="account-custody"
            parent={{ account_id: account.id }}
            rows={account.custody}
            onChanged={refetch}
            title="Custody and demat accounts"
            itemLabel="custody account"
            rowActions={canWrite ? (row) => <MakeDefault resource="account-custody" row={row} label="custody account" onDone={refetch} /> : undefined}
          />
          <ChildTable resource="account-brokers" parent={{ account_id: account.id }} rows={account.brokers} onChanged={refetch} title="Broker accounts" itemLabel="broker account" />
        </div>
      ),
    },
    {
      key: 'benchmarks',
      label: 'Benchmarks',
      order: 40,
      count: (a) => a.benchmarks?.length || undefined,
      render: ({ account, refetch }) => (
        <ChildTable
          resource="account-benchmarks"
          parent={{ account_id: account.id }}
          rows={account.benchmarks}
          onChanged={refetch}
          title="Benchmarks"
          itemLabel="benchmark"
          empty={{ title: 'No benchmark set', description: 'Add one for the whole account, or one per asset class.' }}
        />
      ),
    },
    { key: 'commitments', label: 'Commitments and drawdowns', order: 50, render: ({ account }) => <AccountCommitments account={account} canWrite={canWrite} /> },
    { key: 'documents', label: 'Documents', order: 60, render: ({ account }) => <AccountDocuments account={account} canWrite={canWrite} /> },
    {
      key: 'history',
      label: 'History',
      order: 70,
      count: (a) => a.status_history?.length || undefined,
      render: ({ account }) => (
        <DataTable
          caption="Status history"
          columns={[
            { key: 'effective_date', label: 'Effective date', format: 'date', width: 140 },
            { key: 'status', label: 'Status', format: 'status', width: 140 },
            { key: 'reason', label: 'Reason' },
            { key: 'created_at', label: 'Recorded', format: 'datetime', width: 180 },
          ]}
          rows={[...account.status_history].reverse()}
          maxHeight="none"
          empty={{ icon: History, title: 'No status changes yet', description: 'Each activation, suspension, closure and reopening is listed here.' }}
        />
      ),
    },
  ];
}

/** Headline figures from the valuation, as of the latest processed date. Absent when the account has no valuation. */
function AccountMetrics({ accountId }) {
  const firm = useFirmContext();
  const valuation = useQuery({
    queryKey: ['account', String(accountId), 'valuation'],
    queryFn: () => api.get('/valuation/accounts', { scope_kind: 'account', scope_id: accountId }),
    retry: false,
  });
  const row = valuation.data?.rows?.[0];
  if (valuation.error || (!valuation.isPending && !row)) return null;
  const loading = valuation.isPending;
  const currency = firm.base_currency || undefined;
  const whole = (v) => formatMoney(v, { currency, decimals: 0 });
  const figure = (v) => <span title={formatMoney(v)}>{whole(v)}</span>;
  const gain = row ? subtractDecimals(row.market_value, row.cost) : null;
  return (
    <MetricRow className="clients-metrics">
      <MetricCard label="Net value" icon={Wallet} loading={loading} value={row ? figure(row.net_value) : null} hint={valuation.data?.as_of ? `as of ${formatDate(valuation.data.as_of)}` : undefined} />
      <MetricCard label="Market value" loading={loading} value={row ? figure(row.market_value) : null} hint={row ? `cost ${whole(row.cost)}` : undefined} />
      <MetricCard
        label="Unrealized gain"
        icon={TrendingUp}
        loading={loading}
        signValue={gain ?? undefined}
        value={row ? <span title={formatMoney(gain, { sign: true })}>{formatMoney(gain, { currency, decimals: 0, sign: true })}</span> : null}
        hint="market value less cost"
      />
      <MetricCard label="Cash" icon={Banknote} loading={loading} value={row ? figure(row.cash) : null} hint={row ? `accrued ${whole(row.accrued)}` : undefined} />
    </MetricRow>
  );
}

function LoadingAccount() {
  return (
    <>
      <span className="visually-hidden" role="status">
        Loading account
      </span>
      <MetricRow className="clients-metrics">
        {['Net value', 'Market value', 'Unrealized gain', 'Cash'].map((label) => (
          <MetricCard key={label} label={label} loading />
        ))}
      </MetricRow>
      <div className="clients-detailgrid" aria-hidden="true">
        {[0, 1].map((n) => (
          <div key={n} className="clients-skeletoncard">
            <Skeleton width={120} height={16} />
            <SkeletonText lines={5} />
          </div>
        ))}
      </div>
    </>
  );
}

/** One account: its status, lifecycle and everything attached to it. */
export function AccountPage() {
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const canWrite = hasRole(user, WRITE_ROLES);
  const [action, setAction] = useState(null);

  const query = useQuery({ queryKey: ['account', String(id), 'full'], queryFn: () => api.get(`/accounts/${id}/full`) });
  const account = query.data;
  const refetch = () => {
    queryClient.invalidateQueries({ queryKey: ['account', String(id)] });
    queryClient.invalidateQueries({ queryKey: ['clients', 'tree'] });
  };
  const approval = useApproval({ resource: 'accounts', row: account, label: 'Account', onDone: refetch });

  if (query.isPending) {
    return (
      <>
        <PageHeader title="Account" />
        <LoadingAccount />
      </>
    );
  }
  if (query.error) {
    const missing = query.error.status === 404;
    return (
      <>
        <PageHeader title="Account" />
        <ErrorState error={query.error} title={missing ? 'This account no longer exists' : 'The account could not be loaded'} onRetry={missing ? undefined : query.refetch} />
      </>
    );
  }

  const tabs = [...builtInTabs(canWrite), ...getAccountTabs()].sort((a, b) => a.order - b.order);
  const wanted = searchParams.get('tab');
  const current = tabs.find((tab) => tab.key === wanted) || tabs[0];
  const allowed = canWrite ? LIFECYCLE[account.status] || [] : [];
  // Closing is rare and final, so it lives in the menu; the other lifecycle steps are buttons.
  const shown = allowed.filter((name) => !ACTIONS[name].destructive);
  const tucked = allowed.filter((name) => ACTIONS[name].destructive);
  const label = `${account.code} - ${account.name}`;
  const here = `/clients/accounts/${account.id}`;

  return (
    <>
      <PageHeader
        title={account.name}
        description={
          <span className="clients-headline">
            <span className="mono">{account.code}</span>
            <span aria-hidden="true">·</span>
            <Link to={`/r/owners/${account.owner_id}?return_to=${here}`}>{account.owner_name}</Link>
            <span aria-hidden="true">·</span>
            <Link to={`/r/family-groups/${account.family_group_id}?return_to=${here}`}>{account.family_group_name}</Link>
          </span>
        }
        status={
          <>
            <span className="clients-headavatar">
              <Avatar name={account.name} size={32} square />
            </span>
            <StatusBadge status={account.status} />
            {approval.badge}
          </>
        }
        actions={
          <>
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
              <MenuItem
                icon={Crosshair}
                onSelect={() => {
                  coverage.setScope('account', account.id, label);
                  toast.success(`Coverage set to ${label}`);
                }}
              >
                Use as coverage
              </MenuItem>
              {tucked.length ? <MenuSeparator /> : null}
              {tucked.map((name) => (
                <MenuItem key={name} icon={ACTIONS[name].icon} danger onSelect={() => setAction(name)}>
                  {ACTIONS[name].title}
                </MenuItem>
              ))}
            </DropdownMenu>
            {canWrite ? (
              <LinkButton to={`/r/accounts/${account.id}?return_to=${here}`} icon={Pencil}>
                Edit details
              </LinkButton>
            ) : null}
            {shown.map((name) => (
              <Button key={name} icon={ACTIONS[name].icon} variant={name !== 'suspend' && !approval.canDecide ? 'primary' : 'secondary'} onClick={() => setAction(name)}>
                {ACTIONS[name].button}
              </Button>
            ))}
            {approval.actions}
          </>
        }
      >
        <Tabs
          label="Account sections"
          value={current.key}
          onChange={(key) => setSearchParams(key === tabs[0].key ? {} : { tab: key }, { replace: true })}
          tabs={tabs.map((tab) => ({ id: tab.key, label: tab.label, count: tab.count ? tab.count(account) : undefined }))}
        />
      </PageHeader>
      {approval.notices}
      {current.key === tabs[0].key ? <AccountMetrics accountId={account.id} /> : null}
      <div className="clients-tabpanel" role="tabpanel" aria-label={current.label}>
        {current.render({ account, refetch })}
      </div>
      {action ? <LifecycleDialog account={account} action={action} onClose={() => setAction(null)} onDone={refetch} /> : null}
      {approval.dialog}
    </>
  );
}
