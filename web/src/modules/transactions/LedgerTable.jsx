import { Fragment } from 'react';
import { formatDate, formatMoney, formatPct, formatQty, humanize, signClass, EMPTY } from '../../lib/format.js';
import { EmptyState, ErrorState, SkeletonTable, cx } from '../../ui';
import './transactions.css';
import { sum } from './lib/decimal.js';
import { toCsv } from './lib/csv.js';

const NUMERIC = new Set(['money', 'quantity', 'price', 'integer', 'percent']);

const blank = (v) => v === null || v === undefined || v === '';

/** Formats one value by the column type the server declared. */
export function formatByType(value, type) {
  if (blank(value)) return EMPTY;
  switch (type) {
    case 'money':
      return formatMoney(value);
    case 'quantity':
      return formatQty(value);
    case 'price':
      return formatQty(value, { minDecimals: 2 });
    case 'integer':
      return formatQty(value, { maxDecimals: 0 });
    case 'percent':
      return formatPct(value);
    case 'date':
      return formatDate(value);
    default:
      return String(value);
  }
}

/**
 * Works out how rows fall into groups. Three shapes are understood without help:
 *   rows carry `group` and `groups` carry `key`          (holdings)
 *   `groups` carry account_id, or account_id + security_id (bank book, ledgers)
 *   rows carry `section` and there is no `groups` list     (profit and loss, balance sheet)
 * `options.group` overrides any part: { keyOfRow, keyOfGroup, label, opening, closing }.
 */
function buildGroups(data, columns, options) {
  const rows = data.rows || [];
  const custom = options.group || {};
  let list = data.groups;
  let keyOfRow = custom.keyOfRow;
  let keyOfGroup = custom.keyOfGroup;
  let label = custom.label;
  let closing = custom.closing;

  if (!Array.isArray(list) || !list.length) {
    const by = custom.by || (rows.length && rows[0].section !== undefined ? 'section' : null);
    if (!by) return null;
    const seen = [];
    for (const row of rows) if (!seen.includes(row[by])) seen.push(row[by]);
    const money = columns.filter((c) => c.type === 'money');
    list = seen.map((key) => {
      const members = rows.filter((row) => row[by] === key);
      return { key, label: humanize(key), ...Object.fromEntries(money.map((c) => [c.key, sum(members, c.key)])) };
    });
    keyOfRow = keyOfRow || ((row) => row[by]);
    keyOfGroup = keyOfGroup || ((g) => g.key);
  } else if (list[0].key !== undefined && (!rows.length || rows[0].group !== undefined)) {
    keyOfRow = keyOfRow || ((row) => row.group);
    keyOfGroup = keyOfGroup || ((g) => g.key);
  } else {
    const bySecurity = list[0].security_id !== undefined;
    const key = (o) => (bySecurity ? `${o.account_id}:${o.security_id}` : String(o.account_id));
    keyOfRow = keyOfRow || key;
    keyOfGroup = keyOfGroup || key;
    label = label || ((g) => [[g.account_code, g.account_name].filter(Boolean).join(' - '), bySecurity ? g.security_name : null].filter(Boolean).join(' · '));
  }
  label = label || ((g) => g.label ?? humanize(g.key));
  // By default a group's closing line shows whatever the group carries under a column's own key.
  closing = closing || ((g) => Object.fromEntries(columns.filter((c) => NUMERIC.has(c.type) && !blank(g[c.key])).map((c) => [c.key, g[c.key]])));

  return list.map((g) => {
    const key = keyOfGroup(g);
    return { key, label: label(g), rows: rows.filter((row) => keyOfRow(row) === key), opening: custom.opening ? custom.opening(g) : null, closing: closing(g), source: g };
  });
}

/** Where the label of a summary line goes: the first plain text column, else the first that is not a figure. */
function labelColumn(columns) {
  const text = columns.findIndex((c) => !c.type);
  if (text !== -1) return text;
  return Math.max(0, columns.findIndex((c) => !NUMERIC.has(c.type)));
}

