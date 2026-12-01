import { Fragment } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';
import { formatDate, formatDateTime, formatMoney, formatPct, formatQty, signClass, EMPTY } from '../lib/format.js';
import { cx } from './cx.js';
import { EmptyState, ErrorState, Skeleton, StatusBadge } from './feedback.jsx';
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
const SKELETON_WIDTHS = ['70%', '45%', '60%', '35%', '55%', '65%', '40%'];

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

/** Splits rows into runs that share a group key, keeping the order the rows arrived in. */
function groupRows(list, groupBy) {
  if (!groupBy) return null;
  const keyFn = typeof groupBy === 'function' ? groupBy : (row) => row[groupBy];
  const groups = [];
  const byKey = new Map();
  list.forEach((row, index) => {
    const key = keyFn(row) ?? '';
    if (!byKey.has(key)) {
      byKey.set(key, { key, rows: [] });
      groups.push(byKey.get(key));
    }
    byKey.get(key).rows.push({ row, index });
  });
  return groups;
}

/**
 * The table every list in the product uses: a bordered frame with a sticky header,
 * hover rows, and (optionally) sorting, selection, row actions, groups, totals and a footer.
 *
 * <DataTable
 *   columns={[
 *     { key: 'code', label: 'Code', width: 120, sortable: true, mono: true },
 *     { key: 'name', label: 'Name', sortable: true },
 *     { key: 'market_value', label: 'Market value', format: 'money' },
 *     { key: 'gain', label: 'Gain', format: 'money', signed: true },
 *     { key: 'status', label: 'Status', format: 'status' },
 *   ]}
 *   rows={data?.rows}
 *   loading={isLoading} error={error} onRetry={refetch}
 *   sort={{ key: 'name', dir: 'asc' }} onSort={(key, dir) => ...}
 *   onRowClick={(row) => navigate(`/r/brokers/${row.id}`)}
 *   rowActions={(row) => <IconButton icon={Pencil} label="Edit" size="sm" onClick={() => edit(row)} />}
 *   totals={{ name: 'Total', market_value: data?.total_market_value }}
 *   footer={<Pagination ... />}
 *   empty={{ icon: Landmark, title: 'No holdings on this date', description: 'Pick a later as-of date.' }}
 * />
 *
 * Column keys: key, label, align ('left' | 'right' | 'center'), width (px or CSS),
 * format ('money' | 'qty' | 'pct' | 'date' | 'datetime' | 'boolean' | 'status' or
 * (value, row) => node), render (row) => node, sortable, signed (colour by sign),
 * mono (codes, ids and ISINs in the monospace face), wrap (let long text wrap).
 * Numeric formats are right-aligned automatically.
 *
 * rowActions   (row) => node, shown at the right of a row on hover or keyboard focus
 * selectable   with `selected` (array of row keys) and `onSelectedChange`
 * bulkActions  node or (selectedKeys) => node, shown in a bar while rows are selected
 * groupBy      a column key or (row) => key; rows are shown under group heading rows.
 *              `groupLabel(key, rows)` renders the heading (default: the key and a count)
 * totals       an object keyed by column key; values go through the column's format
 * footer       a node inside the frame under the table (Pagination, a note)
 * density      'default' (36px rows) | 'compact' (30px rows, for cards and side panels)
 * frame        false drops the border and radius, for a table inside a <Card flush>
 * maxHeight    caps the scrolling area so the header stays visible ('none' to disable)
 * skeletonRows how many placeholder rows to show while loading with no rows yet
 */
