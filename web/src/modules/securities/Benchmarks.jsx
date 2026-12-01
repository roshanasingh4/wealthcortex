import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatQty, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, ErrorState, Field, LinkButton, NumberInput, PageHeader, Spinner, TextInput, Toolbar, useToast } from '../../ui';
import { SeriesChart } from './SeriesChart.jsx';
import { useDebounced, WRITE_ROLES } from './util.js';
import './securities.css';

const KIND_LABEL = { index: 'Index', blend: 'Blend of other benchmarks' };
const level = (v) => formatQty(v, { maxDecimals: 4, minDecimals: 2 });

function useCanWrite() {
  const { user } = useAuth();
  const { resource } = useResourceMeta('benchmarks');
  return hasRole(user, resource?.writeRoles || WRITE_ROLES);
}

/** Indices and blended benchmarks that accounts are measured against. */
export function Benchmarks() {
  const navigate = useNavigate();
  const canWrite = useCanWrite();
  const [q, setQ] = useState('');
  const term = useDebounced(q.trim());
  const list = useQuery({ queryKey: ['resource', 'benchmarks', 'list', term], queryFn: () => api.get('/benchmarks', { q: term, pageSize: 500, sort: 'name' }) });

  return (
    <>
      <PageHeader
        title="Benchmarks"
        description="Market indices, and blends built from them."
        actions={
          canWrite ? (
            <LinkButton to="/r/benchmarks/new?return_to=/securities/benchmarks" variant="primary">
              Add benchmark
            </LinkButton>
          ) : null
        }
      />
      <Toolbar>
        <TextInput type="search" className="securities-search" aria-label="Search benchmarks" placeholder="Code or name" value={q} onChange={setQ} />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'code', label: 'Code', width: 180 },
          { key: 'name', label: 'Name' },
          { key: 'kind', label: 'Kind', width: 240, format: (v) => KIND_LABEL[v] || v },
        ]}
        rows={list.data?.rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/securities/benchmarks/${row.id}`)}
        empty={term ? { title: `No benchmark matches "${term}"`, description: 'Check the spelling or search by code.' } : { title: 'No benchmarks yet', description: 'Add an index first; blends are built from existing benchmarks.' }}
      />
    </>
  );
}

/** One benchmark: its values over time and, for a blend, what it is made of. */
export function BenchmarkPage() {
  const { id } = useParams();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canWrite = useCanWrite();

  const benchmark = useQuery({ queryKey: ['resource', 'benchmarks', 'row', String(id)], queryFn: () => api.get(`/benchmarks/${id}`) });
  const valuesKey = ['resource', 'benchmark-values', 'benchmark', String(id)];
  const values = useQuery({ queryKey: valuesKey, queryFn: () => api.get('/benchmark-values', { benchmark_id: id, sort: 'date', dir: 'desc', pageSize: 500 }) });
  const rows = values.data?.rows || [];

  const [date, setDate] = useState(today());
  const [value, setValue] = useState('');
  const [errors, setErrors] = useState({});

  const add = useMutation({
    mutationFn: () => api.post('/benchmark-values', { benchmark_id: Number(id), date, value }),
    onSuccess: () => {
      toast.success('Benchmark value added');
      setValue('');
      setErrors({});
      queryClient.invalidateQueries({ queryKey: valuesKey });
    },
    onError: (error) => {
      const byField = fieldErrors(error);
      setErrors(Object.keys(byField).length ? byField : { value: error.status === 409 ? 'There is already a value for this date. Delete it below first.' : errorMessage(error) });
    },
  });
  const remove = useMutation({
    mutationFn: (row) => api.del(`/benchmark-values/${row.id}`),
    onSuccess: () => {
      toast.success('Benchmark value deleted');
      queryClient.invalidateQueries({ queryKey: valuesKey });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!date) found.date = 'Enter a date.';
    if (!value) found.value = 'Enter a value.';
    setErrors(found);
    if (!Object.keys(found).length) add.mutate();
  };

  const back = { to: '/securities/benchmarks', label: 'benchmarks' };
  if (benchmark.isPending) {
    return (
      <>
        <PageHeader title="Benchmark" back={back} />
        <Spinner label="Loading benchmark" />
      </>
    );
  }
  if (benchmark.error) {
    const missing = benchmark.error.status === 404;
    return (
      <>
        <PageHeader title="Benchmark" back={back} />
        <ErrorState error={benchmark.error} title={missing ? 'This benchmark no longer exists' : 'The benchmark could not be loaded'} onRetry={missing ? undefined : benchmark.refetch} />
      </>
    );
  }

  const row = benchmark.data;
  const isBlend = row.kind === 'blend';
  return (
    <>
      <PageHeader
        title={row.name}
        back={back}
        description={`${row.code} · ${KIND_LABEL[row.kind] || row.kind}`}
        actions={canWrite ? <LinkButton to={`/r/benchmarks/${row.id}?return_to=/securities/benchmarks/${row.id}`}>Edit benchmark</LinkButton> : null}
      />
      <div className="stack-lg">
        {isBlend ? (
          <ChildTable
            resource="benchmark-components"
            parent={{ benchmark_id: row.id }}
            query={{ sort: 'valid_from', dir: 'desc' }}
            title="Component weights"
            itemLabel="component"
            footer={<p className="muted securities-foot">Components sharing a date form one composition, in force until the next date. Weights are normalised, so 60 and 40 mean the same as 0.6 and 0.4.</p>}
            empty={{ title: 'No components yet', description: 'Add the benchmarks this blend is made of and their weights. Until then the blend uses its own stored values.' }}
          />
        ) : null}
        <section aria-label="Values" className="stack">
          <h2>Values</h2>
          <SeriesChart label="Value" points={rows.map((r) => ({ date: r.date, value: r.value }))} />
          {canWrite ? (
            <form className="securities-inline" onSubmit={submit} noValidate aria-label="Add value">
              <Field label="Date" error={errors.date}>
                <DateInput value={date} onChange={setDate} />
              </Field>
              <Field label="Value" error={errors.value}>
                <NumberInput value={value} onChange={setValue} allowNegative={false} />
              </Field>
              <Button type="submit" busy={add.isPending}>
                Add value
              </Button>
            </form>
          ) : null}
          <DataTable
            columns={[
              { key: 'date', label: 'Date', format: 'date', width: 160 },
              { key: 'value', label: 'Value', align: 'right', format: level, width: 180 },
              {
                key: 'actions',
                label: '',
                align: 'right',
                render: (r) =>
                  canWrite ? (
                    <Button size="sm" variant="quiet" onClick={() => remove.mutate(r)} busy={remove.isPending && remove.variables?.id === r.id}>
                      Delete
                    </Button>
                  ) : null,
              },
            ]}
            rows={rows}
            loading={values.isPending}
            error={values.error}
            onRetry={values.refetch}
            empty={{ title: 'No values on file', description: isBlend ? 'A blend with components is worked out from them and needs no values of its own.' : 'Add the index level for each date you need returns for.' }}
          />
        </section>
      </div>
    </>
  );
}
