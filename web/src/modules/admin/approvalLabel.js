import { EMPTY, formatDate, formatDateTime } from '../../lib/format.js';

// A date ('2026-03-31') or a timestamp ('2026-03-31T00:00:00.000Z', '2026-03-31 14:05:00+05:30') inside other text.
const ISO = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?/g;
const MIDNIGHT = /^.{10}[T ]00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * The label of a record waiting for approval, as shown to a person. The server sends dates inside a label as
 * 'YYYY-MM-DD'; they are shown the way every other date in the app is ('31 Mar 2026'). A date that arrives as a
 * timestamp at midnight is a date; any other timestamp is shown with its time.
 *
 *   approvalLabel('Cash dividend, Northfield Industries, 2026-03-31') → 'Cash dividend, Northfield Industries, 31 Mar 2026'
 */
export function approvalLabel(label) {
  if (label === null || label === undefined) return '';
  return String(label).replace(ISO, (found) => {
    const shown = found.length === 10 || MIDNIGHT.test(found) ? formatDate(found) : formatDateTime(found.replace(' ', 'T'));
    return shown === EMPTY ? found : shown;
  });
}
