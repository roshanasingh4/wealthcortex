import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Calculator, Plus, SearchX } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Badge, Banner, Button, Checkbox, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, FormGrid, PageHeader, SegmentedControl, StatusBadge, useToast } from '../../ui';
import { COMPONENTS, componentLabel, periodPresets } from './util.js';
import './fees.css';

const RUN_STATUSES = [
  { value: 'draft', label: 'Draft' },
  { value: 'approved', label: 'Approved' },
  { value: 'posted', label: 'Posted' },
  { value: 'cancelled', label: 'Cancelled' },
];

/** A draft run is waiting for a checker, so it carries the pending colour. */
export function RunStatus({ status }) {
  if (status === 'draft') return <StatusBadge status="pending" label="Draft, pending approval" />;
  if (status === 'approved') return <StatusBadge status="approved" label="Approved, not posted" />;
  return <StatusBadge status={status} />;
}

export function NewRunDialog({ onClose }) {
  const coverage = useCoverage();
  const firm = useFirmContext();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const presets = periodPresets(coverage.as_of || firm.processing_date || today());
  const [period, setPeriod] = useState({ from: presets[1].from, to: presets[1].to, preset: 'quarter' });
  const [components, setComponents] = useState(COMPONENTS.map((c) => c.value));
  const [failure, setFailure] = useState(null);
  const create = useMutation({
    mutationFn: () => api.post('/fees/runs', { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, from: period.from, to: period.to, components }),
    onSuccess: (run) => {
      toast.success('Fee run created');
      queryClient.invalidateQueries({ queryKey: ['fees', 'runs'] });
      navigate(`/fees/runs/${run.id}`);
    },
    onError: (error) => setFailure(error),
  });
  const toggle = (value, on) => setComponents((list) => (on ? [...list, value] : list.filter((c) => c !== value)));
  const choose = (id) => {
    const p = presets.find((preset) => preset.id === id);
    if (p) setPeriod({ from: p.from, to: p.to, preset: p.id });
  };
  return (
    <Dialog open onClose={onClose} title="New fee run" size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" busy={create.isPending} disabled={!period.from || !period.to || !components.length} onClick={() => { setFailure(null); create.mutate(); }}>Create draft run</Button></>}>
      <div className="stack">
        <p className="muted">Calculates fees for <strong>{coverage.scope_label}</strong> and stores draft invoices. Nothing is posted until the run is approved. To bill other accounts, change the coverage in the top bar.</p>
        {failure ? (
          <Banner tone="error" title="The run was not created.">
            {errorMessage(failure)}
            {failure.details?.length ? <ul>{failure.details.slice(0, 8).map((d, i) => <li key={i}>{d.message}</li>)}</ul> : null}
          </Banner>
        ) : null}
        <Field label="Period">
          <SegmentedControl className="fees-presets" aria-label="Period" value={period.preset} onChange={choose} options={presets.map((p) => ({ value: p.id, label: p.label }))} />
        </Field>
        <FormGrid columns={2}>
          <Field label="From" required><DateInput value={period.from} onChange={(from) => setPeriod((p) => ({ ...p, from, preset: null }))} /></Field>
          <Field label="To" required><DateInput value={period.to} onChange={(to) => setPeriod((p) => ({ ...p, to, preset: null }))} /></Field>
        </FormGrid>
        <fieldset className="fees-checks">
          <legend>Charges</legend>
          <div className="fees-checks__list">
            {COMPONENTS.map((c) => <Checkbox key={c.value} label={c.label} checked={components.includes(c.value)} onChange={(on) => toggle(c.value, on)} />)}
          </div>
          {components.length ? null : <p className="fees-checks__error" role="alert">Choose at least one charge.</p>}
        </fieldset>
      </div>
    </Dialog>
  );
}

export function FeeRuns() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [creating, setCreating] = useState(false);
  const [status, setStatus] = useState('');
  const runs = useQuery({ queryKey: ['fees', 'runs'], queryFn: () => api.get('/fees/runs') });
  const canWrite = hasRole(user, 'admin', 'operations');
  const newRun = canWrite ? <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>New fee run</Button> : null;
  const all = runs.data?.rows;
  const rows = status && all ? all.filter((row) => row.status === status) : all;
  return (
    <>
      <PageHeader
        title="Fee runs"
        description="Calculate fees for a period, review the invoices, get them approved, then post them to the ledger."
        actions={newRun}
      />
      <FilterBar aria-label="Filters" onClear={status ? () => setStatus('') : undefined}>
        <FilterChip label="Status" value={status} onChange={setStatus} options={RUN_STATUSES} />
      </FilterBar>
      <DataTable
        caption="Fee runs"
        columns={[
          { key: 'id', label: 'Run', width: 72, mono: true },
          { key: 'period', label: 'Period', render: (row) => `${formatDate(row.period_from)} to ${formatDate(row.period_to)}` },
          { key: 'scope_label', label: 'Coverage' },
          { key: 'components', label: 'Charges', render: (row) => <span className="fees-badges">{(row.components ?? []).map((c) => <Badge key={c}>{componentLabel(c)}</Badge>)}</span> },
          { key: 'account_count', label: 'Invoices', align: 'right' },
          { key: 'total', label: 'Total with tax', format: 'money' },
          { key: 'status', label: 'Status', render: (row) => <RunStatus status={row.status} /> },
          { key: 'created_by_name', label: 'Created by' },
        ]}
        rows={rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        onRowClick={(row) => navigate(`/fees/runs/${row.id}`)}
        empty={status
          ? { icon: SearchX, title: 'No fee runs with this status', description: 'Clear the filter to see every run.', action: <Button onClick={() => setStatus('')}>Clear filter</Button> }
          : { icon: Calculator, title: 'No fee runs yet', description: 'Choose the coverage in the top bar, then create a run for a period.', action: newRun }}
      />
      {creating ? <NewRunDialog onClose={() => setCreating(false)} /> : null}
    </>
  );
}
