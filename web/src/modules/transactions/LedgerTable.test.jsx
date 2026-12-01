import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LedgerTable, ledgerCsv } from './LedgerTable.jsx';

const BANK_BOOK = {
  columns: [
    { key: 'date', label: 'Date', type: 'date' }, { key: 'type_name', label: 'Type' },
    { key: 'receipt', label: 'Receipt', type: 'money' }, { key: 'payment', label: 'Payment', type: 'money' }, { key: 'balance', label: 'Balance', type: 'money' },
  ],
  rows: [
    { txn_id: 1, account_id: 1, date: '2026-05-02', type_name: 'Buy', receipt: '0.0000', payment: '96000.0000', balance: '704000.0000' },
    { txn_id: 2, account_id: 1, date: '2026-08-01', type_name: 'Dividend received', receipt: '2700.0000', payment: '0.0000', balance: '706700.0000' },
    { txn_id: 3, account_id: 2, date: '2026-05-10', type_name: 'Buy', receipt: '0.0000', payment: '69000.0000', balance: '431000.0000' },
  ],
  groups: [
    { account_id: 1, account_code: 'AC001', account_name: 'Sample Growth Account', opening: '800000.0000', receipts: '2700.0000', payments: '96000.0000', closing: '706700.0000' },
    { account_id: 2, account_code: 'AC002', account_name: 'Sample Income Account', opening: '500000.0000', receipts: '0.0000', payments: '69000.0000', closing: '431000.0000' },
  ],
  totals: { opening: '1300000.0000', receipts: '2700.0000', payments: '165000.0000', closing: '1137700.0000' },
};

const OPTIONS = {
  group: { opening: (g) => ({ balance: g.opening }), closing: (g) => ({ receipt: g.receipts, payment: g.payments, balance: g.closing }) },
  closingLabel: 'Closing balance',
  totals: { label: 'All accounts', values: (t) => ({ receipt: t.receipts, payment: t.payments, balance: t.closing }) },
};

const cells = (row) => within(row).getAllByRole('cell').map((c) => c.textContent);

describe('LedgerTable', () => {
  it('renders each group with its opening line, rows and subtotal, then the totals', () => {
    render(<LedgerTable data={BANK_BOOK} options={OPTIONS} />);
    const rows = screen.getAllByRole('row').map((r) => r.textContent);
    expect(rows).toHaveLength(1 + 2 * 3 + 3 + 1);
    expect(screen.getByRole('columnheader', { name: 'AC001 - Sample Growth Account' })).toBeInTheDocument();

    expect(cells(screen.getByRole('row', { name: /^Opening balance 8,00,000.00$/ }))).toEqual(['', 'Opening balance', '', '', '8,00,000.00']);
    expect(cells(screen.getByRole('row', { name: /Closing balance: AC001/ }))).toEqual(['', 'Closing balance: AC001 - Sample Growth Account', '2,700.00', '96,000.00', '7,06,700.00']);
    expect(cells(screen.getByRole('row', { name: /Closing balance: AC002/ }))).toEqual(['', 'Closing balance: AC002 - Sample Income Account', '0.00', '69,000.00', '4,31,000.00']);
    expect(cells(screen.getByRole('row', { name: /^All accounts/ }))).toEqual(['', 'All accounts', '2,700.00', '1,65,000.00', '11,37,700.00']);
    // Rows sit under their own account, in order.
    expect(rows.indexOf(rows.find((r) => r.includes('10 May 2026')))).toBeGreaterThan(rows.indexOf(rows.find((r) => r.includes('Closing balance: AC001'))));
  });

  it('groups rows by section and adds up each section when the server sends no groups', () => {
    const data = {
      columns: [{ key: 'section', label: 'Section' }, { key: 'name', label: 'Ledger account' }, { key: 'amount', label: 'Amount', type: 'money' }],
      rows: [
        { section: 'income', code: 'REALIZED_GAIN', name: 'Realized gain or loss', amount: '57216.0000' },
        { section: 'income', code: 'DIVIDEND_INCOME', name: 'Dividend income', amount: '3000.0000' },
        { section: 'expense', code: 'OTHER_EXPENSE', name: 'Other expenses', amount: '1500.0000' },
      ],
      totals: { income: '60216.0000', expenses: '1500.0000', net_profit: '58716.0000' },
    };
    render(<LedgerTable data={data} options={{ hide: ['section'], closingLabel: 'Total', totals: false, lines: (d) => [{ label: 'Net profit', values: { amount: d.totals.net_profit }, strong: true }] }} />);
    expect(screen.queryByRole('columnheader', { name: 'Section' })).not.toBeInTheDocument();
    expect(cells(screen.getByRole('row', { name: /^Total: Income/ }))).toEqual(['Total: Income', '60,216.00']);
    expect(cells(screen.getByRole('row', { name: /^Total: Expense/ }))).toEqual(['Total: Expense', '1,500.00']);
    expect(cells(screen.getByRole('row', { name: /^Net profit/ }))).toEqual(['Net profit', '58,716.00']);
  });

  it('shows totals that match column keys without any options, and colours signed columns', () => {
    const data = {
      columns: [{ key: 'security_name', label: 'Security' }, { key: 'gain', label: 'Gain', type: 'money' }],
      rows: [{ closure_id: 1, security_name: 'Alpha Industries', gain: '-250.0000' }, { closure_id: 2, security_name: 'Beta Finance', gain: '900.0000' }],
      totals: { gain: '650.0000', short_term_gain: '650.0000' },
    };
    render(<LedgerTable data={data} options={{ signed: ['gain'] }} />);
    expect(cells(screen.getByRole('row', { name: /^Total/ }))).toEqual(['Total', '650.00']);
    expect(screen.getByText('-250.00')).toHaveClass('num-neg');
    expect(screen.getByText('900.00')).toHaveClass('num-pos');
  });

  it('says what to do when there is nothing to show', () => {
    render(<LedgerTable data={{ columns: [], rows: [], totals: {} }} empty={{ title: 'Nothing in the bank book', description: 'Widen the period.' }} />);
    expect(screen.getByText('Nothing in the bank book')).toBeInTheDocument();
  });

  it('writes the same book as CSV with raw values and the totals line', () => {
    const csv = ledgerCsv(BANK_BOOK, OPTIONS).trim().split('\r\n');
    expect(csv[0]).toBe('Date,Type,Receipt,Payment,Balance');
    expect(csv[1]).toBe('2026-05-02,Buy,0.0000,96000.0000,704000.0000');
    expect(csv[csv.length - 1]).toBe(',All accounts,2700.0000,165000.0000,1137700.0000');
  });
});
