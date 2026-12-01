import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, today } from '../../lib/format.js';
import {
  Button, Checkbox, DataTable, DateInput, ErrorState, Field, FormGrid, LinkButton, NumberInput, PageHeader, RefPicker, Select, Spinner, StatusBadge, Textarea, TextInput, Toolbar, ToolbarSpacer, useToast,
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
  const models = useQuery({ queryKey: ['models', 'list'], queryFn: () => api.get('/models') });
  const rows = (models.data?.rows || []).filter((m) => !q.trim() || `${m.code} ${m.name}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <PageHeader
        title="Model portfolios"
        description="Target weights by security or by classification, versioned by date and assigned to accounts, strategies or family groups."
        actions={hasRole(user, ...WRITE_ROLES) ? <LinkButton to="/models/new" variant="primary">New model</LinkButton> : null}
      />
      <Toolbar>
        <TextInput type="search" aria-label="Search models" placeholder="Code or name" value={q} onChange={setQ} />
        <ToolbarSpacer />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'code', label: 'Code', width: 120 },
          { key: 'name', label: 'Name' },
          { key: 'kind', label: 'Kind', width: 150, format: (k) => KIND_LABEL[k] || k },
          { key: 'strategy_name', label: 'Strategy' },
          { key: 'latest_effective_date', label: 'Latest version', format: 'date', width: 130 },
          { key: 'assignment_count', label: 'Assignments', align: 'right', width: 110 },
          { key: 'approval_status', label: 'Approval', width: 160, render: (row) => <StatusBadge status={row.approval_status} label={row.approval_status === 'pending' ? 'Pending approval' : undefined} /> },
          { key: 'active', label: 'In use', format: 'boolean', width: 80 },
        ]}
        rows={rows}
        loading={models.isPending}
        error={models.error}
        onRetry={models.refetch}
        onRowClick={(row) => navigate(`/models/${row.id}`)}
        maxHeight="none"
        empty={{ title: 'No model portfolios yet', description: 'Create a model, have it approved, then assign it to a strategy or to accounts.' }}
      />
    </>
  );
}

let localKey = 0;
const withKey = (line) => ({ ...line, key: `l${(localKey += 1)}` });
const cashLine = (weight = '0') => withKey({ line_kind: 'cash', weight_pct: weight, min_pct: '', max_pct: '' });
const blankLine = () => withKey({ line_kind: 'security', security_id: null, security_name: '', asset_class_id: null, asset_class: '', sector: '', weight_pct: '', min_pct: '', max_pct: '' });

/** Lines as the editor holds them: every version has exactly one cash line, kept last. */
function editableLines(lines) {
  const rest = (lines || []).filter((l) => l.line_kind !== 'cash').map((l) => withKey({
    line_kind: l.line_kind || 'security', security_id: l.security_id ?? null, security_name: l.security_name || '', asset_class_id: l.asset_class_id ?? null, asset_class: l.asset_class || '',
    sector: l.sector || '', weight_pct: trimWeight(l.weight_pct), min_pct: l.min_pct == null ? '' : trimWeight(l.min_pct), max_pct: l.max_pct == null ? '' : trimWeight(l.max_pct),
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
      })),
    })),
  };
}

function WeightsTable({ version, kind, disabled, onChange }) {
  const setLine = (key, patch) => onChange(version.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const remove = (key) => onChange(version.lines.filter((l) => l.key !== key));
  const add = () => onChange([...version.lines.filter((l) => l.line_kind !== 'cash'), blankLine(), ...version.lines.filter((l) => l.line_kind === 'cash')]);
  const state = totalState(version.lines);
  const problems = lineProblems(version.lines);
  const num = (line, field, label) => (
    <NumberInput aria-label={`${label} for line ${version.lines.indexOf(line) + 1}`} value={line[field]} onChange={(value) => setLine(line.key, { [field]: value })} allowNegative={false} disabled={disabled} />
  );
  return (
    <>
      <table className="models-weights">
        <thead>
          <tr>
            {kind === 'dynamic' ? <th className="models-weights__kind">Line</th> : null}
            <th>{kind === 'dynamic' ? 'Security or classification' : 'Security'}</th>
            <th className="models-weights__num">Weight %</th>
            <th className="models-weights__num">Min %</th>
            <th className="models-weights__num">Max %</th>
            <th aria-label="Remove" />
          </tr>
        </thead>
        <tbody>
          {version.lines.map((line) => (
            <tr key={line.key}>
              {kind === 'dynamic' ? (
                <td>
                  {line.line_kind === 'cash' ? null : (
                    <Select
                      aria-label="Kind of line"
                      value={line.line_kind}
                      onChange={(line_kind) => setLine(line.key, { line_kind })}
                      disabled={disabled}
                      options={[{ value: 'asset_class', label: 'Asset class' }, { value: 'sector', label: 'Sector' }, { value: 'security', label: 'Security' }]}
                    />
                  )}
                </td>
              ) : null}
              <td>
                {line.line_kind === 'cash' ? (
                  'Cash'
                ) : line.line_kind === 'asset_class' ? (
                  <RefPicker aria-label="Asset class" resource="asset-classes" value={line.asset_class_id} label={line.asset_class || undefined} disabled={disabled} onChange={(id, option) => setLine(line.key, { asset_class_id: id, asset_class: option?.label || '' })} />
                ) : line.line_kind === 'sector' ? (
                  <TextInput aria-label="Sector" value={line.sector} onChange={(sector) => setLine(line.key, { sector })} disabled={disabled} placeholder="Sector, as on the security master" />
                ) : (
                  <RefPicker aria-label="Security" resource="securities" value={line.security_id} label={line.security_name || undefined} disabled={disabled} onChange={(id, option) => setLine(line.key, { security_id: id, security_name: option?.label || '' })} />
                )}
              </td>
              <td>{num(line, 'weight_pct', 'Weight')}</td>
              <td>{line.line_kind === 'cash' ? null : num(line, 'min_pct', 'Minimum')}</td>
              <td>{line.line_kind === 'cash' ? null : num(line, 'max_pct', 'Maximum')}</td>
              <td>
                {line.line_kind === 'cash' || disabled ? null : (
                  <Button size="sm" variant="quiet" onClick={() => remove(line.key)} aria-label={`Remove line ${version.lines.indexOf(line) + 1}`}>
                    Remove
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={kind === 'dynamic' ? 2 : 1}>Total</td>
            <td colSpan={4}>
              <span className={`models-total ${state.ok ? 'models-total--ok' : 'models-total--off'}`} role="status" data-testid="weights-total">
                {state.message}
              </span>
            </td>
          </tr>
        </tfoot>
      </table>
      {problems.length ? (
        <ul className="models-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      {disabled ? null : (
        <div className="models-actions">
          <Button onClick={add}>Add line</Button>
        </div>
      )}
    </>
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
    <section className="models-section">
      <h2>Assignments</h2>
      <p className="models-note">An account follows the model assigned to it directly, otherwise the one for its family group, otherwise the one for its strategy.</p>
      <DataTable
        columns={[
          { key: 'scope_kind', label: 'Assigned to', width: 140, format: (k) => SCOPES.find((s) => s.value === k)?.label || k },
          { key: 'scope_label', label: 'Name' },
          { key: 'valid_from', label: 'From', format: 'date', width: 120 },
          ...(canWrite ? [{ key: 'actions', label: '', align: 'right', width: 100, render: (row) => <Button size="sm" variant="quiet" onClick={() => remove.mutate(row.id)}>Remove</Button> }] : []),
        ]}
        rows={model.assignments}
        maxHeight="none"
        empty={{ title: 'Not assigned yet', description: 'Assign the model below. It is used for rebalancing once it is approved.' }}
      />
      {canWrite ? (
        <div className="models-assign">
          <Field label="Assign to">
            <Select value={v.scope_kind} onChange={(scope_kind) => setV({ ...v, scope_kind, scope_id: null })} options={SCOPES} />
          </Field>
          <Field label={scope.label}>
            <RefPicker key={v.scope_kind} resource={scope.resource} value={v.scope_id} onChange={(scope_id) => setV({ ...v, scope_id })} labelField={v.scope_kind === 'account' ? 'code' : 'name'} />
          </Field>
          <Field label="From">
            <DateInput value={v.valid_from} onChange={(valid_from) => setV({ ...v, valid_from })} />
          </Field>
          <Button onClick={() => add.mutate()} disabled={!v.scope_id || !v.valid_from} busy={add.isPending}>
            Assign model
          </Button>
        </div>
      ) : null}
    </section>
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
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });

  if (!isNew && model.isPending) return <Spinner label="Loading model" />;
  if (!isNew && model.error) return <ErrorState error={model.error} onRetry={model.refetch} />;
  const set = (patch) => setHeader((h) => ({ ...h, ...patch }));
  const datesOk = versions.every((v) => v.effective_date) && new Set(versions.map((v) => v.effective_date)).size === versions.length;

  return (
    <>
      <PageHeader
        title={isNew ? 'New model portfolio' : header.name || 'Model portfolio'}
        back={{ to: '/models', label: 'model portfolios' }}
        status={isNew ? null : approval.badge}
        actions={
          <>
            {isNew ? null : approval.actions}
            {canWrite ? (
              <Button variant="primary" onClick={() => { setErrors({}); save.mutate(); }} disabled={offVersions.length > 0 || !datesOk || !header.code.trim() || !header.name.trim()} busy={save.isPending}>
                Save model
              </Button>
            ) : null}
          </>
        }
      />
      {isNew ? null : approval.notices}
      {offVersions.length || !datesOk ? (
        <p className="models-note" role="status">
          {!datesOk ? 'Every version needs its own effective date. ' : ''}
          {offVersions.length ? 'The model can be saved once the weights of every version total 100% and each line is complete.' : ''}
        </p>
      ) : null}

      <div className="models-form">
        <FormGrid columns={3}>
          <Field label="Code" required error={errors.code}>
            <TextInput value={header.code} onChange={(code) => set({ code })} disabled={!canWrite} />
          </Field>
          <Field label="Name" required error={errors.name} span={2}>
            <TextInput value={header.name} onChange={(name) => set({ name })} disabled={!canWrite} />
          </Field>
          <Field label="Kind" help="By security: fixed weights per security. By classification: weights per asset class or sector, spread over what each account holds there.">
            <Select value={header.kind} onChange={(kind) => set({ kind })} disabled={!canWrite} options={[{ value: 'static', label: 'By security' }, { value: 'dynamic', label: 'By classification' }]} />
          </Field>
          <Field label="Strategy" error={errors.strategy_id}>
            <RefPicker resource="strategies" value={header.strategy_id} label={header.strategy_name || undefined} onChange={(strategy_id) => set({ strategy_id })} disabled={!canWrite} />
          </Field>
          <Field label="Benchmark" error={errors.benchmark_id}>
            <RefPicker resource="benchmarks" value={header.benchmark_id} label={header.benchmark_name || undefined} onChange={(benchmark_id) => set({ benchmark_id })} disabled={!canWrite} />
          </Field>
          <Field label="Notes" span={2}>
            <Textarea value={header.notes} onChange={(notes) => set({ notes })} rows={2} disabled={!canWrite} />
          </Field>
          <Field>
            <Checkbox checked={header.active} onChange={(active) => set({ active })} label="In use" disabled={!canWrite} />
          </Field>
        </FormGrid>
      </div>

      <section className="models-section">
        <h2>Versions and weights</h2>
        <div className="models-editor">
          <div>
            <ol className="models-timeline" aria-label="Versions, newest first">
              {sorted.map((v) => {
                const state = states.find((s) => s.key === v.key);
                return (
                  <li key={v.key}>
                    <button type="button" className={['models-timeline__item', v.key === current.key && 'is-selected'].filter(Boolean).join(' ')} aria-current={v.key === current.key ? 'true' : undefined} onClick={() => setSelected(v.key)}>
                      {v.effective_date ? `From ${formatDate(v.effective_date)}` : 'New version (no date yet)'}
                      <span className="models-timeline__note">{state.total.ok ? v.note || `${v.lines.length} lines` : state.total.message}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
            {canWrite ? <Button onClick={() => newVersionFrom(current)}>New version from this one</Button> : null}
          </div>
          <div>
            <div className="models-versionhead">
              <Field label="Effective from" required error={errors[`versions.${versions.indexOf(current)}.effective_date`]}>
                <DateInput value={current.effective_date} onChange={(effective_date) => setVersion(current.key, { effective_date })} disabled={!canWrite} />
              </Field>
              <Field label="Note" className="models-versionhead__note">
                <TextInput value={current.note} onChange={(note) => setVersion(current.key, { note })} disabled={!canWrite} />
              </Field>
              {canWrite && versions.length > 1 ? (
                <Button variant="quiet" onClick={() => { const rest = versions.filter((v) => v.key !== current.key); setVersions(rest); setSelected(rest[0].key); }}>
                  Remove this version
                </Button>
              ) : null}
            </div>
            <WeightsTable version={current} kind={header.kind} disabled={!canWrite} onChange={(lines) => setVersion(current.key, { lines })} />
          </div>
        </div>
      </section>

      {isNew ? null : <Assignments model={model.data} canWrite={canWrite} onChanged={refetch} />}
      {isNew ? null : approval.dialog}
    </>
  );
}
