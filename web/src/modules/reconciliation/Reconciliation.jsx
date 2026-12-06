import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { FileSpreadsheet, GitCompareArrows, Hourglass, Plus, SearchX, Upload, X } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import {
  Banner, Button, Card, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, FormGrid, IconButton, NumberInput, PageHeader, Pagination, Select, StatusBadge,
  cx, useFieldProps,
} from '../../ui';
import { KINDS, ageLabel, kindForTemplate, kindOf } from './util.js';
import './reconciliation.css';

const fileSize = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

/** A file field as one row: "Choose a file", or the chosen file with its size and a way to remove it. */
function FileInput({ file, onChange, disabled }) {
  const props = useFieldProps({});
  const input = useRef(null);
  return (
    <div
      className={cx('reconciliation-file', file && 'has-file', disabled && 'is-disabled')}
      onClick={(e) => {
        if (!disabled && input.current && e.target !== input.current && !e.target.closest('button')) input.current.click();
      }}
    >
      <input ref={input} type="file" className="reconciliation-file__input" accept=".csv,.txt,.tsv,.xlsx" disabled={disabled} onChange={(e) => onChange(e.target.files?.[0] || null)} {...props} />
      {file ? (
        <>
          <FileSpreadsheet className="reconciliation-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className="reconciliation-file__name">{file.name}</span>
          <span className="reconciliation-file__meta">{fileSize(file.size)}</span>
          <IconButton
            icon={X}
            label="Remove file"
            size="sm"
            disabled={disabled}
            onClick={() => {
              if (input.current) input.current.value = '';
              onChange(null);
            }}
          />
        </>
      ) : (
        <>
          <Upload className="reconciliation-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className="reconciliation-file__name">Choose a file</span>
          <span className="reconciliation-file__meta">CSV or Excel .xlsx</span>
        </>
      )}
    </div>
  );
}

