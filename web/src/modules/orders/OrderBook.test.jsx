import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { orderBody } from './NewOrderDialog.jsx';
import { outsideLimit } from './Blocks.jsx';
import { planBody } from './Plans.jsx';
import { OrderBook } from './OrderBook.jsx';
import { CheckResult } from './util.jsx';

afterEach(() => vi.unstubAllGlobals());

const manager = { id: 5, login: 'fm', name: 'Test manager', roles: ['fund_manager'] };
const order = (o) => ({
  id: 1, order_date: '2026-03-12', account_id: 11, account_code: 'AC01', account_name: 'Sample', security_id: 21, security_name: 'Alpha Industries', side: 'buy', quantity: '100.000000', amount: null,
  order_type: 'market', limit_price: null, est_value: '10000.0000', filled_quantity: '0.000000', status: 'draft', has_errors: false, check_result: { errors: [], warnings: [] }, ...o,
});
const rows = [
  order({ id: 1 }),
  order({
    id: 2, security_name: 'Beta Finance', has_errors: true,
    check_result: {
      errors: [{ code: 'insufficient_cash', message: 'This buy needs 10,025 including estimated charges; 9,800 is available' }, { code: 'constraint', overridable: true, message: 'Beta Finance would be 55% of the portfolio; the limit is 50%' }],
      warnings: [{ code: 'constraint', message: 'This order is worth 45,000; the limit per order is 40,000' }],
    },
  }),
  order({ id: 3, security_name: 'Gamma Energy', quantity: null, amount: '5000.0000', check_result: { errors: [{ code: 'constraint', overridable: true, message: 'Gamma Energy is on the no-buy list' }], warnings: [], overridden: { by_name: 'Test compliance', reason: 'Client mandate' } } }),
];
const list = { rows, total: 3, page: 1, pageSize: 50, counts: { draft: 3, filled: 2 } };

describe('CheckResult', () => {
  it('shows errors in brick and warnings as labelled muted text, never as pending', () => {
    const { container } = render(<CheckResult result={rows[1].check_result} />);
    const errors = container.querySelectorAll('.orders-check__error');
    expect(errors).toHaveLength(2);
    expect(errors[0]).toHaveTextContent('Error: This buy needs 10,025 including estimated charges; 9,800 is available');
    const warning = container.querySelector('.orders-check__warning');
    expect(warning).toHaveTextContent('Warning: This order is worth 45,000; the limit per order is 40,000');
    expect(container.innerHTML).not.toMatch(/pending|ochre/);
  });

  it('marks overridden constraint errors and says who overrode them', () => {
    const { container } = render(<CheckResult result={rows[2].check_result} />);
    expect(container.querySelector('.orders-check__error')).toBeNull();
    expect(container).toHaveTextContent('Overridden: Gamma Energy is on the no-buy list');
    expect(container).toHaveTextContent('Override by Test compliance: Client mandate');
  });

  it('says so when everything passed', () => {
    render(<CheckResult result={{ errors: [], warnings: [] }} compact />);
    expect(screen.getByText('Passed')).toBeInTheDocument();
  });
});

describe('orderBody', () => {
  it('is null until the order is complete, then carries a quantity or an amount', () => {
    const base = { account_id: 1, security_id: 2, side: 'buy', basis: 'quantity', quantity: '', amount: '', order_type: 'market', limit_price: '', reason_id: '', note: '' };
    expect(orderBody(base)).toBeNull();
    expect(orderBody({ ...base, quantity: '0' })).toBeNull();
    expect(orderBody({ ...base, quantity: '10', order_type: 'limit' })).toBeNull();
    expect(orderBody({ ...base, quantity: '10' })).toEqual({ account_id: 1, security_id: 2, side: 'buy', quantity: '10', order_type: 'market', limit_price: null, reason_id: null, note: null });
    expect(orderBody({ ...base, basis: 'amount', amount: '5000', quantity: '10' })).toMatchObject({ amount: '5000' });
    expect(orderBody({ ...base, basis: 'amount', amount: '5000', quantity: '10' }).quantity).toBeUndefined();
    expect(orderBody({ ...base, quantity: '10', valid_until: '2026-04-30' }).valid_until).toBe('2026-04-30');
    expect(orderBody({ ...base, quantity: '10', valid_until: '' })).not.toHaveProperty('valid_until');
  });
});

