import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Expenses, describeExpense } from './Expenses.jsx';

afterEach(() => vi.unstubAllGlobals());

const fund = { id: 4, name: 'Sample Income Fund', unit_precision: 4 };
const audit = {
  id: 1, fund_id: 4, name: 'Audit fee', basis: 'fixed', annual_amount: '36500.0000', rate_pct: null, accrue_from: '2025-04-02', accrue_to: null, notes: null,
  accrued: '2000.00', paid: '1500.00', payable: '500.00', days_without_base: 0,
  payments: [{ id: 9, fund_expense_id: 1, date: '2025-04-15', amount: '1500.0000', status: 'paid', txn_id: 77, narration: null, cancel_reason: null }],
};
const trustee = {
  id: 2, fund_id: 4, name: 'Trustee fee', basis: 'pct_net_assets', annual_amount: null, rate_pct: '0.730000', accrue_from: '2025-04-02', accrue_to: '2026-03-31', notes: 'Trust deed',
  accrued: '1459.66', paid: '0.00', payable: '1459.66', days_without_base: 0, payments: [],
};
const listing = { as_of: '2025-04-21', accrued: '3459.66', paid: '1500.00', payable: '1959.66', rows: [audit, trustee] };
const posts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => ['POST', 'PUT'].includes(init?.method)).map(([url, init]) => [init.method, String(url).split('/api')[1], JSON.parse(init.body ?? 'null')]);
const viewer = { id: 8, login: 'view', name: 'Viewer', roles: ['viewer'] };

describe('fund expenses', () => {
  it('describes how each is charged', () => {
    expect(describeExpense(audit)).toMatch(/36,500\.00 a year$/);
    expect(describeExpense(trustee)).toBe('0.73% of net assets a year');
  });

  it('lists accrued, paid and owed with totals, and the payments', async () => {
    mockFetch({ 'GET /api/funds/4/expenses': listing });
    render(<Providers><Expenses fund={fund} /></Providers>);
    await screen.findByText('Ongoing');
    const table = screen.getByRole('table', { name: 'Fund expenses' });
    const row = within(table).getByText('Audit fee').closest('tr');
    expect(within(row).getByText('Ongoing')).toBeInTheDocument();
    expect(within(row).getByText(/2,000\.00/)).toBeInTheDocument();
    expect(within(row).getByText(/^(₹\s?)?500\.00$/)).toBeInTheDocument();
    const total = within(table).getByText('Total').closest('tr');
    expect(within(total).getByText(/1,959\.66/)).toBeInTheDocument();
    expect(screen.getByText(/Accrued, paid and still owed on/)).toBeInTheDocument();
    const payments = screen.getByRole('table', { name: 'Expense payments' });
    expect(within(payments).getByText('Paid')).toBeInTheDocument();
  });

  it('adds an expense charged on net assets, checking the form first', async () => {
    const fetchMock = mockFetch({ 'GET /api/funds/4/expenses': { ...listing, rows: [] }, 'POST /api/funds/4/expenses': [201, { ...trustee, id: 3 }] });
    render(<Providers><Expenses fund={fund} /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
    const dialog = screen.getByRole('dialog', { name: 'Add fund expense' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add expense' }));
    expect(within(dialog).getByText('Enter a name, for example Audit fee.')).toBeInTheDocument();
    expect(within(dialog).getByText('Enter the amount a year.')).toBeInTheDocument();
    expect(posts(fetchMock)).toEqual([]);
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Trustee fee');
    await userEvent.click(within(dialog).getByRole('radio', { name: '% of net assets a year' }));
    await userEvent.type(within(dialog).getByLabelText(/^Percentage a year/), '0.73');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add expense' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]).toEqual(['POST', '/funds/4/expenses', expect.objectContaining({ name: 'Trustee fee', basis: 'pct_net_assets', rate_pct: '0.73' })]);
    expect(await screen.findByText('Expense added. It is included from the next NAV computed')).toBeInTheDocument();
  });

  it('pays what is owed, and cancels a payment only with a reason', async () => {
    const fetchMock = mockFetch({
      'GET /api/funds/4/expenses': listing,
      'POST /api/funds/4/expenses/1/payments': [201, { id: 10, status: 'paid' }],
      'POST /api/funds/4/expense-payments/9/cancel': { id: 9, status: 'cancelled' },
    });
    render(<Providers><Expenses fund={fund} /></Providers>);
    await userEvent.click(await screen.findByRole('button', { name: 'Pay Audit fee' }));
    const dialog = screen.getByRole('dialog', { name: 'Pay Audit fee' });
    expect(within(dialog).getByLabelText(/^Amount/)).toHaveValue('500.00');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Pay' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]).toEqual(['POST', '/funds/4/expenses/1/payments', expect.objectContaining({ amount: '500.00' })]);

    await userEvent.click(screen.getByRole('button', { name: /Cancel payment of/ }));
    const confirm = screen.getByRole('dialog', { name: 'Cancel this payment?' });
    expect(within(confirm).getByRole('button', { name: 'Cancel payment' })).toBeDisabled();
    await userEvent.type(within(confirm).getByLabelText(/^Reason/), 'Paid twice');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Cancel payment' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
    expect(posts(fetchMock)[1]).toEqual(['POST', '/funds/4/expense-payments/9/cancel', { reason: 'Paid twice' }]);
  });

  it('a viewer sees the figures and cannot change anything', async () => {
    mockFetch({ 'GET /api/funds/4/expenses': listing });
    render(<Providers user={viewer}><Expenses fund={fund} /></Providers>);
    await screen.findByText('Ongoing');
    expect(screen.queryByRole('button', { name: 'Add expense' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay Audit fee' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel payment of/ })).not.toBeInTheDocument();
  });
});
