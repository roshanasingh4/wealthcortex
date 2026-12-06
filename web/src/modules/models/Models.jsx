import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, today } from '../../lib/format.js';
import { ChevronDown, CopyPlus, Layers, Plus, SearchX, Shapes, Trash2, Users } from 'lucide-react';
import {
  Badge, Button, Card, CardBody, CardFooter, CardHeader, CellInput, CellSelect, Checkbox, DataTable, DateInput, DropdownMenu, ErrorState, Field, FilterBar, FilterChip, FormActions, FormRow, FormSection, IconButton,
  LinkButton, MenuItem, MenuLabel, MenuSeparator, PageHeader, ProgressBar, RefPicker, SearchInput, SegmentedControl, Select, Skeleton, SkeletonTable, SplitPane, StackedBar, StatusBadge, Swatch, Textarea, TextInput, seriesColor,
  useToast,
} from '../../ui';
import { lineProblems, totalState, trimWeight } from './weights.js';
import './models.css';

const WRITE_ROLES = ['admin', 'fund_manager', 'operations'];
const KIND_LABEL = { static: 'By security', dynamic: 'By classification' };
const SCOPES = [
  { value: 'strategy', label: 'Strategy', resource: 'strategies' },
  { value: 'family_group', label: 'Family group', resource: 'family-groups' },
  { value: 'account', label: 'Account', resource: 'accounts' },
];

/** Model portfolios. */
export function Models() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const models = useQuery({ queryKey: ['models', 'list'], queryFn: () => api.get('/models') });
  const rows = (models.data?.rows || []).filter((m) => (!q.trim() || `${m.code} ${m.name}`.toLowerCase().includes(q.trim().toLowerCase())) && (!kind || m.kind === kind));
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const newButton = canWrite ? <LinkButton to="/models/new" icon={Plus}>New model</LinkButton> : undefined;
  return (
    <>
      <PageHeader
        title="Model portfolios"
        description="Target weights, versioned by date and assigned to accounts, strategies or family groups."
        actions={canWrite ? <LinkButton to="/models/new" variant="primary" icon={Plus}>New model</LinkButton> : null}
      />
      <FilterBar aria-label="Filters" onClear={kind ? () => setKind('') : undefined}>
        <SearchInput aria-label="Search models" placeholder="Search by code or name" value={q} onChange={setQ} />
        <FilterChip label="Kind" value={kind} onChange={setKind} options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))} />
      </FilterBar>
      <DataTable
        caption="Model portfolios"
        columns={[
          { key: 'code', label: 'Code', width: 130, mono: true },
          { key: 'name', label: 'Name', truncate: 320 },
          { key: 'kind', label: 'Kind', width: 160, render: (row) => <Badge icon={row.kind === 'dynamic' ? Layers : Shapes}>{KIND_LABEL[row.kind] || row.kind}</Badge> },
          { key: 'strategy_name', label: 'Strategy', hideBelow: 900 },
          { key: 'latest_effective_date', label: 'Latest version', format: 'date', width: 130, hideBelow: 1100 },
          { key: 'assignment_count', label: 'Assignments', align: 'right', width: 110, render: (row) => <span className="num">{row.assignment_count ?? 0}</span> },
          { key: 'approval_status', label: 'Approval', width: 160, render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'active', label: 'In use', format: 'boolean', width: 80, hideBelow: 900 },
        ]}
        rows={rows}
        loading={models.isPending}
        error={models.error}
        onRetry={models.refetch}
        onRowClick={(row) => navigate(`/models/${row.id}`)}
        maxHeight="none"
        empty={q.trim() || kind
          ? { icon: SearchX, title: 'No models match', description: 'Clear the search box or remove the filter.' }
          : { icon: Shapes, title: 'No model portfolios yet', description: 'Create a model, have it approved, then assign it to a strategy or to accounts.', action: newButton }}
      />
    </>
  );
}

let localKey = 0;
const withKey = (line) => ({ ...line, key: `l${(localKey += 1)}` });
const cashLine = (weight = '0') => withKey({ line_kind: 'cash', weight_pct: weight, min_pct: '', max_pct: '' });
const blankLine = () => withKey({ line_kind: 'security', security_id: null, security_name: '', asset_class_id: null, asset_class: '', sector: '', weight_pct: '', min_pct: '', max_pct: '', substitute_security_id: null, substitute_security_name: '' });

