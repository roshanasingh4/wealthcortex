import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { humanize } from '../../lib/format.js';
import { BarChart3, BookOpen, Building2, Check, CirclePlay, FileText, Landmark, Receipt, ShieldCheck, ShoppingCart, SlidersHorizontal } from 'lucide-react';
import { Card, DateInput, EmptyState, ErrorState, NumberInput, PageHeader, Select, SkeletonText, Switch, Textarea, TextInput, cx } from '../../ui';
import './admin.css';

/** How long the "Saved" mark stays beside a control. */
const SAVED_MS = 2500;

/** `[{ value, label }]` from whatever shape the parameter's options were stored in. */
function selectOptions(options, current) {
  const list = Array.isArray(options) ? options.map((o) => (o !== null && typeof o === 'object' ? { value: String(o.value), label: o.label ?? humanize(o.value) } : { value: String(o), label: humanize(o) })) : [];
  if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: humanize(current) });
  return list;
}

function ParameterRow({ parameter, canEdit }) {
  const queryClient = useQueryClient();
  const stored = parameter.value ?? '';
  const [draft, setDraft] = useState(stored);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef(null);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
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
      // Said beside the control, where the eye already is, rather than in a toast.
      setSaved(true);
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), SAVED_MS);
    },
    onError: (err) => {
      setSaved(false);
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
  const long = parameter.data_type === 'text' && String(stored).length > 60;
  switch (parameter.data_type) {
    case 'boolean':
      editor = <Switch {...common} checked={draft === 'true'} onChange={(checked) => choose(checked ? 'true' : 'false')} />;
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
      // A paragraph (a disclaimer, a footer) gets room to be read; Enter adds a line there, so it saves on leaving.
      editor = long ? <Textarea {...typing} onKeyDown={(e) => e.key === 'Escape' && typing.onKeyDown(e)} rows={4} /> : <TextInput {...typing} />;
  }

  const compact = parameter.data_type === 'boolean';
  return (
    <li className={cx('admin-param', long && 'admin-param--wide')}>
      <div className="admin-param__label">
        <span id={labelId}>{parameter.description || humanize(parameter.key)}</span>
        {parameter.description ? <span className="admin-param__key">{parameter.key}</span> : null}
      </div>
      <div className={cx('admin-param__editor', compact && 'admin-param__editor--inline')}>
        <span className="admin-param__state" aria-live="polite">
          {saved && !error ? (
            <span className="admin-param__saved">
              <Check size={12} strokeWidth={2.25} aria-hidden="true" />
              Saved
            </span>
          ) : null}
        </span>
        {editor}
        {error ? (
          <p className="admin-param__error" role="alert">
            Not saved. {error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

const AREA_ICONS = { General: Building2, Accounting: BookOpen, Compliance: ShieldCheck, Fees: Receipt, Funds: Landmark, Performance: BarChart3, Processing: CirclePlay, Reports: FileText, Trading: ShoppingCart };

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
      description={canEdit ? 'Settings for the whole firm. A change saves when you leave the field or press Enter, and applies at once.' : 'Settings for the whole firm. Only an administrator can change them.'}
    />
  );

  if (parameters.isPending) {
    return (
      <>
        {header}
        <div className="admin-params" role="status">
          <span className="visually-hidden">Loading parameters</span>
          {[3, 2].map((n, i) => (
            <Card key={i} padded aria-hidden="true">
              <SkeletonText lines={n + 1} />
            </Card>
          ))}
        </div>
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
        <EmptyState icon={SlidersHorizontal} title="No parameters are defined" description="Parameters are created when the database is set up. Run the migrations, then reload this page." />
      </>
    );
  }

  return (
    <>
      {header}
      <div className="admin-params">
        {groups.map(({ area, rows }) => (
          <Card key={area} title={area} icon={AREA_ICONS[area] || SlidersHorizontal} description={rows.length === 1 ? '1 setting' : `${rows.length} settings`} flush>
            <ul className="admin-params__list">
              {rows.map((parameter) => (
                <ParameterRow key={parameter.id} parameter={parameter} canEdit={canEdit} />
              ))}
            </ul>
          </Card>
        ))}
      </div>
    </>
  );
}
