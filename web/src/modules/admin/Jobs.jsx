import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime, humanize } from '../../lib/format.js';
import { ChevronRight, CircleCheck, CircleDashed, CirclePlay, CircleX, LoaderCircle, RotateCw } from 'lucide-react';
import { Avatar, Banner, Button, Card, DataTable, Dialog, IconButton, KeyValue, PageHeader, StatusBadge } from '../../ui';
import { exactTime, relativeTime } from './relativeTime.js';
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

const STATUS_ICONS = { done: CircleCheck, failed: CircleX, running: LoaderCircle };

/** A run's status as a badge; the tone comes from the status. */
export function JobStatus({ status }) {
  return <StatusBadge status={status} />;
}

/** The first few figures of a run's summary, for the line under its name: "Accounts 32, Rules 136". */
function summaryLine(summary) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return '';
  return Object.entries(summary)
    .filter(([, v]) => typeof v === 'number')
    .slice(0, 4)
    .map(([key, v]) => `${humanize(key)} ${v}`)
    .join(', ');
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
    <div className="admin-job">
      {row.error ? (
        <Banner tone="error" title="This run failed.">
          <span className="admin-job__error">{row.error}</span>
        </Banner>
      ) : null}
      <KeyValue
        columns={3}
        items={[
          { label: 'Status', value: <JobStatus status={row.status} /> },
          { label: 'Business date', value: formatDate(row.business_date) },
          { label: 'Started by', value: row.started_by || 'System' },
          { label: 'Started', value: formatDateTime(row.started_at) },
          { label: 'Finished', value: row.finished_at ? formatDateTime(row.finished_at) : 'Still running' },
          { label: 'Duration', value: formatDuration(row.started_at, row.finished_at) },
        ]}
      />
      {summary.length ? (
        <KeyValue card title="Summary" layout="rows" items={summary} />
      ) : (
        <Card title="Summary">
          <p className="admin-quiet">{row.status === 'running' ? 'The summary appears when the run finishes.' : 'This run did not record a summary.'}</p>
        </Card>
      )}
      {params.length ? <KeyValue card title="Run with" layout="rows" items={params} /> : null}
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
          <Button icon={RotateCw} onClick={() => jobs.refetch()} busy={jobs.isFetching && !jobs.isPending}>
            Refresh
          </Button>
        }
      />
      {running ? (
        <Banner tone="info" role="status" className="admin-jobs__live">
          {running === 1 ? '1 run is in progress.' : `${running} runs are in progress.`} This list refreshes every 10 seconds until they finish.
        </Banner>
      ) : null}
      <DataTable
        caption="Jobs"
        columns={[
          {
            key: 'job', label: 'Job',
            render: (row) => {
              const Icon = STATUS_ICONS[row.status] || CircleDashed;
              const line = summaryLine(row.summary);
              return (
                <span className="admin-jobrow">
                  <Icon className={`admin-jobrow__icon is-${row.status}`} size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="admin-jobrow__text">
                    <span className="admin-jobrow__name">{humanize(row.job)}</span>
                    {row.error ? <span className="admin-jobrow__sub is-error" aria-hidden="true">{row.error}</span> : line ? <span className="admin-jobrow__sub" aria-hidden="true">{line}</span> : null}
                  </span>
                </span>
              );
            },
          },
          { key: 'business_date', label: 'Business date', format: 'date', width: 130 },
          { key: 'status', label: 'Status', width: 120, render: (row) => <JobStatus status={row.status} /> },
          { key: 'started_at', label: 'Started', width: 140, render: (row) => <span title={exactTime(row.started_at)}>{relativeTime(row.started_at)}</span> },
          { key: 'duration', label: 'Duration', align: 'right', width: 110, render: (row) => <span className="num">{formatDuration(row.started_at, row.finished_at) || '—'}</span> },
          { key: 'started_by', label: 'Started by', width: 190, format: (v) => <span className="admin-actor"><Avatar name={v || 'System'} size={20} /><span>{v || 'System'}</span></span> },
        ]}
        rows={rows}
        loading={jobs.isPending}
        error={jobs.error}
        onRetry={jobs.refetch}
        onRowClick={(row) => setOpenId(row.id)}
        rowActions={(row) => <IconButton size="sm" icon={ChevronRight} label={`Open ${humanize(row.job)} run ${row.id}`} tooltip={false} onClick={() => setOpenId(row.id)} />}
        empty={{ icon: CirclePlay, title: 'No jobs have run yet', description: 'Runs appear here when day-end processing, imports or reports are started.' }}
      />
      <Dialog open={Boolean(open)} onClose={() => setOpenId(null)} title={open ? humanize(open.job) : ''} description={open?.business_date ? `Business date ${formatDate(open.business_date)}` : undefined} size="lg" footer={<Button onClick={() => setOpenId(null)}>Close</Button>}>
        {open ? <JobDetail row={open} /> : null}
      </Dialog>
    </>
  );
}
