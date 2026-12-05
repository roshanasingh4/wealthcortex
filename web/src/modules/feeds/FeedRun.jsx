import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { CircleCheck, Download, Link2, ListChecks, RefreshCw, Trash2 } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { formatDateTime } from '../../lib/format.js';
import {
  Banner, Button, Card, Checkbox, ConfirmDialog, DataTable, DescriptionList, Dialog, ErrorState, Field, LinkButton, MetricCard, MetricRow, PageHeader, Pagination, RefPicker,
  SegmentedControl, Select, Skeleton, StatusBadge, Tabs, useBreadcrumb, useToast,
} from '../../ui';
import { ITEM_TABS, afterCommit, canWrite, commitConsequence, countsByStatus, formatBytes, plural, runStatus } from './util.js';
import './feeds.css';

const KIND_WORDS = { instrument: 'Instrument', account: 'Folio', txn_type: 'Transaction type', row: 'Line' };

/** Link one unmatched row to a security, an account or a transaction type. The link is kept for later files. */
function LinkDialog({ item, onClose, onSave, busy, txnTypes }) {
  const [target, setTarget] = useState(null);
  const [type, setType] = useState('');
  if (!item) return null;
  const isType = item.kind === 'txn_type';
  const isAccount = item.kind === 'account';
  const ready = isType ? Boolean(type) : Boolean(target);
  const save = () => onSave(isType ? { item_id: item.id, action: 'map', txn_type_code: type } : isAccount ? { item_id: item.id, action: 'map', account_id: target } : { item_id: item.id, action: 'map', security_id: target });
  return (
    <Dialog
      open
      onClose={onClose}
      title={isType ? 'Choose a transaction type' : isAccount ? 'Link this folio to an account' : 'Link to a security'}
      description={item.label}
      footer={(
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!ready} onClick={save}>Save link</Button>
        </>
      )}
    >
      {isType ? (
        <Field label="Load these lines as" help="Kept in the registrar transaction types, so later files use it too.">
          <Select value={type} onChange={setType} placeholder="Choose a type" options={txnTypes} />
        </Field>
      ) : (
        <Field label={isAccount ? 'Account' : 'Security'} help="The link is saved: later files match this by themselves. Remove it under Feed setup if it is wrong.">
          <RefPicker resource={isAccount ? 'accounts' : 'securities'} value={target} onChange={(id) => setTarget(id)} data-autofocus />
        </Field>
      )}
    </Dialog>
  );
}

function Items({ run, tab, writer, onResolve, onAdd, busy }) {
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState([]);
  const [linking, setLinking] = useState(null);
  const filters = { status: tab, page, pageSize: 50 };
  const items = useQuery({ queryKey: ['feeds', 'runs', run.id, 'items', filters], queryFn: () => api.get(`/feeds/runs/${run.id}/items`, filters) });
  const txnTypes = useQuery({ queryKey: ['txn-types'], queryFn: () => api.get('/txn-types'), staleTime: 5 * 60 * 1000, enabled: tab === 'unmatched' && run.kind === 'transaction' });
  const open = run.status === 'preview' && writer;
  const rows = items.data?.rows || [];
  const addable = (row) => row.kind === 'instrument' && Boolean(row.data?.draft);
  const chosen = rows.filter((r) => selected.includes(r.id));

  const columns = [
    { key: 'line_no', label: 'Line', width: 72, align: 'right', mono: true },
    { key: 'kind', label: 'What', width: 130, render: (r) => KIND_WORDS[r.kind] || r.kind },
    {
      key: 'label', label: tab === 'error' ? 'Field' : 'In the file', wrap: true,
      render: (r) => (tab === 'error' ? r.field || 'Whole line' : (
        <span className="feeds-twoline">
          <span>{r.label || r.key}</span>
          {r.occurrences > 1 ? <span className="feeds-twoline__sub">On {plural(r.occurrences, 'line')}</span> : null}
        </span>
      )),
    },
    { key: 'message', label: tab === 'error' ? 'What was expected' : 'Why', wrap: true },
  ];

  return (
    <>
      <DataTable
        caption={ITEM_TABS.find((t) => t.id === tab)?.label}
        columns={columns}
        rows={items.data?.rows}
        loading={items.isPending}
        error={items.error}
        onRetry={items.refetch}
        selectable={open && (tab === 'unmatched' || (tab === 'new' && run.kind === 'master'))}
        selected={selected}
        onSelectedChange={setSelected}
        bulkActions={tab === 'unmatched' ? (
          <>
            {chosen.some(addable) ? (
              <Button size="sm" busy={busy} onClick={() => onAdd(chosen.filter(addable).map((r) => r.id)).then(() => setSelected([]))}>
                Add to security master
              </Button>
            ) : null}
            <Button size="sm" busy={busy} onClick={() => onResolve(chosen.filter((r) => r.kind !== 'row' || r.data?.can_ignore).map((r) => ({ item_id: r.id, action: 'ignore' }))).then(() => setSelected([]))}>
              Set aside
            </Button>
          </>
        ) : tab === 'new' ? (
          <Button size="sm" variant="primary" busy={busy} onClick={() => onAdd(selected, true)}>Add the selected securities</Button>
        ) : null}
        rowActions={open && tab === 'unmatched' ? (r) => (r.kind !== 'row' && !r.data?.group ? <Button size="sm" icon={Link2} onClick={() => setLinking(r)}>Link</Button> : null) : undefined}
        actionsAlwaysVisible
        empty={{ icon: CircleCheck, title: 'Nothing here', description: 'No row of this file is in this state.' }}
        footer={<Pagination page={page} pageSize={50} total={items.data?.total} onPageChange={setPage} />}
      />
      <LinkDialog
        key={linking?.id || 'none'}
        item={linking}
        busy={busy}
        txnTypes={(Array.isArray(txnTypes.data) ? txnTypes.data : txnTypes.data?.rows || []).map((t) => ({ value: t.code, label: `${t.code} · ${t.name}` }))}
        onClose={() => setLinking(null)}
        onSave={(resolution) => onResolve([resolution]).then(() => setLinking(null))}
      />
    </>
  );
}

