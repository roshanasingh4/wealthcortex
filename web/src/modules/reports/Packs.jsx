import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { ArrowDown, ArrowUp, MoreHorizontal, Package, Pencil, Play, Plus, Trash2, X } from 'lucide-react';
import { Banner, Button, ConfirmDialog, DataTable, Dialog, DropdownMenu, Field, FormGrid, IconButton, MenuItem, MenuSeparator, PageHeader, SegmentedControl, Select, TextInput, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { CoverageChip, coverageParams } from './CoverageOverride.jsx';
import { initialParams, ParamForm } from './ParamForm.jsx';
import { allReports, compact, PACK_ROLES, useCatalogue } from './reportApi.js';
import './reports.css';
import { usePermission } from '../../lib/permissions.js';

const OUTPUTS = [
  { value: 'merged', label: 'One PDF' },
  { value: 'per_account', label: 'One PDF per account' },
];

let itemSeq = 0;
const newItem = (def, params = {}) => ({ key: `item-${++itemSeq}`, report_code: def.code, values: initialParams(def.params, params) });

/** Errors for one item: `items.2.params.top_n` -> { top_n: message } plus a line for the report itself. */
function itemErrors(errors, index) {
  const out = {};
  for (const [path, message] of Object.entries(errors)) {
    if (path === `items.${index}.report_code`) out.report_code = message;
    else if (path.startsWith(`items.${index}.params.`)) out[path.slice(`items.${index}.params.`.length)] = message;
  }
  return out;
}

function PackDialog({ pack, reports, defaults, onClose, onSaved }) {
  const toast = useToast();
  const byCode = Object.fromEntries(reports.map((r) => [r.code, r]));
  const [name, setName] = useState(pack?.name || '');
  const [description, setDescription] = useState(pack?.description || '');
  const [items, setItems] = useState(() => (pack?.items || []).filter((i) => byCode[i.report_code]).map((i) => newItem(byCode[i.report_code], i.params)));
  const [adding, setAdding] = useState('');
  const [errors, setErrors] = useState({});

  const save = useMutation({
    mutationFn: (body) => (pack?.id ? api.put(`/report-packs/${pack.id}`, body) : api.post('/report-packs', body)),
    onSuccess: () => {
      toast.success('Report pack saved');
      onSaved();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    const problems = {};
    if (!name.trim()) problems.name = 'Enter a name.';
    if (!items.length) problems.items = 'Add at least one report.';
    setErrors(problems);
    if (Object.keys(problems).length) return;
    save.mutate({ name: name.trim(), description: description.trim() || null, items: items.map((i) => ({ report_code: i.report_code, params: compact(i.values) })) });
  };

  const move = (index, step) => setItems((list) => {
    const next = [...list];
    const [item] = next.splice(index, 1);
    next.splice(index + step, 0, item);
    return next;
  });
  const add = () => {
    if (!byCode[adding]) return;
    setItems((list) => [...list, newItem(byCode[adding])]);
    setAdding('');
  };

  return (
    <Dialog open onClose={onClose} title={pack?.id ? 'Edit report pack' : 'New report pack'} description="Reports print in the order listed, each with the parameters set here." size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" form="reports-pack-form" variant="primary" busy={save.isPending}>Save report pack</Button></>}>
      <form id="reports-pack-form" className="reports-packform" onSubmit={submit} noValidate>
        <FormGrid columns={2}>
          <Field label="Name" required error={errors.name}><TextInput value={name} onChange={setName} /></Field>
          <Field label="Description" optional><TextInput value={description} onChange={setDescription} /></Field>
        </FormGrid>
        <div className="reports-packform__items">
          <h3 className="reports-packform__title">Reports in this pack</h3>
          {items.length ? (
            <ol className="reports-pack-items">
              {items.map((item, index) => {
                const def = byCode[item.report_code];
                const own = itemErrors(errors, index);
                return (
                  <li key={item.key} className="reports-pack-item">
                    <div className="reports-pack-item__head">
                      <span className="reports-pack-item__name">{index + 1}. {def.name}</span>
                      <IconButton size="sm" icon={ArrowUp} disabled={index === 0} onClick={() => move(index, -1)} label={`Move ${def.name} up`} />
                      <IconButton size="sm" icon={ArrowDown} disabled={index === items.length - 1} onClick={() => move(index, 1)} label={`Move ${def.name} down`} />
                      <IconButton size="sm" icon={X} onClick={() => setItems((list) => list.filter((i) => i.key !== item.key))} label={`Remove ${def.name}`} />
                    </div>
                    {own.report_code ? <p className="reports-error" role="alert">{own.report_code}</p> : null}
                    {def.params.length ? (
                      <div className="reports-pack-item__params">
                        <ParamForm params={def.params} values={item.values} errors={own} defaults={defaults} columns={2}
                          onChange={(values) => setItems((list) => list.map((i) => (i.key === item.key ? { ...i, values } : i)))} />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          ) : <p className="reports-pack-none">No reports yet. Choose one below.</p>}
          {errors.items ? <p className="reports-error" role="alert">{errors.items}</p> : null}
          <div className="reports-pack-add">
            <Select aria-label="Report to add" placeholder="Choose a report to add" value={adding} onChange={setAdding} options={reports.map((r) => ({ value: r.code, label: `${r.category}: ${r.name}` }))} />
            <Button icon={Plus} onClick={add} disabled={!adding}>Add report</Button>
          </div>
          <p className="reports-quiet">Dates left empty are worked out each time the pack runs, so a pack keeps working month after month.</p>
        </div>
      </form>
    </Dialog>
  );
}

export function Packs() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const coverage = useCoverage();
  const catalogue = useCatalogue();
  const canWrite = hasRole(user, PACK_ROLES);
  // POST /report-packs/:id/run: the roles that may build packs; a viewer may read them only.
  const canRun = usePermission('reports.packs.run');
  const [editing, setEditing] = useState(null); // a pack, or {} for a new one
  const [asking, setAsking] = useState(null);
  const [output, setOutput] = useState('merged');
  const [last, setLast] = useState(null);

  const packs = useQuery({ queryKey: ['reports', 'packs'], queryFn: () => api.get('/report-packs') });
  const reload = () => queryClient.invalidateQueries({ queryKey: ['reports', 'packs'] });

  const run = useMutation({
    mutationFn: (pack) => api.post(`/report-packs/${pack.id}/run`, { ...coverageParams(coverage), output }),
    onSuccess: async (data, pack) => {
      queryClient.invalidateQueries({ queryKey: ['reports', 'runs'] });
      setLast({ pack: pack.name, count: data.runs.length });
      if (data.runs.length === 1) {
        try {
          await download(`/reports/runs/${data.runs[0].id}/download`, undefined, { filename: data.runs[0].file_name });
          toast.success('Report pack downloaded');
        } catch (error) {
          toast.error(errorMessage(error));
        }
      } else {
        toast.success(`Report pack run: ${data.runs.length} files are in the library`);
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const remove = useMutation({
    mutationFn: (pack) => api.del(`/report-packs/${pack.id}`),
    onSuccess: () => {
      toast.success('Report pack deleted');
      setAsking(null);
      reload();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <>
      <PageHeader
        title="Report packs"
        description="A named, ordered set of reports with fixed parameters, printed together as one PDF."
        actions={canWrite ? <Button variant="primary" icon={Plus} onClick={() => setEditing({})} disabled={!catalogue.data}>New report pack</Button> : null}
      />
      {last ? (
        <Banner tone="success" role="status" onDismiss={() => setLast(null)}>
          {last.pack}: {last.count === 1 ? '1 file' : `${last.count} files`} stored in <Link to="/reports/library">Generated reports</Link>.
        </Banner>
      ) : null}
      <Toolbar aria-label="How packs run" className="reports-runbar">
        <span className="reports-runbar__text">Packs run for</span>
        <CoverageChip label={coverage.scope_label} />
        <span className="reports-coverage__hint">from the top bar</span>
        <ToolbarSpacer />
        <SegmentedControl aria-label="Output" size="sm" value={output} onChange={setOutput} options={OUTPUTS} />
      </Toolbar>
      <DataTable
        caption="Report packs"
        columns={[
          {
            key: 'name', label: 'Pack', width: '32%',
            render: (row) => (
              <span className="reports-file">
                <Package className="reports-file__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="reports-file__text">
                  <span className="reports-file__title">{row.name}</span>
                  {row.description ? <span className="reports-file__sub">{row.description}</span> : null}
                </span>
              </span>
            ),
          },
          { key: 'count', label: 'Reports', width: 90, align: 'right', render: (row) => <span className="num">{(row.items || []).length}</span> },
          { key: 'items', label: 'In print order', wrap: true, format: (items) => (items || []).map((i) => i.report_name).join(', ') },
          {
            key: 'run', label: <span className="visually-hidden">Run</span>, align: 'right', width: 120,
            render: (row) => <Button size="sm" icon={Play} onClick={() => run.mutate(row)} busy={run.isPending && run.variables?.id === row.id} aria-label={`Run ${row.name}`} disabledReason={canRun.reason}>Run pack</Button>,
          },
        ]}
        rows={packs.data?.rows}
        loading={packs.isPending}
        error={packs.error}
        onRetry={packs.refetch}
        rowActions={canWrite ? (row) => (
          <DropdownMenu align="end" trigger={<IconButton size="sm" icon={MoreHorizontal} label={`More actions for ${row.name}`} tooltip={false} />}>
            <MenuItem icon={Pencil} onSelect={() => setEditing(row)}>Edit</MenuItem>
            <MenuSeparator />
            <MenuItem icon={Trash2} danger onSelect={() => setAsking(row)}>Delete</MenuItem>
          </DropdownMenu>
        ) : undefined}
        empty={{
          icon: Package,
          title: 'No report packs yet',
          description: canWrite ? 'Create one to print the same set of reports for any client in one go.' : 'Ask an operations user to create one.',
          action: canWrite ? <Button variant="primary" icon={Plus} onClick={() => setEditing({})} disabled={!catalogue.data}>New report pack</Button> : undefined,
        }}
      />
      {editing ? (
        <PackDialog
          key={editing.id ?? 'new'}
          pack={editing}
          reports={allReports(catalogue.data)}
          defaults={catalogue.data?.defaults}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(asking)}
        title="Delete this report pack?"
        message={asking ? `"${asking.name}" and any schedules that run it are removed. Files already in the library are kept.` : ''}
        confirmLabel="Delete pack" cancelLabel="Keep pack" destructive
        busy={remove.isPending} onConfirm={() => remove.mutate(asking)} onCancel={() => setAsking(null)}
      />
    </>
  );
}
