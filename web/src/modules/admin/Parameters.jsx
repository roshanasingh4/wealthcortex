import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { humanize } from '../../lib/format.js';
import { Checkbox, DateInput, EmptyState, ErrorState, NumberInput, PageHeader, Select, Spinner, TextInput, useToast } from '../../ui';
import './admin.css';

/** `[{ value, label }]` from whatever shape the parameter's options were stored in. */
function selectOptions(options, current) {
  const list = Array.isArray(options) ? options.map((o) => (o !== null && typeof o === 'object' ? { value: String(o.value), label: o.label ?? humanize(o.value) } : { value: String(o), label: humanize(o) })) : [];
  if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: humanize(current) });
  return list;
}

function ParameterRow({ parameter, canEdit }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const stored = parameter.value ?? '';
  const [draft, setDraft] = useState(stored);
  const [error, setError] = useState('');
  const labelId = `admin-param-${parameter.id}`;

  // What was last sent, so Enter followed by the blur it causes saves only once.
  const sent = useRef(stored);

  useEffect(() => {
    setDraft(stored);
    sent.current = stored;
  }, [stored]);

  const save = useMutation({
    mutationFn: (value) => api.put(`/parameters/${parameter.id}`, { value }),
    onSuccess: (saved, value) => {
      setError('');
      // Put the saved row in the list at once so the editor does not flicker back.
      queryClient.setQueryData(['admin', 'parameters'], (data) => (data && Array.isArray(data.rows) ? { ...data, rows: data.rows.map((r) => (r.id === parameter.id ? { ...r, ...(saved || {}), value: saved && saved.value !== undefined ? saved.value : value } : r)) } : data));
      queryClient.invalidateQueries({ queryKey: ['resource', 'parameters'] });
      toast.success('Saved');
    },
    onError: (err) => {
      sent.current = stored;
      // The server checks the value against the parameter's type; its message says what is wrong ("Must be a whole number").
      setError(errorMessage(err));
    },
  });

  const commit = (value) => {
    const next = String(value).trim();
    if (next === sent.current) return;
    sent.current = next;
    save.mutate(next);
  };

  const common = { 'aria-labelledby': labelId, 'aria-invalid': error ? true : undefined, disabled: !canEdit || save.isPending };
  const typing = {
    ...common,
    value: draft,
    onChange: (value) => {
      setDraft(value);
      setError('');
    },
    onBlur: () => commit(draft),
    onKeyDown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit(draft);
      } else if (e.key === 'Escape' && draft !== stored) {
        e.stopPropagation();
        setDraft(stored);
        setError('');
      }
    },
  };
  // Choices save the moment they are made; there is nothing to finish typing.
  const choose = (value) => {
    setDraft(value);
    commit(value);
  };

  let editor;
  const options = parameter.data_type === 'select' ? selectOptions(parameter.options, stored) : [];
  switch (parameter.data_type) {
    case 'boolean':
      editor = <Checkbox {...common} checked={draft === 'true'} onChange={(checked) => choose(checked ? 'true' : 'false')} />;
      break;
    case 'integer':
      editor = <NumberInput {...typing} integer />;
      break;
    case 'decimal':
      editor = <NumberInput {...typing} />;
      break;
    case 'date':
      editor = <DateInput {...typing} />;
      break;
    case 'select':
      editor = options.length > 1 ? <Select {...common} value={draft} options={options} onChange={choose} /> : <TextInput {...typing} />;
      break;
    default:
      editor = <TextInput {...typing} />;
  }

  return (
    <li className="admin-params__row">
      <div className="admin-params__label">
        <span id={labelId}>{parameter.description || humanize(parameter.key)}</span>
        {parameter.description ? <span className="admin-params__key">{humanize(parameter.key)}</span> : null}
      </div>
      <div className={['admin-params__editor', parameter.data_type === 'boolean' && 'admin-params__editor--box'].filter(Boolean).join(' ')}>
        {editor}
        {error ? (
          <p className="admin-params__error" role="alert">
            Not saved. {error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/** System parameters by area, each edited in place. */
export function Parameters() {
  const { user } = useAuth();
  const canEdit = hasRole(user, 'admin');
  const parameters = useQuery({
    queryKey: ['admin', 'parameters'],
    queryFn: () => api.get('/parameters', { pageSize: 500, sort: 'category', dir: 'asc' }),
  });

  const groups = useMemo(() => {
    const byArea = new Map();
    for (const row of parameters.data?.rows || []) {
      const area = row.category || 'General';
      if (!byArea.has(area)) byArea.set(area, []);
      byArea.get(area).push(row);
    }
    return [...byArea.entries()].map(([area, rows]) => ({ area, rows: [...rows].sort((a, b) => a.id - b.id) }));
  }, [parameters.data]);

  const header = (
    <PageHeader
      title="Parameters"
      description={canEdit ? 'Settings that apply to the whole firm. A change is saved when you leave the field or press Enter, and takes effect at once.' : 'Settings that apply to the whole firm. Only an administrator can change them.'}
    />
  );

  if (parameters.isPending) {
    return (
      <>
        {header}
        <Spinner label="Loading parameters" />
      </>
    );
  }
  if (parameters.error) {
    return (
      <>
        {header}
        <ErrorState error={parameters.error} title="The parameters could not be loaded" onRetry={parameters.refetch} />
      </>
    );
  }
  if (!groups.length) {
    return (
      <>
        {header}
        <EmptyState title="No parameters are defined" description="Parameters are created when the database is set up. Run the migrations, then reload this page." />
      </>
    );
  }

  return (
    <>
      {header}
      <div className="admin-params stack-lg">
        {groups.map(({ area, rows }) => {
          const headingId = `admin-params-${area.toLowerCase().replace(/\W+/g, '-')}`;
          return (
            <section key={area} aria-labelledby={headingId}>
              <h2 id={headingId}>{area}</h2>
              <ul className="admin-params__list">
                {rows.map((parameter) => (
                  <ParameterRow key={parameter.id} parameter={parameter} canEdit={canEdit} />
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </>
  );
}
