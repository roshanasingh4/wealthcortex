// Turns an audit row's `before` / `after` snapshots into the list of fields to show.

// Stamps that change on every write and are already shown as "when" and "who".
const NOISE = new Set(['updated_at', 'updated_by']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const blank = (v) => v === null || v === undefined;

// Key order must not make two equal objects look different.
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function sameValue(a, b) {
  if (blank(a) && blank(b)) return true;
  return stable(a) === stable(b);
}

/**
 * `{ kind, changes }` where kind is
 *   'create'  there is no before: every recorded field with its new value
 *   'delete'  there is no after: every recorded field with its last value
 *   'update'  both: only the fields whose value differs
 *   'none'    neither was recorded (for example a password reset)
 * and changes is `[{ field, before, after }]`.
 */
export function diffAudit(before, after) {
  const b = isObject(before) ? before : null;
  const a = isObject(after) ? after : null;
  if (!b && !a) return { kind: 'none', changes: [] };
  if (!b) {
    return { kind: 'create', changes: Object.keys(a).filter((f) => !blank(a[f]) && !NOISE.has(f)).map((field) => ({ field, before: undefined, after: a[field] })) };
  }
  if (!a) {
    return { kind: 'delete', changes: Object.keys(b).filter((f) => !blank(b[f]) && !NOISE.has(f)).map((field) => ({ field, before: b[field], after: undefined })) };
  }
  const fields = [...new Set([...Object.keys(b), ...Object.keys(a)])];
  return {
    kind: 'update',
    changes: fields.filter((f) => !NOISE.has(f) && !sameValue(b[f], a[f])).map((field) => ({ field, before: b[field], after: a[field] })),
  };
}

/** A recorded value as text for the comparison. */
export function displayValue(value) {
  if (blank(value) || value === '') return '—';
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (Array.isArray(value)) return value.length ? value.map((v) => (isObject(v) || Array.isArray(v) ? JSON.stringify(v) : String(v))).join(', ') : '—';
  if (isObject(value)) return JSON.stringify(value);
  return String(value);
}
