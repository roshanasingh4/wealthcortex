import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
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
});