/** Start a run: pick the kind, then a validated statement (or upload one here), dates and tolerance. */
function StartRun({ initialBatch, onClose }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState(initialBatch ? kindForTemplate(initialBatch.template_code)?.value || 'holdings' : 'holdings');
  const [batchId, setBatchId] = useState(initialBatch ? String(initialBatch.id) : '');
  const [file, setFile] = useState(null);
  const [asOf, setAsOf] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [tolerance, setTolerance] = useState('');
  const [errors, setErrors] = useState({});
  const [problem, setProblem] = useState('');
  const k = kindOf(kind);

  const statements = useQuery({
    queryKey: ['imports', 'batches', { template_code: k.template, status: 'validated' }],
    queryFn: () => api.get('/imports/batches', { template_code: k.template, status: 'validated', pageSize: 100 }),
  });
  const options = (statements.data?.rows || []).map((b) => ({
    value: String(b.id), label: `Batch ${b.id}: ${b.file_name || 'statement'} (${b.valid_rows} valid ${b.valid_rows === 1 ? 'row' : 'rows'}${b.error_rows ? `, ${b.error_rows} with errors` : ''})`,
  }));

  const start = useMutation({
    mutationFn: async () => {
      let id = batchId;
      if (file) {
        // An inline upload uses the automatic heading match; a file that needs mapping goes through Import data.
        const form = new FormData();
        form.append('template_code', k.template);
        form.append('file', file);
        id = (await api.upload('/imports/batches', form)).id;
      }
      return api.post('/recon/runs', { kind, batch_id: Number(id), as_of: kind === 'transactions' ? undefined : asOf, from: kind === 'transactions' ? from : undefined, to: kind === 'transactions' ? to : undefined, tolerance: tolerance === '' ? undefined : tolerance });
    },
    onSuccess: (run) => {
      queryClient.invalidateQueries({ queryKey: ['recon'] });
      queryClient.invalidateQueries({ queryKey: ['imports'] });
      navigate(`/reconciliation/${run.id}`);
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setProblem(errorMessage(error));
      queryClient.invalidateQueries({ queryKey: ['imports'] });
    },
  });

  const changeKind = (value) => {
    setKind(value);
    setBatchId('');
    setFile(null);
    setErrors({});
    setProblem('');
  };
  const ready = Boolean(batchId) || Boolean(file);

  const close = start.isPending ? undefined : onClose;

  return (
    <Dialog
      open
      onClose={close}
      title="New reconciliation"
      description="Compare a validated statement with the books. Nothing is posted."
      size="lg"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={start.isPending}>Cancel</Button>
          <Button variant="primary" icon={GitCompareArrows} onClick={() => { setProblem(''); setErrors({}); start.mutate(); }} busy={start.isPending} disabled={!ready}>Run reconciliation</Button>
        </>
      )}
    >
      <div className="stack">
        {problem ? <Banner tone="error" title="The reconciliation did not run">{problem}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Compare" required>
            <Select value={kind} onChange={changeKind} options={KINDS.map(({ value, label }) => ({ value, label }))} />
          </Field>
          <Field label="Statement" required error={errors.batch_id} help={statements.isPending ? 'Looking for validated statements' : options.length ? 'Validated statements that have not been deleted' : 'No validated statement of this kind yet. Upload one below.'}>
            <Select value={batchId} onChange={(v) => { setBatchId(v); setFile(null); }} placeholder="Choose a statement" options={options} disabled={Boolean(file)} />
          </Field>
          <Field label="Or upload a statement now" span="full" help={<>Headings are matched automatically. If the file needs its headings mapped by hand, load it in <Link to={`/imports?template=${k.template}`}>Import data</Link> first.</>}>
            <FileInput key={kind} file={file} onChange={(f) => { setFile(f); if (f) setBatchId(''); }} disabled={start.isPending} />
          </Field>
          {kind === 'transactions' ? (
            <>
              <Field label="From" error={errors.from} help="Empty uses the first date on the statement"><DateInput value={from} onChange={setFrom} /></Field>
              <Field label="To" error={errors.to} help="Empty uses the last date on the statement"><DateInput value={to} onChange={setTo} /></Field>
            </>
          ) : (
            <Field label="As of" error={errors.as_of} help="Empty uses the dates on the statement"><DateInput value={asOf} onChange={setAsOf} /></Field>
          )}
          <Field
            label="Tolerance"
            optional
            error={errors.tolerance}
            help={<>Empty uses the approved <Link to="/r/recon-tolerances">tolerance rules</Link>. A figure here replaces them for this run: {k.unit === 'money' ? 'a difference in money up to it still counts as matched.' : kind === 'transactions' ? 'a difference between the two amounts up to it still counts as matched.' : 'a difference in units up to it still counts as matched.'}</>}
          >
            <NumberInput value={tolerance} onChange={setTolerance} allowNegative={false} />
          </Field>
        </FormGrid>
      </div>
    </Dialog>
  );
}

/**
 * Open breaks by how long they have been open, one line per kind of reconciliation. Nothing is shown while
 * there are none. A user limited to some clients gets their own accounts' breaks (the server cuts it down).
 */
export function BreakAgeing() {
  const ageing = useQuery({ queryKey: ['recon', 'ageing'], queryFn: () => api.get('/recon/ageing') });
  if (!ageing.data?.total) return null;
  const { buckets, rows, total } = ageing.data;
  return (
    <Card className="reconciliation-ageing" icon={Hourglass} title="Open breaks by age" description={`${total} open ${total === 1 ? 'break' : 'breaks'}, counted from the day each was first seen. A break carried from run to run keeps its age.`} flush>
      <DataTable
        caption="Open breaks by age"
        density="compact"
        columns={[
          { key: 'kind', label: 'Reconciliation', render: (r) => kindOf(r.kind)?.label || r.kind },
          ...buckets.map((b) => ({ key: b.key, label: b.label, align: 'right', render: (r) => (r[b.key] ? <span className="num">{r[b.key]}</span> : '—') })),
          { key: 'total', label: 'Open', align: 'right', render: (r) => <strong className="num">{r.total}</strong> },
          { key: 'unassigned', label: 'Not assigned', align: 'right', render: (r) => (r.unassigned ? <span className="num">{r.unassigned}</span> : '—') },
          { key: 'oldest_days', label: 'Oldest', align: 'right', render: (r) => ageLabel(r.oldest_days) },
        ]}
        rows={rows.map((r) => ({ ...r, id: r.kind }))}
      />
    </Card>
  );
}

