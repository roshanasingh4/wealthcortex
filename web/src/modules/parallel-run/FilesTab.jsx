import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import {
  Badge, Banner, Button, Card, Checkbox, ConfirmDialog, DataTable, Dialog, DropZone, ErrorState, Field, FormGrid, IconButton, NumberInput, Select, SkeletonText, TextInput,
  useToast,
} from '../../ui';
import { MAX_BYTES, TOO_LARGE, cleanMapping, keys, plural, skippedReasons } from './util.js';

const QUIRKS = 'Files do not have to be tidy: title lines above the headings, headings repeated on every page, total and subtotal rows, negatives in brackets and dates written dd/mm/yyyy are all read correctly.';

const GROUPS = [
  { kind: 'book', title: 'The book', description: 'What the other system holds: WealthCortex rebuilds the accounts from these files in a workspace of their own.' },
  { kind: 'reference', title: 'Reported results', description: 'What the other system reported for that book. Each figure in these files is compared with the figure WealthCortex computes.' },
];

/** What a stored file skipped and could not read, in a few lines. */
function FileNotes({ file }) {
  const reasons = skippedReasons(file.skipped);
  const errors = file.errors || [];
  if (!reasons.length && !errors.length) return null;
  return (
    <ul className="parallel-run-notes">
      {reasons.map(([reason, n]) => (
        <li key={reason}>{plural(n, 'row')} skipped: {reason}</li>
      ))}
      {errors.slice(0, 5).map((e, i) => (
        <li key={`${e.row_no}-${e.field}-${i}`} className="parallel-run-notes__error">Row {e.row_no}: {e.message}</li>
      ))}
      {errors.length > 5 ? <li className="parallel-run-notes__error">and {plural(errors.length - 5, 'more row')} with errors. Correct the file and load it again.</li> : null}
    </ul>
  );
}

