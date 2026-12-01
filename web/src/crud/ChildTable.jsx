import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../lib/api.js';
import { hasRole, useAuth } from '../lib/auth.jsx';
import { formatQty } from '../lib/format.js';
import { Button, ConfirmDialog, DataTable, Dialog, Field, FormGrid, useToast } from '../ui';
import { initialValues, ResourceControl, toPayload } from './ResourceForm.jsx';
import { useResourceMeta } from './useResourceMeta.js';
import './crud.css';

const trimDecimal = (v) => formatQty(v, { maxDecimals: 8 });

function columnFor(field) {
  const column = { key: field.name, label: field.label || field.name };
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
 * />
 */
export function ChildTable({ resource: name, parent, rows: givenRows, onChanged, title, itemLabel, fields: fieldNames, rowActions, footer, empty, query: extraQuery, readOnly = false }) {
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

  const [editing, setEditing] = useState(null); // null | { row: null | object }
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

  const open = (row) => {
    setValues(initialValues(fields, row));
    setErrors({});
    setFormError('');
    setEditing({ row });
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
    const { body, errors: found } = toPayload(fields, values);
    if (Object.keys(found).length) {
      setErrors(found);
      setFormError('');
      return;
    }
    setErrors({});
    setFormError('');
    save.mutate(body);
  };

  const columns = [
    ...fields.map(columnFor),
    ...(canWrite || rowActions
      ? [
          {
            key: '__actions',
            label: '',
            align: 'right',
            render: (row) => (
              <span className="wc-crud__rowactions">
                {rowActions ? rowActions(row) : null}
                {canWrite ? (
                  <>
                    <Button size="sm" variant="quiet" onClick={() => open(row)} aria-label={`Edit ${label} ${describe(row, fields)}`}>
                      Edit
                    </Button>
                    <Button size="sm" variant="quiet" onClick={() => setDeleting(row)} aria-label={`Delete ${label} ${describe(row, fields)}`}>
                      Delete
                    </Button>
                  </>
                ) : null}
              </span>
            ),
          },
        ]
      : []),
  ];

  const formId = `wc-child-${name}`;
  return (
    <section className="wc-crud__child" aria-label={title || resource?.labelPlural || name}>
      <div className="wc-crud__childhead">
        <h2>{title || resource?.labelPlural || name}</h2>
        {canWrite ? (
          <Button size="sm" onClick={() => open(null)}>
            Add {label}
          </Button>
        ) : null}
      </div>
      <DataTable
        columns={columns}
        rows={rows}
        loading={metaLoading || (givenRows === undefined && own.isPending)}
        error={metaError || own.error}
        onRetry={own.refetch}
        maxHeight="none"
        empty={empty || { title: `No ${label}s yet`, description: canWrite ? `Use "Add ${label}" to record one.` : undefined }}
      />
      {footer}

      <Dialog
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.row ? `Edit ${label}` : `Add ${label}`}
        footer={
          <>
            <Button onClick={() => setEditing(null)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" form={formId} variant="primary" busy={save.isPending}>
              {editing?.row ? `Save ${label}` : `Add ${label}`}
            </Button>
          </>
        }
      >
        <form id={formId} onSubmit={submit} noValidate>
          {formError ? (
            <p className="wc-crud__notice wc-crud__notice--error" role="alert">
              {formError}
            </p>
          ) : null}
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
  const first = fields.find((f) => f.type === 'text' && row[f.name]) || fields.find((f) => f.type === 'ref');
  if (!first) return `#${row.id}`;
  return first.type === 'ref' ? refLabel(row, first) ?? `#${row.id}` : row[first.name];
}
