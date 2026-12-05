import { Fragment, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, ChevronsUpDown } from 'lucide-react';
import { formatDate, formatDateTime, formatMoney, formatPct, formatQty, signClass, EMPTY } from '../lib/format.js';
import { cx } from './cx.js';
import { EmptyState, ErrorState, Skeleton, StatusBadge } from './feedback.jsx';
import { PHONE_QUERY, useMediaQuery } from './useMediaQuery.js';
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

const HIDE_STEPS = [480, 640, 900, 1100, 1340];

/** The class that hides a column under a width: `hideBelow` rounded up to the nearest step. */
function hideClass(column) {
  const below = Number(column.hideBelow);
  if (!Number.isFinite(below) || below <= 0) return null;
  const step = HIDE_STEPS.find((width) => width >= below) || HIDE_STEPS[HIDE_STEPS.length - 1];
  return `wc-col--hide-${step}`;
}

/** Left offsets of the columns pinned to the left: each sits after the pinned ones before it. */
function pinOffsets(columns, selectable, expandable) {
  const offsets = {};
  let left = (selectable ? 40 : 0) + (expandable ? 36 : 0);
  for (const column of columns) {
    if (column.pin !== 'left') continue;
    offsets[column.key] = left;
    left += typeof column.width === 'number' ? column.width : 0;
  }
  return offsets;
}

function cell(column, row) {
  if (column.render) return column.render(row);
  const value = row[column.key];
  if (typeof column.format === 'function') return column.format(value, row);
  if (column.format && NAMED_FORMATS[column.format]) return NAMED_FORMATS[column.format](value);
  return value === null || value === undefined || value === '' ? EMPTY : String(value);
}

const AUTO_TRUNCATE = 320;

/**
 * A column of free text: no `render`, no numeric or date format, not a code, not allowed to
 * wrap, and no width of its own. These are the columns one long value can stretch.
 */
function isPlainText(column) {
  if (column.render || column.wrap || column.mono || column.pin || column.width !== undefined) return false;
  if (column.align && column.align !== 'left') return false;
  return column.format === undefined || column.format === null;
}

/**
 * A totals cell. A number goes through the column's format; a word (the "Total" label in
 * whichever column it was put) is shown as it is, never as the dash a date or money format
 * makes of text.
 */
function totalCell(column, value) {
  const formatted = cell({ ...column, render: undefined }, { [column.key]: value });
  if (typeof value === 'string' && value.trim() !== '' && (formatted === EMPTY || formatted === null || formatted === undefined || formatted === '')) return value;
  if (typeof value === 'string' && typeof column.format === 'string' && (column.format === 'date' || column.format === 'datetime') && !/^\d{4}-\d{2}-\d{2}/.test(value)) return value;
  if (typeof value === 'string' && typeof column.format === 'string' && NUMERIC.has(column.format) && !/^\s*[+-]?(\d|\.\d)/.test(value)) return value;
  return formatted;
}

/**
 * Whether the scrolling box has been scrolled sideways (`start`) and whether more lies to
 * the right (`end`), for `scrollHint`. `rerun` is anything that swaps the box for another.
 */
