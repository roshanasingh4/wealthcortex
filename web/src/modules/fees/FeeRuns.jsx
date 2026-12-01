import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Button, Checkbox, DataTable, DateInput, Dialog, Field, FormGrid, PageHeader, StatusBadge, useToast } from '../../ui';
import { COMPONENTS, componentLabel, periodPresets } from './util.js';
import './fees.css';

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
  return (
    <Dialog open onClose={onClose} title="New fee run" size="lg"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={create.isPending} disabled={!period.from || !period.to || !components.length} onClick={() => { setFailure(null); create.mutate(); }}>Create draft run</Button></>}>
      <div className="stack">
        <p>Calculates fees for <strong>{coverage.scope_label}</strong> and stores draft invoices. Nothing is posted until the run is approved. Change the coverage in the bar at the top.</p>
        <div>
          <p className="fees-subhead">Period</p>
          <div className="fees-presets">
            {presets.map((p) => (
              <Button key={p.id} size="sm" aria-pressed={period.preset === p.id} variant={period.preset === p.id ? 'secondary' : 'quiet'} onClick={() => setPeriod({ from: p.from, to: p.to, preset: p.id })}>{p.label}</Button>
            ))}
          </div>
        </div>
        <FormGrid columns={2}>
          <Field label="From" required><DateInput value={period.from} onChange={(from) => setPeriod((p) => ({ ...p, from, preset: null }))} /></Field>
          <Field label="To" required><DateInput value={period.to} onChange={(to) => setPeriod((p) => ({ ...p, to, preset: null }))} /></Field>
        </FormGrid>
        <div>
          <p className="fees-subhead">Charge</p>
          <div className="fees-checks">
            {COMPONENTS.map((c) => <Checkbox key={c.value} label={c.label} checked={components.includes(c.value)} onChange={(on) => toggle(c.value, on)} />)}
          </div>
        </div>
        {failure ? (
          <div className="fees-notice fees-notice--bad" role="alert">
            <strong>The run was not created.</strong> {errorMessage(failure)}
            {failure.details?.length ? <ul>{failure.details.slice(0, 8).map((d, i) => <li key={i}>{d.message}</li>)}</ul> : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

export function FeeRuns() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [creating, setCreating] = useState(false);
  const runs = useQuery({ queryKey: ['fees', 'runs'], queryFn: () => api.get('/fees/runs') });
  const canWrite = hasRole(user, 'admin', 'operations');
  return (
    <>
      <PageHeader
        title="Fee runs"
        description="Calculate fees for a period, review the invoices, have them approved, then post them to the ledger."
        actions={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}>New fee run</Button> : null}
      />
      <DataTable
        columns={[
          { key: 'id', label: 'Run', width: 70, render: (row) => <span className="num">{row.id}</span> },
          { key: 'period', label: 'Period', render: (row) => `${formatDate(row.period_from)} to ${formatDate(row.period_to)}` },
          { key: 'scope_label', label: 'Coverage' },
          { key: 'components', label: 'Charges', render: (row) => (row.components ?? []).map(componentLabel).join(', ') },
          { key: 'account_count', label: 'Invoices', align: 'right', render: (row) => <span className="num">{row.account_count}</span> },
          { key: 'total', label: 'Total with tax', format: 'money' },
          { key: 'status', label: 'Status', render: (row) => <RunStatus status={row.status} /> },
          { key: 'created_by_name', label: 'Created by' },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        onRowClick={(row) => navigate(`/fees/runs/${row.id}`)}
        empty={{ title: 'No fee runs yet', description: 'Choose the coverage in the bar at the top, then create a run for a period.', action: canWrite ? <Button variant="primary" onClick={() => setCreating(true)}>New fee run</Button> : null }}
      />
      {creating ? <NewRunDialog onClose={() => setCreating(false)} /> : null}
    </>
  );
}
