import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { Books } from './Books.jsx';
import { BOOKS, balanceLine } from './books.js';

const trial = (totals) => ({
  as_of: '2026-12-01',
  columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Ledger account' }, { key: 'kind', label: 'Kind' }, { key: 'debit', label: 'Debit', type: 'money' }, { key: 'credit', label: 'Credit', type: 'money' }],
  rows: [
    { code: 'BANK', name: 'Bank', kind: 'asset', debit: '1138844.0000', credit: '0.0000' },
    { code: 'CAPITAL', name: 'Investor capital', kind: 'capital', debit: '0.0000', credit: '1500000.0000' },
  ],
  totals,
});

const BALANCE_SHEET = {
  as_of: '2026-12-01',
  columns: [{ key: 'section', label: 'Section' }, { key: 'name', label: 'Ledger account' }, { key: 'amount', label: 'Amount', type: 'money' }],
  rows: [
    { section: 'asset', code: 'BANK', name: 'Bank', amount: '1138844.0000' },
    { section: 'asset', code: 'INVESTMENTS', name: 'Investments at cost', amount: '418072.0000' },
    { section: 'capital', code: 'CAPITAL', name: 'Investor capital', amount: '1500000.0000' },
    { section: 'capital', code: 'SURPLUS', name: 'Accumulated surplus', amount: '56916.0000' },
  ],
  memo: { investments_at_cost: '418072.0000', investments_market_value: '450000.0000', unrealized_gain: '31928.0000' },
  totals: { assets: '1556916.0000', liabilities: '0.0000', capital: '1500000.0000', surplus: '56916.0000', liabilities_and_capital: '1556916.0000', difference: '0.0000' },
};

const cells = (row) => within(row).getAllByRole('cell').map((c) => c.textContent);
const show = (route, routes) => {
  const fetchMock = mockFetch(routes);
  render(
    <Providers route={route}>
      <Books />
    </Providers>,
  );
  return fetchMock;
};

