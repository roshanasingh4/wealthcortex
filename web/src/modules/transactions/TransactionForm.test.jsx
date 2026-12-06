import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { TransactionForm } from './TransactionForm.jsx';
import { ACCOUNT, SECURITY, TYPES, txn } from './testData.js';

const PREVIEW = {
  preview: true,
  txn: txn(),
  lots: [{ id: 7, acquired_date: '2026-12-01', side: 'long', quantity_open: '100.000000', cost_per_unit: '250.7500000000', cost_total: '25075.0000' }],
  closures: [],
  ledger: [
    { id: 1, ledger_account: 'INVESTMENTS', ledger_account_name: 'Investments at cost', debit: '25075.0000', credit: '0.0000' },
    { id: 2, ledger_account: 'BANK', ledger_account_name: 'Bank', debit: '0.0000', credit: '25075.0000' },
  ],
};

function setup(routes = {}, route = '/transactions/new?account_id=1&security_id=9&type=BUY') {
  const fetchMock = mockFetch({
    'GET /api/txn-types': TYPES,
    'GET /api/accounts/1/full': ACCOUNT,
    'GET /api/securities/9/full': SECURITY,
    'GET /api/valuation/accounts': { as_of: '2026-12-01', rows: [{ account_id: 1, cash: '787844.0000' }], totals: {} },
    'GET /api/valuation/holdings': { as_of: '2026-12-01', rows: [{ security_id: 9, quantity: '300.000000' }], groups: [], totals: {} },
    'POST /api/transactions/preview': PREVIEW,
    'POST /api/transactions': [201, { ...PREVIEW, txn: txn({ id: 77 }) }],
    ...routes,
  });
  render(
    <Providers route={route}>
      <TransactionForm />
    </Providers>,
  );
  return fetchMock;
}

const bodies = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init = {}]) => String(url).split('?')[0] === path && (init.method || 'GET') === method).map(([, init]) => JSON.parse(init.body));