export function DataTable({
  columns,
  rows,
  rowKey = 'id',
  caption,
  sort,
  onSort,
  onRowClick,
  rowActions,
  loading = false,
  error = null,
  onRetry,
  empty,
  totals,
  selectable = false,
  selected = [],
  onSelectedChange,
  bulkActions,
  groupBy,
  groupLabel,
  footer,
  density = 'default',
  frame = true,
  maxHeight,
  skeletonRows = 8,
  className,
}) {
  const list = Array.isArray(rows) ? rows : [];
  const span = columns.length + (selectable ? 1 : 0) + (rowActions ? 1 : 0);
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

  const renderRow = (row, index) => {
    const key = keys[index];
    const isChosen = chosen.has(String(key));
    const clickable = Boolean(onRowClick);
    return (
      <tr
        key={key}
        className={cx(clickable && 'is-clickable', isChosen && 'is-selected') || undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? (e) => !e.target.closest('a, button, input, select, textarea, label, [role="menu"]') && onRowClick(row) : undefined}
        onKeyDown={clickable ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(row) : undefined}
      >
        {selectable ? (
          <td className="wc-table__check">
            <input type="checkbox" checked={isChosen} onChange={() => toggleOne(key)} aria-label={`Select row ${index + 1}`} />
          </td>
        ) : null}
        {columns.map((column) => {
          const align = alignOf(column);
          const cls = cx(align !== 'left' && `is-${align}`, column.signed && signClass(row[column.key]), column.mono && 'is-mono', column.wrap && 'is-wrap', column.className);
          return (
            <td key={column.key} className={cls || undefined}>
              {cell(column, row)}
            </td>
          );
        })}
        {rowActions ? (
          <td className="wc-table__actions">
            <span className="wc-table__actionsinner">{rowActions(row)}</span>
          </td>
        ) : null}
      </tr>
    );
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
      <>
        <tr className="wc-table__state wc-table__state--hidden">
          <td colSpan={span}>
            <span className="visually-hidden" role="status">
              Loading rows
            </span>
          </td>
        </tr>
        {Array.from({ length: skeletonRows }, (_, r) => (
          <tr key={r} className="wc-table__skeleton" aria-hidden="true">
            {selectable ? <td className="wc-table__check" /> : null}
            {columns.map((column, c) => {
              const align = alignOf(column);
              return (
                <td key={column.key} className={align !== 'left' ? `is-${align}` : undefined}>
                  <Skeleton width={SKELETON_WIDTHS[(r + c * 2) % SKELETON_WIDTHS.length]} height={12} style={align === 'right' ? { marginLeft: 'auto' } : undefined} />
                </td>
              );
            })}
            {rowActions ? <td /> : null}
          </tr>
        ))}
      </>
    );
  } else if (!list.length) {
    const e = empty || {};
    body = (
      <tr className="wc-table__state">
        <td colSpan={span}>
          {e.title || !empty ? <EmptyState icon={e.icon} title={e.title || 'Nothing to show'} description={e.description || 'Change the filters or the coverage to see rows here.'} action={e.action} compact /> : empty}
        </td>
      </tr>
    );
  } else {
    const groups = groupRows(list, groupBy);
    body = groups
      ? groups.map((group) => (
          <Fragment key={String(group.key)}>
            <tr className="wc-table__group">
              <th scope="colgroup" colSpan={span}>
                {groupLabel ? (
                  groupLabel(group.key, group.rows.map((item) => item.row))
                ) : (
                  <>
                    {String(group.key) || 'Other'}
                    <span className="wc-table__groupcount">{group.rows.length}</span>
                  </>
                )}
              </th>
            </tr>
            {group.rows.map((item) => renderRow(item.row, item.index))}
          </Fragment>
        ))
      : list.map(renderRow);
  }

  const wrapStyle = maxHeight ? { maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight } : undefined;
  const picked = selected.length;
  const bulk = picked && bulkActions ? (typeof bulkActions === 'function' ? bulkActions(selected) : bulkActions) : null;

  return (
    <div className={cx('wc-table-frame', !frame && 'wc-table-frame--bare', density === 'compact' && 'wc-table-frame--compact', className)}>
      {selectable && picked ? (
        <div className="wc-table__bulk" role="status">
          <span className="wc-table__bulkcount">{picked === 1 ? '1 row selected' : `${picked} rows selected`}</span>
          {bulk}
          {onSelectedChange ? (
            <button type="button" className="wc-table__bulkclear" onClick={() => onSelectedChange([])}>
              Clear selection
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="wc-table-wrap" style={wrapStyle} aria-busy={loading || undefined}>
        <table className={cx('wc-table', loading && list.length ? 'is-refreshing' : '')}>
          {caption ? <caption className="visually-hidden">{caption}</caption> : null}
          <colgroup>
            {selectable ? <col style={{ width: 40 }} /> : null}
            {columns.map((column) => (
              <col key={column.key} style={column.width ? { width: typeof column.width === 'number' ? `${column.width}px` : column.width } : undefined} />
            ))}
            {rowActions ? <col style={{ width: 1 }} /> : null}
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
                const SortIcon = sorted === 'asc' ? ArrowUp : sorted === 'desc' ? ArrowDown : ChevronsUpDown;
                return (
                  <th key={column.key} scope="col" className={align !== 'left' ? `is-${align}` : undefined} aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined}>
                    {canSort ? (
                      <button type="button" className={cx('wc-table__sort', sorted && 'is-sorted')} onClick={() => requestSort(column)}>
                        <span>{column.label}</span>
                        <SortIcon size={12} strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : (
                      column.label
                    )}
                  </th>
                );
              })}
              {rowActions ? (
                <th scope="col" className="wc-table__actions">
                  <span className="visually-hidden">Actions</span>
                </th>
              ) : null}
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
                  const cls = cx(align !== 'left' && `is-${align}`, has && column.signed && signClass(value));
                  return (
                    <td key={column.key} className={cls || undefined}>
                      {has ? cell({ ...column, render: undefined }, { [column.key]: value }) : null}
                    </td>
                  );
                })}
                {rowActions ? <td /> : null}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      {footer ? <div className="wc-table__footer">{footer}</div> : null}
    </div>
  );
}
