import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Building2, CalendarClock, CircleCheck, History, Layers, OctagonX, Play, Plus, ScanSearch, SearchX, ShieldCheck, TrendingDown, TriangleAlert, Users, Wallet } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import {
  Badge, Banner, Button, Card, DataTable, DateInput, Dialog, EmptyState, ErrorState, Field, FilterBar, FilterChip, MetricCard, MetricRow, PageHeader, ProgressBar,
  RefPicker, Section, Select, Skeleton, SkeletonTable, StatusBadge, Tabs, Textarea, Timeline, useToast,
} from '../../ui';
import { RuleEditor } from './RuleEditor.jsx';
import { RULE_KINDS } from './sentence.js';
import './constraints.css';
import { usePermission } from '../../lib/permissions.js';

const TABS = [
  { id: 'rules', label: 'Rules', path: '/constraints' },
  { id: 'breaches', label: 'Breaches', path: '/constraints/breaches' },
  { id: 'check', label: 'Check an account', path: '/constraints/check' },
];

const SCOPE_ICON = { firm: Building2, strategy: Layers, family_group: Users, account: Wallet };

/** A measured figure in the unit of its rule. */
export function inUnit(value, unit) {
  if (value === null || value === undefined) return '–';
  if (unit === 'pct') return formatPct(value);
  if (unit === 'amount') return formatMoney(value);
  return formatQty(value);
}

/** What happens when the rule is broken: an error stops the order, a warning only tells the user. */
function Severity({ severity, short = false }) {
  if (!severity) return null;
  return severity === 'warning' ? (
    <Badge tone="warning" icon={TriangleAlert}>{short ? 'Warning' : 'Warning only'}</Badge>
  ) : (
    <Badge tone="negative" icon={OctagonX}>{short ? 'Error' : 'Stops the order'}</Badge>
  );
}

function validity(row) {
  if (row.valid_from && row.valid_to) return `${formatDate(row.valid_from)} to ${formatDate(row.valid_to)}`;
  if (row.valid_from) return `From ${formatDate(row.valid_from)}`;
  if (row.valid_to) return `Until ${formatDate(row.valid_to)}`;
  return 'No end date';
}

function Rules() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, 'admin', 'compliance');
  const [kind, setKind] = useState('');
  const [editing, setEditing] = useState(undefined); // undefined = closed, null = new, row = edit
  const rules = useQuery({ queryKey: ['constraints', 'rules', kind], queryFn: () => api.get('/constraints/rules', { kind }) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['constraints'] });
  const newRule = canWrite ? (
    <Button variant="primary" icon={Plus} onClick={() => setEditing(null)}>
      New rule
    </Button>
  ) : null;

  return (
    <>
      <FilterBar aria-label="Filters" actions={newRule}>
        <FilterChip label="Rule" value={kind} onChange={setKind} options={Object.entries(RULE_KINDS).map(([value, k]) => ({ value, label: k.label }))} />
      </FilterBar>
      <DataTable
        className="constraints-frame"
        caption="Constraint rules"
        columns={[
          {
            key: 'sentence', label: 'Rule', wrap: true,
            render: (row) => (
              <span className="constraints-rule">
                <span className="constraints-rule__sentence">{row.sentence}</span>
                <span className="constraints-rule__meta">
                  <Badge>{RULE_KINDS[row.kind]?.label ?? row.kind}</Badge>
                  {row.note ? <span className="constraints-rule__note">{row.note}</span> : null}
                </span>
              </span>
            ),
          },
          { key: 'scope_label', label: 'Applies to', width: 200, render: (row) => <Badge variant="outline" icon={SCOPE_ICON[row.scope_kind]} className="constraints-scope">{row.scope_label || 'Every account'}</Badge> },
          { key: 'severity', label: 'When broken', width: 150, render: (row) => <Severity severity={row.severity || 'error'} /> },
          { key: 'valid_from', label: 'In force', width: 150, wrap: true, render: (row) => <span className={row.valid_from || row.valid_to ? undefined : 'muted'}>{validity(row)}</span> },
          { key: 'approval_status', label: 'Approval', width: 150, render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'active', label: 'In use', width: 70, format: 'boolean' },
        ]}
        rows={rules.data?.rows}
        loading={rules.isPending}
        error={rules.error}
        onRetry={rules.refetch}
        onRowClick={(row) => setEditing(row)}
        maxHeight="none"
        empty={kind
          ? { icon: SearchX, title: 'No rules of this kind', description: 'Clear the filter to see every rule.' }
          : { icon: ShieldCheck, title: 'No constraint rules yet', description: 'Add a rule, for example a maximum holding per security for a strategy. A checker approves it before it applies.' }}
      />
      {editing !== undefined ? <RuleEditor rule={editing} canWrite={canWrite} onClose={() => setEditing(undefined)} onSaved={refresh} /> : null}
    </>
  );
}