describe('planBody', () => {
  it('sends the number of instalments and the instalments to skip, empty as none', () => {
    const v = { account_id: 1, kind: 'sip', security_id: 2, target_security_id: 3, amount: '5000', frequency: 'weekly', day_of_month: '5', start_date: '2026-01-01', end_date: '', note: '', max_installments: '', skip_installments: '' };
    expect(planBody(v)).toMatchObject({ target_security_id: null, day_of_month: null, end_date: null, max_installments: null, skip_installments: 0 });
    expect(planBody({ ...v, max_installments: '12', skip_installments: '1' })).toMatchObject({ max_installments: '12', skip_installments: '1' });
  });
});

describe('outsideLimit', () => {
  it('is the costly side of a limit: above it for a buy, below it for a sell', () => {
    const buy = { order_type: 'limit', side: 'buy', limit_price: '100.0000' };
    expect(outsideLimit(buy, '100.5')).toBe(true);
    expect(outsideLimit(buy, '100')).toBe(false);
    expect(outsideLimit(buy, '99.75')).toBe(false);
    expect(outsideLimit({ ...buy, side: 'sell' }, '99.75')).toBe(true);
    expect(outsideLimit({ ...buy, side: 'sell' }, '100.5')).toBe(false);
    expect(outsideLimit({ order_type: 'market', side: 'buy', limit_price: null }, '500')).toBe(false);
    expect(outsideLimit(buy, '')).toBe(false);
  });
});

