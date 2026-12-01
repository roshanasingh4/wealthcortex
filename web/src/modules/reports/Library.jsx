import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { CalendarClock, CalendarDays, Download, FileSpreadsheet, FileText, FolderOpen, Plus, RotateCw, SearchX, Table2, Trash2 } from 'lucide-react';
import { formatDate } from '../../lib/format.js';
import { Avatar, Badge, ConfirmDialog, DataTable, DateInput, Field, FilterBar, FilterChip, IconButton, LinkButton, PageHeader, Pagination, StatusBadge, useToast } from '../../ui';
import { exactTime, relativeTime } from '../admin/relativeTime.js';
import { allReports, FORMAT_LABELS, formatSize, useCatalogue } from './reportApi.js';
import './reports.css';
import { usePermission } from '../../lib/permissions.js';

const FORMAT_ICONS = { pdf: FileText, xlsx: FileSpreadsheet, csv: Table2 };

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
  // DELETE /reports/runs/:id: every role except viewer.
  const canDelete = usePermission('reports.runs.delete');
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
  const range = filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : 'Start'} to ${filters.to ? formatDate(filters.to) : 'today'}` : null;
  return (
    <>
      <PageHeader
        title="Generated reports"
        description="Files produced by exports, packs and schedules. Download any of them again exactly as it was generated."
        actions={<LinkButton to="/reports" icon={Plus}>Run a report</LinkButton>}
      />
      <FilterBar
        aria-label="Filters"
        onClear={filtered ? () => change({ code: '', mine: false, from: '', to: '' }) : undefined}
        actions={<IconButton icon={RotateCw} label="Refresh" variant="secondary" onClick={() => runs.refetch()} disabled={runs.isFetching} />}
      >
        <FilterChip label="Report" aria-label="Filter by report" value={filters.code} onChange={(code) => change({ code })}
          options={allReports(catalogue.data).map((r) => ({ value: r.code, label: r.name }))} />
        <FilterChip label="Run by" aria-label="Filter by who ran it" value={filters.mine ? 'mine' : ''} onChange={(v) => change({ mine: v === 'mine' })}
          options={[{ value: 'mine', label: 'Me' }]} />
        <FilterChip label="Generated" aria-label="Filter by date generated" icon={CalendarDays} valueLabel={range} onClear={() => change({ from: '', to: '' })} width={240}>
          <div className="reports-daterange">
            <Field label="From"><DateInput value={filters.from} max={filters.to || undefined} onChange={(from) => change({ from })} /></Field>
            <Field label="To"><DateInput value={filters.to} min={filters.from || undefined} onChange={(to) => change({ to })} /></Field>
          </div>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Generated reports"
        columns={[
          {
            key: 'title', label: 'Report',
            render: (row) => {
              const Icon = FORMAT_ICONS[row.format] || FileText;
              return (
                <span className="reports-file">
                  <Icon className="reports-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="reports-file__text">
                    <span className="reports-file__title">
                      <span>{row.title}</span>
                      {row.schedule_name ? <Badge icon={CalendarClock}>{row.schedule_name}</Badge> : null}
                    </span>
                    {row.status === 'failed' && row.error ? <span className="reports-file__error">{row.error}</span> : row.file_name ? <span className="reports-file__name">{row.file_name}</span> : null}
                  </span>
                </span>
              );
            },
          },
          { key: 'coverage_label', label: 'Coverage', width: 170 },
          { key: 'format', label: 'Format', width: 80, format: (v) => FORMAT_LABELS[v] || v },
          { key: 'status', label: 'Status', width: 100, format: (v) => (v === 'failed' ? <StatusBadge status="failed" /> : v === 'done' ? <StatusBadge status="done" label="Ready" /> : <StatusBadge status="running" />) },
          { key: 'row_count', label: 'Rows', format: 'qty', width: 80 },
          { key: 'file_size', label: 'Size', align: 'right', width: 90, format: (v) => formatSize(v) || '—' },
          { key: 'requested_by_name', label: 'Run by', width: 170, format: (v) => <span className="reports-who"><Avatar name={v || 'System'} size={20} />{v || 'System'}</span> },
          { key: 'created_at', label: 'Generated', width: 130, format: (v) => <span title={exactTime(v)}>{relativeTime(v)}</span> },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        rowActions={(row) => (
          <>
            {row.status === 'done' ? <IconButton size="sm" icon={Download} label={`Download ${row.file_name}`} disabled={fetching === row.id} onClick={() => save(row)} /> : null}
            {canDelete.allowed ? <IconButton size="sm" icon={Trash2} label={`Delete ${row.file_name || row.title}`} onClick={() => setAsking(row)} /> : null}
          </>
        )}
        empty={filtered
          ? { icon: SearchX, title: 'No files match these filters', description: 'Widen the dates or clear the filters.' }
          : { icon: FolderOpen, title: 'No report files yet', description: 'Export a report or run a pack, and the file is kept here.', action: <LinkButton to="/reports" variant="primary">Open the report catalogue</LinkButton> }}
        footer={<Pagination page={page} pageSize={pageSize} total={runs.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
      />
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
