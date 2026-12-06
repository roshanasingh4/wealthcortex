// Transactions: search, entry, detail with reversal and amendment, and quick batch
// entry. Also the pickers, date range and ledger table that Portfolio and Accounting
// (and anyone else) reuse; see README.md in this folder.
import { registerAccountTab } from '../clients/accountTabs.js';
import { BatchEntry } from './BatchEntry.jsx';
import { TransactionDetail } from './TransactionDetail.jsx';
import { TransactionForm } from './TransactionForm.jsx';
import { TransactionList } from './TransactionList.jsx';
import { TransferPage } from './TransferPage.jsx';
import { UnsettledTrades } from './UnsettledTrades.jsx';

export { AccountPicker, accountLabel } from './AccountPicker.jsx';
export { SecurityPicker, securityLabel } from './SecurityPicker.jsx';
export { SearchPicker } from './SearchPicker.jsx';
export { DateRange } from './DateRange.jsx';
export { LedgerTable, ledgerCsv, formatByType } from './LedgerTable.jsx';
export { ReverseDialog } from './ReverseDialog.jsx';
export { TransactionList } from './TransactionList.jsx';
export { financialYear, fyLabel, fyStartYear, presetRange, lookbackRange, addDays, addMonths, daysBetween, RANGE_PRESETS } from './lib/dates.js';
export { toCsv, saveCsv, safeCell, toTsv } from './lib/csv.js';

registerAccountTab({
  key: 'transactions',
  label: 'Transactions',
  order: 12,
  render: ({ account }) => <TransactionList accountId={account.id} />,
});

export default {
  nav: [
    { group: 'Transactions', label: 'Transactions', path: '/transactions', order: 2 },
    { group: 'Transactions', label: 'New transaction', path: '/transactions/new', order: 1 },
    { group: 'Transactions', label: 'Quick batch entry', path: '/transactions/batch', order: 3 },
    { group: 'Transactions', label: 'Transfer between accounts', path: '/transactions/transfer', order: 4 },
    { group: 'Transactions', label: 'Unsettled trades', path: '/transactions/unsettled', order: 5 },
  ],
  routes: [
    { path: '/transactions', element: <TransactionList /> },
    { path: '/transactions/new', element: <TransactionForm /> },
    { path: '/transactions/batch', element: <BatchEntry /> },
    { path: '/transactions/transfer', element: <TransferPage /> },
    { path: '/transactions/unsettled', element: <UnsettledTrades /> },
    { path: '/transactions/:id', element: <TransactionDetail /> },
    { path: '/transactions/:id/amend', element: <TransactionForm key="amend" /> },
  ],
};
