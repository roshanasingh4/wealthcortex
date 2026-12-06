import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarRange, ChevronDown, Circle, CircleCheck, CircleSlash, CircleX, LoaderCircle, LockOpen, MoreHorizontal, Play, RotateCw, SkipForward, Sunrise, Sunset } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Badge, Banner, Button, Card, DateInput, Dialog, DropdownMenu, ErrorState, Field, IconButton, MenuItem, PageHeader, Skeleton, StatusBadge, Tooltip, cx, useToast } from '../../ui';
import './processing.css';
import { usePermission } from '../../lib/permissions.js';
import { CloseChecks, LateEntries, ReopenDialog, RunHistory } from './Closing.jsx';

export const REFRESH_MS = 2000;
const PHASES = [{ id: 'start_of_day', label: 'Start of day', icon: Sunrise }, { id: 'end_of_day', label: 'End of day', icon: Sunset }];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_STATUS = { done: 'processed', failed: 'failed', partial: 'partly run', running: 'running', not_run: 'not run' };
const LEGEND = [['done', 'Processed'], ['failed', 'Failed'], ['partial', 'Partly run'], ['not_run', 'Not run'], ['closed', 'Weekend or holiday']];
const STEP_STATUS = {
  done: { label: 'Done', icon: CircleCheck },
  failed: { label: 'Failed', icon: CircleX },
  skipped: { label: 'Skipped', icon: CircleSlash },
  running: { label: 'Running', icon: LoaderCircle },
  pending: { label: 'Not run', icon: Circle },
};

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

/** The state of one step as an icon with its name: a tick, a spinner, a cross, a slash or an empty circle. */
export function StepStatus({ status }) {
  const key = STEP_STATUS[status] ? status : 'pending';
  const { label, icon: Icon } = STEP_STATUS[key];
  return (
    <span className={`processing-status processing-status--${key}`} title={label}>
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      <span className="visually-hidden">{label}</span>
    </span>
  );
}

