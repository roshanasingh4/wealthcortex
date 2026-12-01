import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { Button, Checkbox, DataTable, Field, LinkButton, PageHeader, Select, TextInput, useToast } from '../../ui';
import { normalizeHeading } from './util.js';
import './imports.css';

export const MAX_BYTES = 10 * 1024 * 1024;

const approvalText = (t) => (!t.postable ? 'Compared in reconciliation, never posted' : t.requires_approval ? 'Posted after a checker approves' : 'Posted without approval');

/** Step 1: every template as a row, with what it is for and a sample file. */
function TemplateList({ templates, onChoose }) {
  const toast = useToast();
  const sample = (t) => download(`/imports/templates/${t.code}/sample.csv`, undefined, { filename: `${t.code}-sample.csv` }).catch((error) => toast.error(errorMessage(error)));
  return (
    <DataTable
      caption="Import templates"
      rowKey="code"
      maxHeight="none"
      columns={[
        { key: 'name', label: 'Template', width: 240 },
        {
          key: 'description', label: 'What it loads',
          render: (t) => (
            <>
              {t.description}
              {t.unavailable_reason ? <span className="imports-cell__message">{t.unavailable_reason}</span> : null}
            </>
          ),
        },
        { key: 'approval', label: 'After validation', width: 250, render: approvalText },
        {
          key: 'actions', label: '', align: 'right', width: 290,
          render: (t) => (
            <span className="imports-actions">
              <Button size="sm" variant="quiet" onClick={() => sample(t)} aria-label={`Download sample file for ${t.name}`}>Download sample file</Button>
              <Button size="sm" onClick={() => onChoose(t.code)} disabled={!t.available} aria-label={`Use template ${t.name}`}>Use this template</Button>
            </span>
          ),
        },
      ]}
      rows={templates.data}
      loading={templates.isPending}
      error={templates.error}
      onRetry={templates.refetch}
      empty={{ title: 'No import templates are installed', description: 'Ask an administrator to check that the imports module is running.' }}
    />
  );
}

/** Step 2: pick or drop the file. */
function FileStep({ template, onFile, busy, error }) {
  const [over, setOver] = useState(false);
  const input = useRef(null);
  const take = (file) => {
    if (file) onFile(file);
  };
  return (
    <div className="stack">
      <div
        className={['imports-drop', over && 'is-over'].filter(Boolean).join(' ')}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          take(e.dataTransfer?.files?.[0]);
        }}
      >
        <p><strong>Drop a file here, or choose one.</strong></p>
        <p className="muted">CSV (comma, semicolon, tab or pipe separated) or Excel .xlsx, up to 10 MB. The first row must hold the headings; their order and exact wording do not matter.</p>
        <label className="visually-hidden" htmlFor="imports-file">File to import</label>
        <input id="imports-file" ref={input} type="file" className="imports-drop__file" accept=".csv,.txt,.tsv,.xlsx" disabled={busy} onChange={(e) => take(e.target.files?.[0])} />
        {busy ? <p className="muted" role="status">Reading the file</p> : null}
      </div>
      {error ? <p className="imports-notice imports-notice--error" role="alert">{error}</p> : null}
      <p className="muted">
        Fields of this template: {template.columns.map((c) => `${c.label}${c.required ? ' (required)' : ''}`).join(', ')}.
      </p>
    </div>
  );
}

/** Field -> heading choices from the server's heading -> field map. */
function toChoices(columns, mapping) {
  const out = Object.fromEntries(columns.map((c) => [c.key, '']));
  for (const [heading, key] of Object.entries(mapping || {})) if (key in out && !out[key]) out[key] = heading;
  return out;
}

