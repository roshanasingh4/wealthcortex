import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { today } from '../../lib/format.js';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { isChanged, PriceEntry } from './PriceEntry.jsx';

const securities = [
  { id: 1, code: 'EQ001', name: 'Sample Industries', isin: 'INE000A01001', family: 'equity', price: '250.5000', price_date: '2026-01-05' },
  { id: 2, code: 'EQ002', name: 'Example Motors', isin: 'INE000A01002', family: 'equity', price: '99.0000', price_date: today() },
  { id: 3, code: 'MF001', name: 'Sample Growth Fund', isin: null, family: 'fund', price: null, price_date: null },
];

const renderPage = (route = '/securities/prices') =>
  render(
    <Providers route={route}>
      <PriceEntry />
    </Providers>,
  );

afterEach(() => vi.unstubAllGlobals());

describe('PriceEntry', () => {
  it('posts only the rows that were changed', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/securities/price-grid': { date: today(), rows: securities, total: securities.length, page: 1, pageSize: 50 },
      'GET /api/prices/missing': { date: today(), stale_after_days: 5, rows: [] },
      'POST /api/prices/bulk': { received: 2, inserted: 2, updated: 0, failed: 0, errors: [] },
    });
    renderPage();

    expect(await screen.findByText('Sample Industries')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save prices' });
    expect(save).toBeDisabled();

    await user.type(screen.getByLabelText('New price for EQ001'), '251.75');
    // Typing the price already on file for this date is not a change.
    await user.type(screen.getByLabelText('New price for EQ002'), '99');
    await user.type(screen.getByLabelText('New price for MF001'), '12.3456');

    await user.click(screen.getByRole('button', { name: 'Save prices (2)' }));

    expect(await screen.findByText('2 prices saved')).toBeInTheDocument();
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0][1].body)).toEqual([
      { security_id: 1, date: today(), close: '251.75', source: 'manual' },
      { security_id: 3, date: today(), close: '12.3456', source: 'manual' },
    ]);
    expect(screen.getByLabelText('New price for EQ001')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Save prices' })).toBeDisabled();
  });

  it('marks the rows the server could not save and keeps what was typed', async () => {
    const user = userEvent.setup();
    mockFetch({
      'GET /api/securities/price-grid': { date: today(), rows: securities, total: securities.length, page: 1, pageSize: 50 },
      'GET /api/prices/missing': { date: today(), stale_after_days: 5, rows: [] },
      'POST /api/prices/bulk': {
        received: 2,
        inserted: 1,
        updated: 0,
        failed: 1,
        errors: [{ index: 1, message: 'Price must be greater than zero', details: [{ path: 'close', message: 'Must be greater than zero' }] }],
      },
    });
    renderPage();

    await user.type(await screen.findByLabelText('New price for EQ001'), '251.75');
    await user.type(screen.getByLabelText('New price for MF001'), '0');
    await user.click(screen.getByRole('button', { name: 'Save prices (2)' }));

    const failedRow = (await screen.findByText(/Price must be greater than zero/)).closest('tr');
    expect(within(failedRow).getByText('MF001')).toBeInTheDocument();
    expect(screen.getByLabelText('New price for MF001')).toHaveValue('0');
    expect(screen.getByLabelText('New price for MF001')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('New price for EQ001')).toHaveValue('');
    expect(screen.getByRole('status')).toHaveTextContent('1 saved');
    expect(screen.getByText('1 of 2 prices were not saved. The rows are marked.')).toBeInTheDocument();
  });

  it('lists missing prices on their own tab', async () => {
    mockFetch({
      'GET /api/securities/price-grid': { date: today(), rows: securities, total: securities.length, page: 1, pageSize: 50 },
      'GET /api/prices/missing': {
        date: today(),
        stale_after_days: 5,
        rows: [{ id: 3, code: 'MF001', name: 'Sample Growth Fund', isin: null, family: 'fund', last_price_date: null, last_close: null, days_stale: null }],
      },
    });
    renderPage('/securities/prices?tab=missing');

    expect(await screen.findByText('Sample Growth Fund')).toBeInTheDocument();
    expect(screen.getByText('Never priced')).toBeInTheDocument();
    expect(screen.queryByText('Sample Industries')).not.toBeInTheDocument();
    expect(screen.getByLabelText('New price for MF001')).toBeInTheDocument();
  });
});

describe('isChanged', () => {
  const row = { price: '99.0000', price_date: '2026-03-12' };
  it('ignores blanks and the price already on file for the date', () => {
    expect(isChanged(row, '', '2026-03-12')).toBe(false);
    expect(isChanged(row, undefined, '2026-03-12')).toBe(false);
    expect(isChanged(row, '99', '2026-03-12')).toBe(false);
    expect(isChanged(row, '99.00', '2026-03-12')).toBe(false);
  });
  it('counts a different price, or the same price on another date', () => {
    expect(isChanged(row, '99.01', '2026-03-12')).toBe(true);
    expect(isChanged(row, '99', '2026-03-13')).toBe(true);
    expect(isChanged({ price: null, price_date: null }, '5', '2026-03-12')).toBe(true);
  });
});
