import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { ChildTable } from '../../crud/ChildTable.jsx';
import { useResourceMeta } from '../../crud/useResourceMeta.js';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty, today } from '../../lib/format.js';
import { Blend, ChartLine, Pencil, Plus, Scale, SearchX, Trash2 } from 'lucide-react';
import { Badge, Button, Card, DataTable, DateInput, Delta, ErrorState, Field, FilterBar, IconButton, LinkButton, MetricCard, MetricRow, NumberInput, PageHeader, SearchInput, SkeletonTable, useToast } from '../../ui';
import { SeriesChart } from './SeriesChart.jsx';
import { useDebounced, WRITE_ROLES } from './util.js';
import './securities.css';

const KIND_LABEL = { index: 'Index', blend: 'Blend of other benchmarks' };
const KIND_SHORT = { index: 'Index', blend: 'Blend' };
const kindBadge = (kind) => (kind ? <Badge tone={kind === 'blend' ? 'info' : 'neutral'} icon={kind === 'blend' ? Blend : ChartLine}>{KIND_SHORT[kind] || kind}</Badge> : '—');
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

  const add = canWrite ? (
    <LinkButton to="/r/benchmarks/new?return_to=/securities/benchmarks" variant="primary" icon={Plus}>
      Add benchmark
    </LinkButton>
  ) : null;

  return (
    <>
      <PageHeader title="Benchmarks" description="Market indices, and blends built from them, that accounts are measured against." actions={add} />
      <FilterBar aria-label="Filters">
        <SearchInput className="securities-search" aria-label="Search benchmarks" placeholder="Code or name" value={q} onChange={setQ} />
      </FilterBar>
      <DataTable
        caption="Benchmarks"
        columns={[
          { key: 'code', label: 'Code', width: 180, mono: true },
          { key: 'name', label: 'Name' },
          { key: 'kind', label: 'Kind', width: 200, format: kindBadge },
        ]}
        rows={list.data?.rows}
        loading={list.isPending}
        error={list.error}
        onRetry={list.refetch}
        onRowClick={(row) => navigate(`/securities/benchmarks/${row.id}`)}
        empty={
          term
            ? { icon: SearchX, title: `No benchmark matches "${term}"`, description: 'Check the spelling or search by code.' }
            : { icon: Scale, title: 'No benchmarks yet', description: 'Add an index first; blends are built from existing benchmarks.', action: add || undefined }
        }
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

  if (benchmark.isPending) {
    return (
      <>
        <PageHeader title="Benchmark" />
        <SkeletonTable rows={6} columns={3} label="Loading benchmark" />
      </>
    );
  }
  if (benchmark.error) {
    const missing = benchmark.error.status === 404;
    return (
      <>
        <PageHeader title="Benchmark" />
        <ErrorState error={benchmark.error} title={missing ? 'This benchmark no longer exists' : 'The benchmark could not be loaded'} onRetry={missing ? undefined : benchmark.refetch} />
      </>
    );
  }

  const row = benchmark.data;
  const isBlend = row.kind === 'blend';
  const latest = rows[0];
  const previous = rows[1];
  const change = latest && previous && Number(previous.value) ? (((Number(latest.value) - Number(previous.value)) / Number(previous.value)) * 100).toFixed(2) : null;
  const pickExtreme = (better) => rows.reduce((best, r) => (!best || better(Number(r.value), Number(best.value)) ? r : best), null);
  const high = pickExtreme((a, b) => a > b);
  const low = pickExtreme((a, b) => a < b);
  const capped = values.data && values.data.total > rows.length;
  const loading = values.isPending;
  // A blend worked out from its components has no values of its own: no figures or chart to show.
  const bare = isBlend && !loading && !rows.length;
  return (
    <>
      <PageHeader
        title={row.name}
        description={<span className="mono">{row.code}</span>}
        status={kindBadge(row.kind)}
        actions={
          canWrite ? (
            <LinkButton to={`/r/benchmarks/${row.id}?return_to=/securities/benchmarks/${row.id}`} icon={Pencil}>
              Edit benchmark
            </LinkButton>
          ) : null
        }
      />
      {bare ? null : (
        <MetricRow className="securities-metrics">
          <MetricCard
            label="Latest value"
            icon={ChartLine}
            loading={loading}
            value={latest ? level(latest.value) : '—'}
            delta={change !== null ? <Delta value={change} /> : undefined}
            hint={latest ? formatDate(latest.date) : isBlend ? 'Worked out from its components' : 'No values on file'}
          />
          <MetricCard label="High" loading={loading} value={high ? level(high.value) : '—'} hint={high ? formatDate(high.date) : undefined} />
          <MetricCard label="Low" loading={loading} value={low ? level(low.value) : '—'} hint={low ? formatDate(low.date) : undefined} />
          <MetricCard label="Values on file" loading={loading} value={formatQty(values.data?.total ?? rows.length)} hint={rows.length ? `from ${formatDate(rows[rows.length - 1].date)}${capped ? ` (latest ${rows.length} shown)` : ''}` : undefined} />
        </MetricRow>
      )}
      <div className="stack">
        {bare ? null : <SeriesChart title="Value over time" label="Value" loading={loading} points={rows.map((r) => ({ date: r.date, value: r.value }))} />}
        {isBlend ? (
          <ChildTable
            resource="benchmark-components"
            parent={{ benchmark_id: row.id }}
            query={{ sort: 'valid_from', dir: 'desc' }}
            title="Component weights"
            itemLabel="component"
            footer={<p className="securities-tablefoot">Components sharing a date form one composition, in force until the next date. Weights are normalised, so 60 and 40 mean the same as 0.6 and 0.4.</p>}
            empty={{ icon: Blend, title: 'No components yet', description: 'Add the benchmarks this blend is made of and their weights. Until then the blend uses its own stored values.' }}
          />
        ) : null}
        <Card title="Values" description={isBlend ? 'A blend with components is worked out from them and needs no values of its own.' : 'The index level on each date you need returns for.'} flush>
          {canWrite ? (
            <form className="securities-addrow" onSubmit={submit} noValidate aria-label="Add value">
              <Field label="Date" error={errors.date} className="securities-addrow__field">
                <DateInput value={date} onChange={setDate} />
              </Field>
              <Field label="Value" error={errors.value} className="securities-addrow__field">
                <NumberInput value={value} onChange={setValue} allowNegative={false} />
              </Field>
              <Button type="submit" icon={Plus} busy={add.isPending} className="securities-addrow__btn">
                Add value
              </Button>
            </form>
          ) : null}
          <DataTable
            caption="Benchmark values"
            frame={false}
            columns={[
              { key: 'date', label: 'Date', format: 'date', width: 180 },
              { key: 'value', label: 'Value', align: 'right', format: level, width: 180 },
              { key: 'spacer', label: '', render: () => '' },
            ]}
            rows={rows}
            loading={values.isPending}
            error={values.error}
            onRetry={values.refetch}
            rowActions={canWrite ? (r) => <IconButton icon={Trash2} size="sm" disabled={remove.isPending} onClick={() => remove.mutate(r)} label={`Delete the value of ${formatDate(r.date)}`} /> : undefined}
            empty={{ icon: ChartLine, title: 'No values on file', description: isBlend ? 'A blend with components is worked out from them and needs no values of its own.' : 'Add the index level for each date you need returns for.' }}
          />
        </Card>
      </div>
    </>
  );
}
