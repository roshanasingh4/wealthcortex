import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Rss, SearchX, Upload } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDateTime, formatQty } from '../../lib/format.js';
import { DataTable, FilterBar, FilterChip, LinkButton, PageHeader, Pagination, SearchInput, StatusBadge } from '../../ui';
import { runStatus } from './util.js';
import './feeds.css';

const STATUSES = [{ value: 'preview', label: 'Waiting to be loaded' }, { value: 'committed', label: 'Loaded' }, { value: 'discarded', label: 'Discarded' }];
const ORIGINS = [{ value: 'upload', label: 'Uploaded' }, { value: 'download', label: 'Downloaded' }];

/** Feed history: every file that was read as a feed, with who loaded it, when, and what came of it. */
export function FeedHistory() {
  const navigate = useNavigate();
  const [feed, setFeed] = useState('');
  const [status, setStatus] = useState('');
  const [origin, setOrigin] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const connectors = useQuery({ queryKey: ['feeds', 'connectors'], queryFn: () => api.get('/feeds/connectors') });
  const filters = { feed_code: feed, status, origin, q, page, pageSize };
  const runs = useQuery({ queryKey: ['feeds', 'runs', 'list', filters], queryFn: () => api.get('/feeds/runs', filters) });
  const reset = (set) => (value) => {
    set(value);
    setPage(1);
  };
  const filtered = Boolean(feed || status || origin || q);
  const clear = () => {
    setFeed('');
    setStatus('');
    setOrigin('');
    setPage(1);
  };
  const feedOptions = [...(connectors.data?.connectors || []).map((c) => ({ value: c.code, label: c.name })), { value: 'profile', label: 'Layout profiles' }];

  return (
    <>
      <PageHeader
        title="Feed history"
        description="Every file read as a feed: its fingerprint, who loaded it and when, and how many rows matched, were left out or could not be read."
        actions={<LinkButton to="/feeds" variant="primary" icon={Upload}>Load a feed file</LinkButton>}
      />
      <FilterBar aria-label="Filters" onClear={feed || status || origin ? clear : undefined}>
        <SearchInput aria-label="Search by file name" placeholder="Search by file name" value={q} onChange={reset(setQ)} />
        <FilterChip label="Feed" value={feed} onChange={reset(setFeed)} options={feedOptions} />
        <FilterChip label="Status" value={status} onChange={reset(setStatus)} options={STATUSES} />
        <FilterChip label="Came by" value={origin} onChange={reset(setOrigin)} options={ORIGINS} />
      </FilterBar>
      <DataTable
        caption="Feed runs"
        columns={[
          { key: 'id', label: 'Run', width: 64, mono: true },
          {
            key: 'file_name', label: 'File', wrap: true,
            render: (r) => (
              <span className="feeds-twoline">
                <span className="feeds-filename">{r.file_name || '—'}</span>
                <span className="feeds-twoline__sub">{r.feed_name}{r.origin === 'download' ? ' · downloaded' : ''}</span>
              </span>
            ),
          },
          { key: 'status', label: 'Status', width: 190, render: (r) => { const s = runStatus(r); return <StatusBadge status={s.status} label={s.label} />; } },
          { key: 'date_to', label: 'File date', width: 110, format: 'date', hideBelow: 900 },
          { key: 'total_rows', label: 'Rows', format: 'qty', width: 80 },
          { key: 'matched_rows', label: 'Matched', format: 'qty', width: 90 },
          { key: 'unmatched_rows', label: 'Not matched', format: 'qty', width: 110 },
          { key: 'error_rows', label: 'Unreadable', align: 'right', width: 100, render: (r) => <span className={Number(r.error_rows) ? 'num num-neg' : 'num'}>{formatQty(r.error_rows)}</span> },
          {
            key: 'uploaded_at', label: 'Read', wrap: true, width: 190,
            render: (r) => (
              <span className="feeds-twoline">
                <span>{formatDateTime(r.uploaded_at)}</span>
                <span className="feeds-twoline__sub">{r.uploaded_by_name ? `by ${r.uploaded_by_name}` : r.origin === 'download' ? 'by the scheduled download' : '—'}</span>
              </span>
            ),
          },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        onRowClick={(r) => navigate(`/feeds/runs/${r.id}`)}
        empty={filtered
          ? { icon: SearchX, title: 'No runs match these filters', description: 'Clear the search box or remove a filter.' }
          : { icon: Rss, title: 'No feed file has been read yet', description: 'Choose a feed and upload its file to start.', action: <LinkButton to="/feeds" variant="primary" icon={Upload}>Load a feed file</LinkButton> }}
        footer={<Pagination page={page} pageSize={pageSize} total={runs.data?.total} onPageChange={setPage} onPageSizeChange={reset(setPageSize)} />}
      />
    </>
  );
}