/** Lines as the editor holds them: every version has exactly one cash line, kept last. */
function editableLines(lines) {
  const rest = (lines || []).filter((l) => l.line_kind !== 'cash').map((l) => withKey({
    line_kind: l.line_kind || 'security', security_id: l.security_id ?? null, security_name: l.security_name || '', asset_class_id: l.asset_class_id ?? null, asset_class: l.asset_class || '',
    sector: l.sector || '', weight_pct: trimWeight(l.weight_pct), min_pct: l.min_pct == null ? '' : trimWeight(l.min_pct), max_pct: l.max_pct == null ? '' : trimWeight(l.max_pct),
    substitute_security_id: l.substitute_security_id ?? null, substitute_security_name: l.substitute_security_name || '',
  }));
  const cash = (lines || []).find((l) => l.line_kind === 'cash');
  return [...rest, cashLine(cash ? trimWeight(cash.weight_pct) : '0')];
}
const editableVersion = (v) => ({ key: `v${(localKey += 1)}`, effective_date: v.effective_date, note: v.note || '', lines: editableLines(v.lines) });
const blank = (value) => (value === '' || value === null || value === undefined ? null : value);

/** The request body for a model. Exported for tests. */
export function modelBody(header, versions) {
  return {
    code: header.code, name: header.name, kind: header.kind, strategy_id: header.strategy_id || null, benchmark_id: header.benchmark_id || null, notes: header.notes || null, active: header.active,
    versions: versions.map((v) => ({
      effective_date: v.effective_date, note: v.note || null,
      lines: v.lines.filter((l) => l.line_kind !== 'cash' || !/^0*(\.0*)?$/.test(String(l.weight_pct || '0'))).map((l) => ({
        line_kind: l.line_kind, security_id: l.line_kind === 'security' ? l.security_id : null, asset_class_id: l.line_kind === 'asset_class' ? l.asset_class_id : null,
        sector: l.line_kind === 'sector' ? l.sector : null, weight_pct: l.weight_pct, min_pct: blank(l.min_pct), max_pct: blank(l.max_pct),
        substitute_security_id: l.line_kind === 'security' ? l.substitute_security_id || null : null,
      })),
    })),
  };
}

/** Digits and one decimal point: what a weight cell accepts. */
const cleanNumber = (text) => {
  const digits = String(text).replace(/[^\d.]/g, '');
  const dot = digits.indexOf('.');
  return dot === -1 ? digits : `${digits.slice(0, dot + 1)}${digits.slice(dot + 1).replace(/\./g, '')}`;
};
const lineName = (line) => (line.line_kind === 'cash' ? 'Cash' : line.line_kind === 'asset_class' ? line.asset_class : line.line_kind === 'sector' ? line.sector : line.security_name);