/** One feed run: what the file held, what matched, what did not and why, and the step that loads it. */
export function FeedRun() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const writer = canWrite(user);
  const [tab, setTab] = useState(null);
  const [acceptErrors, setAcceptErrors] = useState(false);
  const [includeNew, setIncludeNew] = useState('none');
  const [updateExisting, setUpdateExisting] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [problem, setProblem] = useState('');

  const run = useQuery({ queryKey: ['feeds', 'runs', Number(id)], queryFn: () => api.get(`/feeds/runs/${id}`) });
  useBreadcrumb(run.data ? `Run ${run.data.id}` : '');

  const done = (message) => (updated) => {
    setProblem('');
    if (updated?.id) queryClient.setQueryData(['feeds', 'runs', Number(id)], updated);
    queryClient.invalidateQueries({ queryKey: ['feeds', 'runs'] });
    if (message) toast.success(typeof message === 'function' ? message(updated) : message);
    return updated;
  };
  const fail = (error) => {
    setProblem(errorMessage(error));
    throw error;
  };
  const post = (path) => (body) => api.post(`/feeds/runs/${id}/${path}`, body);
  const resolve = useMutation({ mutationFn: (resolutions) => post('resolve')({ resolutions }) });
  const refresh = useMutation({ mutationFn: post('refresh') });
  const addSecurities = useMutation({ mutationFn: (itemIds) => post('add-securities')({ item_ids: itemIds }) });
  const commit = useMutation({ mutationFn: post('commit') });
  const discard = useMutation({ mutationFn: post('discard') });
  const busy = resolve.isPending || refresh.isPending || addSecurities.isPending || commit.isPending || discard.isPending;

  if (run.error) return <ErrorState error={run.error} onRetry={run.refetch} />;
  if (run.isPending) return <Skeleton height={360} />;
  const r = run.data;
  const counts = countsByStatus(r);
  const tabs = ITEM_TABS.filter((t) => counts[t.id]).map((t) => ({ id: t.id, label: t.label, count: counts[t.id] }));
  const current = tabs.find((t) => t.id === tab)?.id || tabs[0]?.id || null;
  const status = runStatus(r);
  const preview = r.status === 'preview';
  const validation = r.summary?.validation;
  const isMaster = r.kind === 'master';
  const toLoad = isMaster ? (includeNew === 'all' ? r.new_rows : 0) + (updateExisting ? r.summary?.changed || 0 : 0) : r.matched_rows;
  const blockedByUnmatched = r.strict && r.unmatched_rows > 0;
  const blockedByErrors = r.error_rows > 0 && !acceptErrors;
  const nothing = isMaster ? includeNew === 'none' && !updateExisting : r.matched_rows === 0;
  const outcome = r.status === 'committed' ? (r.batch_id ? afterCommit(r) : { tone: 'success', text: `${plural((r.summary?.posted?.inserted || 0) + (r.summary?.posted?.updated || 0), 'price')} saved.` }) : null;

  const onResolve = (resolutions) => (resolutions.length ? resolve.mutateAsync(resolutions).then(done('Saved. The file was checked again.'), fail) : Promise.resolve());
  const onAdd = (itemIds, master = false) => (master
    ? commit.mutateAsync({ include_new: 'selected', item_ids: itemIds, accept_errors: acceptErrors }).then(done('Sent for approval.'), fail)
    : addSecurities.mutateAsync(itemIds).then((out) => {
      setProblem('');
      toast.success(`${plural(out.rows, 'security', 'securities')} sent for approval as import batch ${out.batch_id}. Check this file again once they are approved and posted.`);
      queryClient.invalidateQueries({ queryKey: ['feeds', 'runs'] });
    }, fail));
  const load = () => commit.mutateAsync({ accept_errors: acceptErrors, include_new: includeNew, update_existing: updateExisting }).then(done('File loaded.'), fail).finally(() => setConfirm(null));

  return (
    <>
      <PageHeader
        title={r.feed_name}
        description={<span className="feeds-filename">{r.file_name || 'File without a name'}</span>}
        status={<StatusBadge status={status.status} label={status.label} />}
        actions={(
          <>
            <Button icon={Download} onClick={() => download(`/feeds/runs/${r.id}/items.csv`, undefined, { filename: `feed-run-${r.id}-not-loaded.csv` }).catch((e) => toast.error(errorMessage(e)))}>
              What was not loaded
            </Button>
            {preview && writer ? <Button icon={RefreshCw} busy={refresh.isPending} onClick={() => refresh.mutateAsync().then(done('Checked again against the masters as they are now.'), fail)}>Check again</Button> : null}
          </>
        )}
      />
      <div className="feeds-stack">
        {search.get('already') ? (
          <Banner tone="warning" title="Already loaded">
            This exact file was loaded before, on {formatDateTime(r.uploaded_at)}{r.uploaded_by_name ? ` by ${r.uploaded_by_name}` : ''}. Nothing new was stored; this is that run.
          </Banner>
        ) : null}
        {problem ? <Banner tone="error" title="That did not go through" onDismiss={() => setProblem('')}>{problem}</Banner> : null}
        {outcome ? (
          <Banner tone={outcome.tone} title={r.batch_id ? `Loaded as import batch ${r.batch_id}` : 'Loaded'} actions={r.batch_id ? <LinkButton size="sm" to={`/imports/batches/${r.batch_id}`}>Open the batch</LinkButton> : null}>
            {outcome.text}
          </Banner>
        ) : null}
        {r.error ? <Banner tone="error" title="Posting did not finish">{r.error}</Banner> : null}

        <MetricRow>
          <MetricCard label="Rows in the file" value={r.total_rows.toLocaleString('en-IN')} />
          <MetricCard label={isMaster ? 'Already in the master' : preview ? 'Ready to load' : 'Loaded'} value={r.matched_rows.toLocaleString('en-IN')} tone={r.matched_rows ? 'positive' : undefined} />
          {isMaster ? <MetricCard label="Not in the master" value={r.new_rows.toLocaleString('en-IN')} /> : <MetricCard label="Not matched" value={r.unmatched_rows.toLocaleString('en-IN')} tone={r.strict && r.unmatched_rows ? 'negative' : undefined} />}
          <MetricCard label="Left out or set aside" value={(r.skipped_rows + r.ignored_rows).toLocaleString('en-IN')} />
          <MetricCard label="Could not be read" value={r.error_rows.toLocaleString('en-IN')} tone={r.error_rows ? 'negative' : undefined} />
        </MetricRow>

        <Card title="About this file">
          <DescriptionList
            dense
            items={[
              { label: 'Layout', value: [r.summary?.layout_label, r.layout_version].filter(Boolean).join(' · ') || r.profile_name || '—' },
              { label: 'Dates in the file', value: r.date_from ? (r.date_from === r.date_to ? r.date_from : `${r.date_from} to ${r.date_to}`) : '—' },
              { label: r.origin === 'download' ? 'Downloaded' : 'Uploaded', value: `${formatDateTime(r.uploaded_at)}${r.uploaded_by_name ? ` by ${r.uploaded_by_name}` : r.origin === 'download' ? ' by the scheduled download' : ''}` },
              ...(r.committed_at ? [{ label: 'Loaded', value: `${formatDateTime(r.committed_at)}${r.committed_by_name ? ` by ${r.committed_by_name}` : ''}` }] : []),
              { label: 'Size and fingerprint', value: `${formatBytes(r.file_size)} · SHA-256 ${String(r.file_hash).slice(0, 16)}…` },
              ...(r.source_url ? [{ label: 'Source', value: r.source_url }] : []),
            ]}
          />
        </Card>

        {(r.summary?.notes || []).map((note) => <Banner key={note} tone="info">{note}</Banner>)}

        {validation?.failed ? <Banner tone="warning" title="The import check could not run">{validation.failed}</Banner> : null}
        {validation && !validation.failed && validation.error_rows > 0 ? (
          <Banner tone="warning" title={`${plural(validation.error_rows, 'matched row')} will be refused by the import check`}>
            They stay in the batch as rows to correct; the other {plural(validation.valid_rows, 'row')} are not held up.
            <ul className="feeds-problems">
              {(validation.first_errors || []).slice(0, 8).map((e, i) => <li key={i}>{e.line ? `Line ${e.line}: ` : ''}{e.messages.join('; ')}</li>)}
            </ul>
          </Banner>
        ) : null}

        {r.summary?.sample?.length ? (
          <Card title={preview ? 'First rows that will be loaded' : 'First rows that were loaded'} flush>
            <DataTable
              caption="Sample of the rows"
              columns={(r.summary.columns || []).map((c) => ({ key: c, label: c, truncate: 260, mono: c === 'Line' }))}
              rows={r.summary.sample.map((row, i) => ({ ...row, id: i }))}
            />
          </Card>
        ) : null}

        {tabs.length ? (
          <section aria-label="Rows that were not loaded as they are">
            <Tabs label="Rows by outcome" tabs={tabs} value={current} onChange={setTab} />
            <Items key={current} run={r} tab={current} writer={writer} busy={busy} onResolve={onResolve} onAdd={onAdd} />
          </section>
        ) : null}

        {preview && writer ? (
          <Card title="Load this file" icon={ListChecks}>
            <div className="feeds-commit">
              {isMaster ? (
                <>
                  <Field label="Securities that are not in the master yet">
                    <SegmentedControl
                      value={includeNew}
                      onChange={setIncludeNew}
                      options={[{ value: 'none', label: 'Add none' }, { value: 'all', label: `Add all ${r.new_rows.toLocaleString('en-IN')}` }]}
                    />
                  </Field>
                  <p className="feeds-option__desc">To add only some, select them under “Not in the master” above and use “Add the selected securities”.</p>
                  {r.summary?.changed ? <Checkbox checked={updateExisting} onChange={setUpdateExisting} label={`Update the ${plural(r.summary.changed, 'security', 'securities')} whose name or face value differs in this file`} /> : null}
                </>
              ) : null}
              {r.error_rows ? <Checkbox checked={acceptErrors} onChange={setAcceptErrors} label={`Load the rest without the ${plural(r.error_rows, 'line')} that could not be read`} /> : null}
              {blockedByUnmatched ? <Banner tone="warning">{plural(r.unmatched_rows, 'row')} still {r.unmatched_rows === 1 ? 'has' : 'have'} to be linked or set aside under “Not matched” before this file can be loaded.</Banner> : null}
              {!blockedByUnmatched && !nothing ? <p className="feeds-option__desc">{commitConsequence(r, toLoad)}</p> : null}
              {nothing && !isMaster ? <p className="feeds-option__desc">Nothing in this file matches the security master or the accounts here, so there is nothing to load. Link or add what you need above, or discard the file.</p> : null}
              <div className="feeds-commit__actions">
                <Button variant="primary" busy={commit.isPending} disabled={blockedByUnmatched || blockedByErrors || nothing} onClick={() => setConfirm('load')}>
                  {isMaster ? 'Send for approval' : `Load ${plural(r.matched_rows, 'row')}`}
                </Button>
                <Button icon={Trash2} onClick={() => setConfirm('discard')}>Discard this file</Button>
              </div>
            </div>
          </Card>
        ) : null}
        <p className="feeds-option__desc">
          <Link to="/feeds/runs">Back to feed history</Link>
        </p>
      </div>

      <ConfirmDialog
        open={confirm === 'load'}
        title={isMaster ? 'Send these securities for approval?' : `Load ${plural(r.matched_rows, 'row')}?`}
        message={commitConsequence(r, toLoad)}
        confirmLabel={isMaster ? 'Send for approval' : 'Load file'}
        cancelLabel="Not yet"
        busy={commit.isPending}
        onConfirm={load}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'discard'}
        title="Discard this file?"
        message="Nothing from it has been loaded. Links you saved while resolving rows are kept. The same file can be uploaded again."
        confirmLabel="Discard file"
        cancelLabel="Keep file"
        destructive
        busy={discard.isPending}
        onConfirm={() => discard.mutateAsync().then(() => {
          toast.success('File discarded.');
          queryClient.invalidateQueries({ queryKey: ['feeds', 'runs'] });
          navigate('/feeds/runs');
        }, (e) => {
          setConfirm(null);
          setProblem(errorMessage(e));
        })}
        onCancel={() => setConfirm(null)}
      />
    </>
  );
}
