import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { DataTable, LinkButton, PageHeader, Pagination, Select, StatusBadge, TextInput, Toolbar } from '../../ui';
import { BATCH_STATUSES, statusLabel, statusTone } from './util.js';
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

  return (
    <>
      <PageHeader
        title="Import history"
        description="Every file that was loaded, with its status and row counts. Open a batch to see its rows or act on it."
        actions={<LinkButton to="/imports" variant="primary">Import data</LinkButton>}
      />
      <Toolbar>
        <TextInput type="search" aria-label="Search by file name" placeholder="Search by file name" value={q} onChange={reset(setQ)} />
        <Select aria-label="Filter by template" placeholder="Template: any" value={template} onChange={reset(setTemplate)} options={(templates.data || []).map((t) => ({ value: t.code, label: t.name }))} />
        <Select aria-label="Filter by status" placeholder="Status: any except deleted" value={status} onChange={reset(setStatus)} options={BATCH_STATUSES.map((value) => ({ value, label: statusLabel(value) }))} />
      </Toolbar>
      <DataTable
        caption="Import batches"
        columns={[
          { key: 'id', label: 'Batch', width: 70, align: 'right' },
          { key: 'template_name', label: 'Template' },
          { key: 'file_name', label: 'File' },
          { key: 'status', label: 'Status', width: 160, render: (b) => <StatusBadge status={b.status} tone={statusTone(b.status)} label={statusLabel(b.status)} /> },
          { key: 'total_rows', label: 'Rows', format: 'qty', width: 80 },
          { key: 'posted_rows', label: 'Posted', format: 'qty', width: 80 },
          { key: 'skipped_rows', label: 'Skipped', format: 'qty', width: 80 },
          { key: 'error_rows', label: 'Errors', format: 'qty', width: 80 },
          { key: 'uploaded_by_name', label: 'Uploaded by' },
          { key: 'uploaded_at', label: 'Uploaded', format: 'datetime', width: 160 },
          { key: 'approved_by_name', label: 'Approved by' },
        ]}
        rows={batches.data?.rows}
        loading={batches.isPending}
        error={batches.error}
        onRetry={batches.refetch}
        onRowClick={(b) => navigate(`/imports/batches/${b.id}`)}
        empty={{
          title: template || status || q ? 'No batches match these filters' : 'Nothing has been imported yet',
          description: template || status || q ? 'Clear a filter to see more batches.' : 'Choose a template and upload a file to start.',
          action: undefined,
        }}
      />
      <Pagination page={page} pageSize={pageSize} total={batches.data?.total} onPageChange={setPage} onPageSizeChange={reset(setPageSize)} />
    </>
  );
}