function visibleColumns(data, options) {
  const hide = new Set(options.hide || []);
  return (options.columns || data.columns || []).filter((c) => !hide.has(c.key));
}

/**
 * Renders a book in the shape every accounting route returns:
 * `{ columns: [{ key, label, type? }], rows, totals, groups? }`, in the same frame as
 * DataTable: sticky header, group heading rows, opening and subtotal lines, totals.
 *
 * <LedgerTable data={query.data} loading={query.isPending} error={query.error} onRetry={query.refetch}
 *              options={{ signed: ['gain'], totals: { label: 'Total', values: (t) => ({ gain: t.gain }) } }} />
 *
 * options
 *   columns      replace the server's columns. A column may carry `title`: the full name of a
 *                shortened heading, shown as its tooltip and read out in its place
 *   hide         column keys to leave out (for example the one the rows are grouped by)
 *   signed       column keys coloured by sign (gains and losses)
 *   format       { key: (value, row) => node } for columns that need their own wording
 *   group        { by, keyOfRow, keyOfGroup, label, opening, closing }; see buildGroups.
 *                `opening(group)` and `closing(group)` return { columnKey: value } for the
 *                "Opening balance" and subtotal lines of a group
 *   openingLabel, closingLabel   text of those lines (default 'Opening balance', 'Subtotal')
 *   totals       { label, values: (totals, data) => ({ columnKey: value }) }. Without it,
 *                totals whose names match column keys are shown
 *   lines        (data) => [{ label, values: { columnKey: value }, strong? }] extra lines under the totals
 * onRowClick     (row) => void
 * empty          { icon, title, description, action }
 * maxHeight      caps the scrolling area ('none' lets the table grow with the page)
 * frame          false drops the border, for a table inside a <Card flush>
 * density        'default' | 'compact'
 * className      on the frame, for a book that tunes its own columns (see portfolio.css)
 */
