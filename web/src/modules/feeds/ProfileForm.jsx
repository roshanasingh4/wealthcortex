import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { Banner, Button, ConfirmDialog, ErrorState, Field, FormActions, FormSection, NumberInput, PageHeader, Select, Skeleton, Switch, TextInput, Textarea, useToast } from '../../ui';
import './feeds.css';

const DELIMITERS = [{ value: ',', label: 'Comma' }, { value: ';', label: 'Semicolon' }, { value: '\t', label: 'Tab' }, { value: '|', label: 'Vertical bar' }];
const DATE_ORDERS = [{ value: 'DMY', label: 'Day first (31/03/2026)' }, { value: 'MDY', label: 'Month first (03/31/2026)' }, { value: 'YMD', label: 'Year first (2026-03-31)' }];

const blank = { name: '', source_name: '', template_code: '', skip_lines: '', delimiter: '', sheet: '', date_order: 'DMY', headings: {}, fixed: {}, translations: '', active: true, notes: '' };

/** The stored profile as the form holds it: one heading and one fixed value per template field. */
function toForm(profile) {
  const headings = {};
  for (const [heading, key] of Object.entries(profile.mapping || {})) if (key && !headings[key]) headings[key] = heading;
  const t = profile.translations && Object.keys(profile.translations).length ? JSON.stringify(profile.translations, null, 2) : '';
  return {
    name: profile.name || '', source_name: profile.source_name || '', template_code: profile.template_code || '',
    skip_lines: profile.settings?.skip_lines ?? '', delimiter: profile.settings?.delimiter || '', sheet: profile.settings?.sheet || '', date_order: profile.settings?.date_order || 'DMY',
    headings, fixed: { ...(profile.constants || {}) }, translations: t, active: profile.active !== false, notes: profile.notes || '',
  };
}

function toBody(form, columns) {
  const keys = new Set(columns.map((c) => c.key));
  const mapping = {};
  const constants = {};
  for (const key of keys) {
    const heading = String(form.headings[key] || '').trim();
    const fixed = String(form.fixed[key] ?? '').trim();
    if (heading) mapping[heading] = key;
    if (fixed) constants[key] = fixed;
  }
  const settings = { date_order: form.date_order };
  if (form.skip_lines !== '' && form.skip_lines !== null) settings.skip_lines = Number(form.skip_lines);
  if (form.delimiter) settings.delimiter = form.delimiter;
  if (form.sheet.trim()) settings.sheet = form.sheet.trim();
  return {
    name: form.name.trim(), source_name: form.source_name.trim() || null, template_code: form.template_code, settings, mapping, constants,
    translations: form.translations.trim() ? form.translations : {}, active: form.active, notes: form.notes.trim() || null,
  };
}