describe('Books', () => {
  it('has a tab for every book', () => {
    show('/accounting', {});
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Bank book', 'Security ledger', 'Capital register', 'Open lots', 'Trial balance', 'Movements', 'Profit and loss', 'Balance sheet', 'Income', 'Expenses']);
    expect(BOOKS).toHaveLength(10);
  });

  it('shows the trial balance totals and says it is in balance', async () => {
    show('/accounting?book=trial-balance', { 'GET /api/accounting/trial-balance': trial({ debit: '1560216.0000', credit: '1560216.0000', difference: '0.0000' }) });
    expect(cells(await screen.findByRole('row', { name: /^Total/ }))).toEqual(['Total', '', '', '15,60,216.00', '15,60,216.00']);
    const balance = screen.getByRole('status');
    expect(within(balance).getByText('In balance')).toBeInTheDocument();
    expect(balance).toHaveTextContent('In balanceDebits and credits both total 15,60,216.00.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('row', { name: /^BANK/ })).toHaveTextContent('Asset');
    expect(screen.getByText(/As of 1 Dec 2026/)).toBeInTheDocument();
  });

  it('shows opening balances, movements and closing balances of the ledger for a period', async () => {
    show('/accounting?book=trial-balance-movement', {
      'GET /api/accounting/trial-balance-movement': {
        from: '2025-01-01', to: '2025-03-31',
        columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Ledger account' }, { key: 'opening_debit', label: 'Opening debit', type: 'money' }, { key: 'opening_credit', label: 'Opening credit', type: 'money' },
          { key: 'debit', label: 'Debits', type: 'money' }, { key: 'credit', label: 'Credits', type: 'money' }, { key: 'closing_debit', label: 'Closing debit', type: 'money' }, { key: 'closing_credit', label: 'Closing credit', type: 'money' }],
        rows: [
          { code: 'BANK', name: 'Bank', kind: 'asset', opening_debit: '924220.0000', opening_credit: '0.0000', debit: '3711.0000', credit: '2721.0000', closing_debit: '925210.0000', closing_credit: '0.0000' },
          { code: 'CAPITAL', name: 'Capital', kind: 'capital', opening_debit: '0.0000', opening_credit: '924220.0000', debit: '0.0000', credit: '990.0000', closing_debit: '0.0000', closing_credit: '925210.0000' },
        ],
        totals: { opening_debit: '924220.0000', opening_credit: '924220.0000', debit: '3711.0000', credit: '3711.0000', closing_debit: '925210.0000', closing_credit: '925210.0000', difference: '0.0000' },
      },
    });
    // an account with nothing on one side shows a blank there, not 0.00
    expect(cells(await screen.findByRole('row', { name: /^BANK/ }))).toEqual(['BANK', 'Bank', '9,24,220.00', '', '3,711.00', '2,721.00', '9,25,210.00', '']);
    expect(cells(screen.getByRole('row', { name: /^Total/ }))).toEqual(['Total', '', '9,24,220.00', '9,24,220.00', '3,711.00', '3,711.00', '9,25,210.00', '9,25,210.00']);
  });

  it('says by how much the trial balance is out', async () => {
    show('/accounting?book=trial-balance', { 'GET /api/accounting/trial-balance': trial({ debit: '1560216.0000', credit: '1560000.5000', difference: '215.5000' }) });
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Out of balance by 215.50')).toBeInTheDocument();
    expect(alert).toHaveTextContent('Tell an administrator');
    expect(screen.queryByText('In balance')).not.toBeInTheDocument();
  });

  it('lays out the balance sheet by section with the market value memo', async () => {
    show('/accounting?book=balance-sheet', { 'GET /api/accounting/balance-sheet': BALANCE_SHEET });
    expect(cells(await screen.findByRole('row', { name: /^Total: Assets/ }))).toEqual(['Total: Assets', '15,56,916.00']);
    expect(cells(screen.getByRole('row', { name: /^Total: Capital/ }))).toEqual(['Total: Capital', '15,56,916.00']);
    expect(cells(screen.getByRole('row', { name: /^Total liabilities and capital/ }))).toEqual(['Total liabilities and capital', '15,56,916.00']);
    expect(cells(screen.getByRole('row', { name: /^Memo: investments at market value/ }))).toEqual(['Memo: investments at market value', '4,50,000.00']);
  });

  it('sends the period and coverage for a ranged book and keeps the period across tabs', async () => {
    const user = userEvent.setup();
    const empty = { columns: [{ key: 'date', label: 'Date', type: 'date' }], rows: [], groups: [], totals: {} };
    const fetchMock = show('/accounting', { 'GET /api/accounting/bank-book': empty, 'GET /api/accounting/expenses': empty });
    expect(await screen.findByText('Nothing in the bank book for All clients')).toBeInTheDocument();
    const first = String(fetchMock.mock.calls.find(([u]) => String(u).includes('/accounting/bank-book'))[0]);
    expect(first).toMatch(/scope_kind=firm/);
    expect(first).toMatch(/from=\d{4}-04-01&to=\d{4}-\d{2}-\d{2}/);

    // The period is one button; its popover holds the presets and the two dates.
    await user.click(screen.getByRole('button', { name: /^Period: Financial year to date/ }));
    await user.click(screen.getByRole('option', { name: 'Last financial year' }));
    await user.click(screen.getByRole('button', { name: /^Period: Last financial year/ }));
    const from = screen.getByLabelText('Period: from').value;
    expect(from).toMatch(/-04-01$/);
    expect(screen.getByLabelText('Period: to').value).toMatch(/-03-31$/);
    await user.click(screen.getByRole('tab', { name: 'Expenses' }));
    expect(await screen.findByText('Nothing in the expenses for All clients')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Period: Last financial year/ }));
    expect(screen.getByLabelText('Period: from')).toHaveValue(from);
    expect(String(fetchMock.mock.calls.find(([u]) => String(u).includes('/accounting/expenses'))[0])).toContain(`from=${from}`);
  });
});

describe('balanceLine', () => {
  it('reads the difference the server sends', () => {
    expect(balanceLine({ debit: '100.0000', credit: '100.0000', difference: '0.0000' })).toEqual({ ok: true, title: 'In balance', detail: 'Debits and credits both total 100.00.', text: 'In balance: debits and credits both total 100.00.' });
    expect(balanceLine({ debit: '90.0000', credit: '100.0000', difference: '-10.0000' })).toMatchObject({ ok: false });
    expect(balanceLine({ debit: '90.0000', credit: '100.0000', difference: '-10.0000' }).text).toContain('Out of balance by 10.00.');
    expect(balanceLine(null)).toBeNull();
  });
});