/** One kind of file: what it is, what is loaded, and the buttons to add or remove a file. */
function DatasetRow({ dataset, files, writer, onAdd, onRemove }) {
  return (
    <li className="parallel-run-dataset">
      <div className="parallel-run-dataset__head">
        <div className="parallel-run-dataset__text">
          <span className="parallel-run-dataset__name">{dataset.label}</span>
          <span className="parallel-run-dataset__help">{dataset.help}</span>
        </div>
        {writer ? (
          <Button size="sm" icon={Plus} onClick={() => onAdd(dataset)} aria-label={`Add file for ${dataset.label}`}>
            Add file
          </Button>
        ) : null}
      </div>
      {files.length ? (
        <ul className="parallel-run-files" aria-label={`Files loaded for ${dataset.label}`}>
          {files.map((file) => (
            <li key={file.id} className="parallel-run-file">
              <FileSpreadsheet size={16} strokeWidth={1.75} aria-hidden="true" className="parallel-run-file__icon" />
              <div className="parallel-run-file__text">
                <span className="parallel-run-file__name">{file.file_name}</span>
                <span className="parallel-run-file__meta">
                  {[
                    plural(file.row_count, 'row'),
                    file.sheet ? `sheet ${file.sheet}` : null,
                    `headings on row ${file.header_row}`,
                    (file.skipped || []).length ? `${plural(file.skipped.length, 'row')} skipped` : null,
                    (file.errors || []).length ? `${plural(file.errors.length, 'row')} with errors` : null,
                  ].filter(Boolean).join(' · ')}
                </span>
                <FileNotes file={file} />
              </div>
              {(file.errors || []).length ? <Badge tone="negative">{plural(file.errors.length, 'error')}</Badge> : <Badge tone="positive">Loaded</Badge>}
              {writer ? <IconButton icon={Trash2} size="sm" label={`Remove ${file.file_name}`} onClick={() => onRemove(file)} /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="parallel-run-dataset__none">Nothing loaded.</p>
      )}
    </li>
  );
}

/**
 * Add a file: choose it, see how it was read (sheet, heading row, which heading feeds which
 * field, the first rows), correct the mapping, then load it into the run.
 */
export function AddFileDialog({ runId, dataset, hasFiles, onClose, onAdded }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [file, setFile] = useState(null);
  const [inspected, setInspected] = useState(null);
  const [choices, setChoices] = useState({});
  const [options, setOptions] = useState({});
  const [headerRow, setHeaderRow] = useState('');
  const [profileId, setProfileId] = useState('');
  const [saveName, setSaveName] = useState('');
  const [replace, setReplace] = useState(true);
  const [previewStale, setPreviewStale] = useState(false);
  const [fileError, setFileError] = useState('');
  const [problem, setProblem] = useState('');

  const profiles = useQuery({ queryKey: keys.profiles(dataset.code), queryFn: () => api.get('/parallel-runs/profiles', { dataset: dataset.code }) });
  const profileRows = Array.isArray(profiles.data) ? profiles.data : profiles.data?.rows || [];

  const form = (picked, { mapping, opts, profile } = {}) => {
    const body = new FormData();
    body.append('dataset', dataset.code);
    if (mapping && Object.keys(mapping).length) body.append('mapping', JSON.stringify(mapping));
    if (opts && Object.keys(opts).length) body.append('options', JSON.stringify(opts));
    if (profile) body.append('profile_id', String(profile));
    body.append('file', picked);
    return body;
  };

  const inspect = useMutation({
    mutationFn: ({ picked, mapping, opts, profile }) => api.upload('/parallel-runs/inspect', form(picked, { mapping, opts, profile })),
    onSuccess: (data, vars) => {
      setInspected(data);
      setChoices(Object.fromEntries((data.fields || []).map((f) => [f.name, (data.mapping || {})[f.name] || ''])));
      const next = { ...(vars.opts || {}) };
      if (data.sheet && (data.sheets || []).length > 1) next.sheet = data.sheet;
      setOptions(next);
      setHeaderRow(data.header_row ? String(data.header_row) : '');
      setPreviewStale(false);
      setFileError('');
    },
    onError: (error) => {
      setProblem(errorMessage(error));
      if (!inspected) {
        setFile(null);
        setFileError(errorMessage(error));
        setProblem('');
      }
    },
  });

  const read = (extra = {}) => {
    setProblem('');
    inspect.mutate({ picked: file, opts: options, ...extra });
  };

  const onFiles = ([picked]) => {
    if (!picked) return;
    setInspected(null);
    setProblem('');
    if (picked.size > MAX_BYTES) {
      setFile(null);
      setFileError(TOO_LARGE);
      return;
    }
    setFileError('');
    setFile(picked);
    setOptions({});
    setProfileId('');
    inspect.mutate({ picked, opts: {} });
  };

  const applyProfile = (id) => {
    setProfileId(id);
    const chosen = profileRows.find((p) => String(p.id) === String(id));
    if (!chosen) return;
    setSaveName(chosen.name);
    read({ profile: chosen.id, opts: {} });
  };

  const fields = inspected?.fields || dataset.fields;
  const headers = inspected?.headers || [];
  const recognised = Boolean(inspected && inspected.header_row);
  const missing = recognised ? fields.filter((f) => f.required && !choices[f.name]) : [];
  const used = new Map();
  for (const [name, heading] of Object.entries(choices)) if (heading) used.set(heading, [...(used.get(heading) || []), name]);
  const clashes = new Set([...used.values()].filter((names) => names.length > 1).flat());
  const mapping = cleanMapping(choices);
  const sendOptions = { ...options, ...(recognised ? { header_row: inspected.header_row } : {}) };

  const load = useMutation({
    mutationFn: async () => {
      if (saveName.trim()) {
        await api.post('/parallel-runs/profiles', { name: saveName.trim(), dataset: dataset.code, mapping, options: sendOptions });
        queryClient.invalidateQueries({ queryKey: keys.profiles(dataset.code) });
      }
      const body = form(file, { mapping, opts: sendOptions });
      body.append('replace', replace ? 'true' : 'false');
      return api.upload(`/parallel-runs/${runId}/files`, body);
    },
    onSuccess: (stored) => {
      toast.success(`File loaded: ${plural(stored.row_count, 'row')}`);
      onAdded();
      onClose();
    },
    onError: (error) => setProblem(errorMessage(error)),
  });

  const choose = (name) => (heading) => {
    setChoices((c) => ({ ...c, [name]: heading }));
    setPreviewStale(true);
  };
  const previewFields = fields.filter((f) => (inspected?.mapping || {})[f.name]);
  const busy = inspect.isPending || load.isPending;
  const blocked = !recognised || missing.length > 0 || clashes.size > 0 || !inspected.rows;

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title={`Add file: ${dataset.label}`}
      description={dataset.help}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={load.isPending}>Cancel</Button>
          <Button variant="primary" onClick={() => { setProblem(''); load.mutate(); }} busy={load.isPending} disabled={blocked || inspect.isPending}>Load file</Button>
        </>
      )}
    >
      <div className="stack">
        <Field label="File" help={QUIRKS}>
          <DropZone
            accept=".csv,.txt,.tsv,.xlsx"
            onFiles={onFiles}
            files={file ? [file] : []}
            onRemove={busy ? undefined : () => { setFile(null); setInspected(null); }}
            title="Drop the file here"
            hint="CSV or Excel .xlsx, up to 10 MB"
            busy={inspect.isPending && !inspected}
            error={fileError}
            compact
          />
        </Field>

        {problem ? <Banner tone="error" title="The file was not loaded">{problem}</Banner> : null}

        {inspected ? (
          <>
            <FormGrid columns={3}>
              {(inspected.sheets || []).length > 1 ? (
                <Field label="Sheet" help="The sheet of the workbook that holds the data.">
                  <Select
                    value={inspected.sheet || ''}
                    onChange={(sheet) => read({ opts: { sheet } })}
                    options={inspected.sheets.map((s) => ({ value: s, label: s }))}
                    disabled={busy}
                  />
                </Field>
              ) : null}
              {recognised ? (
                <Field label="Heading row" help="The row of the file that holds the column headings.">
                  <div className="parallel-run-inline">
                    <NumberInput integer allowNegative={false} value={headerRow} onChange={setHeaderRow} disabled={busy} />
                    <Button
                      size="sm"
                      disabled={busy || !headerRow || Number(headerRow) === inspected.header_row}
                      onClick={() => read({ opts: { ...options, header_row: Number(headerRow) } })}
                    >
                      Read again
                    </Button>
                  </div>
                </Field>
              ) : null}
              {profileRows.length ? (
                <Field label="Saved mapping" help="Apply a mapping saved from an earlier file with the same headings.">
                  <Select
                    value={profileId}
                    onChange={applyProfile}
                    placeholder="Choose a saved mapping"
                    options={profileRows.map((p) => ({ value: String(p.id), label: p.name }))}
                    disabled={busy}
                  />
                </Field>
              ) : null}
            </FormGrid>

            {!recognised ? (
              <Card
                title="Which row holds the headings?"
                description="No heading row was recognised. These are the first lines of the file as they were read: choose the line with the column headings."
                flush
              >
                <DataTable
                  caption="First lines of the file"
                  frame={false}
                  density="compact"
                  maxHeight={320}
                  rowKey="row_no"
                  rows={inspected.first_lines || []}
                  columns={[
                    { key: 'row_no', label: 'Row', width: 64, align: 'right', render: (line) => <span className="num">{line.row_no}</span> },
                    { key: 'cells', label: 'What the row holds', truncate: 620, render: (line) => (line.cells || []).filter((c) => c !== '').join('  |  ') || '(blank)' },
                    {
                      key: 'pick', label: <span className="visually-hidden">Choose</span>, width: 170,
                      render: (line) => (
                        <Button size="sm" disabled={busy} onClick={() => read({ opts: { ...options, header_row: line.row_no } })} aria-label={`Use row ${line.row_no} as the headings`}>
                          Use as headings
                        </Button>
                      ),
                    },
                  ]}
                  empty={{ title: 'The file is empty', description: 'Choose another file.' }}
                />
              </Card>
            ) : (
              <>
                <Card
                  title="Map columns"
                  description="Choose the heading of the file that feeds each field. Headings that were recognised are already chosen."
                  flush
                  footer={`${plural(inspected.rows, 'row')} will be loaded${inspected.skipped_count ? `, ${inspected.skipped_count} skipped` : ''}${inspected.error_count ? `, ${inspected.error_count} with errors` : ''}.`}
                >
                  <DataTable
                    caption="Fields and the file heading each one is read from"
                    frame={false}
                    density="compact"
                    maxHeight={340}
                    rowKey="name"
                    rows={fields}
                    columns={[
                      {
                        key: 'label', label: 'Field', wrap: true,
                        render: (f) => (
                          <span className="parallel-run-field">
                            {f.label}
                            {f.required ? <span className="parallel-run-field__req" aria-hidden="true"> *</span> : null}
                            {f.required ? <span className="visually-hidden"> (required)</span> : null}
                          </span>
                        ),
                      },
                      {
                        key: 'heading', label: 'Heading in the file', width: 300, wrap: true,
                        render: (f) => {
                          const isMissing = f.required && !choices[f.name];
                          const clash = clashes.has(f.name);
                          return (
                            <>
                              <Select
                                aria-label={`File heading for ${f.label}`}
                                value={choices[f.name] || ''}
                                onChange={choose(f.name)}
                                placeholder={f.required ? 'Choose a heading' : 'Not in the file'}
                                options={headers.map((h) => ({ value: h, label: h }))}
                                invalid={isMissing || clash}
                                disabled={load.isPending}
                              />
                              {clash ? <p className="parallel-run-warn">This heading is chosen for more than one field.</p> : null}
                            </>
                          );
                        },
                      },
                      {
                        key: 'match', label: 'Match', width: 140,
                        render: (f) => {
                          const heading = choices[f.name];
                          if (!heading) return f.required ? <Badge tone="negative">Missing</Badge> : <Badge variant="outline">Not mapped</Badge>;
                          if ((inspected.suggested || {})[f.name] === heading) return <Badge tone="positive">Recognised</Badge>;
                          return <Badge tone="info">Chosen</Badge>;
                        },
                      },
                    ]}
                  />
                </Card>

                {missing.length ? (
                  <Banner tone="error">
                    {missing.length === 1 ? 'One required field has' : `${missing.length} required fields have`} no heading yet: {missing.map((f) => f.label).join(', ')}. Choose the heading that holds {missing.length === 1 ? 'it' : 'each of them'}.
                  </Banner>
                ) : null}
                {!inspected.rows ? <Banner tone="error">No data rows were found under the heading row. Check the heading row above, or choose another file.</Banner> : null}

                <Card
                  title="First rows as they will be read"
                  description={previewStale ? 'The mapping changed since this preview was read.' : 'Dates and numbers are shown after conversion.'}
                  flush
                  actions={previewStale ? <Button size="sm" icon={RefreshCw} disabled={busy} onClick={() => read({ mapping, opts: sendOptions })}>Refresh preview</Button> : null}
                >
                  <DataTable
                    caption="First rows of the file as read"
                    frame={false}
                    density="compact"
                    maxHeight={260}
                    rowKey="row_no"
                    rows={inspected.preview || []}
                    loading={inspect.isPending}
                    columns={[
                      { key: 'row_no', label: 'Row', width: 64, align: 'right', render: (r) => <span className="num">{r.row_no}</span> },
                      ...previewFields.map((f) => ({
                        key: f.name,
                        label: f.label,
                        align: f.type === 'number' || f.type === 'percent' ? 'right' : undefined,
                        render: (r) => (r[f.name] === null || r[f.name] === undefined || r[f.name] === '' ? '—' : <span className={f.type === 'number' || f.type === 'percent' ? 'num' : undefined}>{String(r[f.name])}</span>),
                      })),
                      { key: 'bad', label: 'Read', width: 110, render: (r) => (r.bad ? <Badge tone="negative">Has errors</Badge> : <Badge tone="positive">Read</Badge>) },
                    ]}
                    empty={{ title: 'No rows to show', description: 'No data rows were found under the heading row.' }}
                  />
                </Card>

                {(inspected.skipped || []).length || (inspected.errors || []).length ? (
                  <Card title="Rows left out or with errors" description="Skipped rows are not data. Rows with errors are loaded but reported when the comparison runs: correct them in the file if they matter.">
                    <FileNotes file={inspected} />
                  </Card>
                ) : null}

                <FormGrid columns={2}>
                  <Field label="Save this mapping as" optional help="Saved under this name for the next file with the same headings.">
                    <TextInput value={saveName} onChange={setSaveName} placeholder="For example Old system holdings report" disabled={load.isPending} />
                  </Field>
                  {hasFiles ? (
                    <Field label="Files already loaded">
                      <Checkbox checked={replace} onChange={setReplace} label={`Replace the ${dataset.label.toLowerCase()} already loaded`} description="Untick to keep them and add this file beside them." />
                    </Field>
                  ) : null}
                </FormGrid>
              </>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

/** The Files step: the book and the reported results, each with what is loaded. */
export function FilesTab({ run, meta, writer, onChanged }) {
  const toast = useToast();
  const [adding, setAdding] = useState(null);
  const [removing, setRemoving] = useState(null);

  const remove = useMutation({
    mutationFn: (file) => api.del(`/parallel-runs/${run.id}/files/${file.id}`),
    onSuccess: () => {
      toast.success('File removed');
      setRemoving(null);
      onChanged();
    },
    onError: (error) => {
      setRemoving(null);
      toast.error(errorMessage(error));
    },
  });

  if (meta.isPending) return <Card padded><SkeletonText lines={6} /></Card>;
  if (meta.error) return <ErrorState error={meta.error} onRetry={meta.refetch} />;

  const filesOf = (code) => run.files.filter((f) => f.dataset === code);

  return (
    <div className="stack">
      {!run.files.length ? (
        <Banner tone="info" title="Start with the files">
          Load the book first (opening positions or transactions, and prices), then at least one of the other system's reports. {QUIRKS}
        </Banner>
      ) : null}
      {GROUPS.map((group) => (
        <Card key={group.kind} title={group.title} description={group.description} flush>
          <ul className="parallel-run-datasets">
            {meta.data.datasets.filter((d) => d.kind === group.kind).map((dataset) => (
              <DatasetRow key={dataset.code} dataset={dataset} files={filesOf(dataset.code)} writer={writer} onAdd={setAdding} onRemove={setRemoving} />
            ))}
          </ul>
        </Card>
      ))}
      {run.files.length ? <p className="parallel-run-quiet">{QUIRKS}</p> : null}

      {adding ? (
        <AddFileDialog
          key={adding.code}
          runId={run.id}
          dataset={adding}
          hasFiles={filesOf(adding.code).length > 0}
          onClose={() => setAdding(null)}
          onAdded={onChanged}
        />
      ) : null}
      <ConfirmDialog
        open={Boolean(removing)}
        destructive
        title="Remove this file?"
        message={removing ? `${removing.file_name} is taken out of the run. The results stay as they are until the comparison is run again.` : ''}
        confirmLabel="Remove file"
        cancelLabel="Keep file"
        busy={remove.isPending}
        onConfirm={() => remove.mutate(removing)}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}
