import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Jobs, REFRESH_MS, formatDuration } from './Jobs.jsx';

const done = { id: 1, job: 'day_end', business_date: '2025-03-31', status: 'done', started_at: '2025-04-01T02:00:00Z', finished_at: '2025-04-01T02:03:05Z', started_by: 'Test operator', params: { force: false }, summary: { accounts_processed: 42, prices_missing: 0, warnings: ['Two accounts had no holdings'] }, error: null };
const failed = { id: 2, job: 'price_import', business_date: '2025-03-31', status: 'failed', started_at: '2025-04-01T01:00:00Z', finished_at: '2025-04-01T01:00:42Z', started_by: null, params: null, summary: null, error: 'Row 14: unknown security code XYZ' };
const running = { id: 3, job: 'accruals', business_date: '2025-04-01', status: 'running', started_at: '2025-04-02T02:00:00Z', finished_at: null, started_by: 'Test admin', params: null, summary: null, error: null };

const show = () =>
  render(
    <Providers route="/admin/jobs">
      <Jobs />
    </Providers>,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('formatDuration', () => {
  it('formats seconds, minutes and hours, and is blank while running', () => {
    expect(formatDuration('2025-04-01T01:00:00Z', '2025-04-01T01:00:42Z')).toBe('42 s');
    expect(formatDuration('2025-04-01T02:00:00Z', '2025-04-01T02:03:05Z')).toBe('3 min 05 s');
    expect(formatDuration('2025-04-01T02:00:00Z', '2025-04-01T03:02:10Z')).toBe('1 h 02 min');
    expect(formatDuration('2025-04-01T02:00:00Z', null)).toBe('');
  });
});

describe('Jobs', () => {
  it('lists runs and opens the summary as labelled values, with the error for a failed run', async () => {
    mockFetch({ 'GET /api/admin/jobs': { rows: [done, failed], total: 2 } });
    show();

    const row = (await screen.findByText('Day end')).closest('tr');
    expect(within(row).getByText('Done')).toBeInTheDocument();
    expect(within(row).getByText('3 min 05 s')).toBeInTheDocument();
    expect(within(row).getByText('31 Mar 2025')).toBeInTheDocument();
    expect(within(row).getByText('Test operator')).toBeInTheDocument();
    expect(screen.queryByText(/refreshes every 10 seconds/)).not.toBeInTheDocument();

    await userEvent.click(within(row).getByText('Day end'));
    let dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Accounts processed').nextElementSibling).toHaveTextContent('42');
    expect(within(dialog).getByText('Prices missing').nextElementSibling).toHaveTextContent('0');
    expect(within(dialog).getByText('Warnings').nextElementSibling).toHaveTextContent('Two accounts had no holdings');
    expect(within(dialog).getByText('Force').nextElementSibling).toHaveTextContent('No');
    expect(within(dialog).queryByText(/\{/)).not.toBeInTheDocument(); // no raw JSON
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1));

    const failedRow = screen.getByText('Price import').closest('tr');
    expect(within(failedRow).getByText('Failed')).toBeInTheDocument();
    expect(within(failedRow).getByText('System')).toBeInTheDocument();
    await userEvent.click(within(failedRow).getByText('Price import'));
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Row 14: unknown security code XYZ')).toBeInTheDocument();
    expect(within(dialog).getByText('This run did not record a summary.')).toBeInTheDocument();
  });

  it('refreshes every 10 seconds while a run is in progress and stops when it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let rows = [running, done];
    const fetchMock = mockFetch({ 'GET /api/admin/jobs': () => ({ rows, total: rows.length }) });
    show();

    expect(await screen.findByText(/1 run is in progress\. This list refreshes every 10 seconds/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rows = [{ ...running, status: 'done', finished_at: '2025-04-02T02:01:00Z' }, done];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_MS + 50);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/in progress/)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_MS * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
