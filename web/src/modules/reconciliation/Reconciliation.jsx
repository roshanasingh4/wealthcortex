import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, FormGrid, NumberInput, PageHeader, Pagination, Select, StatusBadge, Toolbar, useFieldProps } from '../../ui';
import { KINDS, kindForTemplate, kindOf } from './util.js';
import './reconciliation.css';

function FileInput({ onChange, disabled }) {
  const props = useFieldProps({});
  return <input type="file" className="reconciliation-start__file" accept=".csv,.txt,.tsv,.xlsx" disabled={disabled} onChange={(e) => onChange(e.target.files?.[0] || null)} {...props} />;
}

/** Start a run: pick the kind, then a validated statement (or upload one here), dates and tolerance. */
function StartRun({ initialBatch }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState(initialBatch ? kindForTemplate(initialBatch.template_code)?.value || 'holdings' : 'holdings');
  const [batchId, setBatchId] = useState(initialBatch ? String(initialBatch.id) : '');
  const [file, setFile] = useState(null);
  const [asOf, setAsOf] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [tolerance, setTolerance] = useState('0');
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
      return api.post('/recon/runs', { kind, batch_id: Number(id), as_of: kind === 'transactions' ? undefined : asOf, from: kind === 'transactions' ? from : undefined, to: kind === 'transactions' ? to : undefined, tolerance });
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

  return (
    <section className="panel reconciliation-start" aria-labelledby="reconciliation-start-title">
      <h2 id="reconciliation-start-title" className="reconciliation-subhead">Start a reconciliation</h2>
      <FormGrid columns={2}>
        <Field label="Compare" required>
          <Select value={kind} onChange={changeKind} options={KINDS.map(({ value, label }) => ({ value, label }))} />
        </Field>
        <Field label="Statement" required error={errors.batch_id} help={options.length ? 'Validated statements that have not been deleted' : 'No validated statement of this kind yet. Upload one below.'}>
          <Select value={batchId} onChange={(v) => { setBatchId(v); setFile(null); }} placeholder="Choose a statement" options={options} disabled={Boolean(file)} />
        </Field>
        <Field label="Or upload a statement now" span="full" help={<>The headings are matched automatically. If the file needs its headings mapped by hand, load it in <Link to={`/imports?template=${k.template}`}>Import data</Link> first.</>}>
          <FileInput key={kind} onChange={(f) => { setFile(f); if (f) setBatchId(''); }} disabled={start.isPending} />
        </Field>
        {kind === 'transactions' ? (
          <>
            <Field label="From" error={errors.from} help="Leave empty to use the first date on the statement"><DateInput value={from} onChange={setFrom} /></Field>
            <Field label="To" error={errors.to} help="Leave empty to use the last date on the statement"><DateInput value={to} onChange={setTo} /></Field>
          </>
        ) : (
          <Field label="As of" error={errors.as_of} help="Leave empty to use the dates on the statement"><DateInput value={asOf} onChange={setAsOf} /></Field>
        )}
        <Field label="Tolerance" error={errors.tolerance} help={k.unit === 'money' ? 'A difference in money up to this amount still counts as matched' : kind === 'transactions' ? 'A difference between the two amounts up to this still counts as matched' : 'A difference in units up to this still counts as matched'}>
          <NumberInput value={tolerance} onChange={setTolerance} allowNegative={false} />
        </Field>
      </FormGrid>
      {problem ? <p className="reconciliation-notice reconciliation-notice--error" role="alert">{problem}</p> : null}
      <div className="reconciliation-start__actions">
        <Button variant="primary" onClick={() => { setProblem(''); setErrors({}); start.mutate(); }} busy={start.isPending} disabled={!ready}>Run reconciliation</Button>
      </div>
    </section>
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

  return (
    <>
      <PageHeader title="Reconciliation" description="Compare holdings, cash and transactions in the books with what the custodian or the bank reports, then explain or resolve each difference." />
      <div className="stack-lg">
        {canWrite && !waiting ? <StartRun key={presetBatch.data?.id || 'new'} initialBatch={presetBatch.data || null} /> : null}
        <section>
          <h2 className="reconciliation-subhead">Runs</h2>
          <Toolbar>
            <Select aria-label="Filter by kind" placeholder="Kind: any" value={kind} onChange={(v) => { setKind(v); setPage(1); }} options={KINDS.map(({ value, label }) => ({ value, label }))} />
          </Toolbar>
          <DataTable
            caption="Reconciliation runs"
            columns={[
              { key: 'id', label: 'Run', width: 70, align: 'right' },
              { key: 'kind', label: 'Compared', render: (r) => kindOf(r.kind)?.label || r.kind },
              { key: 'file_name', label: 'Statement' },
              { key: 'as_of', label: 'As of', format: 'date', width: 120 },
              { key: 'period', label: 'Period', render: (r) => (r.period_from ? <span>{r.period_from} to {r.period_to}</span> : '—') },
              { key: 'compared_count', label: 'Compared', format: 'qty', width: 100 },
              { key: 'matched_count', label: 'Matched', format: 'qty', width: 90 },
              { key: 'break_count', label: 'Breaks', format: 'qty', width: 80 },
              { key: 'open_count', label: 'Open', width: 110, render: (r) => (r.open_count ? <StatusBadge status="open" tone="bad" label={`${r.open_count} open`} /> : <StatusBadge status="done" tone="good" label="None open" />) },
              { key: 'created_by_name', label: 'Run by' },
              { key: 'created_at', label: 'Run on', format: (v) => formatDateTime(v), width: 160 },
            ]}
            rows={runs.data?.rows}
            loading={runs.isPending}
            error={runs.error}
            onRetry={runs.refetch}
            onRowClick={(r) => navigate(`/reconciliation/${r.id}`)}
            empty={{ title: 'No reconciliations have been run yet', description: canWrite ? 'Choose a statement above and run the first one.' : 'Runs appear here once operations has compared a statement.' }}
          />
          <Pagination page={page} pageSize={50} total={runs.data?.total} onPageChange={setPage} />
        </section>
      </div>
    </>
  );
}