const BREACH_TONE = { open: 'negative', approved: 'neutral', resolved: 'positive' };
const BREACH_LABEL = { open: 'Open', approved: 'Approved exception', resolved: 'Resolved' };

/** The request body for a decision on a breach: the note, and the reason and end date only when given. Exported for tests. */
export function decisionBody(action, { note, reason_code: reasonCode, approved_until: until }) {
  const body = { note: note.trim() };
  if (reasonCode) body.reason_code = reasonCode;
  if (action === 'approve' && until) body.approved_until = until;
  return body;
}

function DecideDialog({ breach, action, onClose, onDone }) {
  const toast = useToast();
  const [form, setForm] = useState({ note: '', reason_code: '', approved_until: '' });
  const set = (patch) => setForm((current) => ({ ...current, ...patch }));
  const approve = action === 'approve';
  const reasons = useQuery({ queryKey: ['constraints', 'breach-reasons'], queryFn: () => api.get('/constraints/breaches/reasons'), staleTime: Infinity });
  const decide = useMutation({
    mutationFn: () => api.post(`/constraints/breaches/${breach.id}/${action}`, decisionBody(action, form)),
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
      size="md"
      title={approve ? 'Approve as an exception' : 'Resolve breach'}
      description={approve ? 'The account may stay outside the rule, up to the figure measured now. The breach stays on record and opens again if it gets worse or the exception runs out.' : 'The account is back inside the rule.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => decide.mutate()} disabled={!form.note.trim()} busy={decide.isPending}>
            {approve ? 'Approve exception' : 'Resolve breach'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="constraints-quote">
          <span className="constraints-quote__account">{breach.account_code}</span>
          {breach.message || breach.sentence}
        </p>
        <Field label="Reason">
          <Select value={form.reason_code} onChange={(reason_code) => set({ reason_code })} placeholder="Choose a reason" options={(reasons.data || []).map((r) => ({ value: r.code, label: r.name }))} />
        </Field>
        {approve ? (
          <Field label="Exception runs until" help="Leave empty for no end date. The first review after this date opens the breach again.">
            <DateInput value={form.approved_until} onChange={(approved_until) => set({ approved_until })} min={breach.date} />
          </Field>
        ) : null}
        <Field label="Note" required help={approve ? 'Why the account may stay outside the rule.' : 'What was done to bring the account back inside the rule.'}>
          <Textarea value={form.note} onChange={(note) => set({ note })} rows={3} />
        </Field>
      </div>
    </Dialog>
  );
}

const EVENT_LABEL = {
  opened: 'Found in review', measured: 'Measured again', worsened: 'Got worse', reopened: 'Opened again', approved: 'Approved as an exception', resolved: 'Resolved', cleared: 'Back inside the limit',
};
const EVENT_TONE = { opened: 'negative', worsened: 'negative', reopened: 'negative', approved: 'warning', resolved: 'positive', cleared: 'positive' };

/** The steps one breach went through, oldest first. */
function HistoryDialog({ breach, onClose }) {
  const history = useQuery({ queryKey: ['constraints', 'breach-history', breach.id], queryFn: () => api.get(`/constraints/breaches/${breach.id}/history`) });
  const unit = history.data?.breach?.limit_unit;
  return (
    <Dialog open onClose={onClose} size="md" title="Breach history" description={`${breach.account_code}: ${breach.message || breach.sentence}`}>
      {history.isPending ? <Skeleton height={120} /> : history.error ? <ErrorState error={history.error} onRetry={history.refetch} /> : (
        <Timeline
          label="Steps of this breach"
          items={history.data.events.map((e) => ({
            id: e.id,
            title: EVENT_LABEL[e.event] || e.event,
            tone: EVENT_TONE[e.event],
            time: formatDate(e.date),
            actor: e.by_name || undefined,
            description: [e.actual !== null && e.actual !== undefined ? `Measured ${inUnit(e.actual, unit)} against a limit of ${inUnit(e.limit_value, unit)}` : null, e.note].filter(Boolean).join('. ') || undefined,
          }))}
        />
      )}
    </Dialog>
  );
}

const CAUSE_LABEL = { trade: 'After a trade', market: 'Market movement' };

/** When a breach was first found, how long it has run and by when it must be cured. */
function BreachAge({ row }) {
  const days = Number(row.days_open);
  return (
    <span className="constraints-account">
      <span>{formatDate(row.first_date || row.date)}</span>
      <span className="constraints-rule__note">
        {row.context === 'pre_trade' ? 'Before a trade' : [CAUSE_LABEL[row.cause] || 'In review', Number.isFinite(days) && row.status !== 'resolved' ? `${days} ${days === 1 ? 'day' : 'days'} open` : null].filter(Boolean).join(' · ')}
      </span>
      {row.overdue ? <Badge tone="negative" dot>Overdue since {formatDate(row.cure_by)}</Badge> : row.cure_by && row.status === 'open' ? <span className="constraints-rule__note">Cure by {formatDate(row.cure_by)}</span> : null}
      {row.status === 'approved' && row.approved_until ? <span className="constraints-rule__note">Exception until {formatDate(row.approved_until)}</span> : null}
    </span>
  );
}

function BreachAgeing({ params }) {
  const ageing = useQuery({ queryKey: ['constraints', 'breaches', 'ageing', params], queryFn: () => api.get('/constraints/breaches/ageing', params) });
  const d = ageing.data;
  const older = d ? d.by_age['31-90'] + d.by_age['90+'] : 0;
  return (
    <MetricRow>
      <MetricCard label="Open" icon={OctagonX} loading={ageing.isPending} value={d ? String(d.open) : '–'} hint={d ? `${d.by_cause.trade} after a trade, ${d.by_cause.market} from market movement` : undefined} />
      <MetricCard label="Past their cure date" icon={CalendarClock} tone={d?.overdue ? 'negative' : undefined} loading={ageing.isPending} value={d ? String(d.overdue) : '–'} hint={d ? `${d.due_soon} due within 7 days` : undefined} />
      <MetricCard label="Open over 30 days" icon={TrendingDown} loading={ageing.isPending} value={d ? String(older) : '–'} hint={d ? `${d.by_age['90+']} over 90 days` : undefined} />
      <MetricCard label="Approved exceptions" icon={CircleCheck} loading={ageing.isPending} value={d ? String(d.approved) : '–'} />
    </MetricRow>
  );
}

function Breaches() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canDecide = hasRole(user, 'admin', 'compliance');
  const canRun = hasRole(user, 'admin', 'compliance', 'operations');
  const reviewPermission = usePermission('constraints.review');
  const [status, setStatus] = useState('open');
  const [cause, setCause] = useState('');
  const [overdue, setOverdue] = useState(false);
  const [deciding, setDeciding] = useState(null);
  const [viewing, setViewing] = useState(null);
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const params = { ...scope, status, cause: cause || undefined, overdue: overdue ? 1 : undefined };
  const breaches = useQuery({ queryKey: ['constraints', 'breaches', params], queryFn: () => api.get('/constraints/breaches', params) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['constraints', 'breaches'] });
  const review = useMutation({
    mutationFn: () => api.post('/constraints/review', { date: coverage.as_of || undefined }),
    onSuccess: (r) => {
      toast.success(`Review run for ${formatDate(r.date)}: ${r.accounts} accounts checked, ${r.opened} opened, ${r.updated} still in breach, ${r.resolved} resolved${r.reopened ? `, ${r.reopened} opened again` : ''}${r.overdue ? `; ${r.overdue} past their cure date` : ''}`);
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const runReview = canRun ? (
    <Button variant="primary" icon={Play} onClick={() => review.mutate()} busy={review.isPending} disabledReason={reviewPermission.reason}>
      Run review
    </Button>
  ) : null;

  return (
    <>
      <BreachAgeing params={scope} />
      <FilterBar aria-label="Filters" actions={runReview}>
        <FilterChip
          label="Status"
          value={status}
          onChange={setStatus}
          options={[{ value: 'open', label: 'Open' }, { value: 'approved', label: 'Approved exceptions' }, { value: 'resolved', label: 'Resolved' }]}
        />
        <FilterChip label="Cause" value={cause} onChange={setCause} onClear={() => setCause('')} options={[{ value: 'trade', label: 'After a trade' }, { value: 'market', label: 'Market movement' }]} />
        <FilterChip label="Past cure date" pressed={overdue} onToggle={setOverdue} />
        <span className="constraints-coverage">{coverage.scope_label}</span>
      </FilterBar>
      <DataTable
        className="constraints-frame"
        caption="Constraint breaches"
        columns={[
          { key: 'severity', label: 'Severity', width: 110, render: (row) => <Severity severity={row.severity} short /> },
          {
            key: 'message', label: 'What was found', wrap: true,
            render: (row) => (
              <span className="constraints-rule">
                <span className="constraints-rule__sentence">{row.message || '–'}</span>
                <span className="constraints-rule__note">{row.sentence}</span>
                {row.note ? <span className="constraints-notecell">{row.note}</span> : null}
              </span>
            ),
          },
          {
            key: 'account_code', label: 'Account', width: 200, wrap: true,
            render: (row) => (
              <span className="constraints-account">
                <span className="mono">{row.account_code}</span>
                {row.account_name ? <span className="constraints-rule__note">{row.account_name}</span> : null}
              </span>
            ),
          },
          { key: 'date', label: 'Found', width: 190, render: (row) => <BreachAge row={row} /> },
          { key: 'status', label: 'Status', width: 160, render: (row) => <StatusBadge status={row.status} tone={BREACH_TONE[row.status]} label={BREACH_LABEL[row.status]} /> },
        ]}
        rows={breaches.data?.rows}
        loading={breaches.isPending}
        error={breaches.error}
        onRetry={breaches.refetch}
        maxHeight="none"
        // An inbox: what to do with each breach is on show, not found by hovering.
        actionsAlwaysVisible
        rowActions={(row) => (
              <>
                <Button size="sm" variant="ghost" icon={History} onClick={() => setViewing(row)} aria-label={`History of the breach on ${row.account_code}`}>History</Button>
                {canDecide && row.status === 'open' ? <Button size="sm" onClick={() => setDeciding({ breach: row, action: 'approve' })} aria-label={`Approve the breach on ${row.account_code} as an exception`}>Approve</Button> : null}
                {canDecide && row.status !== 'resolved' ? <Button size="sm" onClick={() => setDeciding({ breach: row, action: 'resolve' })} aria-label={`Resolve the breach on ${row.account_code}`}>Resolve</Button> : null}
              </>
            )}
        empty={{
          icon: ShieldCheck,
          title: status === 'open' ? 'No open breaches' : 'No breaches with this status',
          description: 'Run the review after the day is processed to check every active account against its rules.',
        }}
      />
      {deciding ? <DecideDialog {...deciding} onClose={() => setDeciding(null)} onDone={refresh} /> : null}
      {viewing ? <HistoryDialog breach={viewing} onClose={() => setViewing(null)} /> : null}
    </>
  );
}

function limitState(row) {
  if (row.breached) return <Badge tone="negative" dot>Outside the limit</Badge>;
  if (row.actual === null) return <Badge>Checked on each trade</Badge>;
  return <Badge tone="positive" dot>Within the limit</Badge>;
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
  const broken = data ? data.violations.length : 0;
  return (
    <div className="constraints-check">
      <Card padded className="constraints-check__picker">
        <Field label="Account">
          <RefPicker resource="accounts" value={accountId} onChange={(id) => setAccountId(id)} labelField="code" />
        </Field>
      </Card>
      {!accountId ? <EmptyState icon={ScanSearch} title="Choose an account" description="Its holdings are checked against every rule that applies to it, on the date in the bar at the top." /> : null}
      {accountId && check.isPending ? (
        <>
          <Skeleton height={52} radius={8} />
          <SkeletonTable rows={5} columns={6} label="Checking the account" />
        </>
      ) : null}
      {check.error ? <ErrorState error={check.error} onRetry={check.refetch} /> : null}
      {data ? (
        <>
          <Banner className="constraints-check__verdict" tone={broken ? 'error' : 'success'} role="note" title={`${data.account_code} - ${data.account_name}`}>
            As of {formatDate(data.as_of)}: {data.rules} {data.rules === 1 ? 'rule applies' : 'rules apply'}; {broken === 0 ? 'the account is inside all of them.' : `${broken} ${broken === 1 ? 'is' : 'are'} broken.`}
          </Banner>
          {broken ? (
            <Card title="Findings" description="What is outside the rules on this date." flush>
              <ul className="constraints-findings">
                {data.violations.map((v, i) => (
                  <li key={`${v.rule_id}-${i}`}>
                    <Severity severity={v.severity || 'error'} short />
                    <span className="constraints-rule">
                      <span className="constraints-rule__sentence">{v.message}</span>
                      <span className="constraints-rule__note">{v.sentence}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
          <Section title="Limits" description="Each rule that applies, measured against the holdings.">
            <DataTable
        className="constraints-frame"
              caption="Limits"
              columns={[
                { key: 'sentence', label: 'Rule', wrap: true, className: 'constraints-limitrule' },
                { key: 'subject_name', label: 'Measured on', width: 200 },
                { key: 'actual', label: 'Actual', align: 'right', width: 130, render: (row) => <span className="num">{inUnit(row.actual, row.limit_unit)}</span> },
                { key: 'limit', label: 'Limit', align: 'right', width: 130, render: (row) => <span className="num">{inUnit(row.limit, row.limit_unit)}</span> },
                {
                  key: 'utilisation_pct', label: 'Used', width: 170,
                  render: (row) => (row.utilisation_pct === null || row.utilisation_pct === undefined ? <span className="muted">–</span> : (
                    <span className="constraints-used">
                      <ProgressBar size="sm" value={Number(row.utilisation_pct)} max={100} tone={row.breached ? 'negative' : 'neutral'} className="constraints-used__bar" />
                      <span className="num">{formatPct(row.utilisation_pct)}</span>
                    </span>
                  )),
                },
                { key: 'breached', label: 'State', width: 180, render: limitState },
              ]}
              rows={data.limits}
              rowKey="rule_id"
              maxHeight="none"
              empty={{ icon: ShieldCheck, title: 'No rules apply to this account', description: 'Add rules for the firm, its strategy, its family group or the account itself.' }}
            />
          </Section>
        </>
      ) : null}
    </div>
  );
}

/** Constraint rules, the breaches inbox and the account check, as three tabs with their own addresses. */
export function Constraints({ tab = 'rules' }) {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Constraints" description="Investment limits and restricted lists, checked before every order and reviewed across all accounts after the day is processed.">
        <Tabs label="Constraints" value={tab} onChange={(id) => navigate(TABS.find((t) => t.id === id).path)} tabs={TABS.map(({ id, label }) => ({ id, label }))} />
      </PageHeader>
      {tab === 'rules' ? <Rules /> : tab === 'breaches' ? <Breaches /> : <CheckAccount />}
    </>
  );
}
