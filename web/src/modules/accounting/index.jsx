// Accounting: the books of account (bank book, ledgers, registers, trial balance,
// profit and loss, balance sheet, income, expenses) on one tabbed page. Its rail
// link is declared by the portfolio module so that it sits after that module's
// pages in the Portfolio group.
import { Books } from './Books.jsx';

export { LedgerTable, ledgerCsv } from '../transactions/LedgerTable.jsx';
export { DateRange } from '../transactions/DateRange.jsx';
export { BOOKS, balanceLine } from './books.js';

export default {
  nav: [],
  routes: [{ path: '/accounting', element: <Books /> }],
};