function useScrollEdges(enabled, rerun) {
  const ref = useRef(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return undefined;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
      const start = el.scrollLeft > 1;
      const end = max > 1 && el.scrollLeft < max - 1;
      setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (observer) {
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener('scroll', measure);
      if (observer) observer.disconnect();
    };
  }, [enabled, rerun]);
  return [ref, edges];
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
 * mono (codes, ids and ISINs in the monospace face), wrap (let long text wrap),
 * hideBelow (a width in px: the column is left out on narrower screens; it is rounded up
 * to 480, 640, 900, 1100 or 1340), pin: 'left' (the column stays in view while the table
 * scrolls sideways; give pinned columns a numeric `width` when there is more than one).
 * truncate (true, or a width in px: the cell is cut with an ellipsis at that width and
 * shows the whole text as a tooltip, so a long name does not make the table scroll
 * sideways; a plain text column, one with no format, render, width, mono or wrap, is cut
 * at 320px without being asked, and `truncate: false` turns that off),
 * cellClassName ((row) => class for that row's cell).
 * Numeric formats are right-aligned automatically.
 *
 * rowActions   (row) => node, shown at the right of a row on hover or keyboard focus;
 *              `actionsAlwaysVisible` keeps them on show (for a row's one main action)
 * rowClassName (row) => class for the row (a muted cancelled row, a highlighted one)
 * renderExpanded  (row) => node. Rows get a chevron that opens a full-width panel under
 *              the row. `expanded` (array of row keys) and `onExpandedChange` control it;
 *              left out, the table keeps the state itself. `canExpand(row)` limits it.
 * selectable   with `selected` (array of row keys) and `onSelectedChange`
 * bulkActions  node or (selectedKeys) => node, shown in a bar while rows are selected
 * groupBy      a column key or (row) => key; rows are shown under group heading rows.
 *              `groupLabel(key, rows)` renders the heading (default: the key and a count)
 * totals       an object keyed by column key; values go through the column's format, and a
 *              word such as 'Total' is shown as it is whatever the column's format
 * footer       a node inside the frame under the table (Pagination, a note)
 * density      'default' (36px rows) | 'compact' (30px rows, for cards and side panels)
 * frame        false drops the border and radius, for a table inside a <Card flush>
 * maxHeight    caps the scrolling area so the header stays visible ('none' to disable)
 * skeletonRows how many placeholder rows to show while loading with no rows yet
 * scrollHint   for a table that may be wider than its frame (the user chose many columns):
 *              the divider of a pinned column shows only once the table has been scrolled,
 *              with a soft shadow, and the edge that has more to show carries one too.
 * mobileCard   (row, { cell, column, index }) => node. Under 640px the rows are then
 *              shown as a stacked list of cards instead of a table: return the card's
 *              content (a <RowCard> does the usual layout). `cell(key)` gives a column's
 *              formatted value. Selection, row actions, row clicks, groups, totals, the
 *              footer and the loading, empty and error states all carry over.
 *
 * On a phone without `mobileCard` the table scrolls sideways inside its frame, with a
 * soft fade at the edge that has more to show, and the row actions become an ordinary
 * last column instead of a sticky one (which would cover the column beside it).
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
  mobileCard,
  rowClassName,
  actionsAlwaysVisible = false,
  renderExpanded,
  expanded,
  onExpandedChange,
  canExpand,
  scrollHint = false,
  className,
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  const asCards = Boolean(mobileCard) && phone;
  const [wrapRef, edges] = useScrollEdges(scrollHint, asCards);
  const list = Array.isArray(rows) ? rows : [];
  const expandable = Boolean(renderExpanded);
  const span = columns.length + (selectable ? 1 : 0) + (rowActions ? 1 : 0) + (expandable ? 1 : 0);
  const [ownExpanded, setOwnExpanded] = useState([]);
  const openKeys = new Set((expanded || ownExpanded).map(String));
  const toggleExpanded = (key) => {
    const list = expanded || ownExpanded;
    const next = openKeys.has(String(key)) ? list.filter((k) => String(k) !== String(key)) : [...list, key];
    if (!expanded) setOwnExpanded(next);
    if (onExpandedChange) onExpandedChange(next);
  };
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

  const pinned = pinOffsets(columns, selectable, expandable);
  // Classes and the sticky offset shared by a column's header, body and totals cells.
  const columnClass = (column) => cx(hideClass(column), column.pin === 'left' && 'is-pinned');
  const columnStyle = (column) => (column.pin === 'left' ? { left: pinned[column.key] } : undefined);
  // `truncate` given: that width (true = 240). Left out: plain text columns are cut by
  // themselves at AUTO_TRUNCATE so that one long name or note cannot push the numbers off
  // the side of a 1440px screen; the whole text is the tooltip. `truncate: false` opts out.
  const truncateAt = (column) => {
    if (column.truncate === false) return null;
    if (column.truncate) return typeof column.truncate === 'number' ? column.truncate : 240;
    return isPlainText(column) ? AUTO_TRUNCATE : null;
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
    const isOpen = expandable && openKeys.has(String(key));
    const mayExpand = expandable && (!canExpand || canExpand(row));
    const main = (
      <tr
        key={key}
        className={cx(clickable && 'is-clickable', isChosen && 'is-selected', isOpen && 'is-expanded', rowClassName && rowClassName(row)) || undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? (e) => !e.target.closest('a, button, input, select, textarea, label, [role="menu"]') && onRowClick(row) : undefined}
        onKeyDown={clickable ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(row) : undefined}
      >
        {expandable ? (
          <td className="wc-table__expander">
            {mayExpand ? (
              <button type="button" className="wc-table__expandbtn" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} details for row ${index + 1}`} onClick={() => toggleExpanded(key)}>
                <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            ) : null}
          </td>
        ) : null}
        {selectable ? (
          <td className="wc-table__check">
            <input type="checkbox" checked={isChosen} onChange={() => toggleOne(key)} aria-label={`Select row ${index + 1}`} />
          </td>
        ) : null}
        {columns.map((column) => {
          const align = alignOf(column);
          const cut = truncateAt(column);
          const content = cell(column, row);
          const cls = cx(
            align !== 'left' && `is-${align}`,
            column.signed && signClass(row[column.key]),
            column.mono && 'is-mono',
            column.wrap && 'is-wrap',
            cut && 'is-truncate',
            columnClass(column),
            column.className,
            column.cellClassName && column.cellClassName(row),
          );
          const style = cut ? { ...columnStyle(column), maxWidth: cut } : columnStyle(column);
          return (
            <td key={column.key} className={cls || undefined} style={style} title={cut && (typeof content === 'string' || typeof content === 'number') && content !== EMPTY ? String(content) : undefined}>
              {content}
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
    if (!isOpen) return main;
    return (
      <Fragment key={key}>
        {main}
        <tr className="wc-table__expanded">
          <td colSpan={span}>{renderExpanded(row)}</td>
        </tr>
      </Fragment>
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
            {expandable ? <td className="wc-table__expander" /> : null}
            {selectable ? <td className="wc-table__check" /> : null}
            {columns.map((column, c) => {
              const align = alignOf(column);
              return (
                <td key={column.key} className={cx(align !== 'left' && `is-${align}`, columnClass(column)) || undefined} style={columnStyle(column)}>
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

  const renderCard = (row, index) => {
    const key = keys[index];
    const isChosen = chosen.has(String(key));
    const clickable = Boolean(onRowClick);
    const helpers = { index, column: (columnKey) => columns.find((column) => column.key === columnKey), cell: (columnKey) => {
      const column = columns.find((item) => item.key === columnKey);
      return column ? cell(column, row) : EMPTY;
    } };
    return (
      <li
        key={key}
        className={cx('wc-rowcards__item', clickable && 'is-clickable', isChosen && 'is-selected')}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? (e) => !e.target.closest('a, button, input, select, textarea, label, [role="menu"]') && onRowClick(row) : undefined}
        onKeyDown={clickable ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(row) : undefined}
      >
        {selectable ? <input type="checkbox" className="wc-rowcards__check" checked={isChosen} onChange={() => toggleOne(key)} aria-label={`Select row ${index + 1}`} /> : null}
        <div className="wc-rowcards__body">{mobileCard(row, helpers)}</div>
        {rowActions ? <div className="wc-rowcards__actions">{rowActions(row)}</div> : null}
      </li>
    );
  };

  const wrapStyle = maxHeight ? { maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight } : undefined;
  const picked = selected.length;
  const bulk = picked && bulkActions ? (typeof bulkActions === 'function' ? bulkActions(selected) : bulkActions) : null;

  return (
    <div className={cx('wc-table-frame', !frame && 'wc-table-frame--bare', density === 'compact' && 'wc-table-frame--compact', actionsAlwaysVisible && 'wc-table-frame--actions', scrollHint && 'wc-table-frame--scrollhint', className)}>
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
      {asCards ? (
        <div className={cx('wc-rowcards', loading && list.length ? 'is-refreshing' : '')} aria-busy={loading || undefined} aria-label={caption} role={caption ? 'region' : undefined}>
          {error ? (
            <ErrorState error={error} onRetry={onRetry} compact />
          ) : loading && !list.length ? (
            <>
              <span className="visually-hidden" role="status">
                Loading rows
              </span>
              <ul aria-hidden="true">
                {Array.from({ length: Math.min(skeletonRows, 6) }, (_, r) => (
                  <li key={r} className="wc-rowcards__item">
                    <div className="wc-rowcards__body">
                      <Skeleton width={SKELETON_WIDTHS[r % SKELETON_WIDTHS.length]} height={14} />
                      <Skeleton width="40%" height={12} style={{ marginTop: 8 }} />
                    </div>
                  </li>
                ))}
              </ul>
            </>
          ) : !list.length ? (
            (empty || {}).title || !empty ? (
              <EmptyState icon={(empty || {}).icon} title={(empty || {}).title || 'Nothing to show'} description={(empty || {}).description || 'Change the filters or the coverage to see rows here.'} action={(empty || {}).action} compact />
            ) : (
              empty
            )
          ) : groupRows(list, groupBy) ? (
            groupRows(list, groupBy).map((group) => (
              <Fragment key={String(group.key)}>
                <h3 className="wc-rowcards__group">
                  {groupLabel ? (
                    groupLabel(group.key, group.rows.map((item) => item.row))
                  ) : (
                    <>
                      {String(group.key) || 'Other'}
                      <span className="wc-table__groupcount">{group.rows.length}</span>
                    </>
                  )}
                </h3>
                <ul>{group.rows.map((item) => renderCard(item.row, item.index))}</ul>
              </Fragment>
            ))
          ) : (
            <ul>{list.map(renderCard)}</ul>
          )}
          {totals && list.length && !error ? (
            <dl className="wc-rowcards__totals">
              {columns
                .filter((column) => totals[column.key] !== undefined && totals[column.key] !== null && totals[column.key] !== '' && (NUMERIC.has(column.format) || typeof totals[column.key] !== 'string'))
                .map((column) => (
                  <div key={column.key}>
                    <dt>{column.label}</dt>
                    <dd className={cx(column.signed && signClass(totals[column.key])) || undefined}>{totalCell(column, totals[column.key])}</dd>
                  </div>
                ))}
            </dl>
          ) : null}
        </div>
      ) : (
        <div ref={wrapRef} className={cx('wc-table-wrap', edges.start && 'is-scrolled-x', edges.end && 'has-more-x')} style={wrapStyle} aria-busy={loading || undefined}>
          <table className={cx('wc-table', loading && list.length ? 'is-refreshing' : '')}>
            {caption ? <caption className="visually-hidden">{caption}</caption> : null}
            <colgroup>
              {expandable ? <col style={{ width: 36 }} /> : null}
              {selectable ? <col style={{ width: 40 }} /> : null}
              {columns.map((column) => (
                <col key={column.key} className={hideClass(column) || undefined} style={column.width ? { width: typeof column.width === 'number' ? `${column.width}px` : column.width } : undefined} />
              ))}
              {rowActions ? <col style={{ width: 1 }} /> : null}
            </colgroup>
            <thead>
              <tr>
                {expandable ? (
                  <th scope="col" className="wc-table__expander">
                    <span className="visually-hidden">Details</span>
                  </th>
                ) : null}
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
                    <th key={column.key} scope="col" className={cx(align !== 'left' && `is-${align}`, columnClass(column)) || undefined} style={columnStyle(column)} aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined}>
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
                  {expandable ? <td /> : null}
                  {selectable ? <td /> : null}
                  {columns.map((column) => {
                    const align = alignOf(column);
                    const value = totals[column.key];
                    const has = value !== undefined && value !== null && value !== '';
                    const cls = cx(align !== 'left' && `is-${align}`, has && column.signed && signClass(value), columnClass(column));
                    return (
                      <td key={column.key} className={cls || undefined} style={columnStyle(column)}>
                        {has ? totalCell(column, value) : null}
                      </td>
                    );
                  })}
                  {rowActions ? <td /> : null}
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      )}
      {footer ? <div className="wc-table__footer">{footer}</div> : null}
    </div>
  );
}

/**
 * The usual content of a `mobileCard`: a title line with an optional status, a quiet
 * subtitle, and a few label and value pairs.
 *
 * mobileCard={(row, { cell }) => (
 *   <RowCard title={row.name} subtitle={row.code} status={cell('status')}
 *            fields={[{ label: 'Market value', value: cell('market_value') }, { label: 'Gain', value: cell('gain') }]} />
 * )}
 *
 * `value` on the title line's right (a headline figure) is optional. Fields with an
 * empty value are left out.
 */
export function RowCard({ title, subtitle, status, value, fields, children }) {
  const shown = (fields || []).filter((field) => field && field.value !== null && field.value !== undefined && field.value !== '' && field.value !== EMPTY);
  return (
    <div className="wc-rowcard">
      <div className="wc-rowcard__head">
        <div className="wc-rowcard__titles">
          <span className="wc-rowcard__title">{title}</span>
          {subtitle ? <span className="wc-rowcard__subtitle">{subtitle}</span> : null}
        </div>
        {value !== undefined && value !== null ? <span className="wc-rowcard__value">{value}</span> : null}
        {status ? <span className="wc-rowcard__status">{status}</span> : null}
      </div>
      {shown.length ? (
        <dl className="wc-rowcard__fields">
          {shown.map((field) => (
            <div key={field.label}>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {children}
    </div>
  );
}
