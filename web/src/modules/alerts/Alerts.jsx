import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, EmptyState, ErrorState, Field, LinkButton, PageHeader, Pagination, Select, Spinner, StatusBadge, Tabs, Textarea, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { KINDS } from './sentence.js';
import './alerts.css';

// Every role except a read-only viewer may work alerts; these may start an evaluation.
export const ALERT_ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance'];
const RUN_ROLES = ['admin', 'operations', 'compliance', 'fund_manager'];

const KIND_OPTIONS = KINDS.map((k) => ({ value: k.value, label: `${k.label} alerts` }));
const HISTORY_STATUS = [{ value: 'closed', label: 'Closed' }, { value: 'acknowledged', label: 'Acknowledged' }, { value: 'open', label: 'Open' }];

function subject(event) {
  const parts = [];
  if (event.account_id) parts.push(<Link key="a" to={`/clients/accounts/${event.account_id}`}>{event.account_code}</Link>);
  if (event.security_id) parts.push(<Link key="s" to={`/securities/${event.security_id}`}>{event.security_name}</Link>);
  if (!parts.length) return 'Whole coverage';
  return parts.length === 2 ? <>{parts[0]}, {parts[1]}</> : parts[0];
}

function groupByRule(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.alert_rule_id)) groups.set(row.alert_rule_id, { id: row.alert_rule_id, name: row.rule_name, kind: row.rule_kind, rows: [] });
    groups.get(row.alert_rule_id).rows.push(row);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Acknowledge or close, with an optional note. `target` is { action, events }. */
function DecideDialog({ target, onClose }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const { action, events } = target;
  const many = events.length > 1;
  const closing = action === 'close';

  const decide = useMutation({
    mutationFn: () => {
      const body = { note: note.trim() || null };
      if (many) return api.post('/alerts/acknowledge', { ...body, ids: events.map((e) => e.id) });
      return api.post(`/alerts/${events[0].id}/${action}`, body);
    },
    onSuccess: () => {
      toast.success(closing ? 'Alert closed' : many ? `${events.length} alerts acknowledged` : 'Alert acknowledged');
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
    },
    onError: (error) => {
      toast.error(errorMessage(error));
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
    },
  });

  const confirm = closing ? 'Close alert' : many ? `Acknowledge ${events.length} alerts` : 'Acknowledge alert';
  return (
    <Dialog
      open
      onClose={onClose}
      title={confirm}
      size="md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={decide.isPending} onClick={() => decide.mutate()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="stack">
        {many ? <p>Every open alert of the rule "{events[0].rule_name}" is marked as seen.</p> : <p>{events[0].message}</p>}
        <p className="muted">
          {closing ? 'A closed alert moves to History and needs nothing more.' : 'An acknowledged alert stays in this list, marked as seen, until it is closed.'}
        </p>
        <Field label="Note" help="Optional. What was done about it.">
          <Textarea rows={3} value={note} onChange={setNote} />
        </Field>
      </div>
    </Dialog>
  );
}

function OpenAlerts({ canWrite }) {
  const [kind, setKind] = useState('');
  const [deciding, setDeciding] = useState(null);
  const params = { status: 'open,acknowledged', kind, pageSize: 500 };
  const alerts = useQuery({ queryKey: ['alerts', 'open', params], queryFn: () => api.get('/alerts', params) });
  const groups = useMemo(() => groupByRule(alerts.data?.rows || []), [alerts.data]);

  const columns = [
    { key: 'triggered_on', label: 'Raised', format: 'date', width: 110 },
    { key: 'subject', label: 'About', width: 220, render: subject },
    { key: 'message', label: 'What happened' },
    { key: 'status', label: 'Status', width: 130, render: (row) => <StatusBadge status={row.status} tone={row.status === 'open' ? 'pending' : 'neutral'} label={row.status === 'open' ? 'Open' : 'Acknowledged'} /> },
    ...(canWrite
      ? [{
          key: 'actions', label: '', align: 'right', width: 190,
          render: (row) => (
            <span className="alerts-rowactions">
              {row.status === 'open' ? (
                <Button size="sm" onClick={() => setDeciding({ action: 'acknowledge', events: [row] })} aria-label={`Acknowledge: ${row.message}`}>
                  Acknowledge
                </Button>
              ) : null}
              <Button size="sm" onClick={() => setDeciding({ action: 'close', events: [row] })} aria-label={`Close: ${row.message}`}>
                Close
              </Button>
            </span>
          ),
        }]
      : []),
  ];

  return (
    <>
      <Toolbar>
        <Select aria-label="Filter by kind of alert" placeholder="All kinds of alert" value={kind} onChange={setKind} options={KIND_OPTIONS} />
      </Toolbar>
      {alerts.isPending ? <Spinner label="Loading alerts" /> : null}
      {alerts.error ? <ErrorState error={alerts.error} title="The alerts could not be loaded" onRetry={alerts.refetch} /> : null}
      {alerts.data && !groups.length ? (
        <EmptyState
          title="No alerts are open"
          description="Alerts appear here when a rule fires during daily processing. Set up what to watch for under Alert rules."
          action={<LinkButton to="/alerts/rules">Open alert rules</LinkButton>}
        />
      ) : null}
      <div className="stack-lg">
        {groups.map((group) => {
          const open = group.rows.filter((r) => r.status === 'open');
          return (
            <section key={group.id} aria-label={group.name}>
              <div className="alerts-grouphead">
                <h2>
                  <Link to={`/alerts/rules/${group.id}`}>{group.name}</Link>
                </h2>
                <span className="muted">
                  {group.rows.length === 1 ? '1 alert' : `${group.rows.length} alerts`}
                  {open.length !== group.rows.length ? `, ${open.length} not yet acknowledged` : ''}
                </span>
                {canWrite && open.length > 1 ? (
                  <Button size="sm" variant="quiet" onClick={() => setDeciding({ action: 'acknowledge', events: open })}>
                    Acknowledge all {open.length}
                  </Button>
                ) : null}
              </div>
              <DataTable columns={columns} rows={group.rows} maxHeight="none" />
            </section>
          );
        })}
      </div>
      {deciding ? <DecideDialog target={deciding} onClose={() => setDeciding(null)} /> : null}
    </>
  );
}