/** Reconciliation: start a run from a statement, and the runs made so far. */
export function Reconciliation() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const preset = params.get('batch');
  const [kind, setKind] = useState('');
  const [page, setPage] = useState(1);
  const canWrite = hasRole(user, 'admin', 'operations');

  const presetBatch = useQuery({ queryKey: ['imports', 'batch', preset], queryFn: () => api.get(`/imports/batches/${preset}`), enabled: Boolean(preset) && canWrite });
  const runs = useQuery({ queryKey: ['recon', 'runs', kind, page], queryFn: () => api.get('/recon/runs', { kind, page, pageSize: 50 }) });
  const waiting = Boolean(preset) && canWrite && presetBatch.isPending;
  // Opened from a statement ("Start reconciliation" on a batch), the form is already open on it.
  const [starting, setStarting] = useState(Boolean(preset));
  const startButton = canWrite ? <Button variant="primary" icon={Plus} onClick={() => setStarting(true)}>New reconciliation</Button> : null;

  return (
    <>
      <PageHeader
        title="Reconciliation"
        description="Compare holdings, cash and transactions in the books with what the custodian or the bank reports, then explain or resolve each difference."
        actions={startButton}
      />
      <BreakAgeing />
      <FilterBar aria-label="Filters" onClear={kind ? () => { setKind(''); setPage(1); } : undefined}>
        <FilterChip label="Kind" aria-label="Filter by kind" value={kind} onChange={(v) => { setKind(v); setPage(1); }} options={KINDS.map(({ value, label }) => ({ value, label }))} />
      </FilterBar>
      <DataTable
        caption="Reconciliation runs"
        columns={[
          { key: 'id', label: 'Run', width: 72, mono: true },
          { key: 'kind', label: 'Comparison', render: (r) => <span className="reconciliation-kind">{kindOf(r.kind)?.label || r.kind}</span> },
          { key: 'file_name', label: 'Statement' },
          { key: 'as_of', label: 'As of or period', width: 200, render: (r) => (r.period_from ? `${formatDate(r.period_from)} to ${formatDate(r.period_to)}` : formatDate(r.as_of)) },
          { key: 'compared_count', label: 'Lines', format: 'qty', width: 80 },
          { key: 'matched_count', label: 'Matched', format: 'qty', width: 90 },
          { key: 'break_count', label: 'Breaks', format: 'qty', width: 80 },
          { key: 'open_count', label: 'Open', width: 120, render: (r) => (r.signed_off_at ? <StatusBadge status="approved" label="Signed off" /> : r.open_count ? <StatusBadge status="open" tone="negative" label={`${r.open_count} open`} /> : <StatusBadge status="done" label="None open" />) },
          { key: 'created_by_name', label: 'Run by' },
          { key: 'created_at', label: 'Run on', format: 'datetime', width: 160 },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        onRowClick={(r) => navigate(`/reconciliation/${r.id}`)}
        empty={kind
          ? { icon: SearchX, title: 'No runs of this kind', description: 'Clear the filter to see every run.' }
          : {
            icon: GitCompareArrows,
            title: 'No reconciliations have been run yet',
            description: canWrite ? 'Compare a custodian or bank statement with the books to find the first breaks.' : 'Runs appear here once operations has compared a statement.',
            action: startButton,
          }}
        footer={<Pagination page={page} pageSize={50} total={runs.data?.total} onPageChange={setPage} />}
      />
      {starting && canWrite && !waiting ? <StartRun key={presetBatch.data?.id || 'new'} initialBatch={presetBatch.data || null} onClose={() => setStarting(false)} /> : null}
    </>
  );
}
