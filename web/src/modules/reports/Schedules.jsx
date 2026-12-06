import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { CalendarClock, FileText, History, Package, Play, Plus, Repeat, Trash2 } from 'lucide-react';
import { humanize } from '../../lib/format.js';
import { Badge, Banner, Button, ConfirmDialog, DataTable, Dialog, Field, FormGrid, IconButton, NumberInput, PageHeader, SegmentedControl, Select, StatusBadge, Switch, TextInput, useToast } from '../../ui';
import { exactTime, relativeTime } from '../admin/relativeTime.js';
import { coverageParams } from './CoverageOverride.jsx';
import { allReports, describeFrequency, FORMAT_LABELS, formatSize, SCHEDULE_ROLES, useCatalogue, WEEKDAY_OPTIONS } from './reportApi.js';
import './reports.css';
import { usePermission } from '../../lib/permissions.js';

const FREQUENCIES = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' },
  { value: 'quarterly', label: 'Every quarter' },
];
const OUTPUTS = [
  { value: 'merged', label: 'One PDF' },
  { value: 'per_account', label: 'One PDF per account' },
];

/** What a schedule has produced so far: every file and every failed attempt, newest first. */
export function ScheduleHistory({ schedule, onClose }) {
  const runs = useQuery({ queryKey: ['reports', 'schedule-runs', schedule.id], queryFn: () => api.get(`/report-schedules/${schedule.id}/runs`) });
  const totals = runs.data?.totals;
  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      flush
      title={`Runs of ${schedule.name}`}
      description={totals ? `${totals.done} produced, ${totals.failed} failed. The files are in Generated reports.` : 'Every file and every failed attempt, newest first.'}
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {runs.data?.attempts ? (
        <Banner tone="warning" title="Trying again">
          The last attempt failed. It will be tried again {runs.data.next_run_at ? relativeTime(runs.data.next_run_at) : 'shortly'} (attempt {runs.data.attempts + 1}).
        </Banner>
      ) : null}
      <DataTable
        caption={`Runs of ${schedule.name}`}
        columns={[
          { key: 'started_at', label: 'Started', width: 170, render: (row) => <span title={exactTime(row.started_at)}>{relativeTime(row.started_at)}</span> },
          { key: 'status', label: 'Result', width: 110, render: (row) => (row.status === 'done' ? <Badge tone="positive">Produced</Badge> : row.status === 'failed' ? <Badge tone="negative">Failed</Badge> : <Badge>Running</Badge>) },
          { key: 'title', label: 'Report' },
          { key: 'coverage_label', label: 'Coverage', width: 150 },
          { key: 'file_size', label: 'Size', width: 90, format: (v) => formatSize(v) },
          { key: 'error', label: 'What went wrong', render: (row) => row.error || '' },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        empty={{ icon: History, title: 'Nothing produced yet', description: 'This schedule has not run so far.' }}
      />
    </Dialog>
  );
}

function ScheduleDialog({ reports, packs, onClose, onSaved }) {
  const toast = useToast();
  const coverage = useCoverage();
  const [v, setV] = useState({ name: '', what: 'report', report_code: '', report_pack_id: '', frequency: 'monthly', run_day: '1', format: 'pdf', output: 'merged' });
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((cur) => ({ ...cur, ...patch }));

  const save = useMutation({
    mutationFn: (body) => api.post('/report-schedules', body),
    onSuccess: () => {
      toast.success('Report schedule saved');
      onSaved();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    const problems = {};
    if (!v.name.trim()) problems.name = 'Enter a name.';
    if (v.what === 'report' && !v.report_code) problems.report_code = 'Choose a report.';
    if (v.what === 'pack' && !v.report_pack_id) problems.report_pack_id = 'Choose a pack.';
    if (v.frequency !== 'daily' && v.frequency !== 'weekly' && !(Number(v.run_day) >= 1 && Number(v.run_day) <= 31)) problems.run_day = 'Enter a day from 1 to 31.';
    setErrors(problems);
    if (Object.keys(problems).length) return;
    save.mutate({
      name: v.name.trim(),
      ...(v.what === 'report' ? { report_code: v.report_code, format: v.format } : { report_pack_id: v.report_pack_id, output: v.output }),
      ...coverageParams(coverage),
      frequency: v.frequency,
      run_day: v.frequency === 'daily' ? null : Number(v.run_day),
    });
  };

  return (
    <Dialog open onClose={onClose} title="New report schedule" size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" form="reports-schedule-form" variant="primary" busy={save.isPending}>Save report schedule</Button></>}>
      <form id="reports-schedule-form" className="stack" onSubmit={submit} noValidate>
        <Banner tone="neutral">
          Runs for <strong>{coverage.scope_label}</strong>, the coverage in the top bar, with each report&apos;s default dates on the day it runs.
        </Banner>
        <FormGrid columns={2}>
          <Field label="Name" required error={errors.name} span="full"><TextInput value={v.name} onChange={(name) => set({ name })} /></Field>
          <Field label="Run">
            <SegmentedControl aria-label="Run" value={v.what} onChange={(what) => set({ what: what || 'report' })} options={[{ value: 'report', label: 'A single report' }, { value: 'pack', label: 'A report pack' }]} />
          </Field>
          {v.what === 'report' ? (
            <Field label="Report" required error={errors.report_code}>
              <Select value={v.report_code} onChange={(report_code) => set({ report_code })} placeholder="Choose one" options={reports.map((r) => ({ value: r.code, label: `${r.category}: ${r.name}` }))} />
            </Field>
          ) : (
            <Field label="Report pack" required error={errors.report_pack_id}>
              <Select value={v.report_pack_id} onChange={(report_pack_id) => set({ report_pack_id })} placeholder="Choose one" options={packs.map((p) => ({ value: p.id, label: p.name }))} />
            </Field>
          )}
          <Field label="How often" required error={errors.frequency}>
            <Select value={v.frequency} onChange={(frequency) => set({ frequency: frequency || 'monthly', run_day: '1' })} options={FREQUENCIES} />
          </Field>
          {v.frequency === 'weekly' ? (
            <Field label="Day of the week" required error={errors.run_day}>
              <Select value={Number(v.run_day)} onChange={(day) => set({ run_day: String(day === '' ? 1 : day) })} options={WEEKDAY_OPTIONS} />
            </Field>
          ) : null}
          {v.frequency === 'monthly' || v.frequency === 'quarterly' ? (
            <Field label="Day of the month" required error={errors.run_day}
              help={v.frequency === 'quarterly' ? 'In January, April, July and October. 29 to 31 run on the last day of a shorter month.' : '29 to 31 run on the last day of a shorter month.'}>
              <NumberInput integer allowNegative={false} value={v.run_day} onChange={(run_day) => set({ run_day })} />
            </Field>
          ) : null}
          {v.what === 'report' ? (
            <Field label="File format" error={errors.format}>
              <SegmentedControl aria-label="File format" value={v.format} onChange={(format) => set({ format: format || 'pdf' })} options={Object.entries(FORMAT_LABELS).map(([value, label]) => ({ value, label }))} />
            </Field>
          ) : (
            <Field label="Output" error={errors.output}>
              <SegmentedControl aria-label="Output" value={v.output} onChange={(output) => set({ output: output || 'merged' })} options={OUTPUTS} />
            </Field>
          )}
        </FormGrid>
      </form>
    </Dialog>
  );
}

const FREQUENCY_LABELS = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly' };

/** The part of a frequency the badge does not say: 'Monday', 'Day 5'. */
export function frequencyDetail({ frequency, run_day: day }) {
  if (frequency === 'weekly') return WEEKDAY_OPTIONS[Number(day)]?.label || '';
  if (frequency === 'monthly') return `Day ${day}`;
  if (frequency === 'quarterly') return `Day ${day} of Jan, Apr, Jul, Oct`;
  return '';
}

export function Schedules() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const catalogue = useCatalogue();
  const canWrite = hasRole(user, SCHEDULE_ROLES);
  // Running every due schedule is firm-wide work: refused to users limited to some clients.
  const canRunDue = usePermission('reports.schedules.runDue');
  const [creating, setCreating] = useState(false);
  const [asking, setAsking] = useState(null);
  const [history, setHistory] = useState(null);

  const schedules = useQuery({ queryKey: ['reports', 'schedules'], queryFn: () => api.get('/report-schedules') });
  const packs = useQuery({ queryKey: ['reports', 'packs'], queryFn: () => api.get('/report-packs') });
  const reload = () => queryClient.invalidateQueries({ queryKey: ['reports', 'schedules'] });
  const onError = (error) => toast.error(errorMessage(error));

  const toggle = useMutation({
    mutationFn: (row) => api.post(`/report-schedules/${row.id}/${row.active ? 'pause' : 'resume'}`),
    onSuccess: (data) => {
      toast.success(data.active ? 'Report schedule resumed' : 'Report schedule paused');
      reload();
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (row) => api.del(`/report-schedules/${row.id}`),
    onSuccess: () => {
      toast.success('Report schedule deleted');
      setAsking(null);
      reload();
    },
    onError,
  });
  const runDue = useMutation({
    mutationFn: () => api.post('/report-schedules/run-due'),
    onSuccess: (data) => {
      if (!data.due) toast.info('No schedule is due yet');
      else if (!data.failed && data.retrying) toast.info(`${data.retrying} ${data.retrying === 1 ? 'schedule' : 'schedules'} failed and will be tried again shortly; ${data.succeeded} ran.`);
      else if (data.failed) toast.error(`${data.succeeded} of ${data.due} due schedules ran; ${data.failed} failed. Open the Jobs screen for the reasons.`);
      else toast.success(`${data.succeeded} due ${data.succeeded === 1 ? 'schedule' : 'schedules'} run`);
      reload();
      queryClient.invalidateQueries({ queryKey: ['reports', 'runs'] });
    },
    onError,
  });

  const newButton = <Button variant="primary" icon={Plus} onClick={() => setCreating(true)} disabled={!catalogue.data}>New report schedule</Button>;
  return (
    <>
      <PageHeader
        title="Report schedules"
        description="Reports and packs that run by themselves. The files are kept in Generated reports."
        actions={canWrite ? (
          <>
            <Button icon={Play} onClick={() => runDue.mutate()} busy={runDue.isPending} disabledReason={canRunDue.reason}>Run due schedules now</Button>
            {newButton}
          </>
        ) : null}
      />
      <DataTable
        caption="Report schedules"
        columns={[
          {
            key: 'name', label: 'Schedule',
            render: (row) => (
              <span className="reports-file">
                {row.report_pack_id
                  ? <Package className="reports-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                  : <FileText className="reports-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />}
                <span className="reports-file__text">
                  <span className="reports-file__title">{row.name}</span>
                  <span className="reports-file__sub">{row.report_pack_id ? `Pack: ${row.pack_name}` : row.report_name}</span>
                </span>
              </span>
            ),
          },
          { key: 'coverage_label', label: 'Coverage', width: 150 },
          {
            key: 'frequency', label: 'Frequency', width: 230,
            render: (row) => (
              <span className="reports-frequency" title={describeFrequency(row)}>
                <Badge tone="info" icon={Repeat}>{FREQUENCY_LABELS[row.frequency] || humanize(row.frequency)}</Badge>
                <span>{frequencyDetail(row)}</span>
              </span>
            ),
          },
          { key: 'format', label: 'Format', width: 80, format: (v) => FORMAT_LABELS[v] || v },
          {
            key: 'last_run_at', label: 'Last run', width: 170,
            render: (row) => (row.last_run_at ? (
              <span className="reports-lastrun" title={row.last_error || exactTime(row.last_run_at)}>
                {relativeTime(row.last_run_at)}
                {row.last_status === 'failed' ? <Badge tone="negative">Failed</Badge> : null}
                {row.last_status === 'retrying' ? <Badge tone="warning">Trying again</Badge> : null}
              </span>
            ) : <span className="reports-quiet">Not run yet</span>),
          },
          { key: 'next_run_at', label: 'Next run', width: 130, render: (row) => (row.next_run_at ? <span title={exactTime(row.next_run_at)}>{relativeTime(row.next_run_at)}</span> : '—') },
          {
            key: 'active', label: 'Status', width: 130,
            render: (row) => (canWrite ? (
              <span className="reports-toggle">
                <Switch checked={Boolean(row.active)} onChange={() => toggle.mutate(row)} disabled={toggle.isPending && toggle.variables?.id === row.id} aria-label={`Run ${row.name} on schedule`} />
                <span>{row.active ? 'Active' : 'Paused'}</span>
              </span>
            ) : <StatusBadge status={row.active ? 'active' : 'paused'} />),
          },
        ]}
        rows={schedules.data?.rows}
        loading={schedules.isPending}
        error={schedules.error}
        onRetry={schedules.refetch}
        rowActions={(row) => (
          <>
            <IconButton size="sm" icon={History} label={`Runs of ${row.name}`} onClick={() => setHistory(row)} />
            {canWrite ? <IconButton size="sm" icon={Trash2} label={`Delete ${row.name}`} onClick={() => setAsking(row)} /> : null}
          </>
        )}
        empty={{
          icon: CalendarClock,
          title: 'No report schedules yet',
          description: canWrite ? 'Create one to have a report or a pack produced every day, week, month or quarter.' : 'Ask an operations user to set one up.',
          action: canWrite ? newButton : undefined,
        }}
      />
      {creating ? (
        <ScheduleDialog
          reports={allReports(catalogue.data)}
          packs={packs.data?.rows || []}
          onClose={() => setCreating(false)}
          onSaved={() => { setCreating(false); reload(); }}
        />
      ) : null}
      {history ? <ScheduleHistory schedule={history} onClose={() => setHistory(null)} /> : null}
      <ConfirmDialog
        open={Boolean(asking)}
        title="Delete this report schedule?"
        message={asking ? `"${asking.name}" stops running. Files it already produced stay in the library.` : ''}
        confirmLabel="Delete schedule" cancelLabel="Keep schedule" destructive
        busy={remove.isPending} onConfirm={() => remove.mutate(asking)} onCancel={() => setAsking(null)}
      />
    </>
  );
}