function History() {
  const [status, setStatus] = useState('closed');
  const [kind, setKind] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const params = { status, kind, from, to, page, pageSize };
  const alerts = useQuery({ queryKey: ['alerts', 'history', params], queryFn: () => api.get('/alerts', params) });
  const reset = (setter) => (value) => {
    setter(value);
    setPage(1);
  };

  return (
    <>
      <Toolbar>
        <Select aria-label="Filter by status" placeholder="Any status" value={status} onChange={reset(setStatus)} options={HISTORY_STATUS} />
        <Select aria-label="Filter by kind of alert" placeholder="All kinds of alert" value={kind} onChange={reset(setKind)} options={KIND_OPTIONS} />
        <DateInput aria-label="Raised from" value={from} onChange={reset(setFrom)} />
        <DateInput aria-label="Raised to" value={to} onChange={reset(setTo)} />
        <ToolbarSpacer />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'triggered_on', label: 'Raised', format: 'date', width: 110 },
          { key: 'rule_name', label: 'Rule', width: 180 },
          { key: 'subject', label: 'About', width: 200, render: subject },
          { key: 'message', label: 'What happened' },
          { key: 'status', label: 'Status', width: 130, render: (row) => <StatusBadge status={row.status} tone={row.status === 'open' ? 'pending' : 'neutral'} /> },
          { key: 'handled', label: 'Handled by', width: 180, render: (row) => (row.closed_by_name || row.acknowledged_by_name ? `${row.closed_by_name || row.acknowledged_by_name}, ${formatDate((row.closed_at || row.acknowledged_at || '').slice(0, 10))}` : '—') },
          { key: 'note', label: 'Note' },
        ]}
        rows={alerts.data?.rows}
        loading={alerts.isPending}
        error={alerts.error}
        onRetry={alerts.refetch}
        empty={{ title: 'No alerts match', description: 'Change the status or widen the dates.' }}
      />
      <Pagination page={page} pageSize={pageSize} total={alerts.data?.total} onPageChange={setPage} onPageSizeChange={reset(setPageSize)} />
    </>
  );
}

/** Open alerts grouped by rule, and the history of those already dealt with. */
export function Alerts() {
  const { user } = useAuth();
  const canWrite = hasRole(user, ...ALERT_ROLES);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('open');
  const summary = useQuery({ queryKey: ['alerts', 'summary'], queryFn: () => api.get('/alerts/summary') });

  const run = useMutation({
    mutationFn: () => api.post('/alerts/evaluate', {}),
    onSuccess: (result) => {
      const made = result.events_created;
      toast.success(`Alerts checked for ${formatDate(result.date)}: ${made === 0 ? 'nothing new' : made === 1 ? '1 new alert' : `${made} new alerts`}`);
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const live = summary.data ? summary.data.open + summary.data.acknowledged : undefined;
  return (
    <>
      <PageHeader
        title="Alerts"
        description="What the alert rules have raised. Acknowledge an alert to show it has been seen; close it when nothing more is needed."
        actions={
          <>
            <LinkButton to="/alerts/rules">Alert rules</LinkButton>
            {hasRole(user, ...RUN_ROLES) ? (
              <Button busy={run.isPending} onClick={() => run.mutate()}>
                Check alerts now
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs label="Alerts" value={tab} onChange={setTab} tabs={[{ id: 'open', label: 'Open', count: live }, { id: 'history', label: 'History' }]} />
      {tab === 'open' ? <OpenAlerts canWrite={canWrite} /> : <History />}
    </>
  );
}
