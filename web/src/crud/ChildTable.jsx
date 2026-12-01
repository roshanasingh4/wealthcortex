import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { formatQty } from '../lib/format.js';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Banner, Button, Card, CardBody, CardFooter, CardHeader, ConfirmDialog, DataTable, Dialog, Field, FormGrid, IconButton, SkeletonText, useToast } from '../ui';
import { initialValues, ResourceControl, toPayload } from './ResourceForm.jsx';
import { fetchFullRow, isSensitive, maskedValueErrors, SensitiveValue, withoutUnchangedSensitive } from './sensitive.jsx';
import { useResourceMeta } from './useResourceMeta.js';
import './crud.css';

const trimDecimal = (v) => formatQty(v, { maxDecimals: 8 });

function columnFor(field, { resource, canReveal } = {}) {
  const column = { key: field.name, label: field.label || field.name };
  // Masked in every list: drawn as the mask, with Reveal for users the record route answers in full.
  if (isSensitive(field)) return { ...column, render: (row) => <SensitiveValue resource={resource} id={row.id} field={field} value={row[field.name]} canReveal={canReveal} /> };
  switch (field.type) {
    case 'integer':
      return { ...column, align: 'right', format: (v) => formatQty(v, { maxDecimals: 0 }) };
    case 'decimal':
      return { ...column, align: 'right', format: trimDecimal };
    case 'date':
      return { ...column, format: 'date' };
    case 'boolean':
      return { ...column, format: 'boolean' };
    case 'select':
      return {
        ...column,
        format: (v) => {
          const hit = (field.options || []).find((option) => String(option.value) === String(v));
          return hit ? hit.label : v ?? '—';
        },
      };
    case 'ref':
      return { ...column, render: (row) => refLabel(row, field) ?? (row[field.name] == null ? '—' : `#${row[field.name]}`) };
    default:
      return column;
  }
}

function refLabel(row, field) {
  const base = field.name.replace(/_id$/, '');
  return row[`${field.name}_label`] ?? row[`${base}_label`] ?? row[`${base}_name`] ?? undefined;
}

/**
 * The rows of a child CRUD resource shown on their parent's page, with add, edit and
 * delete in place. Fields, labels and options come from the resource definition.
 *
 * <ChildTable
 *   resource="account-holders"
 *   parent={{ account_id: account.id }}       // fixed on every row; hidden from table and form
 *   rows={account.holders}                    // optional: omit to load them by the parent filter
 *   onChanged={() => refetchAccount()}        // after any write
 *   title="Joint holders" itemLabel="joint holder"
 *   fields={['seq', 'name', 'tax_id']}        // optional: which fields, in which order
 *   rowActions={(row) => <Button size="sm">Make default</Button>}
 *   footer={<p>...</p>}
 *   empty={{ title: 'No joint holders', description: '...' }}
 *   variant="card"                            // optional: the table inside a Card, with the title,
 *   description="Up to three per account."    //   this one-line description and the Add button in its header
 * />
 */
