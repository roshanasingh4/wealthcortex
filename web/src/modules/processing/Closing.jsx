// What surrounds the close of a day on the Daily processing page: the checks before a close, entries dated on a
// closed day, reopening a closed day, and the history of runs with a retry.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleSlash, History, ListChecks, RotateCw, TriangleAlert } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { formatDate, formatDateTime } from '../../lib/format.js';
import { Badge, Banner, Button, Card, DataTable, DateInput, Dialog, Field, IconButton, Money, StatusBadge, Textarea, useToast } from '../../ui';

const CHECK_ICON = { ok: CircleCheck, warning: TriangleAlert, blocked: CircleAlert, off: CircleSlash };
const CHECK_LABEL = { ok: 'Clear', warning: 'Warning', blocked: 'Stops the close', off: 'Not checked' };
const MODE_LABEL = { block: 'Stops the close', warn: 'Warns only', off: 'Switched off' };

const invalidateProcessing = (queryClient) => {
  queryClient.invalidateQueries({ queryKey: ['processing'] });
  queryClient.invalidateQueries({ queryKey: ['meta', 'context'] });
};

/** "0.4 s", "42 s", "3 min 05 s". */
function duration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

/**
 * The checks that are made before a day is closed, for people who see the whole firm. Each says what it found and
 * whether a finding stops the close or is only a warning (a parameter per check, under Processing).
 */
