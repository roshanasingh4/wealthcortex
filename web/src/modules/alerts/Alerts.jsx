import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { usePermission } from '../../lib/permissions.js';
import { formatDate, today } from '../../lib/format.js';
import { AlarmClock, AlarmClockOff, Archive, Bell, BellOff, BellRing, CalendarDays, ChartLine, ChartPie, Check, CheckCheck, History as History_, Inbox, RefreshCw, UserRound, Wallet } from 'lucide-react';
import { Avatar, Banner, Button, DataTable, DateInput, Dialog, EmptyState, ErrorState, Field, FilterBar, FilterChip, IconButton, LinkButton, PageHeader, Pagination, SegmentedControl, Skeleton, StatusBadge, Tabs, Textarea, cx, useToast } from '../../ui';
import { relativeDay } from '../admin/relativeTime.js';
import { KINDS } from './sentence.js';
import './alerts.css';

// Every role except a read-only viewer may work alerts; these may start an evaluation.
export const ALERT_ROLES = ['admin', 'operations', 'checker', 'fund_manager', 'dealer', 'relationship_manager', 'compliance'];

const HISTORY_STATUS = [{ value: 'closed', label: 'Closed' }, { value: 'acknowledged', label: 'Acknowledged' }, { value: 'open', label: 'Open' }];

const KIND_ICONS = { portfolio: ChartPie, market: ChartLine, account: UserRound };
/** The icon that stands for a kind of alert rule. */
export const kindIcon = (kind) => KIND_ICONS[kind] || Bell;

