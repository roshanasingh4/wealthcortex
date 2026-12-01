import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDateTime } from '../../lib/format.js';
import { Button, ConfirmDialog, DataTable, Dialog, Field, FormGrid, NumberInput, PageHeader, Select, StatusBadge, TextInput, useToast } from '../../ui';
import { coverageParams } from './CoverageOverride.jsx';
import { allReports, describeFrequency, FORMAT_LABELS, SCHEDULE_ROLES, useCatalogue, WEEKDAY_OPTIONS } from './reportApi.js';
import './reports.css';

const FREQUENCIES = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' },
  { value: 'quarterly', label: 'Every quarter' },
];
const OUTPUTS = [
  { value: 'merged', label: 'One PDF for the whole coverage' },
  { value: 'per_account', label: 'One PDF for each account' },
];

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
      footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" form="reports-schedule-form" variant="primary" busy={save.isPending}>Save report schedule</Button></>}>
      <form id="reports-schedule-form" className="stack" onSubmit={submit} noValidate>
        <p className="reports-coverage">Runs for <strong>{coverage.scope_label}</strong>, the coverage in the bar at the top, with each report&apos;s default dates on the day it runs.</p>
        <FormGrid columns={2}>
          <Field label="Name" required error={errors.name} span="full"><TextInput value={v.name} onChange={(name) => set({ name })} /></Field>
          <Field label="Run">
            <Select value={v.what} onChange={(what) => set({ what: what || 'report' })} options={[{ value: 'report', label: 'A single report' }, { value: 'pack', label: 'A report pack' }]} />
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
              <Select value={v.format} onChange={(format) => set({ format: format || 'pdf' })} options={Object.entries(FORMAT_LABELS).map(([value, label]) => ({ value, label }))} />
            </Field>
          ) : (
            <Field label="Output" error={errors.output}>
              <Select value={v.output} onChange={(output) => set({ output: output || 'merged' })} options={OUTPUTS} />
            </Field>
          )}
        </FormGrid>
      </form>
    </Dialog>
  );
}

export function Schedules() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const catalogue = useCatalogue();
  const canWrite = hasRole(user, SCHEDULE_ROLES);
  const [creating, setCreating] = useState(false);
  const [asking, setAsking] = useState(null);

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
      else if (data.failed) toast.error(`${data.succeeded} of ${data.due} due schedules ran; ${data.failed} failed. Open the Jobs screen for the reasons.`);
      else toast.success(`${data.succeeded} due ${data.succeeded === 1 ? 'schedule' : 'schedules'} run`);
      reload();
      queryClient.invalidateQueries({ queryKey: ['reports', 'runs'] });
    },
    onError,
  });

  return (
    <>
      <PageHeader
        title="Report schedules"
        description="Reports and packs that run by themselves. The files are kept in the report library."
        actions={canWrite ? (
          <>
            <Button onClick={() => runDue.mutate()} busy={runDue.isPending}>Run due schedules now</Button>
            <Button variant="primary" onClick={() => setCreating(true)} disabled={!catalogue.data}>New report schedule</Button>
          </>
        ) : null}
      />
      <DataTable
        columns={[
          { key: 'name', label: 'Schedule' },
          { key: 'what', label: 'Runs', render: (row) => (row.report_pack_id ? `Pack: ${row.pack_name}` : row.report_name) },
          { key: 'coverage_label', label: 'Coverage' },
          { key: 'frequency', label: 'How often', render: (row) => describeFrequency(row) },
          { key: 'format', label: 'Format', width: 80, format: (v) => FORMAT_LABELS[v] || v },
          { key: 'active', label: 'Status', width: 110, render: (row) => (row.active ? <StatusBadge status="active" /> : <StatusBadge status="paused" tone="neutral" label="Paused" />) },
          {
            key: 'last_run_at', label: 'Last run', width: 190,
            render: (row) => (row.last_run_at
              ? <span className={row.last_status === 'failed' ? 'num-neg' : undefined} title={row.last_error || undefined}>{formatDateTime(row.last_run_at)}{row.last_status === 'failed' ? ', failed' : ''}</span>
              : 'Not run yet'),
          },
          { key: 'next_run_at', label: 'Next run', width: 170, render: (row) => (row.next_run_at ? formatDateTime(row.next_run_at) : '—') },
          {
            key: 'actions', label: '', align: 'right', width: 170,
            render: (row) => (canWrite ? (
              <span className="reports-row-actions">
                <Button size="sm" onClick={() => toggle.mutate(row)} busy={toggle.isPending && toggle.variables?.id === row.id} aria-label={`${row.active ? 'Pause' : 'Resume'} ${row.name}`}>{row.active ? 'Pause' : 'Resume'}</Button>
                <Button size="sm" variant="quiet" onClick={() => setAsking(row)} aria-label={`Delete ${row.name}`}>Delete</Button>
              </span>
            ) : null),
          },
        ]}
        rows={schedules.data?.rows}
        loading={schedules.isPending}
        error={schedules.error}
        onRetry={schedules.refetch}
        empty={{
          title: 'No report schedules yet',
          description: canWrite ? 'Create one to have a report or a pack produced every day, week, month or quarter.' : 'Ask an operations user to set one up.',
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
