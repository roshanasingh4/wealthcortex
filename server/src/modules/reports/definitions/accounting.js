// Accounting reports: thin layers over the accounting and transactions services.

import { many } from '../../../db.js';
import { D } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { balanceSheet, bankBook, capitalRegister, openLots, profitLoss, securityLedger, trialBalance } from '../../accounting/books.js';
import { listTransactions } from '../../transactions/service.js';
import { formatMoney } from '../format.js';
import { AS_OF, asOfLine, col, f4, f6, FROM_FY, FROM_MONTH, groupBy, humanize, pctOf, periodLine, signed, sumBy, TO } from './util.js';

const typed = (columns) => columns.map((c) => ({ ...c, type: c.type || 'text' }));
const withSign = (columns, ...keys) => typed(columns).map((c) => (keys.includes(c.key) ? { ...c, signed: true } : c));

const TXN_FAMILIES = ['cash', 'equity', 'fund', 'debt', 'deposit', 'derivative', 'income', 'ipo', 'corporate_action', 'fee', 'other'];

registerReport({
  code: 'transaction-statement',
  name: 'Transaction statement',
  category: 'Accounting',
  description: 'Posted transactions in a period, optionally limited to a family or one transaction type.',
  splittable: true,
  params: [FROM_MONTH, TO,
    { name: 'family', label: 'Transaction family', type: 'select', options: TXN_FAMILIES.map((f) => ({ value: f, label: humanize(f) })) },
    { name: 'type', label: 'Transaction type code', type: 'text', help: 'For example BUY, SELL or DIVIDEND' }],
  async run(db, { accountIds, params }) {
    const rows = [];
    for (let page = 1; accountIds.length; page += 1) {
      const res = await listTransactions(db, accountIds, {
        from: params.from, to: params.to, family: params.family, type: params.type, status: 'posted', sort: 'trade_date', dir: 'asc', page, pageSize: 500,
      });
      rows.push(...res.rows);
      if (rows.length >= res.total || !res.rows.length) break;
    }
    const out = rows.map((t) => ({
      txn_id: t.id, date: t.trade_date, settle_date: t.settle_date, account_code: t.account_code, type_code: t.type_code, type_name: t.type_name,
      security_name: t.security_name, quantity: D(t.quantity).isZero() ? null : t.quantity, price: D(t.price).isZero() ? null : t.price,
      gross_amount: t.gross_amount, charges: f4(D(t.brokerage).plus(D(t.taxes)).plus(D(t.other_charges))), accrued_interest: t.accrued_interest,
      net_amount: t.net_amount, external_ref: t.external_ref, narration: t.narration,
    }));
    return {
      title: 'Transaction statement',
      subtitle: periodLine(params.from, params.to),
      columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'),
        col('quantity', 'Quantity', 'quantity'), col('price', 'Price', 'price'), col('gross_amount', 'Gross amount', 'money'), col('charges', 'Charges', 'money'),
        signed('net_amount', 'Net cash'), col('external_ref', 'Reference'), col('narration', 'Narration')],
      rows: out,
      totals: { type_name: `${out.length} transaction${out.length === 1 ? '' : 's'}`, charges: f4(sumBy(out, 'charges')), net_amount: f4(sumBy(out, 'net_amount')) },
      notes: ['Net cash is what moved through the bank: positive is money in, negative is money out. Reversed transactions are left out.'],
    };
  },
});

registerReport({
  code: 'bank-book',
  name: 'Bank book',
  category: 'Accounting',
  description: 'Cash receipts and payments with a running balance, one table per account.',
  params: [FROM_MONTH, TO],
  async run(db, { accountIds, params }) {
    const book = await bankBook(db, accountIds, params.from, params.to);
    const byAccount = groupBy(book.rows, (r) => r.account_id);
    const columns = [col('date', 'Date', 'date'), col('type_name', 'Type'), col('security_name', 'Security'), col('external_ref', 'Reference'),
      col('narration', 'Narration'), col('receipt', 'Receipt', 'money'), col('payment', 'Payment', 'money'), col('balance', 'Balance', 'money')];
    const active = book.groups.filter((g) => byAccount.has(g.account_id) || !D(g.opening).isZero());
    const sections = active.map((g) => ({
      title: `${g.account_code} - ${g.account_name}`,
      columns,
      rows: [{ _style: 'heading', date: params.from, type_name: 'Opening balance', balance: g.opening }, ...(byAccount.get(g.account_id) || [])],
      totals: { type_name: 'Closing balance', receipt: g.receipts, payment: g.payments, balance: g.closing },
    }));
    if (!sections.length) sections.push({ title: '', columns, rows: [], totals: null });
    return {
      title: 'Bank book',
      subtitle: periodLine(params.from, params.to),
      sections,
      notes: active.length > 1
        ? [`All ${active.length} accounts: opening ${formatMoney(book.totals.opening)}, receipts ${formatMoney(book.totals.receipts)}, payments ${formatMoney(book.totals.payments)}, closing ${formatMoney(book.totals.closing)}.`]
        : [],
    };
  },
});

