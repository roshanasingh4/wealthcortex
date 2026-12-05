import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable } from './DataTable.jsx';

const columns = [
  { key: 'code', label: 'Code', sortable: true },
  { key: 'name', label: 'Name', sortable: true },
  { key: 'value', label: 'Market value', format: 'money', signed: true },
  { key: 'opened_on', label: 'Opened', format: 'date' },
];

const rows = [
  { id: 1, code: 'AC001', name: 'Sample account one', value: '1250000.5', opened_on: '2025-04-01' },
  { id: 2, code: 'AC002', name: 'Sample account two', value: '-320.75', opened_on: '2026-01-15' },
];

describe('DataTable', () => {
  it('renders a row per record with formatted, right-aligned figures', () => {
    render(<DataTable columns={columns} rows={rows} />);
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.getByText('Sample account one')).toBeInTheDocument();
    const positive = screen.getByText('12,50,000.50');
    expect(positive).toHaveClass('is-right', 'num-pos');
    expect(screen.getByText('-320.75')).toHaveClass('num-neg');
    expect(screen.getByText('1 Apr 2025')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Market value' })).toHaveClass('is-right');
  });

  it('shows the empty state when there are no rows', () => {
    render(<DataTable columns={columns} rows={[]} empty={{ title: 'No accounts yet', description: 'Add the first account.' }} />);
    expect(screen.getByText('No accounts yet')).toBeInTheDocument();
    expect(screen.getByText('Add the first account.')).toBeInTheDocument();
  });

  it('shows loading and error states', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<DataTable columns={columns} rows={[]} loading />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading rows');
    rerender(<DataTable columns={columns} rows={[]} error={new Error('The database is offline.')} onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The database is offline.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('calls onSort with the column and the next direction', async () => {
    const onSort = vi.fn();
    const { rerender } = render(<DataTable columns={columns} rows={rows} onSort={onSort} />);
    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(onSort).toHaveBeenLastCalledWith('name', 'asc');

    rerender(<DataTable columns={columns} rows={rows} sort={{ key: 'name', dir: 'asc' }} onSort={onSort} />);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(onSort).toHaveBeenLastCalledWith('name', 'desc');
    // Columns without `sortable` have no sort button.
    expect(screen.queryByRole('button', { name: 'Market value' })).not.toBeInTheDocument();
  });

  it('calls onRowClick with the row', async () => {
    const onRowClick = vi.fn();
    render(<DataTable columns={columns} rows={rows} onRowClick={onRowClick} />);
    await userEvent.click(screen.getByText('Sample account two'));
    expect(onRowClick).toHaveBeenCalledWith(rows[1]);
  });

  it('renders a totals row through the column formats', () => {
    render(<DataTable columns={columns} rows={rows} totals={{ name: 'Total', value: '1249679.75' }} />);
    const footer = screen.getAllByRole('rowgroup')[2];
    expect(within(footer).getByText('Total')).toBeInTheDocument();
    expect(within(footer).getByText('12,49,679.75')).toBeInTheDocument();
  });

  it('supports row selection', async () => {
    const onSelectedChange = vi.fn();
    const { rerender } = render(<DataTable columns={columns} rows={rows} selectable selected={[]} onSelectedChange={onSelectedChange} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select row 2' }));
    expect(onSelectedChange).toHaveBeenLastCalledWith([2]);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
    expect(onSelectedChange).toHaveBeenLastCalledWith([1, 2]);
    rerender(<DataTable columns={columns} rows={rows} selectable selected={[1, 2]} onSelectedChange={onSelectedChange} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
    expect(onSelectedChange).toHaveBeenLastCalledWith([]);
  });

  it('shows a totals label as written, even in a date or number column', () => {
    render(<DataTable columns={columns} rows={rows} totals={{ opened_on: 'Total', value: 'Net', code: 'All accounts' }} />);
    const foot = screen.getAllByRole('row').at(-1);
    expect(within(foot).getByText('Total')).toBeInTheDocument();
    expect(within(foot).getByText('Net')).toBeInTheDocument();
    expect(within(foot).getByText('All accounts')).toBeInTheDocument();
    expect(within(foot).queryByText('—')).not.toBeInTheDocument();
    // Real values still go through the format.
    render(<DataTable columns={columns} rows={rows} totals={{ opened_on: '2026-03-12', value: '10.5' }} />);
    expect(screen.getByText('12 Mar 2026')).toBeInTheDocument();
    expect(screen.getByText('10.50')).toBeInTheDocument();
  });

  it('cuts plain text columns by itself, with the whole text as the tooltip, and leaves the others alone', () => {
    const long = 'A very long narration that would otherwise push every figure off the side of the screen';
    render(
      <DataTable
        columns={[
          { key: 'note', label: 'Note' },
          { key: 'free', label: 'Free', truncate: false },
          { key: 'wrapped', label: 'Wrapped', wrap: true },
          { key: 'code', label: 'Code', mono: true },
          { key: 'value', label: 'Value', format: 'money' },
          { key: 'shown', label: 'Shown', render: (row) => <b>{row.note}</b> },
        ]}
        rows={[{ id: 1, note: long, free: long, wrapped: long, code: 'AC001', value: '1' }]}
      />,
    );
    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell');
    expect(cells[0]).toHaveClass('is-truncate');
    expect(cells[0]).toHaveAttribute('title', long);
    expect(cells[0].style.maxWidth).toBe('320px');
    for (const index of [1, 2, 3, 4, 5]) expect(cells[index]).not.toHaveClass('is-truncate');
  });
});

describe('DataTable scrollHint', () => {
  const wide = [{ key: 'code', label: 'Code', pin: 'left' }, ...columns.slice(1)];
  const size = (el, scrollWidth, clientWidth, scrollLeft = 0) => {
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
    el.scrollLeft = scrollLeft;
    fireEvent.scroll(el);
  };

  it('marks the edge that has more to show and the pinned column once scrolled', () => {
    const { container } = render(<DataTable columns={wide} rows={rows} scrollHint rowActions={() => <button type="button">Open</button>} />);
    expect(container.querySelector('.wc-table-frame')).toHaveClass('wc-table-frame--scrollhint');
    const wrap = container.querySelector('.wc-table-wrap');
    // A table that fits has neither mark.
    expect(wrap).not.toHaveClass('has-more-x');
    expect(wrap).not.toHaveClass('is-scrolled-x');

    size(wrap, 1600, 800);
    expect(wrap).toHaveClass('has-more-x');
    expect(wrap).not.toHaveClass('is-scrolled-x');

    size(wrap, 1600, 800, 300);
    expect(wrap).toHaveClass('has-more-x');
    expect(wrap).toHaveClass('is-scrolled-x');

    size(wrap, 1600, 800, 800);
    expect(wrap).not.toHaveClass('has-more-x');
    expect(wrap).toHaveClass('is-scrolled-x');
  });

  it('is off unless asked for', () => {
    const { container } = render(<DataTable columns={wide} rows={rows} />);
    const wrap = container.querySelector('.wc-table-wrap');
    size(wrap, 1600, 800, 300);
    expect(container.querySelector('.wc-table-frame')).not.toHaveClass('wc-table-frame--scrollhint');
    expect(wrap.className).toBe('wc-table-wrap');
  });
});
