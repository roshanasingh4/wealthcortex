import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { Banner, Button, Checkbox, DateInput, ErrorState, Field, FormActions, FormSection, LinkButton, NumberInput, PageHeader, RefPicker, Select, Skeleton, Textarea, TextInput, useToast } from '../../ui';
import { explain, fieldsFor, kindLabel, KINDS, payloadFromValues, valuesFromRow } from './kinds.js';
import './corporate-actions.css';

/** Server field names that the form shows under another name. */
const ERROR_ALIASES = { payload: 'new_name' };

function Control({ field, value, onChange, label }) {
  switch (field.type) {
    case 'date':
      return <DateInput value={value} onChange={onChange} />;
    case 'decimal':
      return <NumberInput value={value} onChange={onChange} allowNegative={false} />;
    case 'select':
      return <Select value={value} onChange={onChange} options={field.options} placeholder={field.placeholder} />;
    case 'security':
      return <RefPicker resource="securities" value={value} onChange={onChange} label={label} />;
    default:
      return <TextInput value={value} onChange={onChange} />;
  }
}

/**
 * Create or edit a corporate action. The kind is chosen first; it decides which fields are shown and sent,
 * and the banner under them says in plain language what applying it will do.
 */
export function CorporateActionForm() {
  const { id } = useParams();
  const isNew = id === undefined;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();

  const existing = useQuery({ queryKey: ['corporate-actions', 'full', String(id)], queryFn: () => api.get(`/corporate-actions/${id}/full`), enabled: !isNew });
  const row = isNew ? null : existing.data || null;
  const [values, setValues] = useState(() => valuesFromRow(null));
  const [names, setNames] = useState({ security: '', newSecurity: '' });
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState(null);

  // Load once per row version; a background refetch must not wipe typing.
  const version = row ? `${row.id}:${row.updated_at || ''}` : 'new';
  useEffect(() => {
    if (!row) return;
    setValues(valuesFromRow(row));
    setNames({ security: row.security_name || '', newSecurity: row.new_security_name || '' });
    setErrors({});
    setFailure(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  const set = (name, value) => {
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => (current[name] ? { ...current, [name]: undefined } : current));
  };

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/corporate-actions', body) : api.put(`/corporate-actions/${id}`, body)),
    onSuccess: (saved) => {
      queryClient.invalidateQueries({ queryKey: ['corporate-actions'] });
      toast.success('Corporate action saved');
      navigate(`/corporate-actions/${saved.id}`);
    },
    onError: (error) => {
      const found = fieldErrors(error);
      setErrors(Object.fromEntries(Object.entries(found).map(([k, message]) => [ERROR_ALIASES[k] || k, message])));
      setFailure(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    const missing = {};
    if (!values.security_id) missing.security_id = 'Required';
    if (!values.kind) missing.kind = 'Required';
    for (const f of fieldsFor(values.kind, values)) {
      if (f.required && (values[f.name] === '' || values[f.name] === null || values[f.name] === undefined)) missing[f.name] = 'Required';
    }
    if (Object.keys(missing).length) {
      setErrors(missing);
      setFailure('Fill in the fields marked below.');
      return;
    }
    setFailure(null);
    save.mutate(payloadFromValues(values));
  };

  const back = isNew ? { to: '/corporate-actions', label: 'corporate actions' } : { to: `/corporate-actions/${id}`, label: 'the corporate action' };
  const header = (
    <PageHeader
      title={isNew ? 'New corporate action' : 'Edit corporate action'}
      description="Saved as a draft. A checker approves it before it can be applied to accounts."
      back={back}
    />
  );

  if (!isNew && existing.isPending) {
    return (
      <>
        {header}
        <div className="corporate-actions-form" role="status">
          <span className="visually-hidden">Loading corporate action</span>
          {[2, 6].map((count) => (
            <FormSection key={count} title={<Skeleton width={140} height={14} />}>
              {Array.from({ length: count }, (_, i) => <Skeleton key={i} height={32} radius="var(--radius-md)" width="100%" />)}
            </FormSection>
          ))}
        </div>
      </>
    );
  }
  if (!isNew && existing.error) return <ErrorState error={existing.error} onRetry={existing.refetch} />;
  const locked = row && ['applied', 'reversed'].includes(row.status);
  const fields = fieldsFor(values.kind, values);

  return (
    <>
      {header}
      <div className="corporate-actions-form">
        {locked ? <Banner tone="warning" role="alert">This corporate action has been {row.status} and can no longer be changed.</Banner> : null}
        {failure ? <Banner tone="error" title="The corporate action was not saved.">{failure}</Banner> : null}
        <form id="corporate-action" className="corporate-actions-form__sections" onSubmit={submit} noValidate>
          <FormSection title="Security and kind" description="The security the event is announced on, and what kind of event it is.">
            <Field label="Security" required error={errors.security_id}>
              <RefPicker resource="securities" value={values.security_id} label={names.security || undefined} clearable={false}
                onChange={(securityId, option) => { set('security_id', securityId); setNames((n) => ({ ...n, security: option?.label || '' })); }} />
            </Field>
            <Field label="Kind" required error={errors.kind}>
              <Select value={values.kind} onChange={(kind) => set('kind', kind)} options={KINDS} placeholder="Choose a kind" />
            </Field>
          </FormSection>

          {values.kind ? (
            <FormSection title={`${kindLabel(values.kind)} terms`} description="Dates and figures as announced. Only what this kind uses is saved.">
              {fields.map((f) => (f.type === 'boolean' ? (
                <Field key={f.name} error={errors[f.name]} help={f.help} className="corporate-actions-form__check">
                  <Checkbox checked={Boolean(values[f.name])} onChange={(checked) => set(f.name, checked)} label={f.label} />
                </Field>
              ) : (
                <Field key={f.name} label={f.label} required={f.required} help={f.help} error={errors[f.name]}>
                  <Control field={f} value={values[f.name]} label={f.name === 'new_security_id' ? names.newSecurity || undefined : undefined}
                    onChange={(value, option) => {
                      set(f.name, value);
                      if (f.name === 'new_security_id') setNames((n) => ({ ...n, newSecurity: option?.label || '' }));
                    }} />
                </Field>
              )))}
            </FormSection>
          ) : (
            <FormSection title="Terms" columns={0}>
              <p className="muted">Choose a kind to see the fields it needs.</p>
            </FormSection>
          )}

          {values.kind ? <Banner tone="info" title="What will happen" aria-label="What will happen" className="corporate-actions-form__next">{explain(values, names)}</Banner> : null}

          {values.kind ? (
            <FormSection title="Notes" description="Optional. Where the terms came from, or anything a checker should know." columns={1} className="corporate-actions-form__next">
              <Field>
                <Textarea aria-label="Notes" value={values.notes} onChange={(notes) => set('notes', notes)} rows={3} />
              </Field>
            </FormSection>
          ) : null}
        </form>
      </div>
      <FormActions>
        <LinkButton to={back.to} variant="ghost">Cancel</LinkButton>
        <Button type="submit" form="corporate-action" variant="primary" busy={save.isPending} disabled={Boolean(locked)}>Save corporate action</Button>
      </FormActions>
    </>
  );
}
