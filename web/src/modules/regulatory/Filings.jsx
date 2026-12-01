import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, Field, FormGrid, PageHeader, RefPicker, Select, StatusBadge, Textarea, useToast } from '../../ui';
import { FILING_STATUS, PREPARE_ROLES, PRESETS } from './periods.js';
import './regulatory.css';

export function PrepareDialog({ open, onClose, kinds }) {
  const toast = useToast();
  const [kind, setKind] = useState('portfolio_manager');
  const [preset, setPreset] = useState('quarter');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [strategyId, setStrategyId] = useState(null);
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');

  const apply = (value) => {
    setPreset(value);
    const range = PRESETS.find((p) => p.value === value)?.range;
    if (range) { const r = range(today()); setFrom(r.from); setTo(r.to); }
  };
  useEffect(() => {
    if (!open) return;
    setKind('portfolio_manager'); setStrategyId(null); setNotes(''); setErrors({}); setFailure('');
    apply('quarter');
  }, [open]);

  const prepare = useMutation({
    mutationFn: () => api.post('/regulatory/filings', { kind, period_from: from, period_to: to, strategy_id: strategyId || undefined, notes: notes || undefined }),
    onSuccess: (data) => { toast.success('Filing prepared'); onClose(data); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!from) found.period_from = 'Enter the first day of the period.';
    if (!to) found.period_to = 'Enter the last day of the period.';
    else if (from && to < from) found.period_to = 'The period cannot end before it starts.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) prepare.mutate();
  };
  return (
    <Dialog
      open={open} onClose={() => onClose(null)} title="Prepare filing" size="md"
      footer={<><Button onClick={() => onClose(null)} disabled={prepare.isPending}>Cancel</Button><Button type="submit" form="regulatory-prepare" variant="primary" busy={prepare.isPending}>Prepare filing</Button></>}
    >
      <form id="regulatory-prepare" onSubmit={submit} noValidate className="stack">
        {failure ? <p className="regulatory-alert" role="alert">{failure}</p> : null}
        <p className="muted">The working reports are run for the period and the figures are stored with the filing as a draft. They are prepared to assist the filing; they are not an official format.</p>
        <FormGrid columns={2}>
          <Field label="Filing" span="full"><Select value={kind} onChange={setKind} options={kinds} /></Field>
          <Field label="Period" span="full"><Select value={preset} onChange={apply} options={PRESETS.map(({ value, label }) => ({ value, label }))} /></Field>
          <Field label="From" required error={errors.period_from}><DateInput value={from} onChange={(v) => { setFrom(v); setPreset('custom'); }} /></Field>
          <Field label="To" required error={errors.period_to}><DateInput value={to} onChange={(v) => { setTo(v); setPreset('custom'); }} /></Field>
          <Field label="Strategy" help="Leave empty for every strategy" error={errors.strategy_id} span="full"><RefPicker resource="strategies" value={strategyId} onChange={setStrategyId} /></Field>
          <Field label="Notes" span="full"><Textarea rows={2} value={notes} onChange={setNotes} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

export const FilingStatus = ({ status }) => <StatusBadge status={status} tone={FILING_STATUS[status]?.tone} label={FILING_STATUS[status]?.label} />;

export function Filings() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [preparing, setPreparing] = useState(false);
  const filings = useQuery({ queryKey: ['regulatory', 'filings'], queryFn: () => api.get('/regulatory/filings') });
  const kinds = filings.data?.kinds ?? [{ value: 'portfolio_manager', label: 'Portfolio manager periodic report' }, { value: 'alternative_fund', label: 'Alternative fund periodic report' }];
  const kindLabel = (value) => kinds.find((k) => k.value === value)?.label ?? value;
  return (
    <>
      <PageHeader
        title="Regulatory filings"
        description="Working packs prepared to assist regulatory filing: built for a period, reviewed by a second person, then recorded as filed."
        actions={hasRole(user, ...PREPARE_ROLES) ? <Button variant="primary" onClick={() => setPreparing(true)}>Prepare filing</Button> : null}
      />
      <DataTable
        caption="Regulatory filings"
        columns={[
          { key: 'id', label: 'Filing', format: (v) => `Filing ${v}` },
          { key: 'kind', label: 'Kind', format: (v) => kindLabel(v) },
          { key: 'period_from', label: 'Period', format: (v, row) => `${formatDate(v)} to ${formatDate(row.period_to)}` },
          { key: 'strategy_name', label: 'Strategy', format: (v) => v || 'All strategies' },
          { key: 'status', label: 'Status', render: (row) => <FilingStatus status={row.status} /> },
          { key: 'prepared_by_name', label: 'Prepared by' },
          { key: 'reviewed_by_name', label: 'Reviewed by' },
          { key: 'filed_on', label: 'Filed on', format: 'date' },
        ]}
        rows={filings.data?.rows}
        loading={filings.isPending}
        error={filings.error}
        onRetry={filings.refetch}
        onRowClick={(row) => navigate(`/regulatory/filings/${row.id}`)}
        empty={{ title: 'No filings prepared yet', description: 'Prepare one for the last quarter, half-year or financial year.' }}
      />
      <PrepareDialog open={preparing} kinds={kinds} onClose={(saved) => { setPreparing(false); if (saved) navigate(`/regulatory/filings/${saved.id}`); }} />
    </>
  );
}
