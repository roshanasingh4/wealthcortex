import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatPct, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, ErrorState, Field, PageHeader, Spinner, StatusBadge, Tabs, Textarea, useToast } from '../../ui';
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
  activate: { button: 'Activate', title: 'Activate account', confirm: 'Activate account', done: 'Account activated', help: 'The account becomes active from this date.' },
  suspend: { button: 'Suspend', title: 'Suspend account', confirm: 'Suspend account', done: 'Account suspended', help: 'No new transactions are accepted while the account is suspended.' },
  close: { button: 'Close', title: 'Close account', confirm: 'Close account', done: 'Account closed', help: 'The account must have nothing left in it. It can be reopened later.', destructive: true },
  reopen: { button: 'Reopen', title: 'Reopen account', confirm: 'Reopen account', done: 'Account reopened', help: 'The account becomes active again and its closing date is cleared.' },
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
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-lifecycle" variant={text.destructive ? 'danger' : 'primary'} busy={change.isPending}>
            {text.confirm}
          </Button>
        </>
      }
    >
      <form id="clients-lifecycle" onSubmit={submit} noValidate className="stack">
        {failure ? (
          <p className="clients-alert" role="alert">
            {failure}
          </p>
        ) : null}
        <p className="muted">{text.help}</p>
        <Field label="Effective date" required error={errors.effective_date}>
          <DateInput value={effectiveDate} onChange={setEffectiveDate} />
        </Field>
        <Field label="Reason" help="Kept in the account's status history." error={errors.reason}>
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
    <Button size="sm" variant="quiet" busy={set.isPending} onClick={() => set.mutate()}>
      Make default
    </Button>
  );
}

function builtInTabs(canWrite) {
  return [
    { key: 'overview', label: 'Overview', order: 10, render: ({ account }) => <AccountOverview account={account} canWrite={canWrite} /> },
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
      render: ({ account }) => (
        <DataTable
          columns={[
            { key: 'effective_date', label: 'Effective date', format: 'date', width: 140 },
            { key: 'status', label: 'Status', format: 'status', width: 140 },
            { key: 'reason', label: 'Reason' },
            { key: 'created_at', label: 'Recorded', format: 'datetime', width: 180 },
          ]}
          rows={[...account.status_history].reverse()}
          maxHeight="none"
          empty={{ title: 'No status changes yet', description: 'Each activation, suspension, closure and reopening is listed here.' }}
        />
      ),
    },
  ];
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

  const back = { to: '/clients', label: 'client directory' };
  if (query.isPending) {
    return (
      <>
        <PageHeader title="Account" back={back} />
        <Spinner label="Loading account" />
      </>
    );
  }
  if (query.error) {
    const missing = query.error.status === 404;
    return (
      <>
        <PageHeader title="Account" back={back} />
        <ErrorState error={query.error} title={missing ? 'This account no longer exists' : 'The account could not be loaded'} onRetry={missing ? undefined : query.refetch} />
      </>
    );
  }

  const tabs = [...builtInTabs(canWrite), ...getAccountTabs()].sort((a, b) => a.order - b.order);
  const wanted = searchParams.get('tab');
  const current = tabs.find((tab) => tab.key === wanted) || tabs[0];
  const allowed = canWrite ? LIFECYCLE[account.status] || [] : [];
  const label = `${account.code} - ${account.name}`;

  return (
    <>
      <PageHeader
        title={account.name}
        back={back}
        description={
          <>
            Account {account.code} of <Link to={`/r/owners/${account.owner_id}?return_to=/clients/accounts/${account.id}`}>{account.owner_name}</Link>, {account.family_group_name}
          </>
        }
        status={
          <>
            <StatusBadge status={account.status} />
            {approval.badge}
          </>
        }
        actions={
          <>
            <Button
              variant="quiet"
              onClick={() => {
                coverage.setScope('account', account.id, label);
                toast.success(`Coverage set to ${label}`);
              }}
            >
              Use as coverage
            </Button>
            {allowed.map((name) => (
              <Button key={name} onClick={() => setAction(name)}>
                {ACTIONS[name].button}
              </Button>
            ))}
            {approval.actions}
          </>
        }
      />
      {approval.notices}
      <Tabs
        label="Account sections"
        value={current.key}
        onChange={(key) => setSearchParams(key === tabs[0].key ? {} : { tab: key }, { replace: true })}
        tabs={tabs.map((tab) => ({ id: tab.key, label: tab.label, count: tab.count ? tab.count(account) : undefined }))}
      />
      <div className="clients-tabpanel" role="tabpanel" aria-label={current.label}>
        {current.render({ account, refetch })}
      </div>
      {action ? <LifecycleDialog account={account} action={action} onClose={() => setAction(null)} onDone={refetch} /> : null}
      {approval.dialog}
    </>
  );
}
