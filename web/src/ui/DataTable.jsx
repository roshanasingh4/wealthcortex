import { formatDate, formatDateTime, formatMoney, formatPct, formatQty, signClass, EMPTY } from '../lib/format.js';
import { EmptyState, ErrorState, Spinner, StatusBadge } from './feedback.jsx';
import './datatable.css';

const NAMED_FORMATS = {
  money: (v) => formatMoney(v),
  qty: (v) => formatQty(v),
  pct: (v) => formatPct(v),
  date: (v) => formatDate(v),
  datetime: (v) => formatDateTime(v),
  boolean: (v) => (v === null || v === undefined ? EMPTY : v ? 'Yes' : 'No'),
  status: (v) => (v ? <StatusBadge status={v} /> : EMPTY),
};
const NUMERIC = new Set(['money', 'qty', 'pct']);

function alignOf(column) {
  if (column.align) return column.align;
  return typeof column.format === 'string' && NUMERIC.has(column.format) ? 'right' : 'left';
}

function cell(column, row) {
  if (column.render) return column.render(row);
  const value = row[column.key];
  if (typeof column.format === 'function') return column.format(value, row);
  if (column.format && NAMED_FORMATS[column.format]) return NAMED_FORMATS[column.format](value);
  return value === null || value === undefined || value === '' ? EMPTY : String(value);
}

function keyOf(row, rowKey, index) {
  if (typeof rowKey === 'function') return rowKey(row);
  return row[rowKey] ?? index;
}

/**
 * The table every list in the product uses.
 *
 * <DataTable
 *   columns={[
 *     { key: 'code', label: 'Code', width: 120, sortable: true },
 *     { key: 'name', label: 'Name', sortable: true },
 *     { key: 'market_value', label: 'Market value', format: 'money' },
 *     { key: 'gain', label: 'Gain', format: 'money', signed: true },
 *     { key: 'status', label: 'Status', format: 'status' },
 *     { key: 'actions', label: '', render: (row) => <Button size="sm">Reverse</Button> },
 *   ]}
 *   rows={data?.rows}
 *   loading={isLoading} error={error} onRetry={refetch}
 *   sort={{ key: 'name', dir: 'asc' }} onSort={(key, dir) => ...}
 *   onRowClick={(row) => navigate(`/r/brokers/${row.id}`)}
 *   totals={{ name: 'Total', market_value: data?.total_market_value }}
 *   empty={{ title: 'No holdings on this date', description: 'Pick a later as-of date.' }}
 * />
 *
 * Column keys: key, label, align ('left' | 'right' | 'center'), width (px or CSS),
 * format ('money' | 'qty' | 'pct' | 'date' | 'datetime' | 'boolean' | 'status' or
 * (value, row) => node), render (row) => node, sortable, signed (colour by sign).
 * Numeric formats are right-aligned automatically.
 *
 * Selection: pass `selectable`, `selected` (array of row keys) and `onSelectedChange`.
 * `totals` is an object keyed by column key; values go through the column's format.
 * `maxHeight` caps the scrolling area so the header stays visible ('none' to disable).
 */