function WeightsTable({ version, kind, disabled, onChange, quiet = false }) {
  const setLine = (key, patch) => onChange(version.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const remove = (key) => onChange(version.lines.filter((l) => l.key !== key));
  const add = () => onChange([...version.lines.filter((l) => l.line_kind !== 'cash'), blankLine(), ...version.lines.filter((l) => l.line_kind === 'cash')]);
  const state = totalState(version.lines);
  const problems = lineProblems(version.lines);
  const n = (line) => version.lines.indexOf(line) + 1;
  const num = (line, field, label) => (
    <CellInput numeric aria-label={`${label} for line ${n(line)}`} value={line[field]} onChange={(value) => setLine(line.key, { [field]: cleanNumber(value) })} disabled={disabled} placeholder={field === 'weight_pct' ? '0' : '–'} />
  );
  return (
    <>
      <DataTable
        caption="Weights of this version"
        frame={false}
        maxHeight="none"
        className="models-weights"
        rowKey="key"
        rows={version.lines}
        columns={[
          ...(kind === 'dynamic' ? [{
            key: 'line_kind', label: 'Line', width: 150,
            render: (line) => (line.line_kind === 'cash' ? null : (
              <CellSelect aria-label={`Kind of line ${n(line)}`} value={line.line_kind} onChange={(line_kind) => setLine(line.key, { line_kind })} disabled={disabled}
                options={[{ value: 'asset_class', label: 'Asset class' }, { value: 'sector', label: 'Sector' }, { value: 'security', label: 'Security' }]} />
            )),
          }] : []),
          {
            key: 'what', className: 'models-weights__what', label: kind === 'dynamic' ? 'Security or classification' : 'Security',
            render: (line) => (line.line_kind === 'cash' ? (
              <span className="models-weights__cash">Cash</span>
            ) : line.line_kind === 'asset_class' ? (
              <RefPicker aria-label="Asset class" resource="asset-classes" value={line.asset_class_id} label={line.asset_class || undefined} disabled={disabled} onChange={(id, option) => setLine(line.key, { asset_class_id: id, asset_class: option?.label || '' })} />
            ) : line.line_kind === 'sector' ? (
              <TextInput aria-label="Sector" value={line.sector} onChange={(sector) => setLine(line.key, { sector })} disabled={disabled} placeholder="Sector, as on the security master" />
            ) : (
              <RefPicker aria-label="Security" resource="securities" value={line.security_id} label={line.security_name || undefined} disabled={disabled} onChange={(id, option) => setLine(line.key, { security_id: id, security_name: option?.label || '' })} />
            )),
          },
          { key: 'weight_pct', label: 'Weight %', align: 'right', width: 110, render: (line) => num(line, 'weight_pct', 'Weight') },
          { key: 'min_pct', label: 'Min %', align: 'right', width: 96, render: (line) => (line.line_kind === 'cash' ? null : num(line, 'min_pct', 'Minimum')) },
          { key: 'max_pct', label: 'Max %', align: 'right', width: 96, render: (line) => (line.line_kind === 'cash' ? null : num(line, 'max_pct', 'Maximum')) },
          {
            // Bought instead when an account may not buy the line's security (a no-buy rule).
            key: 'substitute', label: 'Substitute', width: 200,
            render: (line) => (line.line_kind !== 'security' ? null : (
              <RefPicker aria-label={`Substitute for line ${n(line)}`} resource="securities" value={line.substitute_security_id} label={line.substitute_security_name || undefined} disabled={disabled}
                onChange={(id, option) => setLine(line.key, { substitute_security_id: id, substitute_security_name: option?.label || '' })} />
            )),
          },
        ]}
        rowActions={disabled ? undefined : (line) => (line.line_kind === 'cash' ? null : <IconButton size="sm" icon={Trash2} label={`Remove line ${n(line)}`} onClick={() => remove(line.key)} />)}
      />
      <div className="models-weightsfoot">
        {/* `quiet`: a new model nobody has typed in yet. The total is stated, not flagged. */}
        <div className={`models-total ${state.ok ? 'models-total--ok' : quiet ? 'models-total--quiet' : 'models-total--off'}`} role="status" data-testid="weights-total">
          <span className="models-total__text">{state.message}</span>
          <ProgressBar size="sm" tone={state.ok ? 'positive' : quiet ? 'neutral' : 'negative'} value={Math.min(100, Number(state.total) || 0)} max={100} aria-label="Weights entered, out of 100%" />
        </div>
        {disabled ? null : <Button size="sm" icon={Plus} onClick={add}>Add line</Button>}
      </div>
      {problems.length && !quiet ? (
        <ul className="models-problems" aria-label="Lines to complete">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** The selected version as one bar: every line with a weight, largest first, cash last. */
function AllocationPreview({ version, quiet = false }) {
  const state = totalState(version.lines);
  const parts = version.lines
    .filter((l) => Number(l.weight_pct) > 0)
    .map((l) => ({ key: l.key, label: lineName(l) || 'Not chosen yet', value: l.weight_pct, cash: l.line_kind === 'cash' }))
    .sort((a, b) => (a.cash === b.cash ? Number(b.value) - Number(a.value) : a.cash ? 1 : -1))
    .map((part, index) => ({ ...part, color: part.cash ? 'var(--chart-7)' : seriesColor(index), display: `${trimWeight(part.value)}%` }));
  return (
    <Card title="Allocation" description={version.effective_date ? `Version from ${formatDate(version.effective_date)}` : 'New version'}>
      {parts.length ? (
        <>
          <StackedBar label="Allocation of this version" segments={parts} height={10} />
          <ul className="models-legend">
            {parts.map((part) => (
              <li key={part.key}>
                <Swatch color={part.color} />
                <span className="models-legend__name">{part.label}</span>
                <span className="num">{part.display}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="models-hint">Enter weights to see how the model is split.</p>
      )}
      <div className={`models-legend__total ${state.ok ? 'is-ok' : quiet ? '' : 'is-off'}`}>
        <span>Total</span>
        <span className="num">{state.total}%</span>
      </div>
    </Card>
  );
}

function Assignments({ model, canWrite, onChanged }) {
  const toast = useToast();
  const [v, setV] = useState({ scope_kind: 'strategy', scope_id: null, valid_from: today() });
  const scope = SCOPES.find((s) => s.value === v.scope_kind);
  const fail = (error) => toast.error(errorMessage(error));
  const add = useMutation({
    mutationFn: () => api.post('/model-assignments', { model_id: model.id, ...v }),
    onSuccess: () => { toast.success('Model assigned'); setV({ ...v, scope_id: null }); onChanged(); },
    onError: fail,
  });
  const remove = useMutation({ mutationFn: (id) => api.del(`/model-assignments/${id}`), onSuccess: () => { toast.success('Assignment removed'); onChanged(); }, onError: fail });
  return (
    <Card>
      <CardHeader title="Assignments" description="An account follows the model assigned to it directly, otherwise its family group's, otherwise its strategy's." />
      <CardBody flush>
        <DataTable
          caption="Assignments"
          frame={false}
          density="compact"
          columns={[
            { key: 'scope_kind', label: 'Assigned to', width: 150, render: (row) => <Badge>{SCOPES.find((s) => s.value === row.scope_kind)?.label || row.scope_kind}</Badge> },
            { key: 'scope_label', label: 'Name' },
            { key: 'valid_from', label: 'From', format: 'date', width: 120 },
          ]}
          rows={model.assignments}
          rowActions={canWrite ? (row) => <IconButton size="sm" icon={Trash2} label={`Remove the assignment to ${row.scope_label}`} onClick={() => remove.mutate(row.id)} /> : undefined}
          maxHeight="none"
          empty={{ icon: Users, title: 'Not assigned yet', description: canWrite ? 'Assign the model below. It is used for rebalancing once it is approved.' : 'It is used for rebalancing once it is assigned and approved.' }}
        />
      </CardBody>
      {canWrite ? (
        <CardFooter className="models-assign">
          <FormRow
            actions={
              <Button onClick={() => add.mutate()} disabled={!v.scope_id || !v.valid_from} busy={add.isPending}>
                Assign model
              </Button>
            }
          >
            <Field label="Assign to">
              <Select value={v.scope_kind} onChange={(scope_kind) => setV({ ...v, scope_kind, scope_id: null })} options={SCOPES} />
            </Field>
            <Field label={scope.label}>
              <RefPicker key={v.scope_kind} resource={scope.resource} value={v.scope_id} onChange={(scope_id) => setV({ ...v, scope_id })} labelField={v.scope_kind === 'account' ? 'code' : 'name'} />
            </Field>
            <Field label="From">
              <DateInput value={v.valid_from} onChange={(valid_from) => setV({ ...v, valid_from })} />
            </Field>
          </FormRow>
        </CardFooter>
      ) : null}
    </Card>
  );
}

const NEW_HEADER = { code: '', name: '', kind: 'static', strategy_id: null, benchmark_id: null, notes: '', active: true };

/** Create or edit a model: header, versions timeline, the weights of the selected version, assignments and approval. */
export function ModelEditor() {
  const { id } = useParams();
  const isNew = !id || id === 'new';
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const model = useQuery({ queryKey: ['models', 'one', id], queryFn: () => api.get(`/models/${id}`), enabled: !isNew });
  const [header, setHeader] = useState(NEW_HEADER);
  const [versions, setVersions] = useState(() => [{ key: 'v0', effective_date: today(), note: '', lines: [blankLine(), cashLine('0')] }]);
  const [selected, setSelected] = useState('v0');
  const [errors, setErrors] = useState({});
  // Validation is shown once there is something to validate: after the first change to the
  // weights, after a failed save, and always for a saved model. A new, untouched form does
  // not open with "Line 1: choose a security" in red.
  const [touched, setTouched] = useState(false);

  // Load the saved model into the form whenever it is (re)fetched.
  useEffect(() => {
    if (!model.data) return;
    const m = model.data;
    setHeader({ code: m.code, name: m.name, kind: m.kind, strategy_id: m.strategy_id, benchmark_id: m.benchmark_id, notes: m.notes || '', active: m.active, strategy_name: m.strategy_name, benchmark_name: m.benchmark_name });
    const next = m.versions.map(editableVersion);
    setVersions(next);
    setSelected(next[0]?.key ?? null);
  }, [model.data]);

  const refetch = () => {
    queryClient.invalidateQueries({ queryKey: ['models'] });
  };
  const approval = useApproval({ resource: 'models', row: isNew ? null : model.data, label: 'Model', onDone: refetch });
  const current = versions.find((v) => v.key === selected) || versions[0];
  const setVersion = (key, patch) => setVersions((list) => list.map((v) => (v.key === key ? { ...v, ...patch } : v)));
  const states = versions.map((v) => ({ key: v.key, total: totalState(v.lines), problems: lineProblems(v.lines) }));
  const offVersions = states.filter((s) => !s.total.ok || s.problems.length);
  const sorted = [...versions].sort((a, b) => (a.effective_date < b.effective_date ? 1 : a.effective_date > b.effective_date ? -1 : 0));

  const newVersionFrom = (source) => {
    const copy = { key: `v${(localKey += 1)}`, effective_date: today() > source.effective_date ? today() : '', note: `Copied from the version of ${formatDate(source.effective_date)}`, lines: source.lines.map((l) => withKey({ ...l })) };
    setVersions((list) => [...list, copy]);
    setSelected(copy.key);
  };

  const save = useMutation({
    mutationFn: () => (isNew ? api.post('/models', modelBody(header, versions)) : api.put(`/models/${id}`, modelBody(header, versions))),
    onSuccess: (saved) => {
      toast.success('Model saved. It is waiting for approval');
      queryClient.invalidateQueries({ queryKey: ['models'] });
      if (isNew) navigate(`/models/${saved.id}`, { replace: true });
    },
    onError: (error) => {
      setTouched(true);
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });

  if (!isNew && model.isPending) {
    return (
      <>
        <PageHeader title="Model portfolio" back={{ to: '/models', label: 'model portfolios' }} />
        <div className="models-loading" role="status" aria-label="Loading model">
          <Skeleton height={148} radius={8} />
          <SkeletonTable rows={5} columns={4} />
        </div>
      </>
    );
  }
  if (!isNew && model.error) return <ErrorState error={model.error} onRetry={model.refetch} />;
  const set = (patch) => setHeader((h) => ({ ...h, ...patch }));
  const datesOk = versions.every((v) => v.effective_date) && new Set(versions.map((v) => v.effective_date)).size === versions.length;
  const versionLabel = (v) => (v.effective_date ? `From ${formatDate(v.effective_date)}` : 'New version (no date yet)');
  const blocked = offVersions.length > 0 || !datesOk;

  return (
    <>
      <PageHeader
        title={isNew ? 'New model portfolio' : header.name || 'Model portfolio'}
        description={isNew ? 'Set the weights, save, then have the model approved before assigning it.' : [header.code, KIND_LABEL[header.kind]].filter(Boolean).join(' · ')}
        back={{ to: '/models', label: 'model portfolios' }}
        status={isNew ? null : approval.badge}
        actions={isNew ? null : approval.actions}
      />
      {isNew ? null : approval.notices}

      <SplitPane asideWidth={320} asideLabel="Allocation preview" aside={<AllocationPreview version={current} quiet={isNew && !touched} />}>
        <div className="models-stack">
          <FormSection title="Model" description="How the model is named and what it is measured against." columns={3}>
            <Field label="Code" required error={errors.code}>
              <TextInput value={header.code} onChange={(code) => set({ code })} disabled={!canWrite} />
            </Field>
            <Field label="Name" required error={errors.name} span={2}>
              <TextInput value={header.name} onChange={(name) => set({ name })} disabled={!canWrite} />
            </Field>
            <Field label="Kind" span="full" help={header.kind === 'dynamic' ? 'Weights per asset class or sector, spread over what each account holds there.' : 'Fixed weights per security.'}>
              <SegmentedControl value={header.kind} onChange={(kind) => set({ kind })} options={[{ value: 'static', label: 'By security', icon: Shapes, disabled: !canWrite }, { value: 'dynamic', label: 'By classification', icon: Layers, disabled: !canWrite }]} />
            </Field>
            <Field label="Strategy" optional error={errors.strategy_id}>
              <RefPicker resource="strategies" value={header.strategy_id} label={header.strategy_name || undefined} onChange={(strategy_id) => set({ strategy_id })} disabled={!canWrite} />
            </Field>
            <Field label="Benchmark" optional error={errors.benchmark_id} span={2}>
              <RefPicker resource="benchmarks" value={header.benchmark_id} label={header.benchmark_name || undefined} onChange={(benchmark_id) => set({ benchmark_id })} disabled={!canWrite} />
            </Field>
            <Field label="Notes" optional span="full">
              <Textarea value={header.notes} onChange={(notes) => set({ notes })} rows={2} disabled={!canWrite} />
            </Field>
            <Field span="full">
              <Checkbox checked={header.active} onChange={(active) => set({ active })} label="In use" description="Only models in use are offered for assignment and rebalancing." disabled={!canWrite} />
            </Field>
          </FormSection>

          <Card>
            <CardHeader
              divided
              title="Weights"
              description={`${versions.length === 1 ? 'One version' : `${versions.length} versions`}. Each takes effect on its date and must total 100%.`}
              actions={
                <DropdownMenu
                  align="end"
                  width={300}
                  label="Versions, newest first"
                  trigger={<Button size="sm" iconRight={ChevronDown}><span className="models-versionbtn">{versionLabel(current)}</span></Button>}
                >
                  <MenuLabel>Versions, newest first</MenuLabel>
                  {sorted.map((v) => {
                    const state = states.find((s) => s.key === v.key);
                    const off = !state.total.ok || state.problems.length > 0;
                    return (
                      <MenuItem key={v.key} checked={v.key === current.key} onSelect={() => setSelected(v.key)} hint={off ? 'Incomplete' : `${v.lines.length} lines`} title={state.total.ok ? v.note || undefined : state.total.message}>
                        {versionLabel(v)}
                      </MenuItem>
                    );
                  })}
                  {canWrite ? (
                    <>
                      <MenuSeparator />
                      <MenuItem icon={CopyPlus} onSelect={() => newVersionFrom(current)}>New version from this one</MenuItem>
                      {versions.length > 1 ? (
                        <MenuItem icon={Trash2} danger onSelect={() => { const rest = versions.filter((v) => v.key !== current.key); setVersions(rest); setSelected(rest[0].key); }}>
                          Remove this version
                        </MenuItem>
                      ) : null}
                    </>
                  ) : null}
                </DropdownMenu>
              }
            />
            <CardBody className="models-versionhead">
              <Field label="Effective from" required error={errors[`versions.${versions.indexOf(current)}.effective_date`]}>
                <DateInput value={current.effective_date} onChange={(effective_date) => setVersion(current.key, { effective_date })} disabled={!canWrite} />
              </Field>
              <Field label="Note" className="models-versionhead__note">
                <TextInput value={current.note} onChange={(note) => setVersion(current.key, { note })} disabled={!canWrite} placeholder="Why the weights changed" />
              </Field>
            </CardBody>
            <WeightsTable version={current} kind={header.kind} disabled={!canWrite} quiet={isNew && !touched} onChange={(lines) => { setTouched(true); setVersion(current.key, { lines }); }} />
          </Card>

          {isNew ? null : <Assignments model={model.data} canWrite={canWrite} onChanged={refetch} />}
        </div>
      </SplitPane>

      {canWrite ? (
        <FormActions
          wide
          start={isNew && !touched ? 'Choose the securities and give them weights that total 100%.' : blocked ? (
            <span role="status">
              {!datesOk ? 'Every version needs its own effective date. ' : ''}
              {offVersions.length ? 'The model can be saved once the weights of every version total 100% and each line is complete.' : ''}
            </span>
          ) : 'Saving sends the model for approval.'}
        >
          <LinkButton to="/models" variant="ghost">Cancel</LinkButton>
          <Button variant="primary" onClick={() => { setErrors({}); save.mutate(); }} disabled={blocked || !header.code.trim() || !header.name.trim()} busy={save.isPending}>
            Save model
          </Button>
        </FormActions>
      ) : null}
      {isNew ? null : approval.dialog}
    </>
  );
}