/** Step 3: the file's headings against the template's fields. */
function MappingStep({ template, inspected, file, onBack }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [choices, setChoices] = useState(() => toChoices(inspected.columns, inspected.mapping));
  const [saveName, setSaveName] = useState('');
  const [savedId, setSavedId] = useState('');
  const [force, setForce] = useState(false);
  const [problem, setProblem] = useState('');

  const saved = useQuery({ queryKey: ['imports', 'mappings', template.code], queryFn: () => api.get('/imports/mappings', { template_code: template.code }) });
  const headingOptions = inspected.headers.map((h) => ({ value: h, label: h }));
  const missing = inspected.columns.filter((c) => c.required && !choices[c.key]);
  const used = new Map();
  for (const [key, heading] of Object.entries(choices)) if (heading) used.set(heading, [...(used.get(heading) || []), key]);
  const clashes = new Set([...used.values()].filter((keys) => keys.length > 1).flat());
  const first = inspected.sample?.[0] || {};

  const applySaved = (id) => {
    setSavedId(id);
    const chosen = (saved.data || []).find((m) => String(m.id) === String(id));
    if (!chosen) return;
    const byHeading = new Map(Object.entries(chosen.mapping).map(([h, k]) => [normalizeHeading(h), k]));
    const next = Object.fromEntries(inspected.columns.map((c) => [c.key, '']));
    for (const heading of inspected.headers) {
      const key = byHeading.get(normalizeHeading(heading));
      if (key && key in next && !next[key]) next[key] = heading;
    }
    setChoices(next);
    setSaveName(chosen.name);
  };

  // Every heading is sent, mapped or not, so the server applies exactly what is on screen.
  const mapping = useMemo(() => {
    const out = Object.fromEntries(inspected.headers.map((h) => [h, '']));
    for (const [key, heading] of Object.entries(choices)) if (heading) out[heading] = key;
    return out;
  }, [choices, inspected.headers]);

  const load = useMutation({
    mutationFn: async () => {
      if (saveName.trim()) await api.post('/imports/mappings', { template_code: template.code, name: saveName.trim(), mapping });
      const form = new FormData();
      form.append('template_code', template.code);
      form.append('mapping', JSON.stringify(mapping));
      if (force) form.append('options', JSON.stringify({ force: true }));
      form.append('file', file);
      return api.upload('/imports/batches', form);
    },
    onSuccess: (batch) => {
      toast.success(`File validated: ${batch.valid_rows} valid, ${batch.error_rows} with errors`);
      queryClient.invalidateQueries({ queryKey: ['imports'] });
      navigate(`/imports/batches/${batch.id}`);
    },
    onError: (error) => setProblem(errorMessage(error)),
  });

  const dup = inspected.duplicate_of;
  const isAdmin = hasRole(user, 'admin');
  const blocked = missing.length > 0 || clashes.size > 0 || (dup && !force);

  return (
    <div className="stack">
      <p>
        <strong>{inspected.file_name}</strong>: {inspected.row_count} {inspected.row_count === 1 ? 'row' : 'rows'}, {inspected.headers.length} headings.
        Check which heading of the file feeds each field. Headings that matched by themselves are already chosen.
      </p>
      {dup ? (
        <div className="imports-notice imports-notice--error" role="alert">
          This exact file was already loaded as batch {dup.id}{dup.file_name ? ` (${dup.file_name})` : ''}, which is {String(dup.status).replace('_', ' ')}.
          {isAdmin ? ' As an administrator you can load it again; rows already posted will be posted a second time unless they carry a reference.' : ' Delete that batch first, or ask an administrator to load the file again.'}
          {isAdmin ? <Checkbox checked={force} onChange={setForce} label="Load this file again anyway" /> : null}
        </div>
      ) : null}
      {(saved.data || []).length ? (
        <Field label="Saved mapping" help="Applies a mapping saved earlier for this template" className="imports-save__pick">
          <Select value={savedId} onChange={applySaved} placeholder="Choose a saved mapping" options={saved.data.map((m) => ({ value: String(m.id), label: m.name }))} />
        </Field>
      ) : null}
      <table className="imports-map">
        <caption className="visually-hidden">Template fields and the file heading that feeds each</caption>
        <thead>
          <tr>
            <th scope="col">Template field</th>
            <th scope="col">Heading in your file</th>
            <th scope="col">First value in the file</th>
          </tr>
        </thead>
        <tbody>
          {inspected.columns.map((c) => {
            const isMissing = c.required && !choices[c.key];
            const clash = clashes.has(c.key);
            return (
              <tr key={c.key} className={isMissing || clash ? 'is-missing' : undefined}>
                <th scope="row">
                  {c.label}{c.required ? ' (required)' : ''}
                  {c.help ? <span className="imports-map__help">{c.help}</span> : null}
                </th>
                <td>
                  <Select
                    aria-label={`File heading for ${c.label}`}
                    value={choices[c.key]}
                    onChange={(heading) => setChoices({ ...choices, [c.key]: heading })}
                    placeholder={c.required ? 'Choose a heading' : 'Not in the file'}
                    options={headingOptions}
                    invalid={isMissing || clash}
                  />
                  {isMissing ? <p className="imports-map__warn">No heading matched this required field. Choose the heading that holds it.</p> : null}
                  {clash ? <p className="imports-map__warn">This heading is chosen for more than one field.</p> : null}
                </td>
                <td className="muted">{choices[c.key] ? first[choices[c.key]] || '—' : c.example ? `For example ${c.example}` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {inspected.headers.filter((h) => !used.has(h)).length ? (
        <p className="muted">Not used from the file: {inspected.headers.filter((h) => !used.has(h)).join(', ')}.</p>
      ) : null}
      <div className="imports-save">
        <Field label="Save this mapping as" help="Optional. Use it next time a file has the same headings.">
          <TextInput value={saveName} onChange={setSaveName} placeholder="For example Custodian daily file" />
        </Field>
      </div>
      {missing.length ? (
        <p className="imports-notice imports-notice--error" role="alert">
          {missing.length === 1 ? 'One required field has' : `${missing.length} required fields have`} no heading yet: {missing.map((c) => c.label).join(', ')}.
        </p>
      ) : null}
      {problem ? <p className="imports-notice imports-notice--error" role="alert">{problem}</p> : null}
      <div className="imports-actions">
        <Button variant="primary" onClick={() => { setProblem(''); load.mutate(); }} busy={load.isPending} disabled={blocked}>Validate file</Button>
        <Button onClick={onBack} disabled={load.isPending}>Choose another file</Button>
      </div>
      <p className="muted">Validating checks every row and shows the result. Nothing is posted until you say so.</p>
    </div>
  );
}

/** Import data: choose a template, upload a file, map its headings, then go to the validation result. */
export function ImportData() {
  const [params, setParams] = useSearchParams();
  const code = params.get('template') || '';
  const [file, setFile] = useState(null);
  const [inspected, setInspected] = useState(null);
  const [fileError, setFileError] = useState('');

  const templates = useQuery({ queryKey: ['imports', 'templates'], queryFn: () => api.get('/imports/templates') });
  const template = (templates.data || []).find((t) => t.code === code) || null;

  const inspect = useMutation({
    mutationFn: (picked) => {
      const form = new FormData();
      form.append('template_code', code);
      form.append('file', picked);
      return api.upload('/imports/inspect', form);
    },
    onSuccess: (data) => setInspected(data),
    onError: (error) => {
      setFile(null);
      setFileError(errorMessage(error));
    },
  });

  const choose = (next) => {
    setFile(null);
    setInspected(null);
    setFileError('');
    setParams(next ? { template: next } : {});
  };
  const onFile = (picked) => {
    setInspected(null);
    if (picked.size > MAX_BYTES) {
      setFileError('This file is larger than 10 MB. Split it into smaller files and upload them one by one.');
      return;
    }
    setFileError('');
    setFile(picked);
    inspect.mutate(picked);
  };

  const step = !template ? 1 : !inspected ? 2 : 3;
  const steps = ['Choose a template', 'Upload the file', 'Match the headings'];

  return (
    <>
      <PageHeader
        title={template ? `Import ${template.name.toLowerCase()}` : 'Import data'}
        description={template ? template.description : 'Load a file of prices, transactions, opening balances or master records. Each file is validated first and posted only when you confirm.'}
        back={template ? { to: '/imports', label: 'templates' } : undefined}
        actions={<LinkButton to="/imports/batches">Import history</LinkButton>}
      />
      <ol className="imports-steps">
        {steps.map((label, i) => (
          <li key={label} aria-current={step === i + 1 ? 'step' : undefined}>{i + 1}. {label}</li>
        ))}
      </ol>
      {step === 1 ? <TemplateList templates={templates} onChoose={choose} /> : null}
      {step === 2 ? <FileStep template={template} onFile={onFile} busy={inspect.isPending} error={fileError} /> : null}
      {step === 3 ? (
        <MappingStep
          key={`${inspected.file_name}-${inspected.row_count}`}
          template={template}
          inspected={inspected}
          file={file}
          onBack={() => {
            setInspected(null);
            setFile(null);
          }}
        />
      ) : null}
    </>
  );
}
