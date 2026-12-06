import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { CalendarX2, Layers, MoreHorizontal, Pencil, Plus, SearchX, Trash2, UserPlus, Users } from 'lucide-react';
import { useFirmContext } from '../../lib/firm.jsx';
import {
  Banner, Button, Card, CardHeader, ConfirmDialog, DataTable, DateInput, Delta, Dialog, DropdownMenu, ErrorState, Field, FilterBar, FormGrid, IconButton, KeyValue,
  MenuItem, MenuSeparator, MetricCard, MetricRow, NumberInput, PageHeader, RefPicker, SearchInput, SegmentedControl, Select, Skeleton, SkeletonText, StatusBadge,
  TextInput, Textarea, useToast,
} from '../../ui';
import { Notes } from './PeriodTable.jsx';
import './performance.css';

const WRITE_ROLES = ['admin', 'operations', 'fund_manager'];
const BLANK = { code: '', name: '', strategy_id: null, benchmark_id: null, inception_date: '', membership_rule: 'daily', minimum_assets: '', dispersion_min_accounts: '6', description: '' };
const MEMBERSHIP_RULES = [
  { value: 'daily', label: 'From the entry date to the exit date' },
  { value: 'full_months', label: 'For full calendar months only' },
];
const WEIGHTINGS = [{ value: 'asset', label: 'Asset-weighted' }, { value: 'equal', label: 'Equal-weighted' }];
const YEAR_KINDS = [{ value: 'financial', label: 'Financial years' }, { value: 'calendar', label: 'Calendar years' }];
const ruleLabel = (value) => MEMBERSHIP_RULES.find((r) => r.value === value)?.label || MEMBERSHIP_RULES[0].label;

