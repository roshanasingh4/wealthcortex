import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { formatDateTime, formatQty } from '../../lib/format.js';
import {
  Button, ConfirmDialog, DataTable, Dialog, ErrorState, Field, FormGrid, KeyValue, PageHeader, Pagination, Select, Spinner, Stat, StatRow, StatusBadge,
  TextInput, Textarea, Toolbar, ToolbarSpacer, useToast,
} from '../../ui';
import { ACTION_LABELS, batchActions, consequence, statusLabel, statusTone } from './util.js';
import './imports.css';

const ROW_FILTERS = [
  { value: 'error', label: 'Rows with errors' }, { value: 'valid', label: 'Valid rows' }, { value: 'posted', label: 'Posted rows' },
  { value: 'skipped', label: 'Skipped rows' }, { value: 'deleted', label: 'Deleted rows' },
];
const ROW_TONES = { valid: 'neutral', error: 'bad', posted: 'good', skipped: 'neutral', deleted: 'neutral' };
const count = (n) => formatQty(String(n ?? 0), { maxDecimals: 0 });

const headingFor = (batch) => Object.fromEntries(Object.entries(batch.mapping || {}).map(([heading, key]) => [key, heading]));

/** One cell of the rows table: the value from the file, highlighted with its message when it is wrong. */
function Cell({ row, column, heading }) {
  const value = heading ? row.raw?.[heading] : '';
  const issues = (row.errors || []).filter((e) => e.path === column.key);
  const errors = issues.filter((e) => !e.warning);
  const notes = issues.filter((e) => e.warning);
  if (!issues.length) return value || '—';
  return (
    <span className={errors.length ? 'imports-cell--error' : undefined}>
      {value || '—'}
      {errors.map((e) => <span key={e.message} className="imports-cell__message">{e.message}</span>)}
      {notes.map((e) => <span key={e.message} className="imports-cell__note">{e.message}</span>)}
    </span>
  );
}

