import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { Button, DataTable, Dialog, EmptyState, ErrorState, Field, PageHeader, RefPicker, Select, Spinner, StatusBadge, Tabs, Textarea, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { RuleEditor } from './RuleEditor.jsx';
import { RULE_KINDS } from './sentence.js';
import './constraints.css';

const TABS = [
  { id: 'rules', label: 'Rules', path: '/constraints' },
  { id: 'breaches', label: 'Breaches', path: '/constraints/breaches' },
  { id: 'check', label: 'Check an account', path: '/constraints/check' },
];

/** A measured figure in the unit of its rule. */
export function inUnit(value, unit) {
  if (value === null || value === undefined) return '–';
  if (unit === 'pct') return formatPct(value);
  if (unit === 'amount') return formatMoney(value);
  return formatQty(value);
}

function Rules() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, 'admin', 'compliance');
  const [kind, setKind] = useState('');
  const [editing, setEditing] = useState(undefined); // undefined = closed, null = new, row = edit
  const rules = useQuery({ queryKey: ['constraints', 'rules', kind], queryFn: () => api.get('/constraints/rules', { kind }) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['constraints'] });

  return (
    <>
      <Toolbar>
        <Select aria-label="Filter by rule" placeholder="Rule: any" value={kind} onChange={setKind} options={Object.entries(RULE_KINDS).map(([value, k]) => ({ value, label: k.label }))} />
        <ToolbarSpacer />
        {canWrite ? (
          <Button variant="primary" onClick={() => setEditing(null)}>
            New rule
          </Button>
        ) : null}
      </Toolbar>
      <DataTable
        columns={[
          { key: 'sentence', label: 'Rule', render: (row) => <span className="constraints-wrap">{row.sentence}</span> },
          { key: 'scope_label', label: 'Applies to', width: 200 },
          { key: 'severity', label: 'When broken', width: 130, format: (v) => (v === 'warning' ? 'Warning only' : 'Stops the order') },
          { key: 'valid_from', label: 'From', width: 110, format: 'date' },
          { key: 'valid_to', label: 'To', width: 110, format: 'date' },
          { key: 'approval_status', label: 'Approval', width: 150, render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'active', label: 'In use', width: 80, format: 'boolean' },
        ]}
        rows={rules.data?.rows}
        loading={rules.isPending}
        error={rules.error}
        onRetry={rules.refetch}
        onRowClick={(row) => setEditing(row)}
        maxHeight="none"
        empty={{ title: 'No constraint rules yet', description: 'Add a rule, for example a maximum holding per security for a strategy. A checker approves it before it applies.' }}
      />
      {editing !== undefined ? <RuleEditor rule={editing} canWrite={canWrite} onClose={() => setEditing(undefined)} onSaved={refresh} /> : null}
    </>
  );
}

const BREACH_TONE = { open: 'bad', approved: 'neutral', resolved: 'good' };
const BREACH_LABEL = { open: 'Open', approved: 'Approved exception', resolved: 'Resolved' };

