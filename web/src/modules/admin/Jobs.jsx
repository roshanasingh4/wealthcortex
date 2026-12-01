import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime, humanize } from '../../lib/format.js';
import { Button, DataTable, Dialog, KeyValue, PageHeader, StatusBadge } from '../../ui';
import { displayValue } from './auditDiff.js';
import './admin.css';

export const REFRESH_MS = 10000;

/** "42 s", "3 min 05 s", "1 h 02 min". Blank until the run has finished. */
export function formatDuration(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return '';
  const seconds = Math.max(0, Math.round((new Date(finishedAt) - new Date(startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return '';
  const pad = (n) => String(n).padStart(2, '0');
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${pad(seconds % 60)} s`;
  return `${Math.floor(seconds / 3600)} h ${pad(Math.floor((seconds % 3600) / 60))} min`;
}

// Ochre is kept for approvals, so a run in progress is neutral.
export function JobStatus({ status }) {
  if (status === 'done') return <StatusBadge status="done" tone="good" label="Done" />;
  if (status === 'running') return <StatusBadge status="running" tone="neutral" label="Running" />;
  return <StatusBadge status={status} />;
}

function entries(value) {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return [{ label: 'Result', value: displayValue(value) }];
  return Object.entries(value).map(([key, v]) => ({ label: humanize(key), value: displayValue(v) }));
}

function JobDetail({ row }) {
  const summary = entries(row.summary);
  const params = entries(row.params);
  return (
    <div className="stack">
      <KeyValue
        columns={2}
        items={[
          { label: 'Status', value: <JobStatus status={row.status} /> },
          { label: 'Business date', value: formatDate(row.business_date) },
          { label: 'Started', value: formatDateTime(row.started_at) },
          { label: 'Finished', value: row.finished_at ? formatDateTime(row.finished_at) : 'Still running' },
          { label: 'Duration', value: formatDuration(row.started_at, row.finished_at) },
          { label: 'Started by', value: row.started_by || 'System' },
        ]}
      />
      {row.error ? (
        <div className="admin-notice admin-notice--error" role="alert">
          <strong>This run failed.</strong>
          <p className="admin-jobs__error">{row.error}</p>
        </div>
      ) : null}
      <section>
        <h3 className="admin-subhead">Summary</h3>
        {summary.length ? <KeyValue columns={1} items={summary} /> : <p className="muted">{row.status === 'running' ? 'The summary appears when the run finishes.' : 'This run did not record a summary.'}</p>}
      </section>
      {params.length ? (
        <section>
          <h3 className="admin-subhead">Run with</h3>
          <KeyValue columns={1} items={params} />
        </section>
      ) : null}
    </div>
  );
}

export function Jobs() {
  const [openId, setOpenId] = useState(null);
  const jobs = useQuery({
    queryKey: ['admin', 'jobs'],
    queryFn: () => api.get('/admin/jobs'),
    // Keep watching while anything is still running; stop once all runs have ended.
    refetchInterval: (query) => ((query.state.data?.rows || []).some((row) => row.status === 'running') ? REFRESH_MS : false),
  });
  const rows = jobs.data?.rows;
  const running = (rows || []).filter((row) => row.status === 'running').length;
  // Read the open run from the latest data so the dialog follows a refresh.
  const open = openId === null ? null : (rows || []).find((row) => row.id === openId) || null;

  return (
    <>
      <PageHeader
        title="Jobs"
        description="Processing runs, newest first. Open a run to see what it did."
        actions={
          <Button onClick={() => jobs.refetch()} busy={jobs.isFetching && !jobs.isPending}>
            Refresh
          </Button>
        }
      />
      {running ? (
        <p className="muted admin-jobs__live" role="status">
          {running === 1 ? '1 run is in progress.' : `${running} runs are in progress.`} This list refreshes every 10 seconds until they finish.
        </p>
      ) : null}
      <DataTable
        columns={[
          { key: 'job', label: 'Job', format: (v) => humanize(v) },
          { key: 'business_date', label: 'Business date', format: 'date', width: 130 },
          { key: 'status', label: 'Status', width: 120, render: (row) => <JobStatus status={row.status} /> },
          { key: 'started_at', label: 'Started', format: 'datetime', width: 170 },
          { key: 'duration', label: 'Duration', align: 'right', width: 120, render: (row) => formatDuration(row.started_at, row.finished_at) || '—' },
          { key: 'started_by', label: 'Started by', format: (v) => v || 'System' },
        ]}
        rows={rows}
        loading={jobs.isPending}
        error={jobs.error}
        onRetry={jobs.refetch}
        onRowClick={(row) => setOpenId(row.id)}
        empty={{ title: 'No jobs have run yet', description: 'Runs appear here when day-end processing, imports or reports are started.' }}
      />
      <Dialog open={Boolean(open)} onClose={() => setOpenId(null)} title={open ? `${humanize(open.job)}${open.business_date ? `, ${formatDate(open.business_date)}` : ''}` : ''} size="lg" footer={<Button onClick={() => setOpenId(null)}>Close</Button>}>
        {open ? <JobDetail row={open} /> : null}
      </Dialog>
    </>
  );
}
