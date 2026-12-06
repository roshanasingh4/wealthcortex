import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, Check, Download, FileSpreadsheet, GitCompareArrows, History, LayoutList, ShieldCheck, Upload, X, Zap } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import {
  Badge, Banner, Button, Card, Checkbox, DataTable, EmptyState, ErrorState, Field, FormActions, FormSection, IconButton, LinkButton, PageHeader, Select,
  Skeleton, Spinner, Stepper, TextInput, cx, useToast,
} from '../../ui';
import { FLOW_STEPS, formatBytes, normalizeHeading } from './util.js';
import './imports.css';

export const MAX_BYTES = 10 * 1024 * 1024;

const approvalText = (t) => (!t.postable ? 'Compared in reconciliation, never posted' : t.requires_approval ? 'Posted after a checker approves' : 'Posted without approval');
const approvalIcon = (t) => (!t.postable ? GitCompareArrows : t.requires_approval ? ShieldCheck : Zap);

/** Step 1, left: every template as a selectable row, with what it is for and a sample file. */
function TemplateList({ templates, selected, onChoose }) {
  const toast = useToast();
  const sample = (t) => download(`/imports/templates/${t.code}/sample.csv`, undefined, { filename: `${t.code}-sample.csv` }).catch((error) => toast.error(errorMessage(error)));

  if (templates.isPending) {
    return (
      <div className="imports-templates" role="status">
        <span className="visually-hidden">Loading templates</span>
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="imports-template" aria-hidden="true">
            <span className="imports-template__pick">
              <Skeleton circle width={16} />
              <span className="imports-template__text">
                <Skeleton width={i % 2 ? 180 : 140} height={13} />
                <Skeleton width={i % 2 ? '70%' : '85%'} height={12} />
              </span>
            </span>
          </div>
        ))}
      </div>
    );
  }
  if (templates.error) return <ErrorState error={templates.error} onRetry={templates.refetch} compact />;
  if (!(templates.data || []).length) {
    return <EmptyState icon={LayoutList} compact title="No import templates are installed" description="Ask an administrator to check that the imports module is running." />;
  }

  return (
    <div className="imports-templates" role="radiogroup" aria-label="Import templates">
      {templates.data.map((t) => {
        const Icon = approvalIcon(t);
        return (
          <div key={t.code} className={cx('imports-template', selected === t.code && 'is-selected', !t.available && 'is-off')}>
            <label className="imports-template__pick">
              <input
                type="radio"
                name="imports-template"
                className="imports-template__radio"
                checked={selected === t.code}
                disabled={!t.available}
                onChange={() => onChoose(t.code)}
                aria-label={`Use template ${t.name}`}
              />
              <span className="imports-template__mark" aria-hidden="true">
                <Check size={10} strokeWidth={3} />
              </span>
              <span className="imports-template__text">
                <span className="imports-template__name">{t.name}</span>
                <span className="imports-template__desc">{t.description}</span>
                {t.unavailable_reason ? <span className="imports-template__reason">{t.unavailable_reason}</span> : null}
                <span className="imports-template__meta">
                  <Icon size={12} strokeWidth={1.75} aria-hidden="true" />
                  {approvalText(t)}
                </span>
              </span>
            </label>
            <Button size="sm" variant="ghost" icon={Download} onClick={() => sample(t)} aria-label={`Download sample file for ${t.name}`}>
              <span className="imports-template__samplelabel">Download sample</span>
            </Button>
          </div>
        );
      })}
    </div>
  );
}

/** The chosen file as one row: icon, name, size and (optionally) a way to remove it. */
function FileRow({ name, detail, busy = false, onRemove }) {
  return (
    <div className="imports-file">
      <span className="imports-file__icon" aria-hidden="true">
        <FileSpreadsheet size={16} strokeWidth={1.75} />
      </span>
      <span className="imports-file__text">
        <span className="imports-file__name">{name}</span>
        {detail ? <span className="imports-file__detail">{detail}</span> : null}
      </span>
      {busy ? <Spinner label="Reading the file" size="sm" /> : null}
      {onRemove ? <IconButton icon={X} label="Remove file" size="sm" onClick={onRemove} /> : null}
    </div>
  );
}