export function LedgerTable({ data, options = {}, loading = false, error = null, onRetry, onRowClick, empty, caption, maxHeight, frame = true, density = 'default', className }) {
  const frameClass = cx('transactions-ledger', !frame && 'transactions-ledger--bare', density === 'compact' && 'transactions-ledger--compact', className);
  if (error) {
    return (
      <div className={cx(frameClass, 'transactions-ledger--state')}>
        <ErrorState error={error} onRetry={onRetry} compact />
      </div>
    );
  }
  if (loading && !data) return <SkeletonTable rows={8} columns={5} label="Loading rows" />;
  const safe = data || { columns: [], rows: [] };
  const columns = visibleColumns(safe, options);
  const rows = safe.rows || [];
  const groups = buildGroups(safe, columns, options);
  const signed = new Set(options.signed || []);
  const formats = options.format || {};
  const hasContent = rows.length || (groups && groups.some((g) => g.opening));
  if (!hasContent) {
    const e = empty || {};
    return (
      <div className={cx(frameClass, 'transactions-ledger--state')}>
        <EmptyState compact icon={e.icon} title={e.title || 'Nothing to show for this period'} description={e.description || 'Change the dates or the coverage in the bar at the top.'} action={e.action} />
      </div>
    );
  }

  const align = (c) => (NUMERIC.has(c.type) ? 'is-num' : undefined);
  const cellOf = (c, row) => (formats[c.key] ? formats[c.key](row[c.key], row) : formatByType(row[c.key], c.type));
  const labelAt = labelColumn(columns);

  // A summary line: a label in the first text column and values under their own columns.
  const line = (key, label, values, className) => (
    <tr key={key} className={className}>
      {columns.map((c, index) => {
        const value = values ? values[c.key] : undefined;
        const has = !blank(value);
        const isLabel = index === labelAt && !has;
        // A long label ("Closing balance: AC001 - Sample account") runs over the empty cells beside it
        // instead of stretching its own column for every row of the book.
        const next = columns[index + 1];
        const spills = isLabel && Boolean(next) && blank(values ? values[next.key] : undefined);
        return (
          <td key={c.key} className={cx(align(c), spills && 'is-spill', has && signed.has(c.key) && signClass(value)) || undefined}>
            {isLabel ? spills ? <span className="transactions-ledger__spill">{label}</span> : label : has ? formatByType(value, c.type) : null}
          </td>
        );
      })}
    </tr>
  );

  const body = (list) =>
    list.map((row, index) => {
      const clickable = Boolean(onRowClick);
      return (
        <tr
          key={row.id ?? row.txn_id ?? row.lot_id ?? row.closure_id ?? `${row.code ?? ''}-${index}`}
          className={clickable ? 'is-clickable' : undefined}
          tabIndex={clickable ? 0 : undefined}
          onClick={clickable ? (e) => !e.target.closest('a, button') && onRowClick(row) : undefined}
          onKeyDown={clickable ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(row) : undefined}
        >
          {columns.map((c) => (
            <td key={c.key} className={cx(align(c), signed.has(c.key) && signClass(row[c.key])) || undefined}>
              {cellOf(c, row)}
            </td>
          ))}
        </tr>
      );
    });

  const totals = safe.totals || {};
  const totalValues = options.totals?.values ? options.totals.values(totals, safe) : Object.fromEntries(columns.filter((c) => NUMERIC.has(c.type) && !blank(totals[c.key])).map((c) => [c.key, totals[c.key]]));
  const showTotals = options.totals !== false && Object.keys(totalValues || {}).length > 0;
  const lines = options.lines ? options.lines(safe) : [];
  const wrapStyle = maxHeight ? { maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight } : undefined;

  return (
    // The first column stays put when a wide book scrolls sideways; the rule beside it shows only then.
    <div className={frameClass} style={wrapStyle} aria-busy={loading || undefined} onScroll={(e) => e.currentTarget.classList.toggle('is-scrolled-x', e.currentTarget.scrollLeft > 0)}>
      <table className={cx('transactions-ledger__table', loading && 'is-refreshing')}>
        {caption ? <caption className="visually-hidden">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={align(c)} title={c.title || undefined} aria-label={c.title || undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups
            ? groups.map((g) => (
                <Fragment key={g.key}>
                  <tr className="transactions-ledger__group">
                    <th scope="colgroup" colSpan={columns.length}>
                      <span className="transactions-ledger__grouplabel">{g.label}</span>
                    </th>
                  </tr>
                  {g.opening ? line(`${g.key}-open`, options.openingLabel || 'Opening balance', g.opening, 'transactions-ledger__opening') : null}
                  {body(g.rows)}
                  {line(`${g.key}-close`, `${options.closingLabel || 'Subtotal'}: ${g.label}`, g.closing, 'transactions-ledger__subtotal')}
                </Fragment>
              ))
            : body(rows)}
        </tbody>
        {showTotals || lines.length ? (
          <tfoot>
            {showTotals ? line('totals', options.totals?.label || 'Total', totalValues, 'transactions-ledger__total') : null}
            {lines.map((l, index) => line(`line-${index}`, l.label, l.values, l.strong ? 'transactions-ledger__total' : 'transactions-ledger__line'))}
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

/**
 * The same book as CSV text: the visible columns, every row, then the totals and
 * any extra lines. Values are written unformatted.
 */
export function ledgerCsv(data, options = {}) {
  const safe = data || { columns: [], rows: [] };
  const columns = visibleColumns(safe, { ...options, hide: [] });
  const numeric = (c) => NUMERIC.has(c.type);
  const firstText = labelColumn(columns);
  const asLine = (label, values) => columns.map((c, index) => (!blank(values?.[c.key]) ? values[c.key] : index === firstText ? label : ''));
  const totals = safe.totals || {};
  const totalValues = options.totals?.values ? options.totals.values(totals, safe) : Object.fromEntries(columns.filter((c) => numeric(c) && !blank(totals[c.key])).map((c) => [c.key, totals[c.key]]));
  const extra = [];
  if (options.totals !== false && Object.keys(totalValues || {}).length) extra.push(asLine(options.totals?.label || 'Total', totalValues));
  for (const l of options.lines ? options.lines(safe) : []) extra.push(asLine(l.label, l.values));
  return toCsv(columns, safe.rows || [], extra);
}