/** The account and security an alert is about, as chips that link to them. */
function Subject({ event }) {
  if (!event.account_id && !event.security_id) return <span className="alerts-chip alerts-chip--plain">Whole coverage</span>;
  return (
    <span className="alerts-chips">
      {event.account_id ? (
        <Link className="alerts-chip" to={`/clients/accounts/${event.account_id}`} title={event.account_name || undefined}>
          <Wallet size={12} strokeWidth={1.75} aria-hidden="true" />
          {event.account_code}
        </Link>
      ) : null}
      {event.security_id ? (
        <Link className="alerts-chip" to={`/securities/${event.security_id}`}>
          <ChartLine size={12} strokeWidth={1.75} aria-hidden="true" />
          <span>{event.security_name}</span>
        </Link>
      ) : null}
    </span>
  );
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
  const { action, events, picked = false } = target;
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
      if (target.onDone) target.onDone();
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
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={decide.isPending} onClick={() => decide.mutate()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="stack">
        {many ? <p>{picked ? `The ${events.length} selected alerts are marked as seen.` : `Every open alert of the rule "${events[0].rule_name}" is marked as seen.`}</p> : <p>{events[0].message}</p>}
        <p className="alerts-quiet">
          {closing ? 'A closed alert moves to History and needs nothing more.' : 'An acknowledged alert stays in this list, marked as seen, until it is closed.'}
        </p>
        <Field label="Note" optional help="What was done about it.">
          <Textarea rows={3} value={note} onChange={setNote} />
        </Field>
      </div>
    </Dialog>
  );
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Put an open alert aside until a date. It stays open and comes back by itself. */
function SnoozeDialog({ event, onClose }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const now = today();
  const [until, setUntil] = useState(addDays(now, 7));
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const snooze = useMutation({
    mutationFn: () => api.post(`/alerts/${event.id}/snooze`, { until, note: note.trim() || null }),
    onSuccess: () => {
      toast.success(`Alert snoozed until ${formatDate(until)}`);
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
    },
    onError: (err) => setError(errorMessage(err)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Snooze alert"
      size="md"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={snooze.isPending} disabled={!until || until <= now} onClick={() => { setError(''); snooze.mutate(); }}>Snooze alert</Button>
        </>
      )}
    >
      <div className="stack">
        <p>{event.message}</p>
        <p className="alerts-quiet">A snoozed alert stays open but leaves this list and is not escalated. It comes back on the date you choose.</p>
        <Field label="Snooze until" required error={error} help="A date after today, at most a year away.">
          <DateInput value={until} min={addDays(now, 1)} max={addDays(now, 366)} onChange={setUntil} />
        </Field>
        <Field label="Note" optional help="Why it can wait.">
          <Textarea rows={2} value={note} onChange={setNote} />
        </Field>
      </div>
    </Dialog>
  );
}

function AlertRow({ event, canWrite, selected, onSelect, onDecide, onSnooze, onWake }) {
  const open = event.status === 'open';
  return (
    <li className={cx('alerts-row', selected && 'is-selected', !open && 'is-seen')}>
      {canWrite ? (
        <input type="checkbox" className="alerts-row__check" checked={selected} onChange={() => onSelect(event.id)} aria-label={`Select: ${event.message}`} />
      ) : null}
      <span className={cx('alerts-row__state', open && 'is-open')} aria-hidden="true">
        {open ? <span className="alerts-row__dot" /> : <CheckCheck size={14} strokeWidth={1.75} />}
      </span>
      <span className="alerts-row__main">
        <span className="alerts-row__message">{event.message}</span>
        <span className="alerts-row__meta">
          <Subject event={event} />
          {!open ? <StatusBadge status="acknowledged" /> : null}
          {event.snoozed ? <StatusBadge status="snoozed" tone="neutral" label={`Snoozed until ${formatDate(event.snoozed_until)}`} /> : null}
          {event.escalated_at && open ? <StatusBadge status="escalated" tone="negative" label={`Escalated to ${String(event.escalated_to_role || 'a role').replace(/_/g, ' ')}`} /> : null}
        </span>
      </span>
      <span className="alerts-row__end">
        <span className="alerts-row__time" title={formatDate(event.triggered_on)}>{relativeDay(event.triggered_on)}</span>
        {canWrite ? (
          <span className="alerts-row__actions">
            {open ? <IconButton size="sm" icon={Check} label={`Acknowledge: ${event.message}`} onClick={() => onDecide({ action: 'acknowledge', events: [event] })} /> : null}
            {open && !event.snoozed ? <IconButton size="sm" icon={AlarmClock} label={`Snooze: ${event.message}`} onClick={() => onSnooze(event)} /> : null}
            {event.snoozed ? <IconButton size="sm" icon={AlarmClockOff} label={`Bring back: ${event.message}`} onClick={() => onWake(event)} /> : null}
            <IconButton size="sm" icon={Archive} label={`Close: ${event.message}`} onClick={() => onDecide({ action: 'close', events: [event] })} />
          </span>
        ) : null}
      </span>
    </li>
  );
}

function InboxSkeleton() {
  return (
    <div className="alerts-group" role="status">
      <span className="visually-hidden">Loading alerts</span>
      <div className="alerts-group__head" aria-hidden="true"><Skeleton width={180} height={14} /></div>
      <ul aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <li key={i} className="alerts-row">
            <Skeleton circle width={14} />
            <span className="alerts-row__main"><Skeleton width={`${70 - (i % 3) * 12}%`} height={12} /><Skeleton width={120} height={10} /></span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function OpenAlerts({ canWrite, summary, snoozed = false }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState('');
  const [deciding, setDeciding] = useState(null);
  const [snoozing, setSnoozing] = useState(null);
  const [selected, setSelected] = useState([]);
  // Snoozed alerts are open alerts put aside until a date: they have their own tab and are left out of this one.
  const params = snoozed ? { status: 'open', snoozed: '1', kind, pageSize: 500 } : { status: 'open,acknowledged', snoozed: '0', kind, pageSize: 500 };
  const alerts = useQuery({ queryKey: ['alerts', 'open', params], queryFn: () => api.get('/alerts', params) });
  const wake = useMutation({
    mutationFn: (event) => api.post(`/alerts/${event.id}/unsnooze`, {}),
    onSuccess: () => {
      toast.success('Alert is back in the open list');
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const rows = alerts.data?.rows;
  const groups = useMemo(() => groupByRule(rows || []), [rows]);

  // Only what is still on the list can be selected.
  const picked = (rows || []).filter((r) => selected.includes(r.id));
  const pickedOpen = picked.filter((r) => r.status === 'open');
  const toggle = (id) => setSelected((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  const byKind = snoozed ? {} : summary?.by_kind || {};
  const kinds = [{ value: '', label: 'All' }, ...KINDS.map((k) => ({ value: k.value, label: byKind[k.value] ? <>{k.label}<span className="alerts-kindcount">{byKind[k.value]}</span></> : k.label, icon: kindIcon(k.value) }))];

  return (
    <>
      <FilterBar aria-label="Filters">
        <SegmentedControl aria-label="Filter by kind of alert" value={kind} onChange={(value) => { setKind(value); setSelected([]); }} options={kinds} />
      </FilterBar>
      {alerts.isPending ? <InboxSkeleton /> : null}
      {alerts.error ? <ErrorState error={alerts.error} title="The alerts could not be loaded" onRetry={alerts.refetch} /> : null}
      {alerts.data && !groups.length ? (
        <EmptyState
          icon={BellOff}
          title={snoozed ? 'No alerts are snoozed' : 'No alerts are open'}
          description={snoozed ? 'An alert you snooze waits here until its date, then returns to the open list.' : kind ? 'No rule of this kind has an alert waiting. Choose another kind to see the rest.' : 'Alerts appear here when a rule fires during daily processing. Set up what to watch for under Alert rules.'}
          action={<LinkButton to="/alerts/rules">Open alert rules</LinkButton>}
        />
      ) : null}
      <div className="alerts-inbox">
        {groups.map((group) => {
          const open = group.rows.filter((r) => r.status === 'open');
          const Icon = kindIcon(group.kind);
          return (
            <section key={group.id} className="alerts-group" aria-label={group.name}>
              <div className="alerts-group__head">
                <Icon className="alerts-group__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                <h2 className="alerts-group__title">
                  <Link to={`/alerts/rules/${group.id}`}>{group.name}</Link>
                </h2>
                <span className="alerts-group__count">
                  {group.rows.length === 1 ? '1 alert' : `${group.rows.length} alerts`}
                  {open.length !== group.rows.length ? `, ${open.length} not yet acknowledged` : ''}
                </span>
                {canWrite && open.length > 1 ? (
                  <Button className="alerts-group__all" size="sm" variant="ghost" icon={CheckCheck} onClick={() => setDeciding({ action: 'acknowledge', events: open })}>
                    Acknowledge all {open.length}
                  </Button>
                ) : null}
              </div>
              <ul>
                {group.rows.map((event) => (
                  <AlertRow key={event.id} event={event} canWrite={canWrite} selected={selected.includes(event.id)} onSelect={toggle} onDecide={setDeciding} onSnooze={setSnoozing} onWake={(e) => wake.mutate(e)} />
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      {canWrite && picked.length ? (
        <div className="alerts-bulk" role="status">
          <span className="alerts-bulk__count">{picked.length === 1 ? '1 alert selected' : `${picked.length} alerts selected`}</span>
          <Button size="sm" icon={Check} disabled={!pickedOpen.length} onClick={() => setDeciding({ action: 'acknowledge', events: pickedOpen, picked: true, onDone: () => setSelected([]) })}>
            Acknowledge{pickedOpen.length && pickedOpen.length !== picked.length ? ` ${pickedOpen.length}` : ''}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected([])}>Clear selection</Button>
        </div>
      ) : null}
      {deciding ? <DecideDialog target={deciding} onClose={() => setDeciding(null)} /> : null}
      {snoozing ? <SnoozeDialog event={snoozing} onClose={() => setSnoozing(null)} /> : null}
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
  const range = from || to ? `${from ? formatDate(from) : 'Start'} to ${to ? formatDate(to) : 'today'}` : null;
  const narrowed = Boolean(kind || from || to);

  return (
    <>
      <FilterBar aria-label="Filters" onClear={narrowed ? () => { setKind(''); setFrom(''); setTo(''); setPage(1); } : undefined}>
        <FilterChip label="Status" value={status} onChange={reset(setStatus)} options={HISTORY_STATUS} />
        <FilterChip label="Kind" aria-label="Filter by kind of alert" value={kind} onChange={reset(setKind)} options={KINDS.map((k) => ({ value: k.value, label: k.label }))} />
        <FilterChip label="Raised" aria-label="Filter by date raised" icon={CalendarDays} valueLabel={range} onClear={() => { setFrom(''); setTo(''); setPage(1); }} width={240}>
          <div className="alerts-daterange">
            <Field label="From"><DateInput value={from} max={to || undefined} onChange={reset(setFrom)} /></Field>
            <Field label="To"><DateInput value={to} min={from || undefined} onChange={reset(setTo)} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Alert history"
        columns={[
          { key: 'triggered_on', label: 'Raised', format: 'date', width: 110 },
          { key: 'rule_name', label: 'Rule', width: '16%', wrap: true, render: (row) => <Link to={`/alerts/rules/${row.alert_rule_id}`}>{row.rule_name}</Link> },
          { key: 'message', label: 'What happened', width: '32%', wrap: true },
          { key: 'subject', label: 'About', render: (row) => <Subject event={row} /> },
          { key: 'status', label: 'Status', width: 130, render: (row) => <StatusBadge status={row.status} tone={row.status === 'open' ? 'warning' : undefined} /> },
          {
            key: 'handled', label: 'Handled by', width: 180,
            render: (row) => {
              const name = row.closed_by_name || row.acknowledged_by_name;
              if (!name) return '—';
              return (
                <span className="alerts-who">
                  <Avatar name={name} size={20} />
                  <span className="alerts-who__text">
                    <span>{name}</span>
                    <span className="alerts-who__when">{formatDate((row.closed_at || row.acknowledged_at || '').slice(0, 10))}</span>
                  </span>
                </span>
              );
            },
          },
          { key: 'note', label: 'Note', width: '16%', wrap: true },
        ]}
        rows={alerts.data?.rows}
        loading={alerts.isPending}
        error={alerts.error}
        onRetry={alerts.refetch}
        empty={{ icon: History_, title: 'No alerts match', description: 'Change the status or widen the dates.' }}
        footer={<Pagination page={page} pageSize={pageSize} total={alerts.data?.total} onPageChange={setPage} onPageSizeChange={reset(setPageSize)} />}
      />
    </>
  );
}

/** Open alerts grouped by rule, and the history of those already dealt with. */
export function Alerts() {
  const { user } = useAuth();
  const canWrite = hasRole(user, ...ALERT_ROLES);
  // POST /alerts/evaluate: operations and administrators, and only users who see every client.
  const evaluate = usePermission('alerts.evaluate');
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
        description="What the alert rules have raised. Acknowledge an alert to show it was seen; close it when nothing more is needed."
        actions={
          <>
            <LinkButton to="/alerts/rules" icon={BellRing}>Alert rules</LinkButton>
            <Button icon={RefreshCw} busy={run.isPending} onClick={() => run.mutate()} disabledReason={evaluate.reason}>
              Check alerts now
            </Button>
          </>
        }
      >
        <Tabs label="Alerts" value={tab} onChange={setTab} tabs={[{ id: 'open', label: 'Open', count: live, icon: Inbox }, { id: 'snoozed', label: 'Snoozed', count: summary.data?.snoozed || undefined, icon: AlarmClock }, { id: 'history', label: 'History', icon: History_ }]} />
      </PageHeader>
      {summary.data?.escalated && tab === 'open' ? (
        <Banner tone="warning" title={summary.data.escalated === 1 ? '1 alert has been escalated' : `${summary.data.escalated} alerts have been escalated`}>
          Nobody acknowledged {summary.data.escalated === 1 ? 'it' : 'them'} in the time the rule allows. Acknowledge or close {summary.data.escalated === 1 ? 'it' : 'them'} below.
        </Banner>
      ) : null}
      {tab === 'history' ? <History /> : <OpenAlerts key={tab} canWrite={canWrite} summary={summary.data} snoozed={tab === 'snoozed'} />}
    </>
  );
}
