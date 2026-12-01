import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Parameters } from './Parameters.jsx';

const admin = { id: 1, login: 'admin', name: 'Test admin', roles: ['admin'] };

const rows = [
  { id: 1, category: 'General', key: 'base_currency', value: 'INR', data_type: 'text', options: null, description: 'Currency all values are reported in' },
  { id: 2, category: 'General', key: 'allow_self_approval', value: 'false', data_type: 'boolean', options: null, description: 'Let a user approve their own changes (not recommended)' },
  { id: 3, category: 'Accounting', key: 'default_lot_method', value: 'fifo', data_type: 'select', options: ['fifo', 'lifo', 'average'], description: 'Tax-lot method for new accounts' },
  { id: 4, category: 'Accounting', key: 'equity_long_term_days', value: '365', data_type: 'integer', options: null, description: 'Holding days after which equity and equity fund gains are long term' },
  { id: 5, category: 'Accounting', key: 'books_closed_until', value: '2025-03-31', data_type: 'date', options: null, description: 'No entries are accepted on or before this date' },
  { id: 6, category: 'Fees', key: 'minimum_fee', value: '2500.00', data_type: 'decimal', options: null, description: 'Smallest fee billed for a period' },
];

function routes(extra = {}) {
  const put = (id) => (url, init) => ({ ...rows.find((r) => r.id === id), value: JSON.parse(init.body).value });
  return {
    'GET /api/parameters': { rows, total: rows.length, page: 1, pageSize: 500 },
    ...Object.fromEntries(rows.map((r) => [`PUT /api/parameters/${r.id}`, put(r.id)])),
    ...extra,
  };
}

const show = (user = admin) =>
  render(
    <Providers route="/admin/parameters" user={user}>
      <Parameters />
    </Providers>,
  );

const puts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [String(url), JSON.parse(init.body)]);

afterEach(() => vi.unstubAllGlobals());

describe('Parameters', () => {
  it('groups parameters by area and gives each an editor for its type', async () => {
    mockFetch(routes());
    show();

    const accounting = (await screen.findByRole('heading', { name: 'Accounting' })).closest('section');
    expect(within(accounting).getAllByRole('listitem')).toHaveLength(3);
    expect(within(screen.getByRole('heading', { name: 'General' }).closest('section')).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'Fees' })).toBeInTheDocument();

    // The description is the label of the control.
    expect(screen.getByRole('textbox', { name: 'Currency all values are reported in' })).toHaveValue('INR');
    expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' })).toHaveValue('fifo');
    const days = screen.getByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' });
    expect(days).toHaveValue('365');
    expect(days).toHaveAttribute('inputmode', 'numeric');
    expect(screen.getByRole('textbox', { name: 'Smallest fee billed for a period' })).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByLabelText('No entries are accepted on or before this date')).toHaveAttribute('type', 'date');
  });

  it('saves a changed value when the field loses focus and says so beside the field', async () => {
    const fetchMock = mockFetch(routes());
    show();

    const days = await screen.findByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' });
    await userEvent.clear(days);
    await userEvent.type(days, '730');
    expect(puts(fetchMock)).toEqual([]); // nothing is sent while typing
    await userEvent.tab();

    const saved = await screen.findByText('Saved');
    expect(within(saved.closest('li')).getByRole('textbox')).toHaveAccessibleName('Holding days after which equity and equity fund gains are long term');
    expect(puts(fetchMock)).toEqual([['/api/parameters/4', { value: '730' }]]);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Holding days after which equity and equity fund gains are long term' })).toHaveValue('730'));
  });

  it('saves once on Enter, and not at all when nothing changed', async () => {
    const fetchMock = mockFetch(routes());
    show();

    const currency = await screen.findByRole('textbox', { name: 'Currency all values are reported in' });
    await userEvent.click(currency);
    await userEvent.tab(); // unchanged: no request
    expect(puts(fetchMock)).toEqual([]);

    const fee = screen.getByRole('textbox', { name: 'Smallest fee billed for a period' });
    await userEvent.clear(fee);
    await userEvent.type(fee, '3,000.50{Enter}');
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    await userEvent.tab();
    expect(puts(fetchMock)).toEqual([['/api/parameters/6', { value: '3000.50' }]]);
  });

  it('saves a switch and a choice as soon as they change', async () => {
    const fetchMock = mockFetch(routes());
    show();

    await userEvent.click(await screen.findByRole('switch', { name: 'Let a user approve their own changes (not recommended)' }));
    await waitFor(() => expect(puts(fetchMock)).toEqual([['/api/parameters/2', { value: 'true' }]]));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).toBeChecked());

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' }), 'Lifo');
    await waitFor(() => expect(puts(fetchMock)).toContainEqual(['/api/parameters/3', { value: 'lifo' }]));
  });

  it('shows why a value was not saved, next to the field', async () => {
    mockFetch(routes({ 'PUT /api/parameters/1': [400, { error: { code: 'validation', message: 'Use a three-letter currency code', details: [{ path: 'value', message: 'Not valid' }] } }] }));
    show();

    const currency = await screen.findByRole('textbox', { name: 'Currency all values are reported in' });
    await userEvent.clear(currency);
    await userEvent.type(currency, 'RUPEES{Enter}');

    const item = (await screen.findByText(/Not saved\. Use a three-letter currency code/)).closest('li');
    expect(within(item).getByRole('textbox')).toHaveValue('RUPEES');
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('is read-only for a user who is not an administrator', async () => {
    const fetchMock = mockFetch(routes());
    show({ id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] });

    expect(await screen.findByRole('textbox', { name: 'Currency all values are reported in' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Let a user approve their own changes (not recommended)' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Tax-lot method for new accounts' })).toBeDisabled();
    expect(screen.getByText(/Only an administrator can change them/)).toBeInTheDocument();
    expect(puts(fetchMock)).toEqual([]);
  });
});