export function DataTable({
  columns,
  rows,
  rowKey = 'id',
  caption,
  sort,
  onSort,
  onRowClick,
  loading = false,
  error = null,
  onRetry,
  empty,
  totals,
  selectable = false,
  selected = [],
  onSelectedChange,
  maxHeight,
  className,
}) {
  const list = Array.isArray(rows) ? rows : [];
  const span = columns.length + (selectable ? 1 : 0);
  const keys = list.map((row, index) => keyOf(row, rowKey, index));
  const chosen = new Set(selected.map(String));
  const allChosen = keys.length > 0 && keys.every((k) => chosen.has(String(k)));
  const someChosen = keys.some((k) => chosen.has(String(k)));

  const toggleAll = () => {
    if (!onSelectedChange) return;
    if (allChosen) onSelectedChange(selected.filter((k) => !keys.map(String).includes(String(k))));
    else onSelectedChange([...selected, ...keys.filter((k) => !chosen.has(String(k)))]);
  };

  const toggleOne = (key) => {
    if (!onSelectedChange) return;
    if (chosen.has(String(key))) onSelectedChange(selected.filter((k) => String(k) !== String(key)));
    else onSelectedChange([...selected, key]);
  };

  const requestSort = (column) => {
    if (!onSort) return;
    const same = sort && sort.key === column.key;
    onSort(column.key, same && sort.dir === 'asc' ? 'desc' : 'asc');
  };

  let body;
  if (error) {
    body = (
      <tr className="wc-table__state">
        <td colSpan={span}>
          <ErrorState error={error} onRetry={onRetry} compact />
        </td>
      </tr>
    );
  } else if (loading && !list.length) {
    body = (
      <tr className="wc-table__state">
        <td colSpan={span}>
          <div className="wc-table__loading">
            <Spinner label="Loading rows" />
          </div>
        </td>
      </tr>
    );
  } else if (!list.length) {
    const e = empty || {};
    body = (
      <tr className="wc-table__state">
        <td colSpan={span}>
          {e.title || !empty ? <EmptyState title={e.title || 'Nothing to show'} description={e.description || 'Change the filters or the coverage to see rows here.'} action={e.action} compact /> : empty}
        </td>
      </tr>
    );
  } else {
    body = list.map((row, index) => {
      const key = keys[index];
      const isChosen = chosen.has(String(key));
      const clickable = Boolean(onRowClick);
      return (
        <tr
          key={key}
          className={[clickable && 'is-clickable', isChosen && 'is-selected'].filter(Boolean).join(' ') || undefined}
          tabIndex={clickable ? 0 : undefined}
          onClick={clickable ? (e) => !e.target.closest('a, button, input, select, textarea, label') && onRowClick(row) : undefined}
          onKeyDown={clickable ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(row) : undefined}
        >
          {selectable ? (
            <td className="wc-table__check">
              <input type="checkbox" checked={isChosen} onChange={() => toggleOne(key)} aria-label={`Select row ${index + 1}`} />
            </td>
          ) : null}
          {columns.map((column) => {
            const align = alignOf(column);
            const cls = [align !== 'left' && `is-${align}`, column.signed && signClass(row[column.key]), column.className].filter(Boolean).join(' ');
            return (
              <td key={column.key} className={cls || undefined}>
                {cell(column, row)}
              </td>
            );
          })}
        </tr>
      );
    });
  }

  const wrapStyle = maxHeight ? { maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight } : undefined;

  return (
    <div className={['wc-table-wrap', className].filter(Boolean).join(' ')} style={wrapStyle} aria-busy={loading || undefined}>
      <table className={['wc-table', loading && list.length ? 'is-refreshing' : ''].filter(Boolean).join(' ')}>
        {caption ? <caption className="visually-hidden">{caption}</caption> : null}
        <colgroup>
          {selectable ? <col style={{ width: 36 }} /> : null}
          {columns.map((column) => (
            <col key={column.key} style={column.width ? { width: typeof column.width === 'number' ? `${column.width}px` : column.width } : undefined} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {selectable ? (
              <th scope="col" className="wc-table__check">
                <input
                  type="checkbox"
                  checked={allChosen}
                  ref={(el) => {
                    if (el) el.indeterminate = someChosen && !allChosen;
                  }}
                  onChange={toggleAll}
                  disabled={!keys.length}
                  aria-label="Select all rows"
                />
              </th>
            ) : null}
            {columns.map((column) => {
              const align = alignOf(column);
              const sorted = sort && sort.key === column.key ? sort.dir : null;
              const canSort = Boolean(onSort) && column.sortable;
              return (
                <th key={column.key} scope="col" className={align !== 'left' ? `is-${align}` : undefined} aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined}>
                  {canSort ? (
                    <button type="button" className={['wc-table__sort', sorted && 'is-sorted'].filter(Boolean).join(' ')} onClick={() => requestSort(column)}>
                      <span>{column.label}</span>
                      <svg className={sorted === 'desc' ? 'is-desc' : undefined} width="8" height="10" viewBox="0 0 8 10" aria-hidden="true">
                        <path d="M4 1v8M1 4l3-3 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>
                    </button>
                  ) : (
                    column.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>{body}</tbody>
        {totals && list.length && !error ? (
          <tfoot>
            <tr>
              {selectable ? <td /> : null}
              {columns.map((column) => {
                const align = alignOf(column);
                const value = totals[column.key];
                const has = value !== undefined && value !== null && value !== '';
                const cls = [align !== 'left' && `is-${align}`, has && column.signed && signClass(value)].filter(Boolean).join(' ');
                return (
                  <td key={column.key} className={cls || undefined}>
                    {has ? cell({ ...column, render: undefined }, { [column.key]: value }) : null}
                  </td>
                );
              })}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}