registerReport({
  code: 'security-ledger',
  name: 'Security ledger',
  category: 'Accounting',
  description: 'Quantity and cost movements per security with running balances and realized gain.',
  params: [FROM_FY, TO, { name: 'security_id', label: 'Security', type: 'ref', resource: 'securities', help: 'Leave empty for every security' }],
  async run(db, { accountIds, params }) {
    const ledger = await securityLedger(db, accountIds, params.security_id, params.from, params.to);
    return {
      title: 'Security ledger',
      subtitle: periodLine(params.from, params.to),
      columns: withSign(ledger.columns, 'realized_gain'),
      rows: ledger.rows,
      totals: { type_name: 'Total', quantity_in: ledger.totals.quantity_in, quantity_out: ledger.totals.quantity_out, realized_gain: ledger.totals.realized_gain },
      notes: ['Balances run per account and security. Cost change is the cost added by a purchase or removed by a sale.'],
    };
  },
});

registerReport({
  code: 'capital-register',
  name: 'Capital register',
  category: 'Accounting',
  description: 'Capital brought in and taken out by the investor, with running contributed capital.',
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const reg = await capitalRegister(db, accountIds, params.from, params.to);
    return {
      title: 'Capital register',
      subtitle: periodLine(params.from, params.to),
      columns: typed(reg.columns),
      rows: reg.rows,
      totals: { type_name: 'Total', capital_in: reg.totals.capital_in, capital_out: reg.totals.capital_out, balance: reg.totals.closing },
      notes: [`Contributed capital was ${formatMoney(reg.totals.opening)} at the start of the period and ${formatMoney(reg.totals.closing)} at the end. The balance column runs per account.`],
    };
  },
});

registerReport({
  code: 'open-lots',
  name: 'Open lots',
  category: 'Accounting',
  description: 'Open tax lots with cost, market value, unrealized gain, days held and term.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const lots = await openLots(db, accountIds, params.as_of);
    return {
      title: 'Open lots',
      subtitle: asOfLine(params.as_of),
      columns: withSign(lots.columns, 'unrealized_gain'),
      rows: lots.rows.map((r) => ({ ...r, term: r.term === 'long' ? 'Long term' : 'Short term' })),
      totals: { cost: lots.totals.cost, market_value: lots.totals.market_value, unrealized_gain: lots.totals.unrealized_gain },
      notes: [`Unrealized gain on short-term lots ${formatMoney(lots.totals.short_term_gain)}; on long-term lots ${formatMoney(lots.totals.long_term_gain)}.`],
    };
  },
});

registerReport({
  code: 'trial-balance',
  name: 'Trial balance',
  category: 'Accounting',
  description: 'Net debit or credit balance of every ledger account.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const tb = await trialBalance(db, accountIds, params.as_of);
    return {
      title: 'Trial balance',
      subtitle: asOfLine(params.as_of),
      columns: typed(tb.columns),
      rows: tb.rows.map((r) => ({ ...r, kind: humanize(r.kind) })),
      totals: { name: 'Total', debit: tb.totals.debit, credit: tb.totals.credit },
    };
  },
});

/** One ledger-style table: a heading and a subtotal per section. */
function statement(rows, parts) {
  const out = [];
  for (const [key, label, totalLabel] of parts) {
    const list = rows.filter((r) => r.section === key);
    out.push({ _style: 'heading', name: label });
    out.push(...list);
    out.push({ _style: 'subtotal', name: totalLabel, amount: f4(sumBy(list, 'amount')) });
  }
  return out;
}
const STATEMENT_COLUMNS = [col('name', 'Ledger account'), col('amount', 'Amount', 'money')];

registerReport({
  code: 'profit-loss',
  name: 'Profit and loss',
  category: 'Accounting',
  description: 'Income and expenses from the ledger for a period.',
  splittable: true,
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const pl = await profitLoss(db, accountIds, params.from, params.to);
    return {
      title: 'Profit and loss',
      subtitle: periodLine(params.from, params.to),
      columns: STATEMENT_COLUMNS,
      rows: statement(pl.rows, [['income', 'Income', 'Total income'], ['expense', 'Expenses', 'Total expenses']]),
      totals: { name: 'Net profit', amount: pl.totals.net_profit },
      notes: ['Realized gains are income; unrealized gains are not part of this statement.'],
    };
  },
});

