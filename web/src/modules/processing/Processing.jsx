import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, ErrorState, Field, PageHeader, StatusBadge, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import './processing.css';

export const REFRESH_MS = 2000;
const PHASES = [{ id: 'start_of_day', label: 'Start of day' }, { id: 'end_of_day', label: 'End of day' }];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_STATUS = { done: 'processed', failed: 'failed', partial: 'partly run', running: 'running', not_run: 'not run' };

const utc = (s) => new Date(`${s}T00:00:00Z`);
function shiftDate(s, days) {
  const d = utc(s);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "0.4 s", "42 s", "3 min 05 s". A dash until the step has run. */
export function formatStepDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

// Ochre is kept for approvals: a step that has not run, or is running, is neutral.
export function StepStatus({ status }) {
  if (status === 'done') return <StatusBadge status="done" tone="good" label="Done" />;
  if (status === 'failed') return <StatusBadge status="failed" />;
  if (status === 'skipped') return <StatusBadge status="skipped" tone="neutral" label="Skipped" />;
  if (status === 'running') return <StatusBadge status="running" tone="neutral" label="Running" />;
  return <StatusBadge status="pending" tone="neutral" label="Not run" />;
}

/** The lines behind a step's one-line summary: warnings first, then the items that had a problem. */
export function detailLines(summary) {
  if (!summary) return [];
  const lines = [];
  for (const w of summary.warnings || []) {
    // Warnings name a security, or (from the orders and alerts steps) a systematic plan or an alert rule.
    const name = [w.security_code, w.security_name].filter(Boolean).join(' ')
      || (w.rule_name ? `Alert rule ${w.rule_name}` : w.rule_id ? `Alert rule ${w.rule_id}` : w.plan_id ? `Systematic plan ${w.plan_id}` : 'Item');
    if (w.reason) lines.push(`${name}: ${w.reason}`);
    else lines.push(`${name}: ${w.last_price_date ? `last price ${formatDate(w.last_price_date)}` : 'no price at all'}`);
  }
  for (const item of summary.items || []) {
    for (const e of item.errors || []) {
      const what = item.security_code || (item.corporate_action_id ? `Corporate action ${item.corporate_action_id}` : 'Item');
      lines.push(`${what}${e.account_id ? `, account ${e.account_id}` : ''}: ${e.error}`);
    }
  }
  for (const f of summary.failed && Array.isArray(summary.failed) ? summary.failed : []) lines.push(`Account ${f.account_id}: ${f.error}`);
  return lines;
}

function Summary({ step }) {
  const [open, setOpen] = useState(false);
  const lines = detailLines(step.summary);
  const text = step.summary?.text;
  if (!text && !step.error) return <span className="muted">{step.status === 'running' ? 'Working' : '—'}</span>;
  return (
    <div>
      {text ? <span>{text}</span> : null}
      {step.error ? <span className="processing__error">{step.error}</span> : null}
      {lines.length ? (
        <>
          {' '}
          <Button variant="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide the list' : `Show the list (${lines.length})`}
          </Button>
          {open ? <ul className="processing__details">{lines.map((line) => <li key={line}>{line}</li>)}</ul> : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * Daily processing: the checklist of start-of-day and end-of-day steps for one business date,
 * with running the day, a range of days, or one step again.
 */
export function Processing() {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canRun = hasRole(user, 'admin', 'operations');
  // Empty until the user picks one: the server then answers for the day after the processing date.
  const [picked, setPicked] = useState('');
  const [rangeOpen, setRangeOpen] = useState(false);
  const [range, setRange] = useState({ from: '', to: '' });
  const [failure, setFailure] = useState(null);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['processing'] });
    queryClient.invalidateQueries({ queryKey: ['meta', 'context'] });
  };
  const onError = (title) => (error) => { setFailure({ title, message: errorMessage(error) }); invalidate(); };

  const runDay = useMutation({
    mutationFn: (date) => api.post('/processing/run', { date }),
    onSuccess: (out) => {
      setFailure(null);
      invalidate();
      if (out.status === 'done') toast.success(`${formatDate(out.date)} processed`);
      else toast.error(`Processing stopped: ${out.error}`);
    },
    onError: onError('The day was not run'),
  });
  const runStep = useMutation({
    mutationFn: ({ date, step }) => api.post(`/processing/steps/${step}/run`, { date }),
    onSuccess: (out, { label }) => {
      setFailure(null);
      invalidate();
      if (out.status === 'failed') toast.error(`${label} failed: ${out.error}`);
      else toast.success(`${label}: ${out.status === 'skipped' ? 'skipped' : 'done'}`);
    },
    onError: onError('The step was not run'),
  });
  const runRange = useMutation({
    mutationFn: (body) => api.post('/processing/run-range', body),
    onSuccess: (out) => {
      setFailure(null);
      setRangeOpen(false);
      invalidate();
      const done = out.days.filter((d) => d.status === 'done').length;
      const stopped = out.days.find((d) => d.status === 'failed');
      if (stopped) {
        setPicked(stopped.date);
        toast.error(`Processing stopped on ${formatDate(stopped.date)}: ${stopped.error}`);
      } else toast.success(`${done} ${done === 1 ? 'day' : 'days'} processed`);
    },
    onError: (error) => { setRangeOpen(false); onError('The range was not run')(error); },
  });
  const busy = runDay.isPending || runStep.isPending || runRange.isPending;

  const status = useQuery({
    queryKey: ['processing', 'status', picked],
    queryFn: () => api.get('/processing/status', { date: picked }),
    // Keep the last checklist on screen while another day loads, so the page does not jump.
    placeholderData: keepPreviousData,
    // Live while anything is running, here or started by someone else.
    refetchInterval: (query) => (busy || query.state.data?.running || (query.state.data?.steps || []).some((s) => s.status === 'running') ? REFRESH_MS : false),
  });
  const date = picked || status.data?.date || '';
  const calendarRange = date ? { from: shiftDate(date, -16), to: shiftDate(date, 4) } : null;
  const calendar = useQuery({
    queryKey: ['processing', 'calendar', calendarRange],
    queryFn: () => api.get('/processing/calendar', calendarRange),
    enabled: Boolean(calendarRange),
    placeholderData: keepPreviousData,
    refetchInterval: busy ? REFRESH_MS : false,
  });

  const data = status.data;
  const steps = data?.steps || [];
  const done = steps.filter((s) => ['done', 'skipped'].includes(s.status)).length;
  const openRange = () => {
    setRange({ from: data?.next_date || date, to: date > (data?.next_date || '') ? date : data?.next_date || date });
    setRangeOpen(true);
  };

  return (
    <>
      <PageHeader
        title="Daily processing"
        description={data?.processing_date ? `Processed up to ${formatDate(data.processing_date)}. Each step can be run again safely.` : 'Each step can be run again safely.'}
        actions={canRun ? (
          <>
            <Button onClick={openRange} disabled={busy || !date}>Run from … to …</Button>
            <Button variant="primary" onClick={() => runDay.mutate(date)} busy={runDay.isPending} disabled={!date || (busy && !runDay.isPending)}>Run day</Button>
          </>
        ) : null}
      />
      <div className="stack-lg">
        <Toolbar>
          <DateInput aria-label="Business date" value={date} onChange={(value) => setPicked(value)} />
          {data?.next_date && date !== data.next_date ? <Button variant="quiet" onClick={() => setPicked('')}>Go to the next day to process</Button> : null}
          <ToolbarSpacer />
          {data ? <span className="muted" role="status">{data.running || busy ? 'Running. This page refreshes every 2 seconds.' : `${done} of ${steps.length} steps finished`}</span> : null}
        </Toolbar>

        {calendar.data ? (
          <nav aria-label="Recent days">
            <ol className="processing__calendar">
              {calendar.data.days.map((day) => {
                const closed = !day.business_day;
                const label = `${formatDate(day.date)}, ${closed ? day.holiday || 'weekend' : DAY_STATUS[day.status] || day.status}`;
                return (
                  <li key={day.date}>
                    <button
                      type="button"
                      className={['processing__day', `processing__day--${closed && day.status === 'not_run' ? 'closed' : day.status}`, day.date === date && 'is-selected'].filter(Boolean).join(' ')}
                      aria-label={label}
                      aria-current={day.date === date ? 'date' : undefined}
                      title={label}
                      onClick={() => setPicked(day.date)}
                    >
                      <span className="processing__day-name">{WEEKDAYS[utc(day.date).getUTCDay()]}</span>
                      <span>{Number(day.date.slice(8))}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <p className="muted processing__legend">A green edge is a day fully processed, brick a day that stopped on a failure. Greyed days are weekends and holidays.</p>
          </nav>
        ) : null}

        {failure ? (
          <p className="processing__notice processing__notice--error" role="alert">
            <strong>{failure.title}.</strong> {failure.message}
          </p>
        ) : null}
        {data && !data.is_business_day ? (
          <p className="processing__notice">{formatDate(data.date)} is {data.holiday ? `a holiday (${data.holiday})` : 'a weekend'}. It is skipped when a range is run; run it by hand only if you mean to.</p>
        ) : null}

        {status.error ? <ErrorState error={status.error} onRetry={status.refetch} /> : PHASES.map((phase) => (
          <section key={phase.id} aria-label={phase.label}>
            <h2 className="processing__phase">{phase.label}</h2>
            <DataTable
              maxHeight="none"
              columns={[
                { key: 'label', label: 'Step' },
                { key: 'status', label: 'Status', width: 120, render: (step) => <StepStatus status={step.status} /> },
                { key: 'duration_ms', label: 'Duration', align: 'right', width: 110, render: (step) => <span className="num">{formatStepDuration(step.duration_ms)}</span> },
                { key: 'summary', label: 'Summary', render: (step) => <Summary step={step} /> },
                ...(canRun ? [{
                  key: 'actions', label: '', align: 'right', width: 110,
                  render: (step) => (
                    <Button size="sm" disabled={busy} busy={runStep.isPending && runStep.variables?.step === step.step}
                      aria-label={`${step.status === 'pending' ? 'Run step' : 'Rerun step'}: ${step.label}`}
                      onClick={() => runStep.mutate({ date, step: step.step, label: step.label })}>
                      {step.status === 'pending' ? 'Run step' : 'Rerun step'}
                    </Button>
                  ),
                }] : []),
              ]}
              rows={steps.filter((s) => s.phase === phase.id)}
              rowKey="step"
              loading={status.isPending}
            />
          </section>
        ))}
      </div>

      <Dialog
        open={rangeOpen}
        onClose={() => setRangeOpen(false)}
        title="Run a range of days"
        size="sm"
        footer={
          <>
            <Button onClick={() => setRangeOpen(false)} disabled={runRange.isPending}>Cancel</Button>
            <Button variant="primary" busy={runRange.isPending} disabled={!range.from || !range.to || range.from > range.to} onClick={() => runRange.mutate(range)}>Run these days</Button>
          </>
        }
      >
        <p>Every business day in the range is run in order. Weekends and holidays are skipped, and the run stops at the first day that fails.</p>
        <div className="processing__range">
          <Field label="From"><DateInput value={range.from} max={range.to || undefined} onChange={(from) => setRange((r) => ({ ...r, from }))} /></Field>
          <Field label="To"><DateInput value={range.to} min={range.from || undefined} onChange={(to) => setRange((r) => ({ ...r, to }))} /></Field>
        </div>
      </Dialog>
    </>
  );
}
