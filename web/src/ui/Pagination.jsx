import { useId } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { IconButton } from './Button.jsx';
import './datatable.css';

const grouped = new Intl.NumberFormat('en-IN');

/**
 * <Pagination page={page} pageSize={50} total={data?.total} onPageChange={setPage}
 *             onPageSizeChange={setPageSize} />
 * Pages start at 1. Leave out onPageSizeChange to hide the rows-per-page choice.
 * Pass it as a DataTable's `footer`, or place it straight after the table: either way
 * it reads as the footer of the table's frame.
 */
export function Pagination({ page = 1, pageSize = 50, total = 0, onPageChange, onPageSizeChange, pageSizes = [25, 50, 100, 200] }) {
  const sizeId = useId();
  const count = Number(total) || 0;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const first = count === 0 ? 0 : (page - 1) * pageSize + 1;
  const last = Math.min(count, page * pageSize);
  return (
    <nav className="wc-pagination" aria-label="Pages">
      <span className="wc-pagination__range">{count === 0 ? 'No rows' : `${grouped.format(first)}–${grouped.format(last)} of ${grouped.format(count)}`}</span>
      {onPageSizeChange ? (
        <span className="wc-pagination__size">
          <label htmlFor={sizeId}>Rows per page</label>
          <select id={sizeId} className="wc-input wc-select" value={pageSize} onChange={(e) => onPageSizeChange(Number(e.target.value))}>
            {pageSizes.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </span>
      ) : null}
      <span className="wc-pagination__nav">
        <span className="wc-pagination__page">
          Page {grouped.format(page)} of {grouped.format(pages)}
        </span>
        <IconButton icon={ChevronLeft} label="Previous" variant="secondary" size="sm" tooltip={false} disabled={page <= 1} onClick={() => onPageChange(page - 1)} />
        <IconButton icon={ChevronRight} label="Next" variant="secondary" size="sm" tooltip={false} disabled={page >= pages} onClick={() => onPageChange(page + 1)} />
      </span>
    </nav>
  );
}
