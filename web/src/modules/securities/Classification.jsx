import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, RefPicker, useToast } from '../../ui';

/**
 * A table of link rows (security ↔ dimension value, security ↔ rating grade) with an
 * add form above it and Remove on each row. The second picker is filtered by the first.
 */
function LinkTable({ title, resource, securityId, canWrite, onChanged, first, second, columns, toBody, itemLabel, empty }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ['resource', resource, 'security', String(securityId)];
  const list = useQuery({ queryKey: key, queryFn: () => api.get(`/${resource}`, { security_id: securityId, sort: 'valid_from', dir: 'desc', pageSize: 500 }) });

  const [a, setA] = useState(null);
  const [b, setB] = useState(null);
  const [validFrom, setValidFrom] = useState(today());
  const [errors, setErrors] = useState({});

  const done = () => {
    queryClient.invalidateQueries({ queryKey: key });
    onChanged();
  };
  const add = useMutation({
    mutationFn: () => api.post(`/${resource}`, { security_id: securityId, valid_from: validFrom, ...toBody(a, b) }),
    onSuccess: () => {
      toast.success(`${itemLabel} added`);
      setB(null);
      setErrors({});
      done();
    },
    onError: (error) => {
      const byField = fieldErrors(error);
      setErrors({ a: byField[first.field], b: byField[second.field] || (byField[first.field] ? undefined : errorMessage(error)), valid_from: byField.valid_from });
    },
  });
  const remove = useMutation({
    mutationFn: (row) => api.del(`/${resource}/${row.id}`),
    onSuccess: () => {
      toast.success(`${itemLabel} removed`);
      done();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!a) found.a = `Choose ${first.article} ${first.label.toLowerCase()}.`;
    if (!b) found.b = `Choose ${second.article} ${second.label.toLowerCase()}.`;
    if (!validFrom) found.valid_from = 'Enter a date.';
    setErrors(found);
    if (!Object.keys(found).length) add.mutate();
  };

  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      {canWrite ? (
        <form className="securities-inline" onSubmit={submit} noValidate aria-label={`Add ${itemLabel.toLowerCase()}`}>
          <Field label={first.label} error={errors.a} className="securities-inline__wide">
            <RefPicker
              resource={first.resource}
              value={a}
              onChange={(value) => {
                setA(value);
                setB(null);
              }}
            />
          </Field>
          <Field label={second.label} error={errors.b} className="securities-inline__wide">
            <RefPicker key={String(a)} resource={second.resource} value={b} onChange={setB} params={a ? { [first.field]: a } : undefined} disabled={!a} labelField={second.labelField} />
          </Field>
          <Field label="Valid from" error={errors.valid_from}>
            <DateInput value={validFrom} onChange={setValidFrom} />
          </Field>
          <Button type="submit" busy={add.isPending}>
            Add {itemLabel.toLowerCase()}
          </Button>
        </form>
      ) : null}
      <DataTable
        columns={[
          ...columns,
          { key: 'valid_from', label: 'Valid from', format: 'date', width: 140 },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (row) =>
              canWrite ? (
                <Button size="sm" variant="quiet" busy={remove.isPending && remove.variables?.id === row.id} onClick={() => remove.mutate(row)}>
                  Remove
                </Button>
              ) : null,
          },
        ]}
        rows={list.data?.rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        maxHeight="none"
        empty={empty}
      />
    </section>
  );
}

/** The Classification tab: the security's value in each dimension, and its credit ratings. */
export function Classification({ security, canWrite, onChanged }) {
  // Rating rows carry the grade only; the agency comes from the grade.
  const grades = useQuery({ queryKey: ['resource', 'rating-grades', 'all'], queryFn: () => api.get('/rating-grades', { pageSize: 500 }), staleTime: 5 * 60 * 1000 });
  const agencyOf = (gradeId) => (grades.data?.rows || []).find((g) => String(g.id) === String(gradeId))?.rating_agency_id_label;

  return (
    <div className="stack-lg">
      <LinkTable
        title="Classification"
        resource="security-dimension-values"
        securityId={security.id}
        canWrite={canWrite}
        onChanged={onChanged}
        itemLabel="Classification"
        first={{ label: 'Dimension', article: 'a', resource: 'dimensions', field: 'dimension_id' }}
        second={{ label: 'Value', article: 'a', resource: 'dimension-values', field: 'dimension_value_id' }}
        toBody={(dimension_id, dimension_value_id) => ({ dimension_id, dimension_value_id })}
        columns={[
          { key: 'dimension_id_label', label: 'Dimension' },
          { key: 'dimension_value_id_label', label: 'Value' },
        ]}
        empty={{ title: 'Not classified yet', description: 'Give the security a value in each dimension you report by. The latest value by date is the one in force.' }}
      />
      <LinkTable
        title="Credit ratings"
        resource="security-ratings"
        securityId={security.id}
        canWrite={canWrite}
        onChanged={onChanged}
        itemLabel="Rating"
        first={{ label: 'Rating agency', article: 'a', resource: 'rating-agencies', field: 'rating_agency_id' }}
        second={{ label: 'Grade', article: 'a', resource: 'rating-grades', field: 'rating_grade_id', labelField: 'grade' }}
        toBody={(_agency, rating_grade_id) => ({ rating_grade_id })}
        columns={[
          { key: 'agency', label: 'Agency', render: (row) => agencyOf(row.rating_grade_id) || '—' },
          { key: 'rating_grade_id_label', label: 'Grade' },
        ]}
        empty={{ title: 'No ratings on file', description: 'Add the grade each agency has given this security.' }}
      />
    </div>
  );
}
