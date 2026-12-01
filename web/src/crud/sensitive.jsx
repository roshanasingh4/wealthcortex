// Sensitive fields: tax ids, bank account numbers, demat / custody client ids, KYC references
// and dates of birth. The server marks them `sensitive: true` in the resource definition.
//
// What the server sends:
//   lists and lookups   text masked to the last four characters ("••••••234F"), dates null
//   GET /<resource>/:id the full value for a user who may edit the resource, otherwise the same mask
//
// What the frontend must do, all of it here:
//   - never fill an edit form from a list row: fetch the record first (`fetchFullRow`);
//   - never send a masked value or a hidden date back: `withoutUnchangedSensitive` drops every
//     sensitive field the user did not change from the body (PUT is a partial update);
//   - show the mask in mono, with "Reveal" only where the record route gives this user the
//     full value (`<SensitiveValue>`); never sort or filter on these columns.
import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { api, errorMessage } from '../lib/api.js';
import { formatDate } from '../lib/format.js';
import { Spinner } from '../ui/feedback.jsx';

export const MASK_CHAR = '•';

export const isMasked = (value) => typeof value === 'string' && value.includes(MASK_CHAR);

export const isSensitive = (field) => Boolean(field && field.sensitive);

const blank = (v) => v === null || v === undefined || v === '';
const same = (a, b) => (blank(a) && blank(b)) || String(a ?? '') === String(b ?? '');

/** The server's mask, for a full value this user was sent: 'ABCDE1234F' → '••••••234F'. */
export function maskValue(value, keep = 4) {
  if (blank(value)) return '';
  const text = String(value);
  if (text.length <= keep) return MASK_CHAR.repeat(Math.max(4, text.length));
  return MASK_CHAR.repeat(Math.min(8, text.length - keep)) + text.slice(-keep);
}

/** The full record behind a list row: the only thing an edit form may be filled from. */
export const fetchFullRow = (resource, id, options) => api.get(`/${resource}/${id}`, undefined, options);

/**
 * The body to send for an update: sensitive fields the user left as they were loaded are
 * removed, so a mask or a hidden (null) date of birth can never overwrite the stored value.
 * `original` is the row the form was filled from. For a new row nothing is removed.
 */
export function withoutUnchangedSensitive(fields, body, original) {
  if (!original) return body;
  const out = { ...body };
  for (const field of fields) {
    if (!isSensitive(field) || !(field.name in out)) continue;
    if (same(out[field.name], original[field.name])) delete out[field.name];
  }
  return out;
}

/** `{ [field]: message }` for sensitive values that still hold mask characters after being changed. */
export function maskedValueErrors(fields, body) {
  const errors = {};
  for (const field of fields) {
    if (isSensitive(field) && isMasked(body[field.name])) errors[field.name] = `Enter the full ${(field.label || field.name).toLowerCase()}, without the dots.`;
  }
  return errors;
}

/** Help text under a sensitive field for a user who is shown the mask only. */
export function hiddenHelp(field, value) {
  if (!isSensitive(field)) return undefined;
  if (field.type === 'date') return blank(value) ? 'Hidden for your role.' : undefined;
  return isMasked(value) ? 'Your role sees the last four characters only.' : undefined;
}

/**
 * A sensitive value in a table cell or a key-value list: the mask in mono, and for users the
 * record route gives the full value to, a small Reveal button that fetches it.
 *
 * <SensitiveValue resource="owners" id={row.id} field={field} value={row.tax_id} canReveal={canWrite} />
 *
 * `value` is what the server sent: a mask (or null for a hidden date) from a list, or the full
 * value from a record route. A full value is masked on screen too until it is revealed, with
 * no request. Without `canReveal` only the mask is drawn. The revealed value lives in this
 * component only and is dropped when hidden.
 */
export function SensitiveValue({ resource, id, field, value, canReveal = false }) {
  const [state, setState] = useState({ status: 'masked', full: null, error: null });
  const isDate = field.type === 'date';
  const name = (field.label || field.name).toLowerCase();

  // A text value that is empty in the list is empty: there is nothing to reveal.
  if (!isDate && blank(value)) return <span className="wc-sensitive wc-sensitive--none">—</span>;

  // The server already trusted this user with the value: show it without asking again.
  const held = !blank(value) && !isMasked(value);

  const reveal = async (event) => {
    event.stopPropagation();
    if (held) {
      setState({ status: 'shown', full: value, error: null });
      return;
    }
    setState({ status: 'loading', full: null, error: null });
    try {
      const row = await fetchFullRow(resource, id);
      setState({ status: 'shown', full: row ? row[field.name] : null, error: null });
    } catch (error) {
      setState({ status: 'masked', full: null, error: errorMessage(error) });
    }
  };
  const hide = (event) => {
    event.stopPropagation();
    setState({ status: 'masked', full: null, error: null });
  };

  const shown = state.status === 'shown';
  let text;
  if (shown) text = blank(state.full) ? '—' : isDate ? formatDate(state.full) : String(state.full);
  else text = isDate ? 'Hidden' : held ? maskValue(value) : value;

  return (
    <span className="wc-sensitive" onClick={(event) => event.stopPropagation()}>
      <span className={isDate ? (shown ? 'wc-sensitive__value' : 'wc-sensitive__value wc-sensitive__value--hidden') : 'wc-sensitive__value mono'} title={state.error || undefined}>
        {text}
      </span>
      {canReveal || held ? (
        <button
          type="button"
          className="wc-sensitive__toggle"
          onClick={shown ? hide : reveal}
          disabled={state.status === 'loading'}
          aria-label={shown ? `Hide ${name}` : `Reveal ${name}`}
          aria-pressed={shown}
          title={state.error ? `Could not reveal: ${state.error}` : shown ? 'Hide' : 'Reveal'}
        >
          {state.status === 'loading' ? <Spinner size="sm" hideLabel label="Loading" /> : shown ? <EyeOff size={12} strokeWidth={1.75} aria-hidden="true" /> : <Eye size={12} strokeWidth={1.75} aria-hidden="true" />}
          <span>{shown ? 'Hide' : 'Reveal'}</span>
        </button>
      ) : null}
    </span>
  );
}