function DecideDialog({ breach, action, onClose, onDone }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const approve = action === 'approve';
  const decide = useMutation({
    mutationFn: () => api.post(`/constraints/breaches/${breach.id}/${action}`, { note: note.trim() }),
    onSuccess: () => {
      toast.success(approve ? 'Breach approved as an exception' : 'Breach resolved');
      onDone();
      onClose();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={approve ? 'Approve as an exception' : 'Resolve breach'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => decide.mutate()} disabled={!note.trim()} busy={decide.isPending}>
            {approve ? 'Approve exception' : 'Resolve breach'}
          </Button>
        </>
      }
    >
      <p className="constraints-note">
        {breach.account_code}: {breach.message || breach.sentence}
      </p>
      <Field label="Note" required help={approve ? 'Why the account may stay outside the rule. The breach stays on record as an approved exception.' : 'What was done to bring the account back inside the rule.'}>
        <Textarea value={note} onChange={setNote} rows={3} />
      </Field>
    </Dialog>
  );
}

function Breaches() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canDecide = hasRole(user, 'admin', 'compliance');
  const canRun = hasRole(user, 'admin', 'compliance', 'operations');
  const [status, setStatus] = useState('open');
  const [deciding, setDeciding] = useState(null);
  const params = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, status };
  const breaches = useQuery({ queryKey: ['constraints', 'breaches', params], queryFn: () => api.get('/constraints/breaches', params) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['constraints', 'breaches'] });
  const review = useMutation({
    mutationFn: () => api.post('/constraints/review', { date: coverage.as_of || undefined }),
    onSuccess: (r) => {
      toast.success(`Review run for ${formatDate(r.date)}: ${r.accounts} accounts checked, ${r.opened} opened, ${r.updated} still in breach, ${r.resolved} resolved`);
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <>
      <Toolbar>
        <Select
          aria-label="Filter by status"
          placeholder="Status: any"
          value={status}
          onChange={setStatus}
          options={[{ value: 'open', label: 'Open' }, { value: 'approved', label: 'Approved exceptions' }, { value: 'resolved', label: 'Resolved' }]}
        />
        <span className="muted">{coverage.scope_label}</span>
        <ToolbarSpacer />
        {canRun ? (
          <Button variant="primary" onClick={() => review.mutate()} busy={review.isPending}>
            Run review
          </Button>
        ) : null}
      </Toolbar>
      <DataTable
        columns={[
          { key: 'date', label: 'Date', width: 110, format: 'date' },
          { key: 'account_code', label: 'Account', width: 120 },
          {
            key: 'message', label: 'What was found',
            render: (row) => (
              <span className="constraints-wrap">
                {row.message || '–'}
                <span className="constraints-finding__rule">{row.sentence}</span>
              </span>
            ),
          },
          { key: 'context', label: 'Found', width: 110, format: (v) => (v === 'pre_trade' ? 'Before a trade' : 'In review') },
          { key: 'status', label: 'Status', width: 170, render: (row) => <StatusBadge status={row.status} tone={BREACH_TONE[row.status]} label={BREACH_LABEL[row.status]} /> },
          { key: 'note', label: 'Note', render: (row) => <span className="constraints-wrap">{row.note || '–'}</span> },
          ...(canDecide
            ? [{
                key: 'actions', label: '', align: 'right', width: 190,
                render: (row) => (
                  <>
                    {row.status === 'open' ? <Button size="sm" onClick={() => setDeciding({ breach: row, action: 'approve' })}>Approve</Button> : null}{' '}
                    {row.status !== 'resolved' ? <Button size="sm" onClick={() => setDeciding({ breach: row, action: 'resolve' })}>Resolve</Button> : null}
                  </>
                ),
              }]
            : []),
        ]}
        rows={breaches.data?.rows}
        loading={breaches.isPending}
        error={breaches.error}
        onRetry={breaches.refetch}
        maxHeight="none"
        empty={{ title: status === 'open' ? 'No open breaches' : 'No breaches with this status', description: 'Run the review after the day is processed to check every active account against its rules.' }}
      />
      {deciding ? <DecideDialog {...deciding} onClose={() => setDeciding(null)} onDone={refresh} /> : null}
    </>
  );
}

function CheckAccount() {
  const coverage = useCoverage();
  const [accountId, setAccountId] = useState(coverage.scope_kind === 'account' ? coverage.scope_id : null);
  const check = useQuery({
    queryKey: ['constraints', 'check', accountId, coverage.as_of],
    queryFn: () => api.get('/constraints/check', { account_id: accountId, as_of: coverage.as_of || undefined }),
    enabled: Boolean(accountId),
  });
  const data = check.data;
  return (
    <>
      <div className="constraints-checkbar">
        <Field label="Account">
          <RefPicker resource="accounts" value={accountId} onChange={(id) => setAccountId(id)} labelField="code" />
        </Field>
      </div>
      {!accountId ? <EmptyState title="Choose an account" description="Its holdings are checked against every rule that applies to it, on the date in the bar at the top." /> : null}
      {accountId && check.isPending ? <Spinner label="Checking the account" /> : null}
      {check.error ? <ErrorState error={check.error} onRetry={check.refetch} /> : null}
      {data ? (
        <div className="stack">
          <p className="constraints-note">
            {data.account_code} - {data.account_name}, as of {formatDate(data.as_of)}: {data.rules} {data.rules === 1 ? 'rule applies' : 'rules apply'}; {data.violations.length === 0 ? 'the account is inside all of them.' : `${data.violations.length} ${data.violations.length === 1 ? 'is' : 'are'} broken.`}
          </p>
          {data.violations.length ? (
            <ul className="constraints-findings">
              {data.violations.map((v, i) => (
                <li key={`${v.rule_id}-${i}`} className={v.severity === 'error' ? 'constraints-finding--error' : undefined}>
                  <span className="constraints-finding__label">{v.severity === 'error' ? 'Error' : 'Warning'}:</span> {v.message}
                  <span className="constraints-finding__rule">{v.sentence}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <DataTable
            caption="Limits"
            columns={[
              { key: 'sentence', label: 'Rule' },
              { key: 'subject_name', label: 'Measured on', width: 200 },
              { key: 'actual', label: 'Actual', align: 'right', width: 120, render: (row) => <span className="num">{inUnit(row.actual, row.limit_unit)}</span> },
              { key: 'limit', label: 'Limit', align: 'right', width: 120, render: (row) => <span className="num">{inUnit(row.limit, row.limit_unit)}</span> },
              { key: 'utilisation_pct', label: 'Used', format: 'pct', width: 100 },
              { key: 'breached', label: 'State', width: 150, format: (v, row) => (v ? 'Outside the limit' : row.actual === null ? 'Checked on each trade' : 'Within the limit') },
            ]}
            rows={data.limits}
            rowKey="rule_id"
            maxHeight="none"
            empty={{ title: 'No rules apply to this account', description: 'Add rules for the firm, its strategy, its family group or the account itself.' }}
          />
        </div>
      ) : null}
    </>
  );
}

/** Constraint rules, the breaches inbox and the account check, as three tabs with their own addresses. */
export function Constraints({ tab = 'rules' }) {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Constraints" description="Investment limits and restricted lists, checked before every order and reviewed across all accounts after the day is processed." />
      <Tabs label="Constraints" value={tab} onChange={(id) => navigate(TABS.find((t) => t.id === id).path)} tabs={TABS.map(({ id, label }) => ({ id, label }))} />
      {tab === 'rules' ? <Rules /> : tab === 'breaches' ? <Breaches /> : <CheckAccount />}
    </>
  );
}