/** Step 1, right: pick or drop the file for the chosen template. */
function FileStep({ template, file, onFile, busy, error }) {
  const [over, setOver] = useState(false);
  const input = useRef(null);
  const take = (picked) => {
    if (picked) onFile(picked);
  };

  if (!template) {
    return (
      <div className="imports-drop is-idle">
        <span className="imports-drop__icon" aria-hidden="true">
          <Upload size={18} strokeWidth={1.75} />
        </span>
        <p className="imports-drop__title">Choose a template first</p>
        <p className="imports-drop__hint">The template decides which fields the file needs and what happens after it is validated.</p>
      </div>
    );
  }

  const required = template.columns.filter((c) => c.required);
  const optional = template.columns.filter((c) => !c.required);
  return (
    <div className="stack">
      <div
        className={cx('imports-drop', over && 'is-over', busy && 'is-busy')}
        onClick={(e) => {
          if (!busy && input.current && e.target !== input.current) input.current.click();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (!busy) take(e.dataTransfer?.files?.[0]);
        }}
      >
        <input
          id="imports-file"
          ref={input}
          type="file"
          className="imports-drop__input"
          accept=".csv,.txt,.tsv,.xlsx"
          aria-label="File to import"
          aria-describedby="imports-file-hint"
          disabled={busy}
          onChange={(e) => {
            take(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <span className="imports-drop__icon" aria-hidden="true">
          <Upload size={18} strokeWidth={1.75} />
        </span>
        <p className="imports-drop__title">
          Drop a file here or <span className="imports-drop__link">choose a file</span>
        </p>
        <p className="imports-drop__hint" id="imports-file-hint">
          CSV (comma, semicolon, tab or pipe separated) or Excel .xlsx, up to 10 MB. The first row holds the headings; their order and wording do not matter.
        </p>
        {busy && file ? <FileRow name={file.name} detail={formatBytes(file.size)} busy /> : null}
      </div>
      {error ? <Banner tone="error" title="The file could not be read">{error}</Banner> : null}
      {template.columns.length ? (
        <dl className="imports-fields">
          {required.length ? (
            <div>
              <dt>Required fields</dt>
              <dd>{required.map((c) => c.label).join(', ')}</dd>
            </div>
          ) : null}
          {optional.length ? (
            <div>
              <dt>Optional fields</dt>
              <dd>{optional.map((c) => c.label).join(', ')}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </div>
  );
}

/** Field -> heading choices from the server's heading -> field map. */
function toChoices(columns, mapping) {
  const out = Object.fromEntries(columns.map((c) => [c.key, '']));
  for (const [heading, key] of Object.entries(mapping || {})) if (key in out && !out[key]) out[key] = heading;
  return out;
}

/** Step 2: the file's headings against the template's fields. */
function MappingStep({ template, inspected, file, onBack, stepper }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [auto] = useState(() => toChoices(inspected.columns, inspected.mapping));
  const [choices, setChoices] = useState(auto);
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
  const unused = inspected.headers.filter((h) => !used.has(h));
  const mapped = inspected.columns.filter((c) => choices[c.key]).length;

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
      // The batch records which saved mapping, and which version of it, the file was loaded with.
      let mappingId = savedId;
      if (saveName.trim()) mappingId = (await api.post('/imports/mappings', { template_code: template.code, name: saveName.trim(), mapping }))?.id ?? savedId;
      const form = new FormData();
      form.append('template_code', template.code);
      form.append('mapping', JSON.stringify(mapping));
      if (mappingId) form.append('mapping_id', String(mappingId));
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

  const matchBadge = (c) => {
    const heading = choices[c.key];
    if (clashes.has(c.key)) return <Badge tone="negative">Used twice</Badge>;
    if (!heading) return c.required ? <Badge tone="negative">Missing</Badge> : <Badge variant="outline">Not mapped</Badge>;
    if (heading === auto[c.key]) return <Badge tone="positive" icon={Check}>Auto-matched</Badge>;
    return <Badge tone="info">Chosen</Badge>;
  };

  return (
    <div className="imports-flow imports-flow--narrow">
      {stepper(`${mapped} of ${inspected.columns.length} fields mapped`)}
      <div className="stack">
        {dup ? (
          <Banner tone="warning" role="alert">
            This exact file was already loaded as batch {dup.id}{dup.file_name ? ` (${dup.file_name})` : ''}, which is {String(dup.status).replace('_', ' ')}.
            {isAdmin ? ' As an administrator you can load it again; rows already posted will be posted a second time unless they carry a reference.' : ' Delete that batch first, or ask an administrator to load the file again.'}
            {isAdmin ? <Checkbox className="imports-dup__force" checked={force} onChange={setForce} label="Load this file again anyway" /> : null}
          </Banner>
        ) : null}

        <Card padded className="imports-filecard">
          <FileRow
            name={inspected.file_name}
            detail={[
              file?.size ? formatBytes(file.size) : null,
              `${inspected.row_count} ${inspected.row_count === 1 ? 'row' : 'rows'}`,
              `${inspected.headers.length} headings`,
              template.name,
            ].filter(Boolean).join(' · ')}
            onRemove={load.isPending ? undefined : onBack}
          />
        </Card>

        <Card
          title="Map columns"
          description="Choose the heading of your file that feeds each field. Headings that matched by themselves are already chosen."
          flush
          actions={(saved.data || []).length ? (
            <Select
              aria-label="Saved mapping"
              className="imports-saved"
              value={savedId}
              onChange={applySaved}
              placeholder="Apply a saved mapping"
              options={saved.data.map((m) => ({ value: String(m.id), label: m.version > 1 ? `${m.name} (version ${m.version})` : m.name }))}
            />
          ) : null}
          footer={unused.length ? `Not used from the file: ${unused.join(', ')}.` : undefined}
        >
          <DataTable
            caption="File headings and the template field each one feeds"
            frame={false}
            maxHeight="none"
            rowKey="key"
            rows={inspected.columns}
            columns={[
              {
                key: 'heading', label: 'Heading in your file', width: 320, wrap: true, className: 'imports-map__pick',
                render: (c) => {
                  const isMissing = c.required && !choices[c.key];
                  const clash = clashes.has(c.key);
                  return (
                    <>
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
                    </>
                  );
                },
              },
              { key: 'arrow', label: <span className="visually-hidden">feeds</span>, width: 36, className: 'imports-map__arrow', render: () => <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" /> },
              {
                key: 'label', label: 'Template field', wrap: true,
                render: (c) => (
                  <>
                    <span className="imports-map__field">
                      {c.label}
                      {c.required ? <span className="imports-map__req" aria-hidden="true"> *</span> : null}
                      {c.required ? <span className="visually-hidden"> (required)</span> : null}
                    </span>
                    {c.help ? <span className="imports-map__help">{c.help}</span> : null}
                  </>
                ),
              },
              {
                key: 'sample', label: 'First value in the file', className: 'imports-map__sample',
                render: (c) => (choices[c.key] ? <span className="imports-map__value">{first[choices[c.key]] || '—'}</span> : c.example ? `For example ${c.example}` : '—'),
              },
              { key: 'match', label: 'Match', width: 140, render: matchBadge },
            ]}
          />
        </Card>

        <FormSection title="Reuse this mapping" description="Save it under a name to apply it next time a file has the same headings.">
          <Field label="Save this mapping as" optional>
            <TextInput value={saveName} onChange={setSaveName} placeholder="For example Custodian daily file" />
          </Field>
        </FormSection>

        {missing.length ? (
          <Banner tone="error">
            {missing.length === 1 ? 'One required field has' : `${missing.length} required fields have`} no heading yet: {missing.map((c) => c.label).join(', ')}.
          </Banner>
        ) : null}
        {problem ? <Banner tone="error" title="The file was not validated">{problem}</Banner> : null}
      </div>
      <FormActions start="Nothing is posted until you confirm.">
        <Button variant="ghost" onClick={onBack} disabled={load.isPending}>Choose another file</Button>
        <Button variant="primary" onClick={() => { setProblem(''); load.mutate(); }} busy={load.isPending} disabled={blocked}>Validate file</Button>
      </FormActions>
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
  const backToFile = () => {
    setInspected(null);
    setFile(null);
  };

  const mapping = Boolean(template && inspected);
  const stepper = (mapNote) => (
    <Stepper
      className="imports-stepper"
      label="Import steps"
      current={mapping ? 'map' : 'choose'}
      onStepClick={mapping ? backToFile : undefined}
      steps={FLOW_STEPS.map((s) => {
        if (s.id === 'choose') return { ...s, description: template ? template.name : 'What the file holds' };
        if (s.id === 'map') return { ...s, description: mapNote || 'Match headings to fields' };
        return { ...s, description: 'Check rows, then post' };
      })}
    />
  );

  return (
    <>
      <PageHeader
        title="Import data"
        description="Load prices, transactions, opening balances or master records from a file. Each file is validated first and posted only when you confirm."
        actions={<LinkButton to="/imports/batches" icon={History}>Import history</LinkButton>}
      />
      {mapping ? (
        <MappingStep key={`${inspected.file_name}-${inspected.row_count}`} template={template} inspected={inspected} file={file} onBack={backToFile} stepper={stepper} />
      ) : (
        <div className="imports-flow">
          {stepper()}
          <div className="imports-choose">
            <Card title="Template" description="What the file holds. Each template has a sample file with the headings it expects." flush>
              <TemplateList templates={templates} selected={template ? code : ''} onChoose={choose} />
            </Card>
            <Card
              className="imports-choose__file"
              title="File"
              description={template ? `${template.name}: ${template.description}` : 'The file to load against the template.'}
            >
              <FileStep template={template} file={file} onFile={onFile} busy={inspect.isPending} error={fileError} />
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