describe('TransactionForm', () => {
  it('shows only the fields the chosen type needs', async () => {
    const user = userEvent.setup();
    setup();
    expect(await screen.findByLabelText(/^Quantity/)).toBeInTheDocument();
    for (const label of [/^Security \(required\)/, /^Price/, /^Gross amount/, /^Brokerage/, /^Taxes/, /^Other charges/, /^Broker$/]) expect(screen.getByLabelText(label)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Accrued interest/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Total cost/)).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: "Paid from the account's cash" })).toBeChecked();
    // Types that cannot be entered by hand are not offered.
    expect(screen.queryByRole('radio', { name: /Corporate action/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Security transferred in' }));
    expect(screen.getByLabelText(/^Total cost/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Original acquisition date/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Brokerage/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Gross amount/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Brought in by the investor' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    expect(screen.getByRole('radio', { name: 'Capital deposit' })).toBeChecked();
    expect(screen.getByLabelText(/^Amount/)).toBeInTheDocument();
    for (const label of [/^Security \(required\)/, /^Quantity/, /^Price/, /^Brokerage/, /^Broker$/]) expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
  });

  it('shows the account status and cash, the latest price and the holding', async () => {
    setup();
    expect(await screen.findByText(/Active · Cash balance 7,87,844.00/)).toBeInTheDocument();
    expect(await screen.findByText(/Latest price 260.00 on 28 Nov 2026 · Holding in this account 300/)).toBeInTheDocument();
  });

  it('works out gross, previews the entry and shows lots, ledger and resulting cash', async () => {
    const user = userEvent.setup();
    const fetchMock = setup();
    await user.type(await screen.findByLabelText(/^Quantity/), '100');
    await user.type(screen.getByLabelText(/^Price/), '250.5');
    expect(screen.getByLabelText(/^Gross amount/)).toHaveValue('25050.00');
    await user.type(screen.getByLabelText(/^Brokerage/), '25');

    const panel = screen.getByRole('complementary', { name: 'What this entry will do' });
    expect(await within(panel).findByText('Lot that will be opened')).toBeInTheDocument();
    expect(within(panel).getByText('-25,075.00')).toBeInTheDocument();
    // 7,87,844.00 less 25,075.00
    expect(within(panel).getByText('7,62,769.00')).toBeInTheDocument();
    expect(within(panel).getByText('250.75')).toBeInTheDocument();
    expect(within(panel).getByText('Investments at cost')).toBeInTheDocument();
    expect(within(panel).getByText('Debits equal credits')).toBeInTheDocument();
    expect(within(panel).queryByText('Out of balance')).not.toBeInTheDocument();

    await waitFor(() => {
      const sent = bodies(fetchMock, 'POST', '/api/transactions/preview');
      expect(sent[sent.length - 1]).toEqual({ account_id: 1, type: 'BUY', trade_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), security_id: 9, quantity: '100', price: '250.5', brokerage: '25', capital_treatment: 'cash' });
    });
  });

  it('puts a business-rule refusal in plain words', async () => {
    const user = userEvent.setup();
    setup({
      'POST /api/transactions/preview': [422, { error: { code: 'business_rule', message: 'SELL of 99999 on 2026-12-01 (transaction 12) exceeds the quantity held on that date (300)', details: [{ path: 'quantity', message: 'Only 300 held on 2026-12-01' }] } }],
    });
    await user.click(await screen.findByRole('radio', { name: 'Sell' }));
    await user.type(screen.getByLabelText(/^Quantity/), '99999');
    const panel = screen.getByRole('complementary', { name: 'What this entry will do' });
    expect(await within(panel).findByText('This is more than the account holds')).toBeInTheDocument();
    expect(within(panel).getByText(/Only 300 held on 1 Dec 2026/)).toBeInTheDocument();
  });

  it('posts the payload, with a typed gross amount only when it differs', async () => {
    const user = userEvent.setup();
    const fetchMock = setup();
    await user.type(await screen.findByLabelText(/^Quantity/), '100');
    await user.type(screen.getByLabelText(/^Price/), '250.5');
    await user.clear(screen.getByLabelText(/^Gross amount/));
    await user.type(screen.getByLabelText(/^Gross amount/), '25000');
    await user.type(screen.getByLabelText(/^External reference/), 'CN-9');
    await user.click(screen.getByRole('radio', { name: 'Brought in by the investor' }));
    await user.click(screen.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(bodies(fetchMock, 'POST', '/api/transactions')).toHaveLength(1));
    expect(bodies(fetchMock, 'POST', '/api/transactions')[0]).toEqual({
      account_id: 1, type: 'BUY', trade_date: expect.any(String), security_id: 9, quantity: '100', price: '250.5', gross_amount: '25000', capital_treatment: 'capital', external_ref: 'CN-9',
    });
    expect(await screen.findByText('Transaction saved')).toBeInTheDocument();
  });

  it('shows server field errors on the fields', async () => {
    const user = userEvent.setup();
    setup({ 'POST /api/transactions': [422, { error: { code: 'business_rule', message: 'Quantity must be greater than zero', details: [{ path: 'quantity', message: 'Must be greater than zero' }] } }] });
    await user.type(await screen.findByLabelText(/^Quantity/), '0');
    await user.click(screen.getByRole('button', { name: 'Save transaction' }));
    expect(await screen.findByText('Must be greater than zero')).toBeInTheDocument();
    expect(screen.getByLabelText(/^Quantity/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('clears the message under a field once that field is changed', async () => {
    const user = userEvent.setup();
    setup({ 'POST /api/transactions': [422, { error: { code: 'business_rule', message: 'Quantity must be greater than zero', details: [{ path: 'quantity', message: 'Must be greater than zero' }] } }] });
    await user.type(await screen.findByLabelText(/^Quantity/), '0');
    await user.click(screen.getByRole('button', { name: 'Save transaction' }));
    expect(await screen.findByText('Must be greater than zero')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Quantity/), '5');
    expect(screen.queryByText('Must be greater than zero')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Quantity/)).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('"Save and add another" keeps the account, date and broker and clears the rest', async () => {
    const user = userEvent.setup();
    const fetchMock = setup({ 'GET /api/brokers': [{ id: 3, label: 'Northfield Broking' }] });
    await user.type(await screen.findByLabelText(/^Quantity/), '100');
    await user.type(screen.getByLabelText(/^Price/), '250.5');
    await user.click(screen.getByLabelText(/^Broker$/));
    await user.click(await screen.findByRole('option', { name: 'Northfield Broking' }));
    const tradeDate = screen.getByLabelText(/^Trade date/).value;

    await user.click(screen.getByRole('button', { name: 'Save and add another' }));
    await waitFor(() => expect(bodies(fetchMock, 'POST', '/api/transactions')).toHaveLength(1));
    expect(bodies(fetchMock, 'POST', '/api/transactions')[0]).toMatchObject({ account_id: 1, security_id: 9, broker_id: 3, quantity: '100' });

    await waitFor(() => expect(screen.getByLabelText(/^Quantity/)).toHaveValue(''));
    expect(screen.getByLabelText(/^Price/)).toHaveValue('');
    expect(screen.getByLabelText(/^Security \(required\)/)).toHaveValue('');
    expect(screen.getByLabelText(/^Account/)).toHaveValue('AC001 - Sample Growth Account');
    expect(screen.getByLabelText(/^Broker$/)).toHaveValue('Northfield Broking');
    expect(screen.getByLabelText(/^Trade date/)).toHaveValue(tradeDate);
    expect(screen.getByRole('radio', { name: 'Buy' })).toBeChecked();
    expect(screen.getByText(/Fill in security, quantity/)).toBeInTheDocument();
  });
});

describe('TransactionForm, amending', () => {
  it('loads the original, asks for a reason and saves with PUT', async () => {
    const user = userEvent.setup();
    const { MemoryRouter, Route, Routes } = await import('react-router-dom');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AuthContext } = await import('../../lib/auth.jsx');
    const { CoverageProvider } = await import('../../lib/coverage.jsx');
    const { ToastProvider } = await import('../../ui/Toast.jsx');
    const fetchMock = mockFetch({
      'GET /api/txn-types': TYPES,
      'GET /api/transactions/41': { ...txn(), ledger_entries: [], lots: [], closures: [] },
      'GET /api/accounts/1/full': ACCOUNT,
      'GET /api/securities/9/full': SECURITY,
      'GET /api/valuation/accounts': { rows: [{ account_id: 1, cash: '787844.0000' }] },
      'GET /api/valuation/holdings': { rows: [] },
      'POST /api/transactions/preview': PREVIEW,
      'PUT /api/transactions/41': { ...PREVIEW, txn: txn({ id: 43 }) },
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
        <AuthContext.Provider value={{ user: { id: 7, login: 'ops', name: 'Test operator', roles: ['operations'] }, status: 'authed' }}>
          <ToastProvider>
            <CoverageProvider>
              <MemoryRouter initialEntries={['/transactions/41/amend']}>
                <Routes>
                  <Route path="/transactions/:id/amend" element={<TransactionForm />} />
                  <Route path="/transactions/:id" element={<p>Detail page</p>} />
                </Routes>
              </MemoryRouter>
            </CoverageProvider>
          </ToastProvider>
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText(/^Quantity/)).toHaveValue('100');
    expect(screen.getByLabelText(/^Price/)).toHaveValue('250.5');
    expect(screen.getByLabelText(/^Brokerage/)).toHaveValue('25');
    expect(screen.getByLabelText(/^Account/)).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save and add another' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save amendment' }));
    expect(await screen.findByText('Say why this is being changed')).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/^Quantity/));
    await user.type(screen.getByLabelText(/^Quantity/), '120');
    await user.type(screen.getByLabelText(/^Reason for the change/), 'Contract note says 120');
    await user.click(screen.getByRole('button', { name: 'Save amendment' }));
    expect(await screen.findByText('Detail page')).toBeInTheDocument();
    expect(bodies(fetchMock, 'PUT', '/api/transactions/41')[0]).toMatchObject({ account_id: 1, type: 'BUY', security_id: 9, quantity: '120', price: '250.5', brokerage: '25', reason: 'Contract note says 120' });
  });
});