registerReport({
  code: 'balance-sheet',
  name: 'Balance sheet',
  category: 'Accounting',
  description: 'Assets, liabilities and capital from the ledger, with investments at cost.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const bs = await balanceSheet(db, accountIds, params.as_of);
    const rows = statement(bs.rows, [['asset', 'Assets', 'Total assets'], ['liability', 'Liabilities', 'Total liabilities'], ['capital', 'Capital and surplus', 'Total capital and surplus']]);
    return {
      title: 'Balance sheet',
      subtitle: asOfLine(params.as_of),
      columns: STATEMENT_COLUMNS,
      rows,
      totals: { name: 'Total liabilities and capital', amount: bs.totals.liabilities_and_capital },
      notes: [`Investments are carried at cost (${formatMoney(bs.memo.investments_at_cost)}). Their market value is ${formatMoney(bs.memo.investments_market_value)}, an unrealized gain of ${formatMoney(bs.memo.unrealized_gain)}.`],
    };
  },
});

registerReport({
  code: 'brokerage-summary',
  name: 'Brokerage summary',
  category: 'Accounting',
  description: 'Trades, turnover, brokerage and other charges by broker.',
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const rows = (await many(db, `
      select coalesce(b.code, '') as broker_code, coalesce(b.name, 'No broker recorded') as broker_name, count(*)::int as trades,
        sum(t.gross_amount) as turnover, sum(t.brokerage) as brokerage, sum(t.taxes) as taxes, sum(t.other_charges) as other_charges
      from txn t join txn_type tt on tt.id = t.txn_type_id left join broker b on b.id = t.broker_id
      where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3 and tt.lot_action <> 'none' and tt.cash_effect <> 0
      group by b.id, b.code, b.name
      order by sum(t.brokerage) desc, coalesce(b.name, 'zzz')`, [accountIds, params.from, params.to]))
      .map((r) => ({ ...r, brokerage_pct: pctOf(r.brokerage, r.turnover) }));
    const turnover = sumBy(rows, 'turnover');
    const brokerage = sumBy(rows, 'brokerage');
    return {
      title: 'Brokerage summary',
      subtitle: periodLine(params.from, params.to),
      columns: [col('broker_code', 'Code'), col('broker_name', 'Broker'), col('trades', 'Trades', 'integer'), col('turnover', 'Turnover', 'money'),
        col('brokerage', 'Brokerage', 'money'), col('brokerage_pct', 'Brokerage rate', 'percent'), col('taxes', 'Taxes', 'money'), col('other_charges', 'Other charges', 'money')],
      rows,
      totals: {
        broker_name: 'Total', trades: rows.reduce((n, r) => n + r.trades, 0), turnover: f4(turnover), brokerage: f4(brokerage), brokerage_pct: pctOf(brokerage, turnover),
        taxes: f4(sumBy(rows, 'taxes')), other_charges: f4(sumBy(rows, 'other_charges')),
      },
      notes: ['Counts purchases and sales that moved cash. Turnover is the gross value of those trades.'],
    };
  },
});

const BENEFIT = { DIVIDEND: 'Dividend', DIV_REINVEST: 'Dividend reinvested', INTEREST: 'Interest', CA_IN: 'Securities received', CA_OUT: 'Securities given up', CA_CASH: 'Cash received' };

registerReport({
  code: 'corporate-benefits',
  name: 'Corporate benefits received',
  category: 'Accounting',
  description: 'Dividends and interest received on securities, and quantities from bonuses, splits and other corporate actions.',
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const rows = (await many(db, `
      select t.id as txn_id, t.trade_date as date, a.code as account_code, s.name as security_name, tt.code as type_code, tt.name as type_name, tt.qty_effect,
        t.quantity, t.gross_amount, t.taxes, t.net_amount, t.source, t.narration
      from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id join security s on s.id = t.security_id
      where t.account_id = any($1) and t.status = 'posted' and t.trade_date between $2 and $3
        and (tt.income_kind in ('dividend', 'interest') or tt.family = 'corporate_action' or t.source = 'corporate_action')
      order by t.trade_date, t.id`, [accountIds, params.from, params.to]))
      .map((t) => {
        const cash = t.qty_effect === 0 || t.type_code === 'DIV_REINVEST';
        const quantity = t.qty_effect === 0 ? null : f6(D(t.quantity).times(t.qty_effect));
        return {
          ...t, benefit: BENEFIT[t.type_code] ?? t.type_name, quantity, gross: cash ? t.gross_amount : null, tds: cash ? t.taxes : null,
          net: cash ? f4(D(t.gross_amount).minus(D(t.taxes))) : null,
        };
      });
    return {
      title: 'Corporate benefits received',
      subtitle: periodLine(params.from, params.to),
      columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('security_name', 'Security'), col('benefit', 'Benefit'),
        col('quantity', 'Quantity', 'quantity'), col('gross', 'Gross', 'money'), col('tds', 'Tax deducted', 'money'), col('net', 'Net', 'money'), col('narration', 'Narration')],
      rows,
      totals: { benefit: 'Total', gross: f4(sumBy(rows, 'gross')), tds: f4(sumBy(rows, 'tds')), net: f4(sumBy(rows, 'net')) },
      notes: ['Quantity is positive for securities received (bonus, split, merger) and negative for securities given up.'],
    };
  },
});
