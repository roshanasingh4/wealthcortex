import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { initialValues, ResourceControl, toPayload } from '../../crud/ResourceForm.jsx';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { Button, ErrorState, Field, FormGrid, PageHeader, Select, Spinner, useToast } from '../../ui';
import { ALL_TERM_FIELDS, COMMON_FIELDS, derivativeKinds, familyLabel, termGroupsFor } from './families.js';
import './securities.css';

const blank = (v) => v === null || v === undefined || v === '';

/**
 * Create or edit a security. The type is chosen first; its family decides which
 * term fields are shown, required and sent. Terms of other families are cleared.
 */
export function SecurityForm() {
  const { id } = useParams();
  const isNew = id === undefined;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const meta = useResourceMeta('securities');

  const types = useQuery({ queryKey: ['resource', 'security-types', 'all'], queryFn: () => api.get('/security-types', { pageSize: 500, sort: 'name' }), staleTime: 60 * 1000 });
  const existing = useQuery({ queryKey: ['resource', 'securities', 'row', String(id)], queryFn: () => api.get(`/securities/${id}`), enabled: !isNew });

  const [typeId, setTypeId] = useState('');
  const [subtypeId, setSubtypeId] = useState('');
  const [values, setValues] = useState({});
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState(null);

  const subtypes = useQuery({
    queryKey: ['resource', 'security-subtypes', 'of-type', String(typeId)],
    queryFn: () => api.get('/security-subtypes', { security_type_id: typeId, pageSize: 500, sort: 'name' }),
    enabled: Boolean(typeId),
  });

  const byName = useMemo(() => new Map((meta.resource?.fields || []).map((f) => [f.name, f])), [meta.resource]);
  const type = (types.data?.rows || []).find((t) => String(t.id) === String(typeId)) || null;
  const family = type ? type.family : null;
  const groups = family ? termGroupsFor(family) : [];

  // Load the form once per row version; a background refetch must not wipe typing.
  const row = isNew ? null : existing.data || null;
  const version = row ? `${row.id}:${row.updated_at || ''}` : 'new';
  useEffect(() => {
    if (!meta.resource || (!isNew && !row)) return;
    const fields = [...COMMON_FIELDS, ...ALL_TERM_FIELDS].map((name) => byName.get(name)).filter(Boolean);
    setValues(initialValues(fields, row));
    setTypeId(row?.security_type_id ? String(row.security_type_id) : '');
    setSubtypeId(row?.security_subtype_id ? String(row.security_subtype_id) : '');
    setErrors({});
    setFailure(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.resource, version]);

  // A future can only be a future, so the choice is made for the user.
  useEffect(() => {
    if (family === 'future') setValues((current) => (current.derivative_kind === 'future' ? current : { ...current, derivative_kind: 'future' }));
    if (family === 'option') setValues((current) => (current.derivative_kind === 'future' ? { ...current, derivative_kind: '' } : current));
  }, [family]);

  const visibleNames = [...COMMON_FIELDS, ...groups.flatMap((g) => g.fields)];
  const requiredNames = new Set(groups.flatMap((g) => g.required));
  const fieldFor = (name) => {
    const field = byName.get(name);
    if (!field) return null;
    const out = { ...field, required: field.required || requiredNames.has(name) };
    if (name === 'derivative_kind') out.options = derivativeKinds(family, field.options);
    return out;
  };

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/securities', body) : api.put(`/securities/${id}`, body)),
    onSuccess: (saved) => {
      queryClient.invalidateQueries({ queryKey: ['resource', 'securities'] });
      queryClient.invalidateQueries({ queryKey: ['securities'] });
      toast.success('Security saved. It takes effect once another user approves it.');
      navigate(`/securities/${saved?.id ?? id}`);
    },
    onError: (error) => {
      const all = fieldErrors(error);
      const shown = new Set(['security_type_id', 'security_subtype_id', ...visibleNames]);
      const matched = {};
      const loose = [];
      for (const [path, message] of Object.entries(all)) {
        if (shown.has(path)) matched[path] = message;
        else loose.push(`${byName.get(path)?.label || path}: ${message}`);
      }
      setErrors(matched);
      const count = Object.keys(matched).length;
      setFailure({ message: count ? `${errorMessage(error)}. ${count === 1 ? 'Fix the field marked below' : `Fix the ${count} fields marked below`} and save again.` : errorMessage(error), loose });
    },
  });

  const back = isNew ? { to: '/securities', label: 'security search' } : { to: `/securities/${id}`, label: 'the security' };
  const title = isNew ? 'New security' : row ? `Edit ${row.name}` : 'Edit security';

  if (meta.isLoading || types.isPending || (!isNew && existing.isPending)) {
    return (
      <>
        <PageHeader title={title} back={back} />
        <Spinner label="Loading form" />
      </>
    );
  }
  const loadError = meta.error || types.error || (!isNew && existing.error);
  if (loadError) {
    return (
      <>
        <PageHeader title={title} back={back} />
        <ErrorState error={loadError} title={loadError.status === 404 ? 'This security no longer exists' : 'The form could not be loaded'} onRetry={loadError.status === 404 ? undefined : () => { meta.refetch(); types.refetch(); if (!isNew) existing.refetch(); }} />
      </>
    );
  }

  const canWrite = hasRole(user, meta.resource?.writeRoles || []);
  const disabled = !canWrite || save.isPending;
  const set = (name) => (value) => {
    setValues((current) => ({ ...current, [name]: value }));
    if (errors[name]) setErrors((current) => ({ ...current, [name]: undefined }));
  };

  const submit = (e) => {
    e.preventDefault();
    if (!typeId) {
      setErrors({ security_type_id: 'Choose a security type.' });
      setFailure({ message: 'Choose a security type first.', loose: [] });
      return;
    }
    const fields = visibleNames.map(fieldFor).filter(Boolean);
    const { body, errors: found } = toPayload(fields, values);
    if (Object.keys(found).length) {
      const count = Object.keys(found).length;
      setErrors(found);
      setFailure({ message: count === 1 ? 'Fix the field marked below and save again.' : `Fix the ${count} fields marked below and save again.`, loose: [] });
      return;
    }
    // Terms that belong to other families are cleared so a changed type leaves nothing behind.
    for (const name of ALL_TERM_FIELDS) if (!visibleNames.includes(name)) body[name] = null;
    if (!blank(body.coupon_frequency)) body.coupon_frequency = Number(body.coupon_frequency);
    body.security_type_id = Number(typeId);
    body.security_subtype_id = subtypeId ? Number(subtypeId) : null;
    setErrors({});
    setFailure(null);
    save.mutate(body);
  };

  const renderField = (name) => {
    const field = fieldFor(name);
    if (!field) return null;
    const base = name.replace(/_id$/, '');
    const refLabel = field.type === 'ref' && row && String(row[name]) === String(values[name]) ? row[`${name}_label`] ?? row[`${base}_name`] : undefined;
    return (
      <Field key={name} label={field.type === 'boolean' ? null : field.label} required={field.required && field.type !== 'boolean' && !disabled} help={field.help} error={errors[name]}>
        <ResourceControl field={field} value={values[name]} onChange={set(name)} disabled={disabled} refLabel={refLabel} />
      </Field>
    );
  };

  const typeOptions = (types.data?.rows || []).map((t) => ({ value: String(t.id), label: `${t.name} (${familyLabel(t.family)})` }));
  const subtypeOptions = (subtypes.data?.rows || []).map((s) => ({ value: String(s.id), label: s.name }));

  return (
    <>
      <PageHeader title={title} back={back} description="Choose the type first. It decides which terms the security needs." />
      {failure ? (
        <div className="securities-alert" role="alert">
          <strong>The security was not saved.</strong> {failure.message}
          {failure.loose.length ? (
            <ul>
              {failure.loose.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <form onSubmit={submit} noValidate className="securities-form">
        <section aria-label="Type">
          <h2>Type</h2>
          <FormGrid columns={2}>
            <Field label="Security type" required={!disabled} error={errors.security_type_id}>
              <Select
                value={typeId}
                onChange={(value) => {
                  setTypeId(value);
                  setSubtypeId('');
                  setErrors((current) => ({ ...current, security_type_id: undefined, security_subtype_id: undefined }));
                }}
                options={typeOptions}
                placeholder="Choose one"
                disabled={disabled}
              />
            </Field>
            <Field label="Detailed type" error={errors.security_subtype_id} help={typeId && subtypes.data && !subtypeOptions.length ? 'This type has no detailed types.' : undefined}>
              <Select value={subtypeId} onChange={setSubtypeId} options={subtypeOptions} placeholder={typeId ? 'None' : 'Choose a security type first'} disabled={disabled || !typeId} />
            </Field>
          </FormGrid>
        </section>

        {family ? (
          <>
            <section aria-label="Details">
              <h2>Details</h2>
              <FormGrid columns={2}>{COMMON_FIELDS.map(renderField)}</FormGrid>
            </section>
            {groups.map((group) => (
              <section key={group.key} aria-label={group.title}>
                <h2>{group.title}</h2>
                <FormGrid columns={2}>{group.fields.map(renderField)}</FormGrid>
              </section>
            ))}
          </>
        ) : (
          <p className="muted">The rest of the form appears once a security type is chosen.</p>
        )}

        <div className="securities-form__actions">
          {canWrite ? (
            <Button type="submit" variant="primary" busy={save.isPending}>
              Save security
            </Button>
          ) : null}
          <Link to={back.to}>{canWrite ? 'Cancel' : 'Back'}</Link>
        </div>
        {!canWrite ? <p className="muted">Your role can view securities but not change them.</p> : null}
      </form>
    </>
  );
}
