import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowUpRight, SearchX } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { useFirmContext } from '../lib/firm.jsx';
import { formatDateTime, formatLabel } from '../lib/format.js';
import { safeReturnPath } from '../lib/returnTo.js';
import {
  Banner,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DateInput,
  EmptyState,
  ErrorState,
  Field,
  FormActions,
  FormSection,
  KeyValue,
  LinkButton,
  NumberInput,
  PageHeader,
  RefPicker,
  Select,
  Skeleton,
  StatusBadge,
  Switch,
  Textarea,
  TextInput,
  useToast,
} from '../ui';
import { groupFields } from './fieldGroups.js';
import { hiddenHelp, maskedValueErrors, withoutUnchangedSensitive } from './sensitive.jsx';
import { useResourceMeta } from './useResourceMeta.js';
import './crud.css';

const blank = (v) => v === null || v === undefined || v === '';

export function toFormValue(field, raw) {
  switch (field.type) {
    case 'boolean':
      return Boolean(raw);
    case 'ref':
      return blank(raw) ? null : raw;
    case 'json':
      return blank(raw) ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
    case 'integer':
    case 'decimal':
      return blank(raw) ? '' : String(raw);
    default:
      return blank(raw) ? '' : raw;
  }
}

export function initialValues(fields, row) {
  const values = {};
  for (const field of fields) values[field.name] = toFormValue(field, row ? row[field.name] : field.default);
  return values;
}

/** Builds the request body; returns `{ body, errors }` with client-side problems by field. */
export function toPayload(fields, values) {
  const body = {};
  const errors = {};
  for (const field of fields) {
    if (field.readOnly) continue;
    const value = values[field.name];
    if (field.required && field.type !== 'boolean' && blank(typeof value === 'string' ? value.trim() : value)) {
      errors[field.name] = `Enter ${/^[aeiou]/i.test(field.label || '') ? 'an' : 'a'} ${(field.label || field.name).toLowerCase()}.`;
      continue;
    }
    switch (field.type) {
      case 'boolean':
        body[field.name] = Boolean(value);
        break;
      case 'integer':
        body[field.name] = blank(value) ? null : Number(value);
        break;
      case 'json':
        if (blank(value) || !String(value).trim()) body[field.name] = null;
        else {
          try {
            body[field.name] = JSON.parse(value);
          } catch {
            errors[field.name] = 'This is not valid JSON. Check for missing quotes, commas or brackets.';
          }
        }
        break;
      case 'text':
      case 'textarea':
        body[field.name] = blank(value) || !String(value).trim() ? null : String(value).trim();
        break;
      default:
        body[field.name] = blank(value) ? null : value;
    }
  }
  return { body, errors };
}

/**
 * The control for one field of a resource, by its type.
 * `switches` renders booleans as a Switch instead of a Checkbox (the generic form does).
 */
export function ResourceControl({ field, value, onChange, disabled, refLabel, switches = false }) {
  switch (field.type) {
    case 'textarea':
      return <Textarea value={value} onChange={onChange} disabled={disabled} rows={4} />;
    case 'json':
      return <Textarea value={value} onChange={onChange} disabled={disabled} rows={6} spellCheck={false} />;
    case 'integer':
      return <NumberInput integer value={value} onChange={onChange} disabled={disabled} />;
    case 'decimal':
      return <NumberInput value={value} onChange={onChange} disabled={disabled} />;
    case 'date':
      return <DateInput value={value} onChange={onChange} disabled={disabled} />;
    case 'boolean':
      return switches ? (
        <Switch checked={value} onChange={onChange} disabled={disabled} label={field.label || field.name} description={field.help} />
      ) : (
        <Checkbox checked={value} onChange={onChange} disabled={disabled} label={field.label || field.name} />
      );
    case 'select':
      return <Select value={value} onChange={onChange} disabled={disabled} options={field.options || []} placeholder={field.required ? 'Choose one' : 'None'} />;
    case 'ref':
      return <RefPicker resource={field.resource} value={value} onChange={onChange} disabled={disabled} label={refLabel} clearable={!field.required} />;
    default:
      return <TextInput value={value} onChange={onChange} disabled={disabled} />;
  }
}

/**
 * Values for a new row taken from the query string: `/r/owners/new?family_group_id=4`
 * opens the form with that family group chosen. Only writable fields of the resource
 * are read; anything else in the query string is ignored.
 */
export function queryDefaults(fields, searchParams) {
  const out = {};
  for (const field of fields) {
    if (field.readOnly || !searchParams.has(field.name)) continue;
    const raw = searchParams.get(field.name);
    if (field.type === 'boolean') out[field.name] = raw === 'true' || raw === '1';
    else if (field.type === 'ref') out[field.name] = /^\d+$/.test(raw) ? Number(raw) : null;
    else if (field.type !== 'json') out[field.name] = raw;
  }
  return out;
}

