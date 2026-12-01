import { ResourceControl } from '../../crud/ResourceForm.jsx';
import { formatDate } from '../../lib/format.js';
import { Field, FormGrid } from '../../ui';

const DEFAULT_NAMES = {
  processing_date: 'the processing date',
  month_start: 'the start of the month',
  fy_start: 'the start of the financial year',
  year_ago: 'one year earlier',
};

/** Starting form values for a report: what the query string (or a saved pack item) holds, else blank. */
export function initialParams(params, source = {}) {
  const values = {};
  for (const p of params || []) {
    const raw = typeof source.get === 'function' ? source.get(p.name) : source[p.name];
    if (p.type === 'boolean') values[p.name] = raw === true || raw === 'true' || raw === '1';
    else if (p.type === 'ref') values[p.name] = raw === null || raw === undefined || raw === '' ? null : Number(raw);
    else if (raw !== null && raw !== undefined && raw !== '') values[p.name] = String(raw);
    else values[p.name] = p.type === 'date' || p.default === null || p.default === undefined ? '' : String(p.default);
  }
  return values;
}

/** The line under a date field saying what an empty value means. */
export function defaultHint(param, defaults, override) {
  if (param.type !== 'date' || !param.default) return param.help;
  if (override) return `Leave empty to use ${formatDate(override)}, the date in the bar at the top.`;
  const resolved = defaults?.[param.default] ?? (/^\d{4}-\d{2}-\d{2}$/.test(param.default) ? param.default : null);
  if (!resolved) return param.help;
  const name = DEFAULT_NAMES[param.default];
  return `Leave empty to use ${formatDate(resolved)}${name ? `, ${name}` : ''}.`;
}

/**
 * A form generated from a report definition's `params` (the same field format as CRUD resources).
 * `asOf` is the date chosen in the context bar; it stands in for an empty "as of" field.
 */
export function ParamForm({ params, values, onChange, errors = {}, defaults, asOf, columns = 3, disabled = false }) {
  if (!params?.length) return <p className="reports-quiet">This report has no parameters.</p>;
  return (
    <FormGrid columns={columns}>
      {params.map((p) => {
        const field = { ...p, required: p.required && !p.default };
        const control = (
          <ResourceControl
            field={p.type === 'select' ? { ...field, required: Boolean(p.required) } : field}
            value={values[p.name]}
            onChange={(value) => onChange({ ...values, [p.name]: value })}
            disabled={disabled}
          />
        );
        if (p.type === 'boolean') return <Field key={p.name} error={errors[p.name]} help={p.help}>{control}</Field>;
        return (
          <Field key={p.name} label={p.label} required={field.required} error={errors[p.name]} help={defaultHint(p, defaults, p.name === 'as_of' ? asOf : null)}>
            {control}
          </Field>
        );
      })}
    </FormGrid>
  );
}
