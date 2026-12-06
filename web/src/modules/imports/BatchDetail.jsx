import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import {
  CircleAlert, CircleCheck, Download, FileSpreadsheet, GitCompareArrows, MoreHorizontal, Pencil, RotateCw, Rows3, SearchX, Send, SkipForward, Trash2, TriangleAlert,
  Upload, X,
} from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { formatDateTime, formatQty } from '../../lib/format.js';
import {
  Banner, Button, ConfirmDialog, DataTable, Dialog, DropdownMenu, ErrorState, Field, FilterBar, FilterChip, FormGrid, IconButton, MenuItem,
  MenuSeparator, MetricCard, MetricRow, PageHeader, Pagination, Skeleton, SkeletonTable, StatusBadge, Stepper, TextInput, Textarea, Tooltip, cx, useToast,
} from '../../ui';
import { ASKED, PendingRequest, RefusalList, isPendingApproval, usePendingRequests, useSecondApproval } from '../../crud/secondApproval.jsx';
import { ACTION_LABELS, FLOW_STEPS, batchActions, consequence, statusLabel } from './util.js';
import './imports.css';

const ROW_FILTERS = [
  { value: 'error', label: 'With errors' }, { value: 'valid', label: 'Valid' }, { value: 'posted', label: 'Posted' },
  { value: 'skipped', label: 'Skipped' }, { value: 'deleted', label: 'Deleted' },
];
const ACTION_ICONS = { validate: RotateCw, submit: Send, approve: CircleCheck, reject: X, post: Upload, reconcile: GitCompareArrows, delete_posted: Trash2, discard: Trash2 };
const count = (n) => formatQty(String(n ?? 0), { maxDecimals: 0 });

const headingFor = (batch) => Object.fromEntries(Object.entries(batch.mapping || {}).map(([heading, key]) => [key, heading]));

/**
 * One cell of the rows table: the value from the file. A wrong value is tinted, with its message
 * in a tooltip (hover or keyboard focus) and in the text screen readers hear.
 */