export function CloseChecks({ date, enabled = true, closed = false }) {
  const checks = useQuery({
    queryKey: ['processing', 'close-checks', date],
    queryFn: () => api.get('/processing/close-checks', { date }),
    enabled: Boolean(enabled && date),
  });
  const rows = checks.data?.checks;
  // Not shown to people the server refuses, or when it cannot be read: the checklist above stays usable.
  if (!rows?.length) return null;
  const blocked = rows.filter((c) => c.status === 'blocked').length;
  const warnings = rows.filter((c) => c.status === 'warning').length;
  const summary = closed ? 'This day is closed' : blocked ? `${blocked} will stop the close` : warnings ? `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}` : 'Nothing in the way';
  return (
    <Card title="Before the day is closed" icon={ListChecks} flush className="processing-phase"
      description="Checked when the processing date is advanced. Whether a finding stops the close is set per check in Parameters, under Processing."
      actions={<span className="processing-phase__count">{summary}</span>}>
      <ul className="processing-checks">
        {rows.map((check) => {
          const Icon = CHECK_ICON[check.status] || CircleSlash;
          return (
            <li key={check.key} className={`processing-check processing-check--${check.status}`}>
              <span className="processing-check__icon" title={CHECK_LABEL[check.status]}>
                <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="visually-hidden">{CHECK_LABEL[check.status]}</span>
              </span>
              <span className="processing-check__title">{check.title}</span>
              <span className="processing-check__text">
                {check.text}
                {check.count ? <> <Link to={check.link}>Open</Link></> : null}
              </span>
              <Badge tone={check.mode === 'block' ? 'negative' : check.mode === 'warn' ? 'warning' : 'neutral'} variant="outline">{MODE_LABEL[check.mode]}</Badge>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/**
 * Entries that were posted or reversed with a date on a closed day. The values, accruals and returns from the
 * earliest of them are out of date until those days are run again.
 */
export function LateEntries({ enabled = true, canRun = false, disabledReason, busy = false }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const late = useQuery({ queryKey: ['processing', 'backdated'], queryFn: () => api.get('/processing/backdated'), enabled });
  const rerun = useMutation({
    mutationFn: (from) => api.post('/processing/reprocess', { from }),
    onSuccess: (out) => {
      invalidateProcessing(queryClient);
      setOpen(false);
      const stopped = out.days.find((d) => d.status === 'failed');
      if (stopped) toast.error(`Stopped on ${formatDate(stopped.date)}: ${stopped.error}`);
      else toast.success(`${out.days.length} ${out.days.length === 1 ? 'day' : 'days'} run again`);
    },
    onError: (error) => toast.error(`The days were not run again: ${errorMessage(error)}`),
  });
  const data = late.data;
  if (!data?.needs_recalculation) return null;
  const days = data.dates.length;
  const run = canRun ? (
    <Button size="sm" variant="primary" icon={RotateCw} busy={rerun.isPending} disabled={busy && !rerun.isPending} disabledReason={disabledReason} onClick={() => rerun.mutate(data.earliest_date)}>
      Run again from {formatDate(data.earliest_date)}
    </Button>
  ) : null;
  return (
    <>
      <Banner className="processing-banner" tone="warning" title={`${days} closed ${days === 1 ? 'day needs' : 'days need'} recalculation.`}
        actions={<><Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Show entries</Button>{run}</>}>
        {data.entry_count} {data.entry_count === 1 ? 'entry was' : 'entries were'} posted or reversed with a date on or before {formatDate(data.processing_date)} after that day was valued.
        Values, accruals and returns from {formatDate(data.earliest_date)} are out of date until those days are run again.
      </Banner>
      <Dialog open={open} onClose={() => setOpen(false)} title="Entries dated on a closed day" size="xl"
        description={`Running the days again redoes income and fee accruals, valuation and returns from ${formatDate(data.earliest_date)} to ${formatDate(data.processing_date)}. The processing date does not move and nothing is posted twice.`}
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>Close</Button>{run}</>}>
        <DataTable
          caption="Entries dated on a closed day"
          density="compact"
          columns={[
            { key: 'trade_date', label: 'Trade date', format: 'date', width: 120 },
            { key: 'account_code', label: 'Account', render: (row) => <Link to={`/clients/accounts/${row.account_id}`}><span className="mono">{row.account_code}</span> {row.account_name}</Link> },
            { key: 'type_name', label: 'Entry', render: (row) => <>{row.type_name}{row.reversal ? <> <Badge>Reversal</Badge></> : null}</> },
            { key: 'net_amount', label: 'Net amount', align: 'right', render: (row) => <Money value={row.net_amount} signed /> },
            { key: 'entered_at', label: 'Entered', width: 170, format: (v) => formatDateTime(v) },
            { key: 'entered_by', label: 'By', format: (v) => v || 'System' },
          ]}
          rows={data.entries}
          footer={data.entry_count > data.entries.length ? <p className="processing-quiet">Showing the first {data.entries.length} of {data.entry_count} entries.</p> : null}
        />
      </Dialog>
    </>
  );
}

/** Ask for a closed day to be reopened: the date and the reason. The server says whether a second person has to approve. */
export function ReopenDialog({ open, onClose, processingDate }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState(null);
  const chosen = date || processingDate || '';
  const close = () => { setDate(''); setReason(''); setError(null); onClose(); };
  const reopen = useMutation({
    mutationFn: (body) => api.post('/processing/reopen', body),
    onSuccess: (out) => {
      invalidateProcessing(queryClient);
      queryClient.invalidateQueries({ queryKey: ['approvals'] });
      if (out.pending_approval) toast.success('Sent for approval. The day is reopened when a second person approves the request');
      else toast.success(`Reopened. The firm is now processed up to ${formatDate(out.reopen.new_processing_date)}`);
      close();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Dialog open={open} onClose={reopen.isPending ? undefined : close} dismissable={!reopen.isPending} title="Reopen a closed day" size="md"
      description="The processing date moves back to the business day before the one you choose, so that day and every later day can be run and closed again. Nothing that was posted is undone."
      footer={(
        <>
          <Button variant="ghost" onClick={close} disabled={reopen.isPending}>Cancel</Button>
          <Button variant="primary" busy={reopen.isPending} disabled={!chosen || !reason.trim()} onClick={() => { setError(null); reopen.mutate({ date: chosen, reason: reason.trim() }); }}>Reopen from this day</Button>
        </>
      )}>
      {error ? <Banner tone="error" title="The day was not reopened.">{error}</Banner> : null}
      <div className="processing-reopen">
        <Field label="Earliest day to reopen" required help={processingDate ? `The firm is processed up to ${formatDate(processingDate)}.` : undefined}>
          <DateInput value={chosen} max={processingDate || undefined} onChange={setDate} />
        </Field>
        <Field label="Reason" required help="Kept in the audit log and shown to the person who approves.">
          <Textarea value={reason} onChange={setReason} rows={3} maxLength={1000} />
        </Field>
      </div>
    </Dialog>
  );
}

/** The latest runs of daily processing: what was run, how long it took, what went wrong, and a retry for a failed one. */
export function RunHistory({ enabled = true, canRun = false, busy = false }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const jobs = useQuery({ queryKey: ['processing', 'jobs'], queryFn: () => api.get('/processing/jobs', { limit: 15 }), enabled });
  const reopens = useQuery({ queryKey: ['processing', 'reopens'], queryFn: () => api.get('/processing/reopens'), enabled });
  const retry = useMutation({
    mutationFn: (id) => api.post(`/processing/jobs/${id}/retry`),
    onSuccess: (out) => {
      invalidateProcessing(queryClient);
      if (out.result.status === 'done') toast.success('The run finished this time');
      else toast.error(`The run failed again: ${out.result.error || out.result.days?.find((d) => d.error)?.error || 'see the checklist'}`);
    },
    onError: (error) => { invalidateProcessing(queryClient); toast.error(`The run was not started again: ${errorMessage(error)}`); },
  });
  const rows = jobs.data?.rows;
  if (!rows?.length) return null;
  const what = (row) => (row.job === 'daily_processing' ? formatDate(row.business_date) : `${formatDate(row.params?.from)} to ${formatDate(row.params?.to)}`);
  const lastReopen = reopens.data?.rows?.[0];
  return (
    <Card title="Run history" icon={History} flush className="processing-phase" description="The latest runs, newest first. A failed run can be started again once with what it was started with.">
      <DataTable
        caption="Run history"
        frame={false}
        density="compact"
        columns={[
          { key: 'label', label: 'Run', render: (row) => (
            <span className="processing-run">
              <span>{row.label}: {what(row)}</span>
              {row.error ? <span className="processing-run__error">{row.error}</span> : row.summary?.text ? <span className="processing-run__note">{row.summary.text}</span> : null}
            </span>
          ) },
          { key: 'status', label: 'Status', width: 130, render: (row) => <>{<StatusBadge status={row.status} />}{row.retry_of ? <> <Badge tooltip={`Started again from run ${row.retry_of}`}>Retry</Badge></> : null}</> },
          { key: 'started_at', label: 'Started', width: 170, format: (v) => formatDateTime(v) },
          { key: 'duration_ms', label: 'Took', align: 'right', width: 100, render: (row) => <span className="num">{duration(row.duration_ms)}</span> },
          { key: 'started_by', label: 'By', width: 160, format: (v) => v || 'System' },
        ]}
        rows={rows}
        actionsAlwaysVisible
        rowActions={canRun ? (row) => (row.can_retry
          ? <IconButton size="sm" icon={RotateCw} label={`Try run ${row.id} again`} disabled={busy || retry.isPending} aria-busy={(retry.isPending && retry.variables === row.id) || undefined} onClick={() => retry.mutate(row.id)} />
          : null) : undefined}
      />
      {lastReopen ? (
        <p className="processing-quiet processing-quiet--foot">
          Last reopened on {formatDateTime(lastReopen.reopened_at)} by {lastReopen.reopened_by_name || 'someone'}, from {formatDate(lastReopen.business_date)}: {lastReopen.reason}
        </p>
      ) : null}
    </Card>
  );
}