/** The lines behind a step's one-line summary: warnings first, then the items that had a problem. */
export function detailLines(summary) {
  if (!summary) return [];
  const lines = [];
  for (const w of summary.warnings || []) {
    // Warnings name a security, or (from the orders and alerts steps) a systematic plan or an alert rule.
    // (and, from the close of the day, a check that found something).
    const name = [w.security_code, w.security_name].filter(Boolean).join(' ') || w.label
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

const Spinning = (props) => <LoaderCircle {...props} className="processing-spin" />;

/** One step of the checklist: status, label, summary, duration, and the controls to expand and run it. */
function Step({ step, canRun, busy, running, onRun }) {
  const [open, setOpen] = useState(false);
  const lines = detailLines(step.summary);
  const text = step.summary?.text;
  const verb = step.status === 'pending' ? 'Run step' : 'Rerun step';
  return (
    <li className={cx('processing-step', `processing-step--${step.status}`)}>
      <StepStatus status={step.status} />
      <span className="processing-step__label">{step.label}</span>
      <div className="processing-step__summary">
        {text ? <span>{text}</span> : null}
        {!text && !step.error && step.status === 'running' ? <span>Working</span> : null}
        {lines.length ? (
          <button type="button" className="processing-step__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {lines.length} {lines.length === 1 ? 'detail' : 'details'}
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
        {step.error ? <span className="processing-step__error">{step.error}</span> : null}
      </div>
      <span className="processing-step__duration">{formatStepDuration(step.duration_ms)}</span>
      {canRun ? (
        <span className="processing-step__run">
          <Tooltip content={verb} side="left">
            <IconButton size="sm" tooltip={false} icon={running ? Spinning : step.status === 'pending' ? Play : RotateCw} label={`${verb}: ${step.label}`}
              disabled={busy} aria-busy={running || undefined} onClick={onRun} />
          </Tooltip>
        </span>
      ) : null}
      {open && lines.length ? <ul className="processing-step__details">{lines.map((line) => <li key={line}>{line}</li>)}</ul> : null}
    </li>
  );
}

function DayBadge({ data, running }) {
  if (running) return <StatusBadge status="running" />;
  if (data.status === 'done') return <StatusBadge status="done" label="Processed" />;
  if (data.status === 'failed') return <StatusBadge status="failed" />;
  if (data.status === 'partial') return <StatusBadge status="partial" label="Partly run" />;
  if (!data.is_business_day) return <Badge>{data.holiday ? 'Holiday' : 'Weekend'}</Badge>;
  return <StatusBadge status="not_started" label="Not started" />;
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
  // Processing covers every client: an operations user limited to some clients is refused (403).
  const runPermission = usePermission('processing.run');
  // The close checks, late entries and run history count and name the whole firm's work.
  const wholeFirm = usePermission('admin.jobs').allowed;
  const isAdmin = hasRole(user, 'admin');
  const [reopenOpen, setReopenOpen] = useState(false);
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

  // Keep the chosen day in view when the strip is wider than the screen.
  const stripRef = useRef(null);
  const days = calendar.data?.days;
  useEffect(() => {
    const strip = stripRef.current;
    const chosen = strip?.querySelector('[aria-current="date"]');
    if (chosen) strip.scrollLeft = chosen.offsetLeft - strip.offsetLeft - (strip.clientWidth - chosen.offsetWidth) / 2;
  }, [date, days]);

  const data = status.data;
  const steps = data?.steps || [];
  const finished = (list) => list.filter((s) => ['done', 'skipped'].includes(s.status)).length;
  const done = finished(steps);
  const running = Boolean(data?.running || busy);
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
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} variant="secondary" label="More ways to run" disabled={busy || !date || !runPermission.allowed} />}>
              <MenuItem icon={CalendarRange} onSelect={openRange}>Run a range of days…</MenuItem>
              {isAdmin && data?.processing_date ? <MenuItem icon={LockOpen} onSelect={() => setReopenOpen(true)}>Reopen a closed day…</MenuItem> : null}
            </DropdownMenu>
            <Button variant="primary" icon={Play} onClick={() => runDay.mutate(date)} busy={runDay.isPending} disabled={!date || (busy && !runDay.isPending)} disabledReason={runPermission.reason}>Run day</Button>
          </>
        ) : null}
      />
      <div className="processing">
        <Card className="processing-day">
          <div className="processing-day__head">
            <div className="processing-day__titles">
              <div className="processing-day__titleline">
                {date ? <h2 className="processing-day__date">{WEEKDAY_NAMES[utc(date).getUTCDay()]}, {formatDate(date)}</h2> : <Skeleton width={220} height={20} />}
                {data ? <DayBadge data={data} running={running} /> : null}
              </div>
              {data ? (
                <p className="processing-day__note" role="status">{running ? 'Running. This page refreshes every 2 seconds.' : `${done} of ${steps.length} steps finished`}</p>
              ) : <Skeleton width={150} height={12} />}
            </div>
            <div className="processing-day__controls">
              {data?.next_date && date !== data.next_date ? <Button variant="ghost" icon={SkipForward} onClick={() => setPicked('')}>Go to the next day to process</Button> : null}
              <span className="processing-day__picker"><DateInput aria-label="Business date" value={date} onChange={(value) => setPicked(value)} /></span>
            </div>
          </div>
          {steps.length ? (
            <div className="processing-day__bar" aria-hidden="true">
              {steps.map((s) => <span key={s.step} className={`processing-day__seg processing-day__seg--${s.status}`} />)}
            </div>
          ) : null}

          {calendar.data ? (
            <div className="processing-days">
              <nav aria-label="Recent days" ref={stripRef}>
                <ol className="processing-days__list">
                  {calendar.data.days.map((day) => {
                    const closed = !day.business_day;
                    const label = `${formatDate(day.date)}, ${closed ? day.holiday || 'weekend' : DAY_STATUS[day.status] || day.status}`;
                    const first = Number(day.date.slice(8)) === 1;
                    return (
                      <li key={day.date} className={first ? 'processing-days__month' : undefined}>
                        <Tooltip content={label} side="top">
                          <button
                            type="button"
                            className={cx('processing-daybtn', `processing-daybtn--${closed && day.status === 'not_run' ? 'closed' : day.status}`, closed && 'is-closed', day.date === date && 'is-selected')}
                            aria-label={label}
                            aria-current={day.date === date ? 'date' : undefined}
                            onClick={() => setPicked(day.date)}
                          >
                            <span className="processing-daybtn__name">{WEEKDAYS[utc(day.date).getUTCDay()].slice(0, 2)}</span>
                            <span className="processing-daybtn__num">{Number(day.date.slice(8))}</span>
                            <span className="processing-dot" />
                          </button>
                        </Tooltip>
                      </li>
                    );
                  })}
                </ol>
              </nav>
              <ul className="processing-legend" aria-label="What the dots mean">
                {LEGEND.map(([key, label]) => (
                  <li key={key} className={`processing-daybtn--${key}`}><span className="processing-dot" aria-hidden="true" />{label}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>

        {failure ? <Banner className="processing-banner" tone="error" title={`${failure.title}.`}>{failure.message}</Banner> : null}
        <LateEntries enabled={wholeFirm} canRun={canRun} disabledReason={runPermission.reason} busy={busy} />
        {data && !data.is_business_day ? (
          <Banner className="processing-banner" tone="neutral">{formatDate(data.date)} is {data.holiday ? `a holiday (${data.holiday})` : 'a weekend'}. It is skipped when a range is run; run it by hand only if you mean to.</Banner>
        ) : null}

        {status.error ? <ErrorState error={status.error} onRetry={status.refetch} /> : PHASES.map((phase) => {
          const list = steps.filter((s) => s.phase === phase.id);
          return (
            <Card key={phase.id} title={phase.label} icon={phase.icon} flush className="processing-phase"
              actions={list.length ? <span className="processing-phase__count">{finished(list)} of {list.length}</span> : null}>
              {status.isPending ? (
                <ul className="processing-steps" aria-hidden="true">
                  {[62, 44, 70, 52, 58].map((width) => (
                    <li key={width} className="processing-step">
                      <Skeleton circle width={16} />
                      <Skeleton width={`${width}%`} height={12} />
                      <Skeleton width="40%" height={12} />
                      <Skeleton width={36} height={12} style={{ justifySelf: 'end' }} />
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="processing-steps">
                  {list.map((step) => (
                    <Step key={step.step} step={step} canRun={canRun} busy={busy}
                      running={runStep.isPending && runStep.variables?.step === step.step}
                      onRun={() => runStep.mutate({ date, step: step.step, label: step.label })} />
                  ))}
                </ul>
              )}
            </Card>
          );
        })}
        {status.error ? null : <CloseChecks date={date} enabled={wholeFirm} closed={Boolean(data?.closed)} />}
        <RunHistory enabled={wholeFirm} canRun={canRun && runPermission.allowed} busy={busy} />
      </div>
      <ReopenDialog open={reopenOpen} onClose={() => setReopenOpen(false)} processingDate={data?.processing_date} />

      <Dialog
        open={rangeOpen}
        onClose={() => setRangeOpen(false)}
        title="Run a range of days"
        description="Every business day in the range is run in order. Weekends and holidays are skipped, and the run stops at the first day that fails."
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRangeOpen(false)} disabled={runRange.isPending}>Cancel</Button>
            <Button variant="primary" busy={runRange.isPending} disabled={!range.from || !range.to || range.from > range.to} onClick={() => runRange.mutate(range)}>Run these days</Button>
          </>
        }
      >
        <div className="processing-range">
          <Field label="From"><DateInput value={range.from} max={range.to || undefined} onChange={(from) => setRange((r) => ({ ...r, from }))} /></Field>
          <Field label="To"><DateInput value={range.to} min={range.from || undefined} onChange={(to) => setRange((r) => ({ ...r, to }))} /></Field>
        </div>
      </Dialog>
    </>
  );
}
