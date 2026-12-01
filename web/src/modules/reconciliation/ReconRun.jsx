import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney, formatQty } from '../../lib/format.js';
import {
  Button, ConfirmDialog, DataTable, Dialog, ErrorState, Field, KeyValue, PageHeader, Pagination, Select, Spinner, Stat, StatRow, StatusBadge, TextInput,
  Textarea, Toolbar, ToolbarSpacer, useToast,
} from '../../ui';
import { BREAK_STATUSES, BREAK_TYPES, breakLabel, breakTone, kindOf } from './util.js';
import './reconciliation.css';

const count = (n) => formatQty(String(n ?? 0), { maxDecimals: 0 });

/** One reconciliation run: summary by break type, and the breaks to work through. */
export function ReconRun() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, 'admin', 'operations');
  const [status, setStatus] = useState('');
  const [type, setType] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState([]);
  const [marking, setMarking] = useState(null); // 'explained' | 'resolved' | 'open'
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const [rerunning, setRerunning] = useState(false);

  const runQuery = useQuery({ queryKey: ['recon', 'run', id], queryFn: () => api.get(`/recon/runs/${id}`) });
  const filters = { run_id: id, status, break_type: type, q, page, pageSize: 100 };
  const breaks = useQuery({ queryKey: ['recon', 'breaks', filters], queryFn: () => api.get('/recon/breaks', filters) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['recon'] });
  const reset = (set) => (value) => {
    set(value);
    setPage(1);
    setSelected([]);
  };

  const mark = useMutation({
    mutationFn: () => api.post('/recon/breaks/bulk', { ids: selected, status: marking, note: note.trim() }),
    onSuccess: (out) => {
      const done = marking === 'open' ? 'reopened' : `marked ${marking}`;
      toast.success(`${out.updated} ${out.updated === 1 ? 'break' : 'breaks'} ${done}`);
      setMarking(null);
      setNote('');
      setSelected([]);
      refresh();
    },
    onError: (error) => setNoteError(errorMessage(error)),
  });
  const rerun = useMutation({
    mutationFn: () => api.post(`/recon/runs/${id}/rerun`),
    onSuccess: (run) => {
      setRerunning(false);
      setSelected([]);
      toast.success(`Reconciliation run again: ${run.break_count} ${run.break_count === 1 ? 'break' : 'breaks'}`);
      refresh();
    },
    onError: (error) => {
      setRerunning(false);
      toast.error(errorMessage(error));
    },
  });

  if (runQuery.isPending) return <Spinner label="Loading reconciliation" />;
  if (runQuery.error) return <ErrorState error={runQuery.error} onRetry={runQuery.refetch} />;
  const run = runQuery.data;
  const kind = kindOf(run.kind);
  const figure = (v) => (kind?.unit === 'money' ? formatMoney(v) : formatQty(v));
  const openMark = (to) => {
    setNote('');
    setNoteError('');
    setMarking(to);
  };
  const n = selected.length;

  return (
    <>
      <PageHeader
        title={`${kind?.label || run.kind}, run ${run.id}`}
        description={`${run.file_name || 'Statement'}${run.as_of ? `, as of ${formatDate(run.as_of)}` : ''}${run.period_from ? `, ${formatDate(run.period_from)} to ${formatDate(run.period_to)}` : ''}. Run ${formatDateTime(run.updated_at)} by ${run.created_by_name || 'an unknown user'}.`}
        back={{ to: '/reconciliation', label: 'reconciliation' }}
        status={run.open_count ? <StatusBadge status="open" tone="bad" label={`${run.open_count} open`} /> : <StatusBadge status="done" tone="good" label="Nothing open" />}
        actions={(
          <>
            <Button onClick={() => download(`/recon/runs/${run.id}/breaks.csv`, undefined, { filename: `reconciliation-${run.id}-breaks.csv` }).catch((error) => toast.error(errorMessage(error)))} disabled={!run.break_count}>Export breaks</Button>
            {canWrite ? <Button onClick={() => setRerunning(true)} disabled={run.batch_status !== 'validated'}>Run again</Button> : null}
          </>
        )}
      />
      <div className="stack">
        <StatRow>
          <Stat label="Lines compared" value={count(run.compared_count)} />
          <Stat label="Matched" value={count(run.matched_count)} />
          <Stat label="Breaks" value={count(run.break_count)} />
          <Stat label="Still open" value={count(run.open_count)} signValue={run.open_count ? -1 : undefined} />
        </StatRow>
        <KeyValue
          columns={3}
          items={[
            { label: 'Statement', value: run.source_batch_id ? <Link to={`/imports/batches/${run.source_batch_id}`}>Batch {run.source_batch_id}</Link> : null },
            { label: 'Tolerance', value: figure(run.tolerance) },
            { label: 'Ours and theirs', value: 'Ours is the books, theirs is the statement' },
          ]}
        />

        <section>
          <h2 className="reconciliation-subhead">Breaks by type</h2>
          <DataTable
            caption="Breaks by type"
            rowKey="break_type"
            maxHeight="none"
            columns={[
              { key: 'break_type', label: 'Break', render: (s) => breakLabel(s.break_type) },
              { key: 'total', label: 'Total', format: 'qty', width: 100 },
              { key: 'open', label: 'Open', format: 'qty', width: 100 },
              { key: 'explained', label: 'Explained', format: 'qty', width: 100 },
              { key: 'resolved', label: 'Resolved', format: 'qty', width: 100 },
            ]}
            rows={run.summary}
            onRowClick={(s) => reset(setType)(s.break_type)}
            empty={{ title: 'No breaks', description: 'Everything on the statement agrees with the books.' }}
          />
        </section>

        <section>
          <h2 className="reconciliation-subhead">Breaks</h2>
          <Toolbar>
            <TextInput type="search" aria-label="Search breaks" placeholder="Search account, security or reference" value={q} onChange={reset(setQ)} />
            <Select aria-label="Filter by status" placeholder="Status: any" value={status} onChange={reset(setStatus)} options={BREAK_STATUSES} />
            <Select aria-label="Filter by break type" placeholder="Break: any" value={type} onChange={reset(setType)} options={BREAK_TYPES.filter((b) => b.value !== 'price')} />
            <ToolbarSpacer />
            {canWrite ? (
              <>
                <span className="muted" role="status">{n ? `${n} selected` : 'Select breaks to mark them'}</span>
                <Button onClick={() => openMark('explained')} disabled={!n}>Mark explained</Button>
                <Button onClick={() => openMark('resolved')} disabled={!n}>Mark resolved</Button>
                <Button variant="quiet" onClick={() => openMark('open')} disabled={!n}>Reopen</Button>
              </>
            ) : null}
          </Toolbar>
          <DataTable
            caption="Reconciliation breaks"
            columns={[
              { key: 'account_code', label: 'Account', render: (b) => (b.account_code ? <span title={b.account_name}>{b.account_code}</span> : '—') },
              ...(run.kind === 'cash' ? [] : [{ key: 'security_code', label: 'Security', render: (b) => (b.security_code ? <>{b.security_code}<span className="reconciliation-note">{b.security_name}</span></> : '—') }]),
              ...(run.kind === 'transactions' ? [{ key: 'key', label: 'Reference' }] : []),
              { key: 'date', label: 'Date', width: 110, render: (b) => formatDate(b.detail?.date) },
              { key: 'break_type', label: 'Break', render: (b) => breakLabel(b.break_type) },
              { key: 'ours', label: 'Ours', align: 'right', render: (b) => <span className="num">{figure(b.ours)}</span> },
              { key: 'theirs', label: 'Theirs', align: 'right', render: (b) => <span className="num">{figure(b.theirs)}</span> },
              { key: 'difference', label: 'Difference', align: 'right', signed: true, render: (b) => <span className="num">{kind?.unit === 'money' ? formatMoney(b.difference, { sign: true }) : formatQty(b.difference)}</span> },
              { key: 'status', label: 'Status', width: 120, render: (b) => <StatusBadge status={b.status} tone={breakTone(b.status)} /> },
              { key: 'note', label: 'Note', render: (b) => (b.note ? <>{b.note}{b.resolved_by_name ? <span className="reconciliation-note">{b.resolved_by_name}, {formatDateTime(b.resolved_at)}</span> : null}</> : '—') },
            ]}
            rows={breaks.data?.rows}
            loading={breaks.isPending}
            error={breaks.error}
            onRetry={breaks.refetch}
            selectable={canWrite}
            selected={selected}
            onSelectedChange={setSelected}
            empty={{
              title: status || type || q ? 'No breaks match these filters' : 'No breaks in this run',
              description: status || type || q ? 'Clear a filter to see the others.' : 'Everything on the statement agrees with the books.',
            }}
          />
          <Pagination page={page} pageSize={100} total={breaks.data?.total} onPageChange={setPage} />
        </section>
      </div>

      <Dialog
        open={Boolean(marking)}
        onClose={mark.isPending ? undefined : () => setMarking(null)}
        title={marking === 'open' ? `Reopen ${n} ${n === 1 ? 'break' : 'breaks'}?` : `Mark ${n} ${n === 1 ? 'break' : 'breaks'} ${marking}`}
        size="sm"
        footer={(
          <>
            <Button onClick={() => setMarking(null)} disabled={mark.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => mark.mutate()} busy={mark.isPending} disabled={marking !== 'open' && !note.trim()}>
              {marking === 'open' ? 'Reopen' : marking === 'explained' ? 'Mark explained' : 'Mark resolved'}
            </Button>
          </>
        )}
      >
        <div className="stack">
          <p>
            {marking === 'explained' ? 'Explained means the difference is understood and expected to clear by itself, such as a trade still settling.' : null}
            {marking === 'resolved' ? 'Resolved means the difference has been corrected, in the books or by the custodian or bank.' : null}
            {marking === 'open' ? 'The breaks go back to open and keep their notes.' : null}
          </p>
          {marking !== 'open' ? (
            <Field label="Note" required error={noteError} help="Saved on each selected break">
              <Textarea value={note} onChange={setNote} rows={3} />
            </Field>
          ) : null}
        </div>
      </Dialog>

      <ConfirmDialog
        open={rerunning}
        title="Run this reconciliation again?"
        message="The statement is compared with the books as they stand now. Breaks that have gone disappear; a note stays only on a break that is still there with the same difference."
        confirmLabel="Run again"
        cancelLabel="Keep current result"
        busy={rerun.isPending}
        onConfirm={() => rerun.mutate()}
        onCancel={() => setRerunning(false)}
      />
    </>
  );
}