describe('OrderBook', () => {
  it('shows each order with its check result one click away and counts per status', async () => {
    const user = userEvent.setup();
    mockFetch({ 'GET /api/orders': list });
    render(<Providers route="/orders" user={manager}><OrderBook /></Providers>);
    const beta = (await screen.findByText('Beta Finance')).closest('tr');
    // the row says how many errors and warnings; the popover lists them
    const summary = within(beta).getByRole('button', { name: /Pre-trade check: 2 errors, 1 warning/ });
    expect(summary).toHaveTextContent('2 errors · 1 warning');
    await user.click(summary);
    expect(within(beta).getByText(/This buy needs 10,025/)).toBeInTheDocument();
    expect(within(beta).getByText(/would be 55% of the portfolio/)).toBeInTheDocument();
    expect(within(beta).getByText(/limit per order is 40,000/).closest('li')).toHaveClass('orders-check__warning');
    expect(within(screen.getByText('Alpha Industries').closest('tr')).getByText('Passed')).toBeInTheDocument();
    expect(within(screen.getByText('Gamma Energy').closest('tr')).getByText('5,000.00 (amount)')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Draft/ })).toHaveTextContent('3');
    expect(screen.getByRole('tab', { name: /All/ })).toHaveTextContent('5');
    // a fund manager is not compliance: no override
    expect(screen.queryByRole('button', { name: 'Override' })).not.toBeInTheDocument();
  });

  it('keeps the status counts of the whole book while a search is active', async () => {
    // Like the server: the list's own counts follow the search, and are empty when nothing matches.
    const fetchMock = mockFetch({ 'GET /api/orders': (url) => (/[?&]q=/.test(url) ? { rows: [], total: 0, page: 1, pageSize: 50, counts: {} } : list) });
    render(<Providers route="/orders" user={manager}><OrderBook /></Providers>);
    expect(await screen.findByRole('tab', { name: /Draft\s*3/ })).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search orders' }), 'zzzz');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('q=zzzz'))).toBe(true));
    await waitFor(() => expect(screen.queryByText('Alpha Industries')).not.toBeInTheDocument());
    expect(screen.getByRole('tab', { name: /Draft\s*3/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Filled\s*2/ })).toBeInTheDocument();
    // The counts were asked for without the search.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('pageSize=1') && !String(url).includes('q='))).toBe(true);
  });

  it('verifies the selected drafts and reports the ones that failed', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/orders': list,
      'POST /api/orders/verify': { verified: [rows[0]], failed: [{ id: 2, message: 'This buy needs 10,025' }] },
    });
    render(<Providers route="/orders" user={manager}><OrderBook /></Providers>);
    await screen.findByText('Beta Finance');
    // the bulk actions appear with a selection
    expect(screen.queryByRole('button', { name: 'Verify' })).not.toBeInTheDocument();
    const boxes = screen.getAllByRole('checkbox');
    await user.click(boxes[1]);
    await user.click(boxes[2]);
    expect(screen.getByText('2 rows selected')).toBeInTheDocument();
    const verify = screen.getByRole('button', { name: 'Verify' });
    expect(verify).toBeEnabled();
    await user.click(verify);
    expect(await screen.findByText('1 order verified')).toBeInTheDocument();
    expect(screen.getByText(/1 order was not verified/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({ ids: [1, 2] });
  });

  it('lets compliance override an order whose only errors are constraint errors', async () => {
    const user = userEvent.setup();
    const onlyConstraint = order({ id: 4, has_errors: true, check_result: { errors: [{ code: 'constraint', overridable: true, message: 'Alpha Industries would be 55% of the portfolio; the limit is 50%' }], warnings: [] } });
    const fetchMock = mockFetch({
      'GET /api/orders': { ...list, rows: [rows[1], onlyConstraint] },
      'POST /api/orders/4/override': { ...onlyConstraint, has_errors: false },
    });
    render(<Providers route="/orders" user={{ id: 3, login: 'cmp', name: 'Test compliance', roles: ['compliance'] }}><OrderBook /></Providers>);
    await screen.findByText('Beta Finance');
    const buttons = screen.getAllByRole('button', { name: 'Override' });
    expect(buttons).toHaveLength(1); // the order with a cash error cannot be overridden
    await user.click(buttons[0]);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/^Reason/), 'Client mandate allows 60%');
    await user.click(within(dialog).getByRole('button', { name: 'Override errors' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => init?.method === 'POST' && String(url).includes('/orders/4/override'))).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({ reason: 'Client mandate allows 60%' });
  });

  it('checks a new order as it is typed and creates it', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/orders': { rows: [], total: 0, page: 1, pageSize: 50, counts: {} },
      'GET /api/orders/reasons': [{ id: 1, code: 'CLIENT', name: 'Client instruction' }],
      'GET /api/accounts': [{ id: 11, label: 'AC01 - Sample' }],
      'GET /api/securities': [{ id: 21, label: 'Alpha Industries' }],
      'GET /api/accounts/11': { id: 11, code: 'AC01', name: 'Sample' },
      'GET /api/securities/21': { id: 21, name: 'Alpha Industries' },
      'POST /api/orders/check': { est_price: '100.000000', est_value: '20000.0000', check_result: { est_charges: '50.0000', errors: [{ code: 'insufficient_cash', message: 'This buy needs 20,050 including estimated charges; 9,000 is available' }], warnings: [] } },
      'POST /api/orders': [201, order({ id: 8, has_errors: true })],
    });
    render(<Providers route="/orders" user={manager}><OrderBook /></Providers>);
    await user.click(await screen.findByRole('button', { name: 'New order' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Choose the account, the security and the size to see the checks.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/^Account/), 'AC');
    await user.click(await screen.findByText('AC01 - Sample'));
    await user.type(within(dialog).getByLabelText(/^Security/), 'Al');
    await user.click(await screen.findByText('Alpha Industries'));
    await user.type(within(dialog).getByLabelText(/^Quantity/), '200');
    expect(await within(dialog).findByText(/This buy needs 20,050/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Estimated value 20,000.00/)).toBeInTheDocument();
    const checkCall = fetchMock.mock.calls.find(([url, init]) => init?.method === 'POST' && String(url).endsWith('/orders/check'));
    expect(JSON.parse(checkCall[1].body)).toMatchObject({ account_id: 11, security_id: 21, side: 'buy', quantity: '200', order_type: 'market' });
    await user.click(within(dialog).getByRole('button', { name: 'Create draft order' }));
    expect(await screen.findByText('Order 8 created as a draft with errors')).toBeInTheDocument();
  });
});