export function ChildTable({ resource: name, parent, rows: givenRows, onChanged, title, description, itemLabel, fields: fieldNames, rowActions, footer, empty, query: extraQuery, readOnly = false, variant = 'plain' }) {
  const { resource, isLoading: metaLoading, error: metaError } = useResourceMeta(name);
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const parentKeys = Object.keys(parent || {});

  const own = useQuery({
    queryKey: ['resource', name, 'children', parent, extraQuery],
    queryFn: () => api.get(`/${name}`, { pageSize: 500, ...extraQuery, ...parent }),
    enabled: givenRows === undefined,
  });
  const rows = givenRows !== undefined ? givenRows : own.data?.rows;

  const fields = useMemo(() => {
    const all = (resource?.fields || []).filter((f) => !parentKeys.includes(f.name) && f.type !== 'json');
    if (!fieldNames) return all;
    return fieldNames.map((n) => all.find((f) => f.name === n)).filter(Boolean);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource, fieldNames && fieldNames.join(','), parentKeys.join(',')]);

  // null | { row: null | object, loading?: true, loadError?: string }. `row` is the full record
  // (GET /<resource>/:id), never the list row: lists mask identifiers and hide dates of birth.
  const [editing, setEditing] = useState(null);
  const [values, setValues] = useState({});
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [deleting, setDeleting] = useState(null);

  const label = itemLabel || (resource?.label || name).toLowerCase();
  const Label = label.charAt(0).toUpperCase() + label.slice(1);
  const canWrite = !readOnly && hasRole(user, resource?.writeRoles || []);

  const changed = () => {
    queryClient.invalidateQueries({ queryKey: ['resource', name] });
    if (onChanged) onChanged();
  };

  const openNew = () => {
    setValues(initialValues(fields, null));
    setErrors({});
    setFormError('');
    setEditing({ row: null });
  };

  // Edit: the form is filled from the record itself, fetched now. A list row may hold masked
  // identifiers and a hidden date of birth, and is also older than what is in the database.
  const open = async (listRow) => {
    if (!listRow) return openNew();
    setErrors({});
    setFormError('');
    setEditing({ row: listRow, loading: true });
    try {
      const full = await fetchFullRow(name, listRow.id);
      setValues(initialValues(fields, full));
      // Keep the labels the list joined on (reference names), which the record route may not send.
      setEditing((current) => (current && current.row && current.row.id === listRow.id ? { row: { ...listRow, ...full } } : current));
    } catch (error) {
      setEditing((current) => (current && current.row && current.row.id === listRow.id ? { row: listRow, loadError: errorMessage(error) } : current));
    }
    return undefined;
  };

  const save = useMutation({
    mutationFn: (body) => (editing.row ? api.put(`/${name}/${editing.row.id}`, body) : api.post(`/${name}`, { ...body, ...parent })),
    onSuccess: () => {
      toast.success(editing.row ? `${Label} saved` : `${Label} added`);
      setEditing(null);
      changed();
    },
    onError: (error) => {
      const byField = fieldErrors(error);
      const known = new Set(fields.map((f) => f.name));
      setErrors(Object.fromEntries(Object.entries(byField).filter(([k]) => known.has(k))));
      setFormError(errorMessage(error));
    },
  });

  const remove = useMutation({
    mutationFn: (row) => api.del(`/${name}/${row.id}`),
    onSuccess: () => {
      toast.success(`${Label} deleted`);
      setDeleting(null);
      changed();
    },
    onError: (error) => {
      setDeleting(null);
      toast.error(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    if (editing.loading || editing.loadError) return;
    const { body: raw, errors: found } = toPayload(fields, values);
    // Sensitive fields the user did not touch are left out of an update altogether.
    const body = withoutUnchangedSensitive(fields, raw, editing.row);
    Object.assign(found, maskedValueErrors(fields, body));
    if (Object.keys(found).length) {
      setErrors(found);
      setFormError('');
      return;
    }
    setErrors({});
    setFormError('');
    save.mutate(body);
  };

  const columns = fields.map((field) => columnFor(field, { resource: name, canReveal: canWrite }));
  const actionsFor =
    canWrite || rowActions
      ? (row) => (
          <span className="wc-crud__rowactions">
            {rowActions ? rowActions(row) : null}
            {canWrite ? (
              <>
                <IconButton icon={Pencil} size="sm" tooltip={false} onClick={() => open(row)} label={`Edit ${label} ${describe(row, fields)}`} />
                <IconButton icon={Trash2} size="sm" tooltip={false} onClick={() => setDeleting(row)} label={`Delete ${label} ${describe(row, fields)}`} />
              </>
            ) : null}
          </span>
        )
      : undefined;

  const formId = `wc-child-${name}`;
  const heading = title || resource?.labelPlural || name;
  const addButton = canWrite ? (
    <Button size="sm" icon={Plus} onClick={openNew}>
      Add {label}
    </Button>
  ) : null;
  const table = (
    <DataTable
      columns={columns}
      rows={rows}
      rowActions={actionsFor}
      skeletonRows={3}
      loading={metaLoading || (givenRows === undefined && own.isPending)}
      error={metaError || own.error}
      onRetry={own.refetch}
      maxHeight="none"
      frame={variant !== 'card'}
      density={variant === 'card' ? 'compact' : 'default'}
      empty={empty || { title: `No ${label}s yet`, description: canWrite ? `Use "Add ${label}" to record one.` : undefined }}
    />
  );
  return (
    <section className={variant === 'card' ? 'wc-crud__child wc-crud__child--card' : 'wc-crud__child'} aria-label={heading}>
      {variant === 'card' ? (
        <Card className="wc-crud__childcard">
          <CardHeader title={heading} description={description} actions={addButton} />
          <CardBody flush>{table}</CardBody>
          {footer ? <CardFooter>{footer}</CardFooter> : null}
        </Card>
      ) : (
        <>
          <div className="wc-crud__childhead">
            <div>
              <h2>{heading}</h2>
              {description ? <p className="wc-crud__childdesc">{description}</p> : null}
            </div>
            {addButton}
          </div>
          {table}
          {footer}
        </>
      )}

      <Dialog
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.row ? `Edit ${label}` : `Add ${label}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" form={formId} variant="primary" busy={save.isPending} disabled={Boolean(editing?.loading || editing?.loadError)}>
              {editing?.row ? `Save ${label}` : `Add ${label}`}
            </Button>
          </>
        }
      >
        <form id={formId} onSubmit={submit} noValidate>
          {formError ? (
            <Banner tone="error" className="wc-crud__dialogerror">
              {formError}
            </Banner>
          ) : null}
          {editing?.loading ? (
            <div role="status">
              <span className="visually-hidden">Loading {label}</span>
              <SkeletonText lines={4} />
            </div>
          ) : null}
          {editing?.loadError ? (
            <Banner tone="error" title={`This ${label} could not be loaded.`} actions={<Button size="sm" onClick={() => open(editing.row)}>Try again</Button>}>
              {editing.loadError}
            </Banner>
          ) : null}
          {editing?.loading || editing?.loadError ? null : (
            <FormGrid columns={2}>
              {fields
                .filter((f) => !(f.readOnly && !editing?.row))
                .map((field) => (
                  <Field
                    key={field.name}
                    label={field.type === 'boolean' ? null : field.label || field.name}
                    required={Boolean(field.required) && field.type !== 'boolean'}
                    help={field.help}
                    error={errors[field.name]}
                    span={field.type === 'textarea' ? 'full' : undefined}
                  >
                    <ResourceControl
                      field={field}
                      value={values[field.name]}
                      onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))}
                      disabled={Boolean(field.readOnly) || save.isPending}
                      refLabel={editing?.row && String(editing.row[field.name]) === String(values[field.name]) ? refLabel(editing.row, field) : undefined}
                    />
                  </Field>
                ))}
            </FormGrid>
          )}
        </form>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        title={`Delete this ${label}?`}
        message="This cannot be undone."
        confirmLabel={`Delete ${label}`}
        cancelLabel={`Keep ${label}`}
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}

/** A short name for a row, for the accessible names of its Edit and Delete buttons. */
function describe(row, fields) {
  // Never a sensitive value: a bank row is "Meridian Bank", not its account number.
  const usable = fields.filter((f) => !isSensitive(f));
  const first = usable.find((f) => f.type === 'text' && row[f.name]) || usable.find((f) => f.type === 'ref');
  if (!first) return `#${row.id}`;
  return first.type === 'ref' ? refLabel(row, first) ?? `#${row.id}` : row[first.name];
}
