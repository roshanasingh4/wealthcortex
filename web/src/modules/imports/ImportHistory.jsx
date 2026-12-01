import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { FileSpreadsheet, SearchX, Upload } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDateTime, formatQty } from '../../lib/format.js';
import { DataTable, FilterBar, FilterChip, LinkButton, PageHeader, Pagination, SearchInput, StatusBadge } from '../../ui';
import { BATCH_STATUSES, statusLabel } from './util.js';
import './imports.css';

/** Import history: every batch with its status, counts, who loaded it and when. */
export function ImportHistory() {
  const navigate = useNavigate();
  const [template, setTemplate] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const templates = useQuery({ queryKey: ['imports', 'templates'], queryFn: () => api.get('/imports/templates') });
  const filters = { template_code: template, status, q, page, pageSize };
  const batches = useQuery({ queryKey: ['imports', 'batches', filters], queryFn: () => api.get('/imports/batches', filters) });
  const reset = (set) => (value) => {
    set(value);
    setPage(1);
  };
  const filtered = Boolean(template || status || q);
  const clear = () => {
    setTemplate('');
    setStatus('');
    setQ('');
    setPage(1);
  };

  return (
    <>
      <PageHeader
        title="Import history"
        description="Every file that was loaded, with its status and row counts. Deleted batches are listed only when you filter for them."
        actions={<LinkButton to="/imports" variant="primary" icon={Upload}>Import data</LinkButton>}
      />
      <FilterBar aria-label="Filters" onClear={template || status ? clear : undefined}>
        <SearchInput className="imports-search" aria-label="Search by file name" placeholder="Search by file name" value={q} onChange={reset(setQ)} />
        <FilterChip label="Template" value={template} onChange={reset(setTemplate)} options={(templates.data || []).map((t) => ({ value: t.code, label: t.name }))} />
        <FilterChip label="Status" value={status} onChange={reset(setStatus)} options={BATCH_STATUSES.map((value) => ({ value, label: statusLabel(value) }))} />
      </FilterBar>
      <DataTable
        caption="Import batches"
        columns={[
          { key: 'id', label: 'Batch', width: 72, mono: true },
          {
            key: 'file_name', label: 'File', wrap: true,
            render: (b) => (
              <span className="imports-twoline">
                <span className="imports-filename">{b.file_name || '—'}</span>
                <span className="imports-twoline__sub">{b.template_name}</span>
              </span>
            ),
          },
          { key: 'status', label: 'Status', width: 170, render: (b) => <StatusBadge status={b.status} label={statusLabel(b.status)} /> },
          { key: 'total_rows', label: 'Rows', format: 'qty', width: 80 },
          { key: 'posted_rows', label: 'Posted', format: 'qty', width: 80 },
          { key: 'skipped_rows', label: 'Skipped', format: 'qty', width: 80 },
          { key: 'error_rows', label: 'Errors', align: 'right', width: 80, render: (b) => <span className={Number(b.error_rows) ? 'num num-neg' : 'num'}>{formatQty(b.error_rows)}</span> },
          {
            key: 'uploaded_at', label: 'Uploaded', wrap: true, width: 190,
            render: (b) => (
              <span className="imports-twoline">
                <span>{formatDateTime(b.uploaded_at)}</span>
                <span className="imports-twoline__sub">{b.uploaded_by_name ? `by ${b.uploaded_by_name}` : '—'}</span>
              </span>
            ),
          },
          { key: 'approved_by_name', label: 'Approved by' },
        ]}
        rows={batches.data?.rows}
        loading={batches.isPending}
        error={batches.error}
        onRetry={batches.refetch}
        onRowClick={(b) => navigate(`/imports/batches/${b.id}`)}
        empty={filtered
          ? { icon: SearchX, title: 'No batches match these filters', description: 'Clear the search box or remove a filter.' }
          : {
            icon: FileSpreadsheet,
            title: 'Nothing has been imported yet',
            description: 'Choose a template and upload a file to start.',
            action: <LinkButton to="/imports" variant="primary" icon={Upload}>Import data</LinkButton>,
          }}
        footer={<Pagination page={page} pageSize={pageSize} total={batches.data?.total} onPageChange={setPage} onPageSizeChange={reset(setPageSize)} />}
      />
    </>
  );
}
