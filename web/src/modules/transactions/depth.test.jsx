import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { TransactionForm } from './TransactionForm.jsx';
import { TransferPage, missingForTransfer } from './TransferPage.jsx';
import { UnsettledTrades } from './UnsettledTrades.jsx';
import { EMPTY_VALUES, buildPayload } from './lib/payload.js';
import { fieldsFor } from './lib/txnTypes.js';
import { ACCOUNT, SECURITY, TYPES, txn } from './testData.js';

const BUY = TYPES.find((t) => t.code === 'BUY');
const DEPOSIT = TYPES.find((t) => t.code === 'DEPOSIT');
const bodies = (fetchMock, method, path) => fetchMock.mock.calls.filter(([url, init = {}]) => String(url).split('?')[0] === path && (init.method || 'GET') === method).map(([, init]) => JSON.parse(init.body));

describe('parts of taxes', () => {
  it('are offered on purchases and sales only, and sent when filled in', () => {
    expect(fieldsFor(BUY).tax_parts).toBe(true);
    expect(fieldsFor(DEPOSIT).tax_parts).toBe(false);
    const values = { ...EMPTY_VALUES, account_id: 1, security_id: 9, trade_date: '2026-12-01', quantity: '100', price: '250', stt: '25', stamp_duty: ' 3.75 ', gst: '' };
    expect(buildPayload(BUY, values)).toMatchObject({ stt: '25', stamp_duty: '3.75' });
    expect(buildPayload(BUY, values)).not.toHaveProperty('gst');
    expect(buildPayload(DEPOSIT, { ...values, gross_amount: '500' })).not.toHaveProperty('stt');
  });

  it('the entry form previews them and says how the account treats transaction tax', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch({
      'GET /api/txn-types': TYPES,
      'GET /api/accounts/1/full': { ...ACCOUNT, stt_treatment: 'expense' },
      'GET /api/securities/9/full': SECURITY,
      'GET /api/transactions/settlement-date': { settle_date: '2026-12-02', days: 1, basis: 'cycle' },
      'GET /api/transactions/books-lock': { locked_through: null },
      'POST /api/transactions/preview': { preview: true, txn: txn(), lots: [], closures: [], ledger: [] },
    });
    render(
      <Providers route="/transactions/new?account_id=1&security_id=9&type=BUY">
        <TransactionForm />
      </Providers>,
    );
    await user.type(await screen.findByLabelText(/^Quantity/), '100');
    await user.type(screen.getByLabelText(/^Price/), '250');
    await user.type(screen.getByLabelText(/^of which transaction tax/), '25');
    expect(await screen.findByText('Charged as an expense for this account: not part of cost or of the gain')).toBeInTheDocument();
    await waitFor(() => expect(bodies(fetchMock, 'POST', '/api/transactions/preview').some((b) => b.stt === '25')).toBe(true));

    // The usual settlement date is offered, not imposed.
    expect(await screen.findByText('Usually 2 Dec 2026 for this instrument')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use usual date' }));
    await waitFor(() => expect(bodies(fetchMock, 'POST', '/api/transactions/preview').some((b) => b.settle_date === '2026-12-02')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Use usual date' })).not.toBeInTheDocument();
  });

  it('warns before saving when the trade date is in a closed period', async () => {
    mockFetch({
      'GET /api/txn-types': TYPES,
      'GET /api/accounts/1/full': ACCOUNT,
      'GET /api/securities/9/full': SECURITY,
      'GET /api/transactions/books-lock': { locked_through: '2030-03-31' },
    });
    render(
      <Providers route="/transactions/new?account_id=1&security_id=9&type=BUY">
        <TransactionForm />
      </Providers>,
    );
    expect(await screen.findByText('The books are closed up to 31 Mar 2030. Use a later date')).toBeInTheDocument();
  });
});

describe('TransferPage', () => {
  it('lists what is still needed and keeps the button off until then', async () => {
    expect(missingForTransfer({ from_account_id: 1, to_account_id: 2, security_id: 9, trade_date: '2026-12-01', quantity: '5', price: '10' })).toEqual([]);
    expect(missingForTransfer({ from_account_id: 1, to_account_id: null, security_id: null, trade_date: '2026-12-01', quantity: ' ', price: '10' })).toEqual(['Account to transfer to', 'Security', 'Quantity']);
    mockFetch({});
    render(
      <Providers>
        <TransferPage />
      </Providers>,
    );
    expect(screen.getByRole('heading', { name: 'Transfer between accounts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Post transfer' })).toBeDisabled();
    // The busy state goes through the Button's own prop, never as a stray DOM attribute.
    expect(screen.getByRole('button', { name: 'Post transfer' })).not.toHaveAttribute('loading');
    expect(screen.getByText(/Still needed: Account to transfer from, Account to transfer to, Security, Quantity, Value per unit\./)).toBeInTheDocument();
  });

  it('is not offered to someone who cannot post', () => {
    mockFetch({});
    render(
      <Providers user={{ id: 3, login: 'rm', name: 'Viewer', roles: ['viewer'] }}>
        <TransferPage />
      </Providers>,
    );
    expect(screen.getByText('You cannot transfer holdings')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Post transfer' })).not.toBeInTheDocument();
  });
});

describe('UnsettledTrades', () => {
  it('shows the cash still to move and the trades behind it', async () => {
    mockFetch({
      'GET /api/transactions/unsettled': {
        as_of: '2026-12-01',
        rows: [txn({ id: 51, settle_date: '2026-12-02', net_amount: '-25075.0000' })],
        totals: { cash_to_receive: '0.0000', cash_to_pay: '-25075.0000', net: '-25075.0000', trades: 1 },
      },
    });
    render(
      <Providers>
        <UnsettledTrades />
      </Providers>,
    );
    expect(await screen.findByText('1 trade')).toBeInTheDocument();
    expect(screen.getAllByText(/25,075\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText('Purchases awaiting settlement')).toBeInTheDocument();
  });

  it('says so when nothing is waiting', async () => {
    mockFetch({ 'GET /api/transactions/unsettled': { as_of: '2026-12-01', rows: [], totals: { cash_to_receive: '0.0000', cash_to_pay: '0.0000', net: '0.0000', trades: 0 } } });
    render(
      <Providers>
        <UnsettledTrades />
      </Providers>,
    );
    expect(await screen.findByText('Everything has settled')).toBeInTheDocument();
  });
});