/** Define or change a layout profile: how one custodian's, bank's or broker's file feeds an import template. */
export function ProfileForm() {
  const { id } = useParams();
  const isNew = !id;
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(blank);
  const [problem, setProblem] = useState(null);
  const [asking, setAsking] = useState(false);

  const meta = useQuery({ queryKey: ['feeds', 'connectors'], queryFn: () => api.get('/feeds/connectors') });
  const existing = useQuery({ queryKey: ['feeds', 'profile', id], queryFn: () => api.get(`/feed-profiles/${id}`), enabled: !isNew });
  useEffect(() => {
    if (existing.data) setForm(toForm(existing.data));
  }, [existing.data]);

  const templates = meta.data?.templates || [];
  const template = templates.find((t) => t.code === form.template_code) || null;
  const columns = useMemo(() => template?.columns || [], [template]);
  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }));
  const setIn = (group, key) => (value) => setForm((f) => ({ ...f, [group]: { ...f[group], [key]: value } }));
  const missing = columns.filter((c) => c.required && !String(form.headings[c.key] || '').trim() && !String(form.fixed[c.key] ?? '').trim());
  const fieldError = (path) => problem?.details?.find((d) => d.path === path)?.message;

  const save = useMutation({
    mutationFn: () => (isNew ? api.post('/feed-profiles', toBody(form, columns)) : api.put(`/feed-profiles/${id}`, toBody(form, columns))),
    onSuccess: () => {
      toast.success('Layout profile saved.');
      queryClient.invalidateQueries({ queryKey: ['feeds'] });
      navigate('/feeds/setup');
    },
    onError: (error) => setProblem(error),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/feed-profiles/${id}`),
    onSuccess: () => {
      toast.success('Layout profile deleted.');
      queryClient.invalidateQueries({ queryKey: ['feeds'] });
      navigate('/feeds/setup');
    },
    onError: (error) => {
      setAsking(false);
      setProblem(error);
    },
  });

  if (meta.error || existing.error) return <ErrorState error={meta.error || existing.error} onRetry={() => { meta.refetch(); if (!isNew) existing.refetch(); }} />;
  if (meta.isPending || (!isNew && existing.isPending)) return <Skeleton height={360} />;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setProblem(null);
        save.mutate();
      }}
    >
      <PageHeader
        title={isNew ? 'New layout profile' : form.name || 'Layout profile'}
        description="Describe a file once. After that it is loaded from Feeds like any other feed, with no columns to map."
        back={{ to: '/feeds/setup', label: 'Feed setup' }}
      />
      <div className="feeds-stack">
        {problem ? <Banner tone="error" title="The profile was not saved">{errorMessage(problem)}</Banner> : null}

        <FormSection title="The file" description="Who sends it and what it becomes.">
          <Field label="Name" required error={fieldError('name')}>
            <TextInput value={form.name} onChange={set('name')} placeholder="Sample Custody holdings statement" required />
          </Field>
          <Field label="Sent by" optional>
            <TextInput value={form.source_name} onChange={set('source_name')} placeholder="Sample Custody Services" />
          </Field>
          <Field label="Loads into" required help="The import template whose rules check each row. Statements are compared in Reconciliation and never posted." error={fieldError('template_code')}>
            <Select value={form.template_code} onChange={set('template_code')} placeholder="Choose a template" options={templates.map((t) => ({ value: t.code, label: t.postable ? t.name : `${t.name} (for reconciliation)` }))} />
          </Field>
          <Field label="Active" help="Switched off, the profile is kept but cannot be used for new files.">
            <Switch checked={form.active} onChange={set('active')} label="Can be used" />
          </Field>
        </FormSection>

        <FormSection title="How the file is laid out" description="For a CSV or text file. An Excel file is read from its first non-empty row.">
          <Field label="Lines before the heading row" help="Title lines, dates and blank lines above the row of headings. 0 when the headings are on the first line." error={fieldError('settings')}>
            <NumberInput value={form.skip_lines} onChange={set('skip_lines')} min={0} max={200} placeholder="0" />
          </Field>
          <Field label="Separator" help="Left empty, it is worked out from the heading row.">
            <Select value={form.delimiter} onChange={set('delimiter')} placeholder="Work it out" options={DELIMITERS} />
          </Field>
          <Field label="Dates are written" help="03/04/2026 is 3 April day-first and 4 March month-first: the file cannot say which.">
            <Select value={form.date_order} onChange={set('date_order')} options={DATE_ORDERS} />
          </Field>
          <Field label="Sheet" optional help="For an Excel file: the sheet to read. Left empty, the first one.">
            <TextInput value={form.sheet} onChange={set('sheet')} />
          </Field>
        </FormSection>

        <FormSection title="Where each field comes from" description="Type the heading exactly as the file has it (capitals and spaces do not matter), or a value that is the same for every row." columns={0}>
          {!template ? <p className="feeds-option__desc">Choose what the file loads into first.</p> : (
            <div className="feeds-map">
              <span className="feeds-map__head">Field</span>
              <span className="feeds-map__head">Heading in the file</span>
              <span className="feeds-map__head">Or the same value for every row</span>
              {columns.map((c) => (
                <FieldRow key={c.key} column={c} heading={form.headings[c.key] || ''} fixed={form.fixed[c.key] ?? ''} onHeading={setIn('headings', c.key)} onFixed={setIn('fixed', c.key)} />
              ))}
            </div>
          )}
          {template && missing.length ? <Banner tone="warning">Still needed: {missing.map((c) => c.label).join(', ')}.</Banner> : null}
        </FormSection>

        <FormSection title="Codes to translate" description="Only if the file writes codes differently from the template." columns={1}>
          <Field label="Translations" optional help={'JSON: the field, then each value of the file and what to load instead. For example { "type": { "P": "BUY", "S": "SELL" } }'} error={fieldError('translations')}>
            <Textarea value={form.translations} onChange={set('translations')} rows={4} spellCheck={false} />
          </Field>
          <Field label="Notes" optional>
            <Textarea value={form.notes} onChange={set('notes')} rows={2} />
          </Field>
        </FormSection>

        <FormActions start={!isNew ? <Button variant="danger" onClick={() => setAsking(true)}>Delete profile</Button> : null}>
          <Button onClick={() => navigate('/feeds/setup')}>Cancel</Button>
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!form.name.trim() || !template || missing.length > 0}>Save profile</Button>
        </FormActions>
      </div>
      <ConfirmDialog
        open={asking}
        title={`Delete the profile ${form.name}?`}
        message="Files already loaded with it are not affected. New files from this source will have to be mapped by hand in Import data until a profile is defined again."
        confirmLabel="Delete profile"
        cancelLabel="Keep profile"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setAsking(false)}
      />
    </form>
  );
}

function FieldRow({ column, heading, fixed, onHeading, onFixed }) {
  return (
    <>
      <span className="feeds-map__field">
        <span>{column.label}{column.required ? ' *' : ''}</span>
        <span className="feeds-map__key">{column.key}</span>
      </span>
      <TextInput value={heading} onChange={onHeading} aria-label={`Heading in the file for ${column.label}`} placeholder="Heading in the file" />
      <TextInput value={fixed} onChange={onFixed} aria-label={`Fixed value for ${column.label}`} placeholder="Fixed value" />
    </>
  );
}
