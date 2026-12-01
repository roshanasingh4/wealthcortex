import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import {
  Button, ConfirmDialog, DataTable, DateInput, Dialog, ErrorState, Field, FormGrid, KeyValue, PageHeader, RefPicker, Spinner, Stat, StatRow,
  TextInput, Textarea, useToast,
} from '../../ui';
import { Notes } from './PeriodTable.jsx';
import './performance.css';

const WRITE_ROLES = ['admin', 'operations', 'fund_manager'];
const BLANK = { code: '', name: '', strategy_id: null, benchmark_id: null, inception_date: '', description: '' };

/** Create or edit a composite. `composite` is the row being edited, `{}` for a new one, or null when closed. */
function CompositeDialog({ composite, onClose, onSaved }) {
  const toast = useToast();
  const isNew = !composite?.id;
  const [v, setV] = useState(BLANK);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (!composite) return;
    setV({ ...BLANK, ...Object.fromEntries(Object.keys(BLANK).map((k) => [k, composite[k] ?? BLANK[k]])) });
    setErrors({});
    setFailure('');
  }, [composite]);
  const set = (patch) => setV((old) => ({ ...old, ...patch }));

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/composites', body) : api.put(`/composites/${composite.id}`, body)),
    onSuccess: (row) => {
      toast.success(isNew ? 'Composite created' : 'Composite saved');
      onSaved(row, isNew);
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFailure(errorMessage(error));
    },
  });
  const submit = (e) => {
    e.preventDefault();
    setFailure('');
    const missing = {};
    if (!v.code.trim()) missing.code = 'Enter a code.';
    if (!v.name.trim()) missing.name = 'Enter a name.';
    setErrors(missing);
    if (Object.keys(missing).length) return;
    save.mutate({ ...v, code: v.code.trim(), name: v.name.trim(), inception_date: v.inception_date || null, description: v.description.trim() || null });
  };

  return (
    <Dialog
      open={Boolean(composite)}
      onClose={onClose}
      title={isNew ? 'New composite' : 'Edit composite'}
      size="md"
      footer={
        <>
          <Button onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button type="submit" form="performance-composite-form" variant="primary" busy={save.isPending}>{isNew ? 'Create composite' : 'Save composite'}</Button>
        </>
      }
    >
      <form id="performance-composite-form" onSubmit={submit} noValidate className="stack">
        {failure ? <p className="performance-alert" role="alert">{failure}</p> : null}
        <FormGrid columns={2}>
          <Field label="Code" required error={errors.code}><TextInput value={v.code} onChange={(code) => set({ code })} /></Field>
          <Field label="Name" required error={errors.name}><TextInput value={v.name} onChange={(name) => set({ name })} /></Field>
          <Field label="Strategy" error={errors.strategy_id}><RefPicker resource="strategies" value={v.strategy_id} onChange={(strategy_id) => set({ strategy_id })} /></Field>
          <Field label="Benchmark" error={errors.benchmark_id}><RefPicker resource="benchmarks" value={v.benchmark_id} onChange={(benchmark_id) => set({ benchmark_id })} /></Field>
          <Field label="Inception date" help="Leave empty to start at the first entry date" error={errors.inception_date}>
            <DateInput value={v.inception_date} onChange={(inception_date) => set({ inception_date })} />
          </Field>
          <Field label="Description" span="full" error={errors.description}><Textarea value={v.description} onChange={(description) => set({ description })} rows={3} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

/** Composites: groups of accounts managed alike and reported as one return. */
export function Composites() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);
  const [editing, setEditing] = useState(null);
  const list = useQuery({ queryKey: ['performance', 'composites'], queryFn: () => api.get('/composites', { pageSize: 500, sort: 'code' }) });
  return (
    <>
      <PageHeader
        title="Composites"
        description="A composite is the asset-weighted return of the accounts managed to one strategy, each counted for the days it was a member."
        actions={canWrite ? <Button variant="primary" onClick={() => setEditing({})}>New composite</Button> : null}
      />
      <DataTable
        columns={[
          { key: 'code', label: 'Code', width: 140 },
          { key: 'name', label: 'Name' },
          { key: 'strategy_id_label', label: 'Strategy' },
          { key: 'benchmark_id_label', label: 'Benchmark' },
          { key: 'inception_date', label: 'Inception', format: 'date', width: 130 },
          { key: 'active', label: 'Active', format: 'boolean', width: 90 },
        ]}
        rows={list.data?.rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/performance/composites/${row.id}`)}
        maxHeight="none"
        empty={{ title: 'No composites yet', description: canWrite ? 'Create a composite, then add the accounts that belong to it with their entry dates.' : 'Composites appear here once someone creates them.' }}
      />
      <CompositeDialog
        composite={editing}
        onClose={() => setEditing(null)}
        onSaved={(row, isNew) => {
          queryClient.invalidateQueries({ queryKey: ['performance', 'composites'] });
          if (isNew && row?.id) navigate(`/performance/composites/${row.id}`);
        }}
      />
    </>
  );
}

/** One composite: its members with entry and exit dates, and the monthly table. */
export function CompositePage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const coverage = useCoverage();
  const toast = useToast();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [add, setAdd] = useState({ account_id: null, entry_date: '', exit_date: '' });
  const [addErrors, setAddErrors] = useState({});
  const [exiting, setExiting] = useState(null); // member row whose exit date is being set
  const [exitDate, setExitDate] = useState('');

  const base = ['performance', 'composite', String(id)];
  const composite = useQuery({ queryKey: [...base, 'row'], queryFn: () => api.get(`/composites/${id}`) });
  const members = useQuery({ queryKey: [...base, 'members'], queryFn: () => api.get('/composite-members', { composite_id: id, pageSize: 500, sort: 'entry_date' }) });
  const returnsParams = { to: coverage.as_of || undefined };
  const returns = useQuery({ queryKey: [...base, 'returns', returnsParams], queryFn: () => api.get(`/performance/composites/${id}/returns`, returnsParams) });
  const reload = () => queryClient.invalidateQueries({ queryKey: base });

  const addMember = useMutation({
    mutationFn: () => api.post('/composite-members', { composite_id: Number(id), account_id: add.account_id, entry_date: add.entry_date, exit_date: add.exit_date || null }),
    onSuccess: () => {
      toast.success('Account added to the composite');
      setAdd({ account_id: null, entry_date: '', exit_date: '' });
      setAddErrors({});
      reload();
    },
    onError: (error) => setAddErrors({ ...fieldErrors(error), form: errorMessage(error) }),
  });
  const saveExit = useMutation({
    mutationFn: () => api.put(`/composite-members/${exiting.id}`, { exit_date: exitDate || null }),
    onSuccess: () => {
      toast.success('Exit date saved');
      setExiting(null);
      reload();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const removeMember = useMutation({
    mutationFn: (m) => api.del(`/composite-members/${m.id}`),
    onSuccess: () => {
      toast.success('Account removed from the composite');
      reload();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const removeComposite = useMutation({
    mutationFn: () => api.del(`/composites/${id}`),
    onSuccess: () => {
      toast.success('Composite deleted');
      queryClient.invalidateQueries({ queryKey: ['performance', 'composites'] });
      navigate('/performance/composites');
    },
    onError: (error) => {
      toast.error(errorMessage(error));
      setDeleting(false);
    },
  });

  const back = { to: '/performance/composites', label: 'composites' };
  if (composite.isPending) return (<><PageHeader title="Composite" back={back} /><Spinner label="Loading composite" /></>);
  if (composite.error) {
    const missing = composite.error.status === 404;
    return (
      <>
        <PageHeader title="Composite" back={back} />
        <ErrorState error={composite.error} title={missing ? 'This composite no longer exists' : 'The composite could not be loaded'} onRetry={missing ? undefined : composite.refetch} />
      </>
    );
  }

  const row = composite.data;
  const total = returns.data?.total;
  const submitAdd = (e) => {
    e.preventDefault();
    const missing = {};
    if (!add.account_id) missing.account_id = 'Choose an account.';
    if (!add.entry_date) missing.entry_date = 'Enter the entry date.';
    setAddErrors(missing);
    if (!Object.keys(missing).length) addMember.mutate();
  };
  return (
    <>
      <PageHeader
        title={row.name}
        description={row.description || undefined}
        back={back}
        actions={canWrite ? (
          <>
            <Button onClick={() => setEditing(row)}>Edit</Button>
            <Button variant="danger" onClick={() => setDeleting(true)}>Delete composite</Button>
          </>
        ) : null}
      />
      <div className="stack-lg">
        <KeyValue columns={3} items={[
          { label: 'Code', value: row.code },
          { label: 'Strategy', value: row.strategy_id_label },
          { label: 'Benchmark', value: row.benchmark_id_label },
          { label: 'Inception date', value: row.inception_date ? formatDate(row.inception_date) : null },
          { label: 'Active', value: row.active ? 'Yes' : 'No' },
        ]} />

        <section className="performance-section" aria-labelledby="performance-members-title">
          <h2 id="performance-members-title">Members</h2>
          {canWrite ? (
            <form className="performance-inline" onSubmit={submitAdd} noValidate>
              <Field label="Account" required error={addErrors.account_id} className="performance-inline__wide">
                <RefPicker resource="accounts" value={add.account_id} onChange={(account_id) => setAdd({ ...add, account_id })} />
              </Field>
              <Field label="Entry date" required error={addErrors.entry_date}>
                <DateInput value={add.entry_date} onChange={(entry_date) => setAdd({ ...add, entry_date })} />
              </Field>
              <Field label="Exit date" error={addErrors.exit_date}>
                <DateInput value={add.exit_date} min={add.entry_date || undefined} onChange={(exit_date) => setAdd({ ...add, exit_date })} />
              </Field>
              <Button type="submit" busy={addMember.isPending}>Add account</Button>
            </form>
          ) : null}
          {addErrors.form ? <p className="performance-alert" role="alert">{addErrors.form}</p> : null}
          <DataTable
            columns={[
              { key: 'account_id_label', label: 'Account', render: (m) => m.account_id_label || `#${m.account_id}` },
              { key: 'entry_date', label: 'Entry date', format: 'date', width: 140 },
              { key: 'exit_date', label: 'Exit date', format: 'date', width: 140 },
              {
                key: 'actions', label: '', align: 'right',
                render: (m) => (canWrite ? (
                  <span className="performance-rowactions">
                    <Button size="sm" variant="quiet" onClick={() => { setExiting(m); setExitDate(m.exit_date || ''); }} aria-label={`Set exit date for ${m.account_id_label || m.account_id}`}>Set exit date</Button>
                    <Button size="sm" variant="quiet" onClick={() => removeMember.mutate(m)} aria-label={`Remove ${m.account_id_label || m.account_id} from the composite`}>Remove</Button>
                  </span>
                ) : null),
              },
            ]}
            rows={members.data?.rows}
            loading={members.isPending}
            error={members.error}
            onRetry={members.refetch}
            maxHeight="none"
            empty={{ title: 'This composite has no accounts', description: canWrite ? 'Add an account above with the date it joined.' : undefined }}
          />
        </section>

        <section className="performance-section" aria-labelledby="performance-monthly-title">
          <h2 id="performance-monthly-title">Monthly returns</h2>
          {total ? (
            <StatRow>
              <Stat label={total.annualized ? 'Return, annualized' : 'Return'} value={formatPct(total.return_pct)} signValue={total.return_pct} hint={`Since ${formatDate(returns.data.from)}`} />
              <Stat label="Benchmark" value={formatPct(total.benchmark_return_pct)} />
              <Stat label="Excess" value={formatPct(total.excess_return_pct, { sign: true })} signValue={total.excess_return_pct} />
              <Stat label="Accounts" value={formatQty(total.accounts)} />
              <Stat label="Composite assets" value={formatMoney(total.assets)} />
            </StatRow>
          ) : null}
          <DataTable
            rowKey="to"
            columns={[
              { key: 'label', label: 'Month' },
              { key: 'return_pct', label: 'Composite return', format: 'pct', signed: true },
              { key: 'benchmark_return_pct', label: 'Benchmark', format: 'pct', signed: true },
              { key: 'excess_return_pct', label: 'Excess', format: 'pct', signed: true },
              { key: 'cumulative_return_pct', label: 'Cumulative', format: 'pct', signed: true },
              { key: 'accounts', label: 'Accounts', format: 'qty' },
              { key: 'assets', label: 'Composite assets', format: 'money' },
            ]}
            rows={returns.data?.rows}
            loading={returns.isPending}
            error={returns.error}
            onRetry={returns.refetch}
            empty={{ title: 'No returns yet', description: 'Returns appear once the composite has a member with an entry date on or before the as-of date.' }}
          />
          <Notes asOf={returns.data?.to} notes={['Number of accounts and composite assets are as at each month end. Monthly returns are not annualized.']} />
        </section>
      </div>

      <CompositeDialog composite={editing} onClose={() => setEditing(null)} onSaved={() => { reload(); queryClient.invalidateQueries({ queryKey: ['performance', 'composites'] }); }} />
      <Dialog
        open={Boolean(exiting)}
        onClose={() => setExiting(null)}
        title="Set exit date"
        size="sm"
        footer={
          <>
            <Button onClick={() => setExiting(null)} disabled={saveExit.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => saveExit.mutate()} busy={saveExit.isPending}>Save exit date</Button>
          </>
        }
      >
        <Field label="Exit date" help="The last day the account counts towards the composite. Leave empty if it is still a member.">
          <DateInput value={exitDate} min={exiting?.entry_date} onChange={setExitDate} />
        </Field>
      </Dialog>
      <ConfirmDialog
        open={deleting}
        title={`Delete ${row.name}?`}
        message="The composite and its membership dates are removed. The accounts and their own returns are not affected."
        confirmLabel="Delete composite"
        cancelLabel="Keep composite"
        destructive
        busy={removeComposite.isPending}
        onConfirm={() => removeComposite.mutate()}
        onCancel={() => setDeleting(false)}
      />
    </>
  );
}