/** `?return_to=/clients` sends the user back there after saving, cancelling or deleting. In-app paths only. */
export function returnPath(searchParams, fallback) {
  return safeReturnPath(searchParams.get('return_to'), fallback);
}

/**
 * Create / edit screen for any CRUD resource, at /r/:resource/new and /r/:resource/:id:
 * the fields in titled form sections (see fieldGroups.js), a sticky footer with Cancel and Save, the record history
 * beside the form, an approval banner for maker-checker records, and delete in a danger
 * zone at the foot. Handles validation details from the server.
 * A new row can be prefilled from the query string (see `queryDefaults`), and
 * `return_to` names the page to go back to instead of the resource's list.
 */
export function ResourceForm() {
  const { resource: name, id } = useParams();
  const isNew = id === undefined;
  const { resource, resources, isLoading: metaLoading, error: metaError, refetch: refetchMeta } = useResourceMeta(name);
  const { user } = useAuth();
  const firm = useFirmContext();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  const fields = useMemo(() => (resource ? resource.fields || [] : []), [resource]);
  const rowQuery = useQuery({
    queryKey: ['resource', name, 'row', id],
    queryFn: () => api.get(`/${name}/${id}`),
    enabled: Boolean(resource) && !isNew,
  });
  const row = isNew ? null : rowQuery.data || null;

  const [values, setValues] = useState({});
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [asking, setAsking] = useState(null); // 'delete' | 'reject' | null
  const [reason, setReason] = useState('');

  // Load the form once per row version; a background refetch must not wipe typing.
  const version = row ? `${row.id}:${row.updated_at || ''}:${row.approval_status || ''}` : 'new';
  useEffect(() => {
    if (!resource || (!isNew && !row)) return;
    setValues(isNew ? { ...initialValues(fields, null), ...queryDefaults(fields, searchParams) } : initialValues(fields, row));
    setErrors({});
    setFormError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource, version]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['resource', name] });
  const resourceListPath = `/r/${name}`;
  const listPath = returnPath(searchParams, resourceListPath);
  const label = (resource && (resource.label || name)) || '';
  const lower = label.toLowerCase();

  const fail = (error, fallbackTitle) => {
    const byField = fieldErrors(error);
    const known = new Set(fields.map((f) => f.name));
    const matched = {};
    const loose = [];
    for (const [path, message] of Object.entries(byField)) {
      const key = known.has(path) ? path : path.split('.').pop();
      if (known.has(key)) matched[key] = message;
      else loose.push(`${path}: ${message}`);
    }
    setErrors(matched);
    const count = Object.keys(matched).length;
    setFormError({
      title: fallbackTitle,
      message: count ? `${errorMessage(error)} ${count === 1 ? 'Fix the field marked below' : `Fix the ${count} fields marked below`} and save again.` : errorMessage(error),
      loose,
    });
  };

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post(`/${name}`, body) : api.put(`/${name}/${id}`, body)),
    onSuccess: () => {
      invalidate();
      toast.success(resource.approval ? `${label} saved. It takes effect once another user approves it.` : `${label} saved`);
      navigate(listPath);
    },
    onError: (error) => fail(error, `The ${lower} was not saved`),
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/${name}/${id}`),
    onSuccess: () => {
      setAsking(null);
      invalidate();
      toast.success(`${label} deleted`);
      navigate(listPath);
    },
    onError: (error) => {
      setAsking(null);
      setFormError({ title: `The ${lower} was not deleted`, message: errorMessage(error), loose: [] });
    },
  });

  const decide = useMutation({
    mutationFn: ({ action, body }) => api.post(`/${name}/${id}/${action}`, body),
    onSuccess: (_data, { action }) => {
      setAsking(null);
      setReason('');
      invalidate();
      toast.success(action === 'approve' ? `${label} approved` : `${label} rejected`);
    },
    onError: (error, { action }) => {
      setAsking(null);
      setFormError({ title: action === 'approve' ? `The ${lower} was not approved` : `The ${lower} was not rejected`, message: errorMessage(error), loose: [] });
    },
  });

  if (metaLoading) return <FormSkeleton label="Loading page" />;
  if (metaError) return <ErrorState error={metaError} onRetry={refetchMeta} />;
  if (!resource) {
    return (
      <>
        <PageHeader title="Page not found" />
        <EmptyState icon={SearchX} title={`There is no master called "${name}"`} description="Pick a page from the navigation on the left." action={<LinkButton to="/">Go to home</LinkButton>} />
      </>
    );
  }

  const plural = resource.labelPlural || label;
  const returning = listPath !== resourceListPath;
  const back = returning ? { to: listPath, label: 'the previous page' } : { to: listPath, label: plural.toLowerCase() };

  if (!isNew && rowQuery.isPending) {
    return (
      <>
        <PageHeader title={label} back={back} />
        <FormSkeleton label={`Loading ${lower}`} />
      </>
    );
  }
  if (!isNew && rowQuery.error) {
    return (
      <>
        <PageHeader title={label} back={back} />
        <ErrorState error={rowQuery.error} title={rowQuery.error.status === 404 ? `This ${lower} no longer exists` : `The ${lower} could not be loaded`} onRetry={rowQuery.error.status === 404 ? undefined : rowQuery.refetch} />
      </>
    );
  }

  const canWrite = hasRole(user, resource.writeRoles || []);
  const shown = fields.filter((field) => !(isNew && field.readOnly));
  const title = isNew ? `New ${lower}` : String((row && formatLabel(row[resource.labelField] ?? row.name ?? row.code)) || `${label} ${id}`);

  // Maker-checker: the last person to change the row may not approve it.
  const status = resource.approval && row ? row.approval_status : null;
  const makerId = row ? row.updated_by ?? row.created_by : null;
  const isChecker = hasRole(user, 'checker', 'admin');
  // ...unless the firm's allow_self_approval parameter is on (the server applies the same rule).
  const isMaker = !firm.allow_self_approval && user && makerId !== null && makerId !== undefined && String(makerId) === String(user.id);
  const canDecide = status === 'pending' && isChecker && !isMaker;

  const submit = (e) => {
    e.preventDefault();
    const { body: raw, errors: found } = toPayload(fields, values);
    // Sensitive fields left as they were loaded are not sent: a mask or a hidden date must never be saved back.
    const body = withoutUnchangedSensitive(fields, raw, row);
    Object.assign(found, maskedValueErrors(fields, body));
    if (Object.keys(found).length) {
      setErrors(found);
      const count = Object.keys(found).length;
      setFormError({ title: `The ${lower} was not saved`, message: count === 1 ? 'Fix the field marked below and save again.' : `Fix the ${count} fields marked below and save again.`, loose: [] });
      return;
    }
    setErrors({});
    setFormError(null);
    save.mutate(body);
  };

  const set = (fieldName) => (value) => {
    setValues((current) => ({ ...current, [fieldName]: value }));
    if (errors[fieldName]) setErrors((current) => ({ ...current, [fieldName]: undefined }));
  };

  const renderField = (field) => {
    const wide = field.type === 'textarea' || field.type === 'json';
    const disabled = !canWrite || Boolean(field.readOnly) || save.isPending;
    const base = field.name.replace(/_id$/, '');
    const value = values[field.name];
    const isBoolean = field.type === 'boolean';
    const refLabel = field.type === 'ref' && row && String(row[field.name]) === String(value) ? row[`${field.name}_label`] ?? row[`${base}_label`] ?? row[`${base}_name`] : undefined;
    // A picked record can be opened (in a new tab, so that nothing typed here is lost).
    const canOpen = field.type === 'ref' && !blank(value) && resources.some((item) => item.name === field.resource);
    const fieldLabel = field.label || field.name;
    return (
      <Field
        key={field.name}
        label={isBoolean ? null : fieldLabel}
        required={Boolean(field.required) && !isBoolean && !disabled}
        help={isBoolean ? undefined : (!canWrite && hiddenHelp(field, row ? row[field.name] : null)) || field.help}
        error={errors[field.name]}
        span={wide ? 'full' : undefined}
        action={
          canOpen ? (
            <Link className="wc-crud__open" to={`/r/${field.resource}/${value}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${fieldLabel.toLowerCase()} in a new tab`}>
              Open
              <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
            </Link>
          ) : undefined
        }
      >
        <ResourceControl field={field} value={value} onChange={set(field.name)} disabled={disabled} refLabel={refLabel} switches />
      </Field>
    );
  };

  // Titled sections: the server's own when it names them, else grouped by what the fields are.
  const sections = groupFields(shown, { label, description: resource.description });
  const formId = `wc-resource-${name}`;

  return (
    <>
      <PageHeader title={title} back={back} status={status ? <StatusBadge status={status} label={status === 'pending' ? 'Pending approval' : undefined} /> : null} />

      <div className={row ? 'wc-crud__notices wc-crud__notices--wide' : 'wc-crud__notices'}>
        {canDecide ? (
          <Banner
            tone="warning"
            title="Waiting for your decision"
            actions={
              <>
                <Button size="sm" onClick={() => setAsking('reject')} disabled={decide.isPending}>
                  Reject
                </Button>
                <Button size="sm" variant="primary" onClick={() => decide.mutate({ action: 'approve' })} busy={decide.isPending && !asking}>
                  Approve
                </Button>
              </>
            }
          >
            This {lower} is not used in processing until it is approved. Check the details below, then approve it or reject it with a reason.
          </Banner>
        ) : null}
        {status === 'pending' && isChecker && isMaker ? <Banner tone="warning">You made the latest change to this {lower}, so a different checker has to approve it.</Banner> : null}
        {status === 'pending' && !isChecker ? <Banner tone="warning">This {lower} is waiting for a checker. It is not used in processing until it is approved.</Banner> : null}
        {status === 'rejected' ? (
          <Banner tone="error" role="note">
            Rejected{row.rejection_reason ? `: ${row.rejection_reason}` : '.'} {canWrite ? 'Correct it and save to send it for approval again.' : ''}
          </Banner>
        ) : null}
        {!canWrite ? <Banner tone="neutral">Your role can view {plural.toLowerCase()} but not change them.</Banner> : null}
        {formError ? (
          <Banner tone="error" title={`${formError.title}.`}>
            {formError.message}
            {formError.loose.length ? (
              <ul>
                {formError.loose.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </Banner>
        ) : null}
      </div>

      <div className={row ? 'wc-crud__layout wc-crud__layout--aside' : 'wc-crud__layout'}>
        <form id={formId} onSubmit={submit} noValidate className="wc-crud__form">
          {sections.map((section) => (
            <FormSection key={section.key} title={section.title} description={section.description}>
              {section.fields.map(renderField)}
            </FormSection>
          ))}
          {canWrite && !isNew ? (
            <FormSection
              tone="danger"
              title={`Delete this ${lower}`}
              description="Removes it for everyone. This cannot be undone, and records that still refer to it will block the delete."
              actions={
                <Button variant="danger" onClick={() => setAsking('delete')} disabled={save.isPending}>
                  Delete {lower}
                </Button>
              }
            />
          ) : null}
        </form>

        {row ? (
          <aside className="wc-crud__aside" aria-label="Record history">
            <Card title="Record history">
              <KeyValue
                layout="rows"
                items={[
                  { label: 'Approval', value: status ? <StatusBadge status={status} /> : null, hidden: !status },
                  { label: 'Created', value: row.created_at ? formatDateTime(row.created_at) : null },
                  { label: 'Last changed', value: row.updated_at ? formatDateTime(row.updated_at) : null },
                  { label: 'Approved', value: row.approved_at ? formatDateTime(row.approved_at) : null, hidden: !resource.approval || !row.approved_at },
                  { label: 'Record id', value: row.id, mono: true },
                ]}
              />
            </Card>
          </aside>
        ) : null}
      </div>

      <FormActions wide>
        <LinkButton to={listPath} variant="ghost">
          {canWrite ? 'Cancel' : returning ? 'Back' : `Back to ${plural.toLowerCase()}`}
        </LinkButton>
        {canWrite ? (
          <Button type="submit" form={formId} variant="primary" busy={save.isPending}>
            Save {lower}
          </Button>
        ) : null}
      </FormActions>

      <ConfirmDialog
        open={asking === 'delete'}
        title={`Delete ${title}?`}
        message={`This removes the ${lower} for everyone and cannot be undone. Records that still refer to it will block the delete.`}
        confirmLabel={`Delete ${lower}`}
        cancelLabel={`Keep ${lower}`}
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'reject'}
        title={`Reject ${title}?`}
        message="The maker sees your reason and can correct the record and send it again."
        confirmLabel={`Reject ${lower}`}
        cancelLabel="Cancel"
        destructive
        busy={decide.isPending}
        confirmDisabled={!reason.trim()}
        onConfirm={() => decide.mutate({ action: 'reject', body: { reason: reason.trim() } })}
        onCancel={() => setAsking(null)}
      >
        <Field label="Reason" required>
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </ConfirmDialog>
    </>
  );
}

/** The shape of a form page while it loads: a card of label and input blocks. */
function FormSkeleton({ label }) {
  return (
    <div className="wc-crud__form" role="status" aria-label={label}>
      <span className="visually-hidden">{label}</span>
      <div className="wc-formsection">
        <div className="wc-formsection__body">
          <div className="wc-formgrid">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="wc-field">
                <Skeleton width={90} height={12} />
                <Skeleton width="100%" height={32} radius="var(--radius-md)" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
