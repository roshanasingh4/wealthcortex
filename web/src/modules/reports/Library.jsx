import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { Button, ConfirmDialog, DataTable, DateInput, LinkButton, PageHeader, Pagination, Select, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { allReports, FORMAT_LABELS, formatSize, useCatalogue } from './reportApi.js';
import './reports.css';

export function Library() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const catalogue = useCatalogue();
  const [filters, setFilters] = useState({ code: '', mine: false, from: '', to: '' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [asking, setAsking] = useState(null);
  const [fetching, setFetching] = useState(null);

  const params = { code: filters.code, requested_by: filters.mine ? user?.id : undefined, from: filters.from, to: filters.to, page, pageSize };
  const runs = useQuery({ queryKey: ['reports', 'runs', params], queryFn: () => api.get('/reports/runs', params) });
  const change = (patch) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };

  const save = async (row) => {
    setFetching(row.id);
    try {
      await download(`/reports/runs/${row.id}/download`, undefined, { filename: row.file_name });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setFetching(null);
    }
  };

  const remove = useMutation({
    mutationFn: (row) => api.del(`/reports/runs/${row.id}`),
    onSuccess: () => {
      toast.success('Report file deleted');
      setAsking(null);
      queryClient.invalidateQueries({ queryKey: ['reports', 'runs'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const filtered = Boolean(filters.code || filters.mine || filters.from || filters.to);
  return (
    <>
      <PageHeader title="Report library" description="Files produced by downloads, packs and schedules. Each can be downloaded again exactly as it was generated." />
      <Toolbar>
        <Select aria-label="Filter by report" placeholder="Report: any" value={filters.code} onChange={(code) => change({ code })}
          options={allReports(catalogue.data).map((r) => ({ value: r.code, label: r.name }))} />
        <Select aria-label="Filter by who ran it" value={filters.mine ? 'mine' : 'all'} onChange={(v) => change({ mine: v === 'mine' })}
          options={[{ value: 'all', label: 'Run by: anyone' }, { value: 'mine', label: 'Run by: me' }]} />
        <DateInput aria-label="Generated from" value={filters.from} onChange={(from) => change({ from })} />
        <DateInput aria-label="Generated to" value={filters.to} onChange={(to) => change({ to })} />
        {filtered ? <Button variant="quiet" size="sm" onClick={() => change({ code: '', mine: false, from: '', to: '' })}>Clear filters</Button> : null}
        <ToolbarSpacer />
        <Button onClick={() => runs.refetch()} busy={runs.isFetching && !runs.isPending}>Refresh</Button>
      </Toolbar>
      <DataTable
        columns={[
          { key: 'created_at', label: 'Generated', format: 'datetime', width: 160 },
          { key: 'title', label: 'Report', format: (v, row) => (row.schedule_name ? `${v} (schedule: ${row.schedule_name})` : v) },
          { key: 'coverage_label', label: 'Coverage' },
          { key: 'format', label: 'Format', width: 80, format: (v) => FORMAT_LABELS[v] || v },
          { key: 'status', label: 'Status', width: 100, format: (v, row) => (v === 'failed' ? <span className="num-neg" title={row.error || undefined}>Failed</span> : v === 'done' ? 'Ready' : 'Running') },
          { key: 'row_count', label: 'Rows', format: 'qty', width: 80 },
          { key: 'file_size', label: 'Size', align: 'right', width: 90, format: (v) => formatSize(v) || '—' },
          { key: 'requested_by_name', label: 'Run by', format: (v) => v || 'System' },
          {
            key: 'actions', label: '', align: 'right', width: 190,
            render: (row) => (
              <span className="reports-row-actions">
                {row.status === 'done' ? <Button size="sm" onClick={() => save(row)} busy={fetching === row.id} aria-label={`Download ${row.file_name}`}>Download</Button> : null}
                <Button size="sm" variant="quiet" onClick={() => setAsking(row)} aria-label={`Delete ${row.file_name || row.title}`}>Delete</Button>
              </span>
            ),
          },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        empty={filtered
          ? { title: 'No files match these filters', description: 'Widen the dates or clear the filters.' }
          : { title: 'No report files yet', description: 'Run a report and download it, or run a pack; the file is kept here.', action: <LinkButton to="/reports" variant="primary">Open the report catalogue</LinkButton> }}
      />
      <Pagination page={page} pageSize={pageSize} total={runs.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />
      <ConfirmDialog
        open={Boolean(asking)}
        title="Delete this report file?"
        message={asking ? `${asking.file_name || asking.title} is removed from the library. The report itself can be run again at any time.` : ''}
        confirmLabel="Delete file" cancelLabel="Keep file" destructive
        busy={remove.isPending} onConfirm={() => remove.mutate(asking)} onCancel={() => setAsking(null)}
      />
    </>
  );
}