/** Correct the cells of one row and have it validated again. */
function CorrectRow({ row, batch, onClose, onSaved }) {
  const toast = useToast();
  const headings = headingFor(batch);
  const initial = Object.fromEntries(batch.columns.map((c) => [c.key, headings[c.key] ? row.raw?.[headings[c.key]] ?? '' : '']));
  const [values, setValues] = useState(initial);
  const [current, setCurrent] = useState(row);
  const errorOf = (key) => (current.errors || []).filter((e) => e.path === key && !e.warning).map((e) => e.message).join('. ');
  const general = (current.errors || []).filter((e) => !e.warning && !batch.columns.some((c) => c.key === e.path));

  const save = useMutation({
    mutationFn: () => {
      const changed = Object.fromEntries(Object.entries(values).filter(([key, v]) => v !== initial[key]));
      return api.put(`/imports/rows/${row.id}`, { values: Object.keys(changed).length ? changed : values });
    },
    onSuccess: (out) => {
      onSaved();
      if (out.row.status === 'error') {
        setCurrent(out.row);
        toast.info(`Row ${row.row_no} saved, but it still has errors`);
      } else {
        toast.success(`Row ${row.row_no} corrected`);
        onClose();
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Correct row ${row.row_no}`}
      size="lg"
      footer={(
        <>
          <Button onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={() => save.mutate()} busy={save.isPending}>Save and validate row</Button>
        </>
      )}
    >
      <div className="stack">
        {general.length ? <p className="imports-notice imports-notice--error" role="alert">{general.map((e) => e.message).join('. ')}</p> : null}
        <FormGrid columns={2}>
          {batch.columns.map((c) => (
            <Field key={c.key} label={c.label} required={c.required} error={errorOf(c.key)} help={c.help}>
              <TextInput value={values[c.key]} onChange={(v) => setValues({ ...values, [c.key]: v })} />
            </Field>
          ))}
        </FormGrid>
        <p className="muted">Type values as they would appear in the file: codes, dates such as 31/03/2025, plain numbers.</p>
      </div>
    </Dialog>
  );
}

/** The validation result of one batch, its rows, and the lifecycle actions. */
export function BatchDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [asking, setAsking] = useState(null);
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState(null);
  const [refusal, setRefusal] = useState(null);

  const batchQuery = useQuery({
    queryKey: ['imports', 'batch', id],
    queryFn: () => api.get(`/imports/batches/${id}`),
    refetchInterval: (q) => (q.state.data?.status === 'posting' ? 3000 : false),
  });
  const batch = batchQuery.data;
  const rows = useQuery({
    queryKey: ['imports', 'batch', id, 'rows', filter, page, pageSize],
    queryFn: () => api.get(`/imports/batches/${id}/rows`, { status: filter, page, pageSize }),
    enabled: Boolean(batch),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['imports'] });

  const PAST = { validate: 'Batch validated again', submit: 'Batch submitted for approval', approve: 'Batch approved', reject: 'Batch rejected', post: 'Batch posted', delete_posted: 'Posted data deleted', discard: 'Batch discarded' };
  const act = useMutation({
    mutationFn: ({ action, body }) => api.post(`/imports/batches/${id}/${action === 'delete_posted' || action === 'discard' ? 'delete' : action}`, body),
    onSuccess: (out, { action }) => {
      setAsking(null);
      setReason('');
      setRefusal(null);
      refresh();
      if (action === 'post') toast.success(`Batch posted: ${out.posted_rows} posted, ${out.skipped_rows} skipped, ${out.error_rows} with errors`);
      else toast.success(PAST[action]);
      if (action === 'discard') navigate('/imports/batches');
    },
    onError: (error, { action }) => {
      setAsking(null);
      refresh();
      // A refused delete lists the rows in the way; keep them on the page rather than in a toast.
      if (action === 'delete_posted' && error.details?.length) setRefusal({ message: error.message, details: error.details });
      else toast.error(errorMessage(error));
    },
  });

  if (batchQuery.isPending) return <Spinner label="Loading batch" />;
  if (batchQuery.error) return <ErrorState error={batchQuery.error} onRetry={batchQuery.refetch} />;

  const actions = batchActions(batch, user);
  const primary = ['approve', 'submit', 'post', 'reconcile'].find((a) => actions.includes(a));
  const editable = actions.includes('validate');
  const headings = headingFor(batch);
  const shown = batch.columns.filter((c) => headings[c.key]);
  const known = new Set(batch.columns.map((c) => c.key));
  const ownPending = batch.status === 'pending_approval' && batch.uploaded_by === user?.id;

  const run = (action) => {
    if (action === 'validate') act.mutate({ action });
    else if (action === 'reconcile') navigate(`/reconciliation?batch=${batch.id}`);
    else setAsking(action);
  };
  const variant = (action) => (action === primary ? 'primary' : action === 'delete_posted' ? 'danger' : action === 'discard' ? 'quiet' : 'secondary');

  const columns = [
    { key: 'row_no', label: 'Row', width: 64, align: 'right' },
    { key: 'status', label: 'Status', width: 110, render: (r) => <StatusBadge status={r.status} tone={ROW_TONES[r.status]} /> },
    ...shown.map((c) => ({ key: c.key, label: c.label, render: (r) => <Cell row={r} column={c} heading={headings[c.key]} /> })),
    {
      key: 'problems', label: 'Other problems',
      render: (r) => {
        const rest = (r.errors || []).filter((e) => !known.has(e.path) || !headings[e.path]);
        if (!rest.length) return '—';
        return rest.map((e) => (
          <span key={`${e.path}${e.message}`} className={e.warning || r.status === 'skipped' ? 'imports-cell__note' : 'imports-cell__message'}>
            {known.has(e.path) ? `${batch.columns.find((c) => c.key === e.path).label}: ` : ''}{e.message}
          </span>
        ));
      },
    },
    ...(editable ? [{
      key: 'actions', label: '', align: 'right', width: 90,
      render: (r) => (r.status === 'error' || r.status === 'valid' ? <Button size="sm" onClick={() => setEditing(r)} aria-label={`Correct row ${r.row_no}`}>Correct</Button> : null),
    }] : []),
  ];

  const confirmTitle = {
    submit: 'Submit this batch for approval?', approve: 'Approve this batch?', reject: 'Reject this batch?',
    post: `Post ${count(batch.valid_rows)} ${batch.valid_rows === 1 ? 'row' : 'rows'}?`, delete_posted: 'Delete what this batch posted?', discard: 'Discard this batch?',
  };
  const confirmLabel = { submit: 'Submit for approval', approve: 'Approve batch', reject: 'Reject batch', post: 'Post batch', delete_posted: 'Delete posted data', discard: 'Discard batch' };
  const cancelLabel = { delete_posted: 'Keep posted data', discard: 'Keep batch', reject: 'Keep batch' };

  return (
    <>
      <PageHeader
        title={`${batch.template_name}: ${batch.file_name || `batch ${batch.id}`}`}
        description={`Batch ${batch.id}, uploaded ${formatDateTime(batch.uploaded_at)} by ${batch.uploaded_by_name || 'an unknown user'}.`}
        back={{ to: '/imports/batches', label: 'import history' }}
        status={<StatusBadge status={batch.status} tone={statusTone(batch.status)} label={statusLabel(batch.status)} />}
        actions={actions.length ? (
          <span className="imports-actions">
            {actions.map((a) => (
              <Button key={a} variant={variant(a)} onClick={() => run(a)} busy={act.isPending && act.variables?.action === a} disabled={(a === 'submit' || a === 'post') && !batch.valid_rows}>
                {ACTION_LABELS[a]}
              </Button>
            ))}
          </span>
        ) : null}
      />
      <div className="stack">
        {batch.status === 'posting' ? <p className="imports-notice" role="status">This batch is being posted. The page refreshes until it finishes.</p> : null}
        {batch.status === 'failed' ? <p className="imports-notice imports-notice--error" role="alert">Posting stopped and nothing was saved: {batch.error}. Fix the cause and post again.</p> : null}
        {batch.status === 'rejected' ? <p className="imports-notice imports-notice--error">Rejected by {batch.rejected_by_name || 'a checker'}: {batch.rejection_reason}</p> : null}
        {ownPending ? <p className="imports-notice">You uploaded this batch, so another checker has to approve or reject it.</p> : null}
        {!batch.postable && batch.status === 'validated' ? <p className="imports-notice">This is a statement. It is compared with the books in Reconciliation and never posted.</p> : null}
        {refusal ? (
          <div className="imports-notice imports-notice--error" role="alert">
            <strong>{refusal.message}</strong>
            <ul>
              {refusal.details.map((d) => <li key={d.path}>{d.path[0].toUpperCase() + d.path.slice(1)}: {d.message}</li>)}
            </ul>
          </div>
        ) : null}

        <StatRow>
          <Stat label="Rows in file" value={count(batch.total_rows)} />
          <Stat label="Valid" value={count(batch.valid_rows)} hint={batch.status === 'posted' ? undefined : 'Ready to post'} />
          <Stat label="With errors" value={count(batch.error_rows)} signValue={batch.error_rows ? -1 : undefined} />
          <Stat label="Posted" value={count(batch.posted_rows)} />
          <Stat label="Skipped" value={count(batch.skipped_rows)} hint={batch.skipped_rows ? 'Already in the books' : undefined} />
        </StatRow>

        <KeyValue
          columns={3}
          items={[
            { label: 'Template', value: batch.template_name },
            { label: 'Approval', value: !batch.postable ? 'Not posted' : batch.requires_approval ? 'Needed before posting' : 'Not needed' },
            { label: 'Submitted', value: batch.submitted_at ? formatDateTime(batch.submitted_at) : null, hidden: !batch.submitted_at },
            { label: 'Approved', value: batch.approved_at ? `${formatDateTime(batch.approved_at)} by ${batch.approved_by_name || 'a checker'}` : null, hidden: !batch.approved_at },
            { label: 'Posted', value: batch.posted_at ? `${formatDateTime(batch.posted_at)} by ${batch.posted_by_name || 'an unknown user'}` : null, hidden: !batch.posted_at },
            { label: 'Deleted', value: batch.deleted_at ? `${formatDateTime(batch.deleted_at)} by ${batch.deleted_by_name || 'an unknown user'}` : null, hidden: !batch.deleted_at },
          ]}
        />

        <div>
          <Toolbar>
            <Select aria-label="Filter rows" value={filter} onChange={(v) => { setFilter(v); setPage(1); }} placeholder="All rows" options={ROW_FILTERS} />
            {batch.error_rows && filter !== 'error' ? <Button variant="quiet" size="sm" onClick={() => { setFilter('error'); setPage(1); }}>Show rows with errors</Button> : null}
            <ToolbarSpacer />
            <Button
              onClick={() => download(`/imports/batches/${batch.id}/errors.csv`, undefined, { filename: `import-${batch.id}-errors.csv` }).catch((error) => toast.error(errorMessage(error)))}
              disabled={!batch.error_rows}
            >
              Download rows with errors
            </Button>
          </Toolbar>
          <DataTable
            caption="Rows of this batch"
            columns={columns}
            rows={rows.data?.rows}
            loading={rows.isPending || rows.isFetching}
            error={rows.error}
            onRetry={rows.refetch}
            empty={{
              title: filter === 'error' ? 'No rows with errors' : 'No rows to show',
              description: filter ? 'Choose "All rows" to see the whole file.' : 'This batch has no rows.',
            }}
          />
          <Pagination page={page} pageSize={pageSize} total={rows.data?.total} onPageChange={setPage} onPageSizeChange={(n) => { setPageSize(n); setPage(1); }} />
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(asking)}
        title={asking ? confirmTitle[asking] : ''}
        message={asking ? consequence(asking, batch) : ''}
        confirmLabel={asking ? confirmLabel[asking] : ''}
        cancelLabel={(asking && cancelLabel[asking]) || 'Cancel'}
        destructive={asking === 'delete_posted' || asking === 'discard' || asking === 'reject'}
        busy={act.isPending}
        confirmDisabled={asking === 'reject' && !reason.trim()}
        onConfirm={() => act.mutate({ action: asking, body: asking === 'reject' ? { reason: reason.trim() } : undefined })}
        onCancel={() => { setAsking(null); setReason(''); }}
      >
        {asking === 'reject' ? (
          <Field label="Reason" required help="Shown to the person who uploaded the file">
            <Textarea value={reason} onChange={setReason} rows={3} />
          </Field>
        ) : null}
      </ConfirmDialog>

      {editing ? <CorrectRow row={editing} batch={batch} onClose={() => setEditing(null)} onSaved={refresh} /> : null}
    </>
  );
}
