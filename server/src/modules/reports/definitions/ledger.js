// Ledger reports: the general ledger and the trial balance with the period's movements.

import { D } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { generalLedger, ledgerAccounts, trialBalanceMovement } from '../../accounting/books.js';
import { badRequest } from '../../../http.js';
import { col, FROM_FY, FROM_MONTH, periodLine, TO } from './util.js';

registerReport({
  code: 'trial-balance-movement',
  name: 'Trial balance with movements',
  category: 'Accounting',
  description: 'Each ledger account with its opening balance, the debits and credits of the period and its closing balance.',
  splittable: true,
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const tb = await trialBalanceMovement(db, accountIds, params.from, params.to);
    const { difference, ...totals } = tb.totals;
    return {
      title: 'Trial balance with movements',
      subtitle: periodLine(params.from, params.to),
      columns: tb.columns.map((c) => ({ ...c, type: c.type || 'text' })),
      rows: tb.rows,
      totals: { name: 'Total', ...totals },
      notes: [
        'Opening is the balance at the close of the day before the period; closing = opening + debits - credits. Each pair of columns totals the same on both sides.',
        ...(D(difference).isZero() ? [] : [`The closing balances are out by ${difference}. Tell an administrator; the ledger should never be out of balance.`]),
      ],
    };
  },
});

registerReport({
  code: 'general-ledger',
  name: 'General ledger',
  category: 'Accounting',
  description: 'Every ledger entry of a period, one table per ledger account, with opening balance, running balance and closing balance.',
  splittable: true,
  params: [FROM_MONTH, TO, { name: 'ledger', label: 'Ledger account code', type: 'text', help: 'For example BANK, INVESTMENTS or TDS_RECEIVABLE. Left empty, every ledger account is listed' }],
  async run(db, { accountIds, params }) {
    const code = params.ledger ? String(params.ledger).trim().toUpperCase() : null;
    if (code) {
      const known = await ledgerAccounts(db);
      if (!known.some((l) => l.code === code)) throw badRequest('Some report parameters are not valid', [{ path: 'ledger', message: `Not a ledger account code. One of: ${known.map((l) => l.code).join(', ')}` }]);
    }
    const gl = await generalLedger(db, accountIds, code, params.from, params.to);
    const columns = [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'), col('narration', 'Narration'),
      col('debit', 'Debit', 'money'), col('credit', 'Credit', 'money'), col('balance', 'Balance', 'money')];
    const sections = gl.groups.map((g) => ({
      title: `${g.name} (${g.code})`,
      columns,
      rows: [{ _style: 'heading', narration: 'Opening balance', balance: g.opening }, ...gl.rows.filter((r) => r.ledger_code === g.code)],
      totals: { narration: 'Closing balance', debit: g.debit, credit: g.credit, balance: g.closing },
    }));
    return {
      title: 'General ledger',
      subtitle: periodLine(params.from, params.to),
      sections: sections.length ? sections : [{ title: 'No entries', columns, rows: [] }],
      notes: ['Balances run in each account\'s usual direction: debit for assets and expenses, credit for liabilities, capital and income. A reversed transaction shows with its reversal; the two cancel.'],
    };
  },
});