/** Create or edit a composite. `composite` is the row being edited, `{}` for a new one, or null when closed. */
function CompositeDialog({ composite, onClose, onSaved }) {
  const toast = useToast();
  const isNew = !composite?.id;
  const [v, setV] = useState(BLANK);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (!composite) return;
    setV({ ...BLANK, ...Object.fromEntries(Object.keys(BLANK).map((k) => [k, composite[k] ?? BLANK[k]])), dispersion_min_accounts: String(composite.dispersion_min_accounts ?? BLANK.dispersion_min_accounts) });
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
    const needed = String(v.dispersion_min_accounts).trim();
    if (!/^\d+$/.test(needed) || Number(needed) < 2) missing.dispersion_min_accounts = 'Enter a whole number, 2 or more.';
    setErrors(missing);
    if (Object.keys(missing).length) return;
    save.mutate({
      ...v, code: v.code.trim(), name: v.name.trim(), inception_date: v.inception_date || null, description: v.description.trim() || null,
      minimum_assets: String(v.minimum_assets ?? '').trim() || null, dispersion_min_accounts: Number(needed),
    });
  };

  return (
    <Dialog
      open={Boolean(composite)}
      onClose={onClose}
      title={isNew ? 'New composite' : 'Edit composite'}
      description="Accounts managed to one strategy, reported as one return."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button type="submit" form="performance-composite-form" variant="primary" busy={save.isPending}>{isNew ? 'Create composite' : 'Save composite'}</Button>
        </>
      }
    >
      <form id="performance-composite-form" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error" title="The composite was not saved">{failure}</Banner> : null}
        <FormGrid columns={2}>
          <Field label="Code" required error={errors.code}><TextInput value={v.code} onChange={(code) => set({ code })} /></Field>
          <Field label="Name" required error={errors.name}><TextInput value={v.name} onChange={(name) => set({ name })} /></Field>
          <Field label="Strategy" error={errors.strategy_id}><RefPicker resource="strategies" value={v.strategy_id} onChange={(strategy_id) => set({ strategy_id })} /></Field>
          <Field label="Benchmark" error={errors.benchmark_id}><RefPicker resource="benchmarks" value={v.benchmark_id} onChange={(benchmark_id) => set({ benchmark_id })} /></Field>
          <Field label="Inception date" help="Leave empty to start at the first entry date" error={errors.inception_date}>
            <DateInput value={v.inception_date} onChange={(inception_date) => set({ inception_date })} />
          </Field>
          <Field label="Accounts count" help="Full calendar months: an account joins at the start of its first full month and leaves at the end of its last full month" error={errors.membership_rule}>
            <Select value={v.membership_rule} onChange={(membership_rule) => set({ membership_rule })} options={MEMBERSHIP_RULES} />
          </Field>
          <Field label="Minimum account size" help="An account below this at the start of a month is left out for that month. Leave empty for no minimum" error={errors.minimum_assets}>
            <NumberInput allowNegative={false} value={v.minimum_assets ?? ''} onChange={(minimum_assets) => set({ minimum_assets })} />
          </Field>
          <Field label="Accounts needed to show dispersion" help="Dispersion is left empty for a year with fewer accounts in the composite all year" error={errors.dispersion_min_accounts}>
            <NumberInput integer allowNegative={false} value={v.dispersion_min_accounts} onChange={(dispersion_min_accounts) => set({ dispersion_min_accounts })} />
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
  const [q, setQ] = useState('');
  const list = useQuery({ queryKey: ['performance', 'composites'], queryFn: () => api.get('/composites', { pageSize: 500, sort: 'code' }) });
  const needle = q.trim().toLowerCase();
  const all = list.data?.rows;
  const rows = needle && all ? all.filter((row) => `${row.code} ${row.name} ${row.strategy_id_label || ''} ${row.benchmark_id_label || ''}`.toLowerCase().includes(needle)) : all;
  const newButton = canWrite ? <Button variant="primary" icon={Plus} onClick={() => setEditing({})}>New composite</Button> : null;
  return (
    <>
      <PageHeader
        title="Composites"
        description="The return of the accounts managed to one strategy taken together, each counted for the time it was a member."
        actions={newButton}
      />
      {all?.length ? (
        <FilterBar aria-label="Filters">
          <SearchInput className="performance-search" value={q} onChange={setQ} placeholder="Search composites" aria-label="Search composites" />
        </FilterBar>
      ) : null}
      <DataTable
        caption="Composites"
        columns={[
          { key: 'code', label: 'Code', width: 140, mono: true },
          { key: 'name', label: 'Name' },
          { key: 'strategy_id_label', label: 'Strategy' },
          { key: 'benchmark_id_label', label: 'Benchmark' },
          { key: 'inception_date', label: 'Inception', format: 'date', width: 130 },
          { key: 'active', label: 'Status', width: 110, render: (row) => <StatusBadge status={row.active ? 'active' : 'inactive'} /> },
        ]}
        rows={rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/performance/composites/${row.id}`)}
        maxHeight="none"
        empty={
          needle
            ? { icon: SearchX, title: 'No composites match this search', description: 'Clear the search box or try another part of the name.' }
            : {
                icon: Layers,
                title: 'No composites yet',
                description: canWrite ? 'Create a composite, then add the accounts that belong to it with their entry dates.' : 'Composites appear here once someone creates them.',
                action: canWrite ? <Button icon={Plus} onClick={() => setEditing({})}>New composite</Button> : undefined,
              }
        }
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
  const firm = useFirmContext();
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
  const [weighting, setWeighting] = useState('asset');
  const [yearKind, setYearKind] = useState('financial');
  const returnsParams = { to: coverage.as_of || undefined, weighting: weighting === 'asset' ? undefined : weighting };
  const returns = useQuery({ queryKey: [...base, 'returns', returnsParams], queryFn: () => api.get(`/performance/composites/${id}/returns`, returnsParams) });
  const annualParams = { ...returnsParams, year: yearKind === 'financial' ? undefined : yearKind };
  const annual = useQuery({ queryKey: [...base, 'annual', annualParams], queryFn: () => api.get(`/performance/composites/${id}/annual`, annualParams) });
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

  if (composite.isPending) {
    return (
      <>
        <PageHeader title="Composite" />
        <span className="visually-hidden" role="status">Loading composite</span>
        <div className="performance-stack" aria-hidden="true">
          <MetricRow columns={5} className="performance-riskrow">
            {['Return', 'Benchmark', 'Excess', 'Accounts', 'Composite assets'].map((label) => <MetricCard key={label} label={label} loading />)}
          </MetricRow>
          <Card padded>
            <Skeleton width={120} height={16} />
            <SkeletonText lines={4} />
          </Card>
        </div>
      </>
    );
  }
  if (composite.error) {
    const missing = composite.error.status === 404;
    return (
      <>
        <PageHeader title="Composite" />
        <ErrorState error={composite.error} title={missing ? 'This composite no longer exists' : 'The composite could not be loaded'} onRetry={missing ? undefined : composite.refetch} />
      </>
    );
  }

  const row = composite.data;
  const total = returns.data?.total;
  const currency = firm.base_currency || undefined;
  const memberName = (m) => m.account_id_label || `#${m.account_id}`;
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
        description={row.description || 'Accounts managed to one strategy, reported as one return.'}
        status={<StatusBadge status={row.active ? 'active' : 'inactive'} />}
        actions={canWrite ? (
          <>
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
              <MenuItem icon={Trash2} danger onSelect={() => setDeleting(true)}>Delete composite</MenuItem>
            </DropdownMenu>
            <Button icon={Pencil} onClick={() => setEditing(row)}>Edit</Button>
          </>
        ) : null}
      />
      <div className="performance-stack">
        {total || returns.isPending ? (
          <MetricRow columns={5} className="performance-riskrow">
            <MetricCard label={total?.annualized ? 'Return, annualized' : 'Return'} loading={returns.isPending} value={formatPct(total?.return_pct, { sign: true })} signValue={total?.return_pct}
              hint={returns.data ? `After expenses, since ${formatDate(returns.data.from)}${total?.gross_return_pct ? `. Before expenses ${formatPct(total.gross_return_pct, { sign: true })}` : ''}` : undefined} />
            <MetricCard label="Benchmark" loading={returns.isPending} value={formatPct(total?.benchmark_return_pct, { sign: true })} hint={row.benchmark_id_label || 'No benchmark'} />
            <MetricCard label="Excess" loading={returns.isPending} value={formatPct(total?.excess_return_pct, { sign: true })} signValue={total?.excess_return_pct} hint="Composite less benchmark" />
            <MetricCard label="Accounts" icon={Users} loading={returns.isPending} value={formatQty(total?.accounts)} hint="At the latest month end" />
            <MetricCard label="Composite assets" loading={returns.isPending} value={<span title={formatMoney(total?.assets)}>{formatMoney(total?.assets, { currency, decimals: 0 })}</span>} />
          </MetricRow>
        ) : null}

        <KeyValue card title="Composite" columns={4} items={[
          { label: 'Code', value: row.code, mono: true },
          { label: 'Strategy', value: row.strategy_id_label },
          { label: 'Benchmark', value: row.benchmark_id_label },
          { label: 'Inception date', value: row.inception_date ? formatDate(row.inception_date) : null },
          { label: 'Accounts count', value: ruleLabel(row.membership_rule) },
          { label: 'Minimum account size', value: row.minimum_assets ? formatMoney(row.minimum_assets, { currency, decimals: 0 }) : 'None' },
          { label: 'Accounts needed to show dispersion', value: formatQty(row.dispersion_min_accounts ?? 6) },
        ]} />

        <Card>
          <CardHeader title="Members" description={row.membership_rule === 'full_months' ? 'Each account counts for the full calendar months between its entry date and its exit date' : 'Each account counts from its entry date to its exit date'} divided />
          {canWrite ? (
            <form className="performance-addmember" onSubmit={submitAdd} noValidate>
              <Field label="Account" required error={addErrors.account_id} className="performance-addmember__wide">
                <RefPicker resource="accounts" value={add.account_id} onChange={(account_id) => setAdd({ ...add, account_id })} />
              </Field>
              <Field label="Entry date" required error={addErrors.entry_date}>
                <DateInput value={add.entry_date} onChange={(entry_date) => setAdd({ ...add, entry_date })} />
              </Field>
              <Field label="Exit date" error={addErrors.exit_date}>
                <DateInput value={add.exit_date} min={add.entry_date || undefined} onChange={(exit_date) => setAdd({ ...add, exit_date })} />
              </Field>
              <Button type="submit" icon={UserPlus} busy={addMember.isPending} className="performance-addmember__submit">Add account</Button>
              {addErrors.form ? <Banner tone="error" className="performance-addmember__error">{addErrors.form}</Banner> : null}
            </form>
          ) : null}
          <DataTable
            caption="Members"
            frame={false}
            columns={[
              { key: 'account_id_label', label: 'Account', render: memberName },
              { key: 'entry_date', label: 'Entry date', format: 'date', width: 140 },
              { key: 'exit_date', label: 'Exit date', format: 'date', width: 140 },
              { key: 'state', label: 'Membership', width: 130, render: (m) => <StatusBadge status={m.exit_date ? 'closed' : 'active'} label={m.exit_date ? 'Exited' : 'Member'} /> },
            ]}
            rows={members.data?.rows}
            loading={members.isPending}
            error={members.error}
            onRetry={members.refetch}
            maxHeight="none"
            skeletonRows={3}
            rowActions={canWrite ? (m) => (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${memberName(m)}`} size="sm" tooltip={false} />}>
                <MenuItem icon={CalendarX2} onSelect={() => { setExiting(m); setExitDate(m.exit_date || ''); }}>Set exit date</MenuItem>
                <MenuSeparator />
                <MenuItem icon={Trash2} danger onSelect={() => removeMember.mutate(m)}>Remove from the composite</MenuItem>
              </DropdownMenu>
            ) : undefined}
            empty={{ icon: Users, title: 'This composite has no accounts', description: canWrite ? 'Add an account above with the date it joined.' : undefined }}
          />
        </Card>

        <Card
          title="Returns by year"
          description="After and before expenses, with the size of the composite, the spread between its accounts and three-year risk"
          flush
          actions={
            <div className="performance-range">
              <SegmentedControl size="sm" aria-label="Weighting of the composite return" value={weighting} onChange={setWeighting} options={WEIGHTINGS} />
              <SegmentedControl size="sm" aria-label="Kind of year" value={yearKind} onChange={setYearKind} options={YEAR_KINDS} />
            </div>
          }
          footer={<Notes asOf={annual.data?.to} notes={annual.data?.notes} />}
        >
          <DataTable
            caption="Returns by year"
            frame={false}
            rowKey="to"
            maxHeight={420}
            columns={[
              { key: 'label', label: 'Year', render: (y) => (y.full_year ? y.label : `${y.label} (part year)`) },
              { key: 'gross_return_pct', label: 'Before expenses', format: 'pct', signed: true },
              { key: 'net_return_pct', label: 'After expenses', format: 'pct', signed: true },
              { key: 'benchmark_return_pct', label: 'Benchmark', format: 'pct', className: 'performance-benchmark' },
              { key: 'accounts', label: 'Accounts', format: 'qty' },
              { key: 'assets', label: 'Composite assets', format: 'money' },
              { key: 'pct_of_firm_assets', label: 'Share of firm assets', format: 'pct' },
              { key: 'dispersion_asset_weighted_pct', label: 'Dispersion, asset-weighted', format: 'pct' },
              { key: 'dispersion_equal_weighted_pct', label: 'Dispersion, equal-weighted', format: 'pct' },
              { key: 'three_year_sd_pct', label: '3-year standard deviation', format: 'pct' },
              { key: 'benchmark_three_year_sd_pct', label: 'Benchmark 3-year standard deviation', format: 'pct', className: 'performance-benchmark' },
            ]}
            rows={annual.data?.rows}
            loading={annual.isPending}
            error={annual.error}
            onRetry={annual.refetch}
            skeletonRows={3}
            empty={{ icon: Layers, title: 'No returns yet', description: 'Returns appear once the composite has a member with an entry date on or before the as-of date.' }}
          />
        </Card>

        <Card
          title="Monthly returns"
          description={`The composite against its benchmark, month by month, ${weighting === 'equal' ? 'equal-weighted' : 'asset-weighted'}`}
          flush
          footer={<Notes asOf={returns.data?.to} notes={['Number of accounts and composite assets are as at each month end. Monthly returns are not annualized.', ...(returns.data?.notes || [])]} />}
        >
          <DataTable
            caption="Monthly returns"
            frame={false}
            rowKey="to"
            maxHeight={480}
            columns={[
              { key: 'label', label: 'Month' },
              { key: 'return_pct', label: 'After expenses', format: 'pct', signed: true },
              { key: 'gross_return_pct', label: 'Before expenses', format: 'pct', signed: true },
              { key: 'benchmark_return_pct', label: 'Benchmark', format: 'pct', className: 'performance-benchmark' },
              { key: 'excess_return_pct', label: 'Excess', align: 'right', render: (m) => (m.excess_return_pct === null || m.excess_return_pct === undefined ? <span className="subtle">—</span> : <Delta value={m.excess_return_pct} />) },
              { key: 'cumulative_return_pct', label: 'Cumulative', format: 'pct', signed: true },
              { key: 'accounts', label: 'Accounts', format: 'qty' },
              { key: 'assets', label: 'Composite assets', format: 'money' },
            ]}
            rows={returns.data?.rows}
            loading={returns.isPending}
            error={returns.error}
            onRetry={returns.refetch}
            skeletonRows={6}
            empty={{ icon: Layers, title: 'No returns yet', description: 'Returns appear once the composite has a member with an entry date on or before the as-of date.' }}
          />
        </Card>
      </div>

      <CompositeDialog composite={editing} onClose={() => setEditing(null)} onSaved={() => { reload(); queryClient.invalidateQueries({ queryKey: ['performance', 'composites'] }); }} />
      <Dialog
        open={Boolean(exiting)}
        onClose={() => setExiting(null)}
        title="Set exit date"
        description={exiting ? memberName(exiting) : undefined}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setExiting(null)} disabled={saveExit.isPending}>Cancel</Button>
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
