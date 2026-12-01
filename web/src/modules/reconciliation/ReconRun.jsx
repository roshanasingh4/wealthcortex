import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { CircleCheck, Download, Equal, GitCompareArrows, MessageSquareText, MoreHorizontal, RotateCcw, RotateCw, Rows3, SearchX, TriangleAlert } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import {
  Banner, Button, ConfirmDialog, DataTable, Dialog, DropdownMenu, ErrorState, Field, FilterBar, FilterChip, IconButton, MenuItem, MenuSeparator, MetricCard,
  MetricRow, Money, Num, PageHeader, Pagination, SearchInput, Skeleton, SkeletonTable, StatusBadge, Textarea, cx, useToast,
} from '../../ui';
import { BREAK_STATUSES, BREAK_TYPES, breakLabel, breakShort, breakTone, kindOf } from './util.js';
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

  if (runQuery.isPending) {
    return (
      <div className="stack" role="status">
        <span className="visually-hidden">Loading reconciliation</span>
        <div className="reconciliation-loadhead">
          <Skeleton width={340} height={24} />
          <Skeleton width={420} height={14} />
        </div>
        <MetricRow>
          {['Lines compared', 'Matched', 'Breaks', 'Still open'].map((label) => <MetricCard key={label} label={label} loading />)}
        </MetricRow>
        <SkeletonTable rows={8} columns={7} label="Loading breaks" />
      </div>
    );
  }
  if (runQuery.error) return <ErrorState error={runQuery.error} onRetry={runQuery.refetch} />;
  const run = runQuery.data;
  const kind = kindOf(run.kind);
  const money = kind?.unit === 'money';
  const figure = (v) => (money ? formatMoney(v) : formatQty(v));
  const openMark = (to) => {
    setNote('');
    setNoteError('');
    setMarking(to);
  };
  const n = selected.length;
  const filtered = Boolean(status || type || q);
  const clearFilters = () => {
    setStatus('');
    setType('');
    setQ('');
    setPage(1);
    setSelected([]);
  };
  const matchedShare = Number(run.compared_count) > 0 ? formatPct(String((Number(run.matched_count) / Number(run.compared_count)) * 100), { decimals: 0 }) : null;
  const summary = run.summary || [];
  const markRow = (row, to) => {
    setSelected([row.id]);
    openMark(to);
  };

  return (
    <>
      <PageHeader
        title={`${kind?.label || run.kind}, run ${run.id}`}
        description={`${run.file_name || 'Statement'}${run.as_of ? ` · as of ${formatDate(run.as_of)}` : ''}${run.period_from ? ` · ${formatDate(run.period_from)} to ${formatDate(run.period_to)}` : ''} · run ${formatDateTime(run.updated_at)} by ${run.created_by_name || 'an unknown user'}`}
        status={run.open_count ? <StatusBadge status="open" tone="negative" label={`${run.open_count} open`} /> : <StatusBadge status="done" label="Nothing open" />}
        meta={(
          <span className="reconciliation-meta">
            {run.source_batch_id ? <span>Statement <Link to={`/imports/batches/${run.source_batch_id}`}>Batch {run.source_batch_id}</Link></span> : null}
            <span>Tolerance <span className="num">{figure(run.tolerance)}</span></span>
            <span>Ours is the books, theirs is the statement</span>
          </span>
        )}
        actions={(
          <>
            <Button icon={Download} onClick={() => download(`/recon/runs/${run.id}/breaks.csv`, undefined, { filename: `reconciliation-${run.id}-breaks.csv` }).catch((error) => toast.error(errorMessage(error)))} disabled={!run.break_count}>Export breaks</Button>
            {canWrite ? <Button icon={RotateCw} onClick={() => setRerunning(true)} disabled={run.batch_status !== 'validated'}>Run again</Button> : null}
          </>
        )}
      />
      <div className="stack">
        <MetricRow>
          <MetricCard label="Lines compared" icon={Rows3} value={count(run.compared_count)} />
          <MetricCard label="Matched" icon={Equal} value={count(run.matched_count)} hint={matchedShare ? `${matchedShare} of lines` : undefined} />
          <MetricCard label="Breaks" icon={GitCompareArrows} value={count(run.break_count)} />
          <MetricCard label="Still open" icon={TriangleAlert} value={count(run.open_count)} signValue={run.open_count ? -1 : undefined} hint={run.open_count ? 'To explain or resolve' : run.break_count ? 'All explained or resolved' : undefined} />
        </MetricRow>

        {summary.length ? (
          <div className="reconciliation-types" role="group" aria-label="Breaks by type">
            {summary.map((s) => {
              const on = type === s.break_type;
              return (
                <button key={s.break_type} type="button" className={cx('reconciliation-type', on && 'is-on')} aria-pressed={on} onClick={() => reset(setType)(on ? '' : s.break_type)}>
                  <span className="reconciliation-type__label">{breakLabel(s.break_type)}</span>
                  <span className="reconciliation-type__value">{count(s.total)}</span>
                  <span className="reconciliation-type__bar" aria-hidden="true">
                    {[['open', s.open], ['explained', s.explained], ['resolved', s.resolved]].filter(([, v]) => Number(v) > 0).map(([key, v]) => (
                      <span key={key} className={`reconciliation-type__part is-${key}`} style={{ flexGrow: Number(v) }} />
                    ))}
                  </span>
                  <span className="reconciliation-type__foot">
                    {count(s.open)} open · {count(s.explained)} explained · {count(s.resolved)} resolved
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <Banner tone="success" title="No breaks">Everything on the statement agrees with the books.</Banner>
        )}

        <div>
          <FilterBar aria-label="Break filters" onClear={status || type ? clearFilters : undefined}>
            <SearchInput className="reconciliation-search" aria-label="Search breaks" placeholder="Search account, security or reference" value={q} onChange={reset(setQ)} />
            <FilterChip label="Status" value={status} onChange={reset(setStatus)} options={BREAK_STATUSES} />
            <FilterChip label="Break type" value={type} onChange={reset(setType)} options={BREAK_TYPES.filter((b) => b.value !== 'price')} width={280} />
          </FilterBar>
          <DataTable
            caption="Reconciliation breaks"
            columns={[
              { key: 'account_code', label: 'Account', mono: true, render: (b) => (b.account_code ? <span title={b.account_name}>{b.account_code}</span> : '—') },
              ...(run.kind === 'cash' ? [] : [{
                key: 'security_code', label: 'Security',
                render: (b) => (b.security_code ? <span className="reconciliation-security" title={b.security_name || undefined}><span className="reconciliation-security__code">{b.security_code}</span><span className="reconciliation-security__name">{b.security_name}</span></span> : '—'),
              }]),
              ...(run.kind === 'transactions' ? [{ key: 'key', label: 'Reference', mono: true }] : []),
              { key: 'date', label: 'Date', width: 100, render: (b) => formatDate(b.detail?.date) },
              { key: 'break_type', label: 'Break', render: (b) => <span title={breakLabel(b.break_type)}>{breakShort(b.break_type)}</span> },
              { key: 'ours', label: 'Ours', align: 'right', render: (b) => (money ? <Money value={b.ours} /> : <Num value={b.ours} />) },
              { key: 'theirs', label: 'Theirs', align: 'right', render: (b) => (money ? <Money value={b.theirs} /> : <Num value={b.theirs} />) },
              { key: 'difference', label: 'Difference', align: 'right', render: (b) => (money ? <Money value={b.difference} signed showPlus /> : <Num value={b.difference} signed />) },
              { key: 'status', label: 'Status', width: 120, render: (b) => <StatusBadge status={b.status} tone={breakTone(b.status)} /> },
              { key: 'note', label: 'Note', wrap: true, className: 'reconciliation-notecell', render: (b) => (b.note ? <><span className="reconciliation-notetext" title={b.note}>{b.note}</span>{b.resolved_by_name ? <span className="reconciliation-note">{b.resolved_by_name}, {formatDateTime(b.resolved_at)}</span> : null}</> : '—') },
            ]}
            rows={breaks.data?.rows}
            loading={breaks.isPending}
            error={breaks.error}
            onRetry={breaks.refetch}
            selectable={canWrite}
            selected={selected}
            onSelectedChange={setSelected}
            bulkActions={canWrite ? (
              <>
                <Button size="sm" icon={MessageSquareText} onClick={() => openMark('explained')}>Mark explained</Button>
                <Button size="sm" icon={CircleCheck} onClick={() => openMark('resolved')}>Mark resolved</Button>
                <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => openMark('open')}>Reopen</Button>
              </>
            ) : undefined}
            rowActions={canWrite ? (b) => (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for break on ${[b.account_code, b.security_code].filter(Boolean).join(' ') || `line ${b.id}`}`} size="sm" tooltip={false} />}>
                {b.status !== 'explained' ? <MenuItem icon={MessageSquareText} onSelect={() => markRow(b, 'explained')}>Mark explained</MenuItem> : null}
                {b.status !== 'resolved' ? <MenuItem icon={CircleCheck} onSelect={() => markRow(b, 'resolved')}>Mark resolved</MenuItem> : null}
                {b.status !== 'open' ? <MenuSeparator /> : null}
                {b.status !== 'open' ? <MenuItem icon={RotateCcw} onSelect={() => markRow(b, 'open')}>Reopen</MenuItem> : null}
              </DropdownMenu>
            ) : undefined}
            empty={filtered
              ? { icon: SearchX, title: 'No breaks match these filters', description: 'Clear the search box or remove a filter.', action: <Button onClick={clearFilters}>Clear filters</Button> }
              : { icon: CircleCheck, title: 'No breaks in this run', description: 'Everything on the statement agrees with the books.' }}
            footer={<Pagination page={page} pageSize={100} total={breaks.data?.total} onPageChange={setPage} />}
          />
        </div>
      </div>

      <Dialog
        open={Boolean(marking)}
        onClose={mark.isPending ? undefined : () => setMarking(null)}
        title={marking === 'open' ? `Reopen ${n} ${n === 1 ? 'break' : 'breaks'}?` : `Mark ${n} ${n === 1 ? 'break' : 'breaks'} ${marking}`}
        size="md"
        footer={(
          <>
            <Button variant="ghost" onClick={() => setMarking(null)} disabled={mark.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => mark.mutate()} busy={mark.isPending} disabled={marking !== 'open' && !note.trim()}>
              {marking === 'open' ? 'Reopen' : marking === 'explained' ? 'Mark explained' : 'Mark resolved'}
            </Button>
          </>
        )}
      >
        <div className="stack">
          <p className="reconciliation-dialogtext">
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