function Cell({ row, column, heading }) {
  const value = heading ? row.raw?.[heading] : '';
  const issues = (row.errors || []).filter((e) => e.path === column.key);
  if (!issues.length) return value || '—';
  const wrong = issues.some((e) => !e.warning);
  const message = issues.map((e) => e.message).join('. ');
  const Icon = wrong ? CircleAlert : TriangleAlert;
  return (
    <Tooltip content={<span className="imports-tip">{message}</span>} side="top">
      <span className={cx('imports-cell', wrong ? 'imports-cell--error' : 'imports-cell--warning')} tabIndex={0}>
        <Icon size={12} strokeWidth={2} aria-hidden="true" />
        <span className="imports-cell__value">{value || '—'}</span>
        <span className="visually-hidden">{wrong ? ' Error: ' : ' Note: '}{message}</span>
      </span>
    </Tooltip>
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
      description="Type values as they would appear in the file: codes, dates such as 31/03/2025, plain numbers."
      size="lg"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={() => save.mutate()} busy={save.isPending}>Save and validate row</Button>
        </>
      )}
    >
      <div className="stack">
        {general.length ? <Banner tone="error">{general.map((e) => e.message).join('. ')}</Banner> : null}
        <FormGrid columns={2}>
          {batch.columns.map((c) => (
            <Field key={c.key} label={c.label} required={c.required} error={errorOf(c.key)} help={c.help}>
              <TextInput value={values[c.key]} onChange={(v) => setValues({ ...values, [c.key]: v })} />
            </Field>
          ))}
        </FormGrid>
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
    // "duplicate" is not a row status: it asks for the rows flagged as a possible second copy.
    queryFn: () => api.get(`/imports/batches/${id}/rows`, filter === 'duplicate' ? { duplicates: '1', page, pageSize } : { status: filter, page, pageSize }),
    enabled: Boolean(batch),
  });
  // Deleting what a batch posted is asked for by one person and done when another approves.
  const second = useSecondApproval();
  const requests = usePendingRequests({ target_table: 'import_batch', target_id: id });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['imports'] });
    queryClient.invalidateQueries({ queryKey: ['action-requests'] });
  };

  const PAST = { validate: 'Batch validated again', submit: 'Batch submitted for approval', approve: 'Batch approved', reject: 'Batch rejected', post: 'Batch posted', delete_posted: 'Posted data deleted', discard: 'Batch discarded' };
  const act = useMutation({
    mutationFn: ({ action, body }) => api.post(`/imports/batches/${id}/${action === 'delete_posted' || action === 'discard' ? 'delete' : action}`, body),
    onSuccess: (out, { action }) => {
      setAsking(null);
      setReason('');
      setRefusal(null);
      refresh();
      if (isPendingApproval(out)) toast.success(ASKED);
      else if (action === 'post') toast.success(`Batch posted: ${out.posted_rows} posted, ${out.skipped_rows} skipped, ${out.error_rows} with errors`);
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

  if (batchQuery.isPending) {
    return (
      <div className="stack" role="status">
        <span className="visually-hidden">Loading batch</span>
        <div className="imports-loadhead">
          <Skeleton width={320} height={24} />
          <Skeleton width={260} height={14} />
        </div>
        <MetricRow>
          {['Rows in file', 'Valid', 'With errors', 'Posted', 'Skipped'].map((label) => <MetricCard key={label} label={label} loading />)}
        </MetricRow>
        <SkeletonTable rows={8} columns={6} label="Loading rows" />
      </div>
    );
  }
  if (batchQuery.error) return <ErrorState error={batchQuery.error} onRetry={batchQuery.refetch} />;

  const deleteRequest = batch.status === 'posted' ? requests.find('import_batch_delete', batch.id) : undefined;
  const askToDelete = second.required;
  // While a request to delete the posted data waits, it cannot be asked for again.
  const actions = batchActions(batch, user).filter((a) => !(a === 'delete_posted' && deleteRequest));
  const labelOf = (a) => (a === 'delete_posted' && askToDelete ? 'Ask to delete posted data' : ACTION_LABELS[a]);
  const needsReason = asking === 'reject' || (asking === 'delete_posted' && askToDelete);
  const primary = ['approve', 'submit', 'post', 'reconcile'].find((a) => actions.includes(a));
  const editable = actions.includes('validate');
  const headings = headingFor(batch);
  const shown = batch.columns.filter((c) => headings[c.key]);
  const known = new Set(batch.columns.map((c) => c.key));
  const ownPending = batch.status === 'pending_approval' && batch.uploaded_by === user?.id;
  const reviewing = batch.status === 'uploaded' || batch.status === 'validated';

  const run = (action) => {
    if (action === 'validate') act.mutate({ action });
    else if (action === 'reconcile') navigate(`/reconciliation?batch=${batch.id}`);
    else setAsking(action);
  };
  // The next step is the one primary button; a checker's Reject stays beside Approve because it is
  // the other half of the same decision. Everything else is in the overflow menu.
  const beside = actions.filter((a) => a === 'reject');
  const overflow = actions.filter((a) => a !== primary && a !== 'reject');
  const pending = (action) => act.isPending && act.variables?.action === action;
  const setRowFilter = (value) => {
    setFilter(value);
    setPage(1);
  };

  const columns = [
    { key: 'row_no', label: 'Row', width: 64, align: 'right', mono: true },
    { key: 'status', label: 'Status', width: 110, format: 'status' },
    ...shown.map((c) => ({ key: c.key, label: c.label, className: 'imports-rows__cell', render: (r) => <Cell row={r} column={c} heading={headings[c.key]} /> })),
    {
      key: 'problems', label: 'Other problems', wrap: true, className: 'imports-rows__problems',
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
  ];

  const confirmTitle = {
    submit: 'Submit this batch for approval?', approve: 'Approve this batch?', reject: 'Reject this batch?',
    post: `Post ${count(batch.valid_rows)} ${batch.valid_rows === 1 ? 'row' : 'rows'}?`, delete_posted: askToDelete ? 'Ask to delete what this batch posted?' : 'Delete what this batch posted?', discard: 'Discard this batch?',
  };
  const confirmLabel = { submit: 'Submit for approval', approve: 'Approve batch', reject: 'Reject batch', post: 'Post batch', delete_posted: askToDelete ? 'Send for approval' : 'Delete posted data', discard: 'Discard batch' };
  const cancelLabel = { delete_posted: 'Keep posted data', discard: 'Keep batch', reject: 'Keep batch' };
  const lifecycle = [
    { label: 'Approval', value: !batch.postable ? 'Not posted' : batch.requires_approval ? 'Needed before posting' : 'Not needed' },
    { label: 'Mapping', value: `${batch.mapping_name || 'Saved mapping'}, version ${batch.mapping_version}${batch.options?.mapping_adjusted ? ' (changed for this file)' : ''}`, hidden: !batch.mapping_version },
    { label: 'Submitted', value: batch.submitted_at ? formatDateTime(batch.submitted_at) : null, hidden: !batch.submitted_at },
    { label: 'Approved', value: batch.approved_at ? `${formatDateTime(batch.approved_at)} by ${batch.approved_by_name || 'a checker'}` : null, hidden: !batch.approved_at },
    { label: 'Posted', value: batch.posted_at ? `${formatDateTime(batch.posted_at)} by ${batch.posted_by_name || 'an unknown user'}` : null, hidden: !batch.posted_at },
    { label: 'Deleted', value: batch.deleted_at ? `${formatDateTime(batch.deleted_at)} by ${batch.deleted_by_name || 'an unknown user'}` : null, hidden: !batch.deleted_at },
  ];
  const errorsOnly = filter === 'error';

  return (
    <>
      <PageHeader
        title={`${batch.template_name}: ${batch.file_name || `batch ${batch.id}`}`}
        description={`Batch ${batch.id} · uploaded ${formatDateTime(batch.uploaded_at)} by ${batch.uploaded_by_name || 'an unknown user'}`}
        status={<StatusBadge status={batch.status} label={statusLabel(batch.status)} />}
        meta={(
          <span className="imports-meta">
            {lifecycle.filter((item) => !item.hidden).map((item) => <span key={item.label}>{item.label} <span className="imports-meta__value">{item.value}</span></span>)}
          </span>
        )}
        actions={actions.length ? (
          <>
            {overflow.length ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" disabled={act.isPending} />}>
                {overflow.filter((a) => a !== 'delete_posted' && a !== 'discard').map((a) => (
                  <MenuItem key={a} icon={ACTION_ICONS[a]} onSelect={() => run(a)}>{ACTION_LABELS[a]}</MenuItem>
                ))}
                {overflow.some((a) => a !== 'delete_posted' && a !== 'discard') && overflow.some((a) => a === 'delete_posted' || a === 'discard') ? <MenuSeparator /> : null}
                {overflow.filter((a) => a === 'delete_posted' || a === 'discard').map((a) => (
                  <MenuItem key={a} icon={ACTION_ICONS[a]} danger onSelect={() => run(a)}>{labelOf(a)}</MenuItem>
                ))}
              </DropdownMenu>
            ) : null}
            {beside.map((a) => (
              <Button key={a} icon={ACTION_ICONS[a]} onClick={() => run(a)} busy={pending(a)}>{ACTION_LABELS[a]}</Button>
            ))}
            {primary ? (
              <Button variant="primary" icon={ACTION_ICONS[primary]} onClick={() => run(primary)} busy={pending(primary)} disabled={(primary === 'submit' || primary === 'post') && !batch.valid_rows}>
                {ACTION_LABELS[primary]}
              </Button>
            ) : null}
          </>
        ) : null}
      />
      <div className="stack">
        {reviewing ? (
          <Stepper
            className="imports-stepper"
            label="Import steps"
            current="review"
            steps={FLOW_STEPS.map((s) => {
              if (s.id === 'choose') return { ...s, description: batch.template_name };
              if (s.id === 'map') return { ...s, description: `${shown.length} of ${batch.columns.length} fields mapped` };
              return {
                ...s,
                error: batch.error_rows > 0,
                description: batch.error_rows ? `${count(batch.error_rows)} ${batch.error_rows === 1 ? 'row needs' : 'rows need'} correcting` : `${count(batch.valid_rows)} ${batch.valid_rows === 1 ? 'row' : 'rows'} ready`,
              };
            })}
          />
        ) : null}
        {batch.status === 'posting' ? <Banner tone="info" role="status">This batch is being posted. The page refreshes until it finishes.</Banner> : null}
        {batch.status === 'failed' ? <Banner tone="error" title="Posting stopped and nothing was saved">{batch.error}. Fix the cause and post again.</Banner> : null}
        {batch.status === 'rejected' ? <Banner tone="error" role="note" title={`Rejected by ${batch.rejected_by_name || 'a checker'}`}>{batch.rejection_reason}</Banner> : null}
        {ownPending ? <Banner tone="info">You uploaded this batch, so another checker has to approve or reject it.</Banner> : null}
        {!batch.postable && batch.status === 'validated' ? <Banner tone="info">This is a statement. It is compared with the books in Reconciliation and never posted.</Banner> : null}
        {batch.duplicate_rows && ['validated', 'pending_approval', 'approved'].includes(batch.status) ? (
          <Banner tone="warning" title={`${count(batch.duplicate_rows)} ${batch.duplicate_rows === 1 ? 'row looks' : 'rows look'} like a second copy.`}
            actions={filter === 'duplicate' ? null : <Button size="sm" onClick={() => setRowFilter('duplicate')}>Show {batch.duplicate_rows === 1 ? 'it' : 'them'}</Button>}>
            {batch.duplicate_rows === 1 ? 'It says' : 'They say'} the same as a row an earlier batch already posted, or as an earlier row of this file. Check before posting: {batch.duplicate_rows === 1 ? 'it' : 'they'} will be posted like any other row.
          </Banner>
        ) : null}
        {/* Approving the delete can be refused for the same reason as deleting in one step: keep the rows on the page. */}
        {deleteRequest ? <PendingRequest request={deleteRequest} onChanged={refresh} onRefused={setRefusal} /> : null}
        {refusal ? (
          <Banner tone="error" title={refusal.message} onDismiss={() => setRefusal(null)}>
            <RefusalList details={refusal.details} className="imports-refusal" />
          </Banner>
        ) : null}

        <MetricRow className="imports-metrics">
          <MetricCard label="Rows in file" icon={Rows3} value={count(batch.total_rows)} />
          <MetricCard label="Valid" icon={CircleCheck} value={count(batch.valid_rows)} hint={batch.status === 'posted' || !batch.valid_rows ? undefined : batch.postable ? 'Ready to post' : 'Ready to reconcile'} />
          <MetricCard label="With errors" icon={CircleAlert} value={count(batch.error_rows)} signValue={batch.error_rows ? -1 : undefined} hint={batch.error_rows ? 'Left out when posting' : undefined} />
          <MetricCard label="Posted" icon={Upload} value={count(batch.posted_rows)} />
          <MetricCard label="Skipped" icon={SkipForward} value={count(batch.skipped_rows)} hint={batch.skipped_rows ? 'Already in the books' : undefined} />
        </MetricRow>

        <div>
          <FilterBar
            aria-label="Row filters"
            onClear={filter ? () => setRowFilter('') : undefined}
            actions={(
              <Button
                icon={Download}
                onClick={() => download(`/imports/batches/${batch.id}/errors.csv`, undefined, { filename: `import-${batch.id}-errors.csv` }).catch((error) => toast.error(errorMessage(error)))}
                disabled={!batch.error_rows}
              >
                Download rows with errors
              </Button>
            )}
          >
            {batch.error_rows ? (
              <button type="button" className={cx('imports-toggle', errorsOnly && 'is-on')} aria-pressed={errorsOnly} onClick={() => setRowFilter(errorsOnly ? '' : 'error')}>
                <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                Errors only
                <span className="imports-toggle__count" aria-label={`${batch.error_rows} ${batch.error_rows === 1 ? 'row' : 'rows'}`}>{count(batch.error_rows)}</span>
              </button>
            ) : null}
            <FilterChip label="Rows" aria-label="Filter rows" value={filter} onChange={setRowFilter} options={batch.duplicate_rows || filter === 'duplicate' ? [...ROW_FILTERS, { value: 'duplicate', label: 'Possible second copies' }] : ROW_FILTERS} />
          </FilterBar>
          <DataTable
            caption="Rows of this batch"
            columns={columns}
            rows={rows.data?.rows}
            loading={rows.isPending || rows.isFetching}
            error={rows.error}
            onRetry={rows.refetch}
            rowActions={editable ? (r) => (r.status === 'error' || r.status === 'valid' ? <IconButton icon={Pencil} label={`Correct row ${r.row_no}`} size="sm" onClick={() => setEditing(r)} /> : null) : undefined}
            empty={filter
              ? { icon: SearchX, title: errorsOnly ? 'No rows with errors' : 'No rows match this filter', description: 'Clear the filter to see the whole file.', action: <Button onClick={() => setRowFilter('')}>Show all rows</Button> }
              : { icon: FileSpreadsheet, title: 'No rows to show', description: 'This batch has no rows.' }}
            footer={<Pagination page={page} pageSize={pageSize} total={rows.data?.total} onPageChange={setPage} onPageSizeChange={(n) => { setPageSize(n); setPage(1); }} />}
          />
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(asking)}
        title={asking ? confirmTitle[asking] : ''}
        message={asking ? `${consequence(asking, batch)}${asking === 'delete_posted' && askToDelete ? ' Nothing changes until someone else with the checker or administrator role approves.' : ''}` : ''}
        confirmLabel={asking ? confirmLabel[asking] : ''}
        cancelLabel={(asking && cancelLabel[asking]) || 'Cancel'}
        destructive={(asking === 'delete_posted' && !askToDelete) || asking === 'discard' || asking === 'reject'}
        busy={act.isPending}
        confirmDisabled={needsReason && !reason.trim()}
        onConfirm={() => act.mutate({ action: asking, body: needsReason ? { reason: reason.trim() } : undefined })}
        onCancel={() => { setAsking(null); setReason(''); }}
      >
        {needsReason ? (
          <Field label="Reason" required help={asking === 'reject' ? 'Shown to the person who uploaded the file' : 'Shown to the person who approves'}>
            <Textarea value={reason} onChange={setReason} rows={3} />
          </Field>
        ) : null}
      </ConfirmDialog>

      {editing ? <CorrectRow row={editing} batch={batch} onClose={() => setEditing(null)} onSaved={refresh} /> : null}
    </>
  );
}
