import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { CircleCheck, Download, Equal, GitCompareArrows, ListTodo, LockKeyhole, LockKeyholeOpen, MessageSquareText, MessagesSquare, MoreHorizontal, RotateCcw, RotateCw, Rows3, SearchX, TriangleAlert, UserRound } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import {
  Badge, Banner, Button, ConfirmDialog, DataTable, Dialog, DropdownMenu, ErrorState, Field, FilterBar, FilterChip, IconButton, MenuItem, MenuSeparator, MetricCard,
  MetricRow, Money, Num, PageHeader, Pagination, RefPicker, SearchInput, Select, Skeleton, SkeletonTable, SkeletonText, StatusBadge, Textarea, cx, useToast,
} from '../../ui';
import { ASSIGNED, BREAK_STATUSES, BREAK_TYPES, REASON_CODES, ageLabel, ageTone, breakLabel, breakShort, breakTone, kindOf, reasonLabel } from './util.js';
import './reconciliation.css';

const count = (n) => formatQty(String(n ?? 0), { maxDecimals: 0 });
const breakName = (b) => [b.account_code, b.security_code].filter(Boolean).join(' ') || `line ${b.id}`;

/** The comment thread of a break. It follows the break from run to run, so earlier days' comments are here too. */
function CommentsDialog({ brk, canWrite, onClose }) {
  const queryClient = useQueryClient();
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const thread = useQuery({ queryKey: ['recon', 'comments', brk.id], queryFn: () => api.get(`/recon/breaks/${brk.id}/comments`) });
  const add = useMutation({
    mutationFn: () => api.post(`/recon/breaks/${brk.id}/comments`, { body: body.trim() }),
    onSuccess: () => {
      setBody('');
      queryClient.invalidateQueries({ queryKey: ['recon'] });
    },
    onError: (err) => setError(errorMessage(err)),
  });
  return (
    <Dialog
      open
      onClose={add.isPending ? undefined : onClose}
      title={`Comments on ${breakName(brk)}`}
      description={`First seen ${formatDate(brk.first_seen_on)}. Comments stay with the break from one run to the next.`}
      size="md"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={add.isPending}>Close</Button>
          {canWrite ? <Button variant="primary" busy={add.isPending} disabled={!body.trim()} onClick={() => { setError(''); add.mutate(); }}>Add comment</Button> : null}
        </>
      )}
    >
      <div className="stack">
        {thread.isPending ? <SkeletonText lines={3} /> : null}
        {thread.error ? <ErrorState error={thread.error} onRetry={thread.refetch} /> : null}
        {thread.data && !thread.data.length ? <p className="reconciliation-dialogtext">Nobody has commented on this break yet.</p> : null}
        {thread.data?.length ? (
          <ul className="reconciliation-thread" aria-label="Comments">
            {thread.data.map((c) => (
              <li key={c.id} className="reconciliation-comment">
                <span className="reconciliation-comment__who">{c.created_by_name || 'Unknown user'} <span className="reconciliation-note">{formatDateTime(c.created_at)}</span></span>
                <span className="reconciliation-comment__body">{c.body}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {canWrite ? (
          <Field label="New comment" error={error}>
            <Textarea value={body} onChange={setBody} rows={3} />
          </Field>
        ) : null}
      </div>
    </Dialog>
  );
}

/** A follow-up task about one break: it belongs to the break's account and keeps pointing at the break in later runs. */
function TaskDialog({ brk, onClose }) {
  const toast = useToast();
  const [title, setTitle] = useState(`Look into the break on ${breakName(brk)}`);
  const [assignee, setAssignee] = useState(brk.assigned_to ?? null);
  const [error, setError] = useState('');
  const create = useMutation({
    mutationFn: () => api.post('/tasks', { title: title.trim(), assigned_to: assignee || undefined, link_kind: 'recon_break', link_id: brk.id }),
    onSuccess: () => {
      toast.success('Task created');
      onClose();
    },
    onError: (err) => setError(errorMessage(err)),
  });
  return (
    <Dialog
      open
      onClose={create.isPending ? undefined : onClose}
      title="Create a task for this break"
      size="md"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={create.isPending}>Cancel</Button>
          <Button variant="primary" busy={create.isPending} disabled={!title.trim()} onClick={() => { setError(''); create.mutate(); }}>Create task</Button>
        </>
      )}
    >
      <div className="stack">
        <Field label="Task" required error={error}>
          <Textarea value={title} onChange={setTitle} rows={2} />
        </Field>
        <Field label="Assigned to" help="Empty gives the task to you">
          <RefPicker resource="tasks/assignees" value={assignee} label={brk.assigned_to_name} onChange={setAssignee} />
        </Field>
      </div>
    </Dialog>
  );
}

/** One reconciliation run: summary by break type, and the breaks to work through. */
export function ReconRun() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const mayWrite = hasRole(user, 'admin', 'operations');
  const maySignOff = hasRole(user, 'admin', 'operations', 'checker');
  const [status, setStatus] = useState('');
  const [assigned, setAssigned] = useState('');
  const [reason, setReason] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [assignee, setAssignee] = useState(null);
  const [commenting, setCommenting] = useState(null);
  const [tasking, setTasking] = useState(null);
  const [signing, setSigning] = useState(null); // 'sign-off' | 'reopen'
  const [signNote, setSignNote] = useState('');
  const [signError, setSignError] = useState('');
  const [type, setType] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState([]);
  const [marking, setMarking] = useState(null); // 'explained' | 'resolved' | 'open'
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const [rerunning, setRerunning] = useState(false);

  const runQuery = useQuery({ queryKey: ['recon', 'run', id], queryFn: () => api.get(`/recon/runs/${id}`) });
  const filters = { run_id: id, status, break_type: type, q, mine: assigned === 'mine' ? '1' : undefined, unassigned: assigned === 'unassigned' ? '1' : undefined, page, pageSize: 100 };
  const breaks = useQuery({ queryKey: ['recon', 'breaks', filters], queryFn: () => api.get('/recon/breaks', filters) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['recon'] });
  const reset = (set) => (value) => {
    set(value);
    setPage(1);
    setSelected([]);
  };

  const mark = useMutation({
    mutationFn: () => api.post('/recon/breaks/bulk', { ids: selected, status: marking, note: note.trim(), reason_code: marking === 'open' ? undefined : reason }),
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
  const assign = useMutation({
    mutationFn: () => api.post('/recon/breaks/assign', { ids: selected, assigned_to: assignee }),
    onSuccess: (out) => {
      toast.success(assignee ? `${out.updated} ${out.updated === 1 ? 'break' : 'breaks'} assigned` : `${out.updated} ${out.updated === 1 ? 'break is' : 'breaks are'} no longer assigned`);
      setAssigning(false);
      setSelected([]);
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const sign = useMutation({
    mutationFn: () => (signing === 'reopen' ? api.post(`/recon/runs/${id}/reopen`, { reason: signNote.trim() }) : api.post(`/recon/runs/${id}/sign-off`, { note: signNote.trim() || null })),
    onSuccess: () => {
      toast.success(signing === 'reopen' ? 'Sign-off taken back' : 'Reconciliation signed off');
      setSigning(null);
      refresh();
    },
    onError: (error) => setSignError(errorMessage(error)),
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
  const signedOff = Boolean(run.signed_off_at);
  // A signed-off run is closed: its breaks change again only after the sign-off is taken back.
  const canWrite = mayWrite && !signedOff;
  const openMark = (to) => {
    setNote('');
    setNoteError('');
    setReason('');
    setMarking(to);
  };
  const openSign = (what) => {
    setSignNote('');
    setSignError('');
    setSigning(what);
  };
  const openAssign = (row) => {
    if (row) setSelected([row.id]);
    setAssignee(row?.assigned_to ?? null);
    setAssigning(true);
  };
  const n = selected.length;
  const filtered = Boolean(status || type || q || assigned);
  const clearFilters = () => {
    setAssigned('');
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
        status={signedOff ? <StatusBadge status="approved" label="Signed off" /> : run.open_count ? <StatusBadge status="open" tone="negative" label={`${run.open_count} open`} /> : <StatusBadge status="done" label="Nothing open" />}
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
            {mayWrite && !signedOff ? <Button icon={RotateCw} onClick={() => setRerunning(true)} disabled={run.batch_status !== 'validated'}>Run again</Button> : null}
            {maySignOff && signedOff ? <Button icon={LockKeyholeOpen} onClick={() => openSign('reopen')}>Take back sign-off</Button> : null}
            {maySignOff && !signedOff ? (
              <Button
                variant="primary"
                icon={LockKeyhole}
                onClick={() => openSign('sign-off')}
                disabledReason={run.open_count ? 'Explain or resolve every open break first.' : Number(run.created_by) === Number(user?.id) || Number(run.last_run_by) === Number(user?.id) ? 'Someone other than the person who ran it signs it off.' : undefined}
              >
                Sign off
              </Button>
            ) : null}
          </>
        )}
      />
      <div className="stack">
        {signedOff ? (
          <Banner tone="success" title={`Signed off by ${run.signed_off_by_name || 'another user'} on ${formatDateTime(run.signed_off_at)}`}>
            {run.sign_off_note ? `${run.sign_off_note} ` : ''}The run cannot be run again and its breaks cannot be changed unless the sign-off is taken back.
          </Banner>
        ) : null}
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
          <FilterBar aria-label="Break filters" onClear={status || type || assigned ? clearFilters : undefined}>
            <SearchInput className="reconciliation-search" aria-label="Search breaks" placeholder="Search account, security or reference" value={q} onChange={reset(setQ)} />
            <FilterChip label="Status" value={status} onChange={reset(setStatus)} options={BREAK_STATUSES} />
            <FilterChip label="Break type" value={type} onChange={reset(setType)} options={BREAK_TYPES.filter((b) => b.value !== 'price')} width={280} />
            <FilterChip label="Assigned" aria-label="Filter by assignee" value={assigned} onChange={reset(setAssigned)} options={ASSIGNED} />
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
              { key: 'age_days', label: 'Open for', width: 100, render: (b) => <span title={`First seen ${formatDate(b.first_seen_on)}${b.detail?.recurred ? '. Marked resolved before, and still on the statement' : ''}`}><Badge tone={b.status === 'open' ? ageTone(b.age_days) : 'neutral'}>{ageLabel(b.age_days)}</Badge></span> },
              { key: 'status', label: 'Status', width: 120, render: (b) => <StatusBadge status={b.status} tone={breakTone(b.status)} /> },
              { key: 'assigned_to_name', label: 'Assigned to', render: (b) => b.assigned_to_name || '—' },
              {
                key: 'note', label: 'Note', wrap: true, className: 'reconciliation-notecell',
                render: (b) => (b.note || b.comment_count ? (
                  <>
                    {b.note ? <span className="reconciliation-notetext" title={b.note}>{b.reason_code ? `${reasonLabel(b.reason_code)}. ` : ''}{b.note}</span> : null}
                    {b.resolved_by_name ? <span className="reconciliation-note">{b.resolved_by_name}, {formatDateTime(b.resolved_at)}</span> : null}
                    {b.comment_count ? <button type="button" className="reconciliation-commentlink" onClick={() => setCommenting(b)}>{b.comment_count === 1 ? '1 comment' : `${b.comment_count} comments`}</button> : null}
                  </>
                ) : '—'),
              },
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
                <Button size="sm" icon={UserRound} onClick={() => openAssign(null)}>Assign</Button>
                <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => openMark('open')}>Reopen</Button>
              </>
            ) : undefined}
            rowActions={(b) => (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for break on ${breakName(b)}`} size="sm" tooltip={false} />}>
                <MenuItem icon={MessagesSquare} onSelect={() => setCommenting(b)}>Comments</MenuItem>
                {mayWrite ? <MenuItem icon={UserRound} onSelect={() => openAssign(b)}>Assign</MenuItem> : null}
                {mayWrite && b.account_code ? <MenuItem icon={ListTodo} onSelect={() => setTasking(b)}>Create task</MenuItem> : null}
                {canWrite ? <MenuSeparator /> : null}
                {canWrite && b.status !== 'explained' ? <MenuItem icon={MessageSquareText} onSelect={() => markRow(b, 'explained')}>Mark explained</MenuItem> : null}
                {canWrite && b.status !== 'resolved' ? <MenuItem icon={CircleCheck} onSelect={() => markRow(b, 'resolved')}>Mark resolved</MenuItem> : null}
                {canWrite && b.status !== 'open' ? <MenuItem icon={RotateCcw} onSelect={() => markRow(b, 'open')}>Reopen</MenuItem> : null}
              </DropdownMenu>
            )}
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
            <Button variant="primary" onClick={() => mark.mutate()} busy={mark.isPending} disabled={marking !== 'open' && (!note.trim() || !reason)}>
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
            <Field label="Reason" required>
              <Select value={reason} onChange={setReason} placeholder="Choose a reason" options={REASON_CODES} />
            </Field>
          ) : null}
          {marking !== 'open' ? (
            <Field label="Note" required error={noteError} help="Saved on each selected break">
              <Textarea value={note} onChange={setNote} rows={3} />
            </Field>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={assigning}
        onClose={assign.isPending ? undefined : () => setAssigning(false)}
        title={`Assign ${n} ${n === 1 ? 'break' : 'breaks'}`}
        size="md"
        footer={(
          <>
            <Button variant="ghost" onClick={() => setAssigning(false)} disabled={assign.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => assign.mutate()} busy={assign.isPending}>{assignee ? 'Assign' : 'Leave unassigned'}</Button>
          </>
        )}
      >
        <Field label="Assigned to" help="The person who looks into the break. It stays with them when the break is carried into the next run. Empty takes it back.">
          <RefPicker resource="tasks/assignees" value={assignee} onChange={setAssignee} />
        </Field>
      </Dialog>

      <Dialog
        open={Boolean(signing)}
        onClose={sign.isPending ? undefined : () => setSigning(null)}
        title={signing === 'reopen' ? 'Take back the sign-off?' : 'Sign off this reconciliation'}
        size="md"
        footer={(
          <>
            <Button variant="ghost" onClick={() => setSigning(null)} disabled={sign.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => { setSignError(''); sign.mutate(); }} busy={sign.isPending} disabled={signing === 'reopen' && !signNote.trim()}>
              {signing === 'reopen' ? 'Take back sign-off' : 'Sign off'}
            </Button>
          </>
        )}
      >
        <div className="stack">
          <p className="reconciliation-dialogtext">
            {signing === 'reopen'
              ? 'The run can then be run again and its breaks changed. The reason is kept in the audit log.'
              : 'Signing off confirms that every break has been explained or resolved. The run can no longer be run again and its breaks can no longer be changed.'}
          </p>
          <Field label={signing === 'reopen' ? 'Reason' : 'Note'} required={signing === 'reopen'} optional={signing !== 'reopen'} error={signError}>
            <Textarea value={signNote} onChange={setSignNote} rows={3} />
          </Field>
        </div>
      </Dialog>

      {commenting ? <CommentsDialog brk={commenting} canWrite={mayWrite} onClose={() => setCommenting(null)} /> : null}
      {tasking ? <TaskDialog brk={tasking} onClose={() => setTasking(null)} /> : null}

      <ConfirmDialog
        open={rerunning}
        title="Run this reconciliation again?"
        message="The statement is compared with the books as they stand now. Breaks that have gone disappear. A break that is still there keeps its age, comments and assignee, and keeps its status and note only while the difference is the same."
        confirmLabel="Run again"
        cancelLabel="Keep current result"
        busy={rerun.isPending}
        onConfirm={() => rerun.mutate()}
        onCancel={() => setRerunning(false)}
      />
    </>
  );
}
