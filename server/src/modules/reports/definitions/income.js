// Income and gains reports.

import { many } from '../../../db.js';
import { daysBetween } from '../../../lib/dates.js';
import { D } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { expenses, income, openLots, realizedGains } from '../../accounting/books.js';
import { holdingRule, longTermOn } from '../../transactions/engine.js';
import { HOLDING_COLS, termThresholds } from '../../transactions/service.js';
import { AS_OF, asOfLine, col, f4, FROM_FY, groupBy, humanize, periodLine, signed, sumBy, TO } from './util.js';

registerReport({
  code: 'capital-gains',
  name: 'Capital gains statement',
  category: 'Income and gains',
  description: 'Realized gains per lot closed, split into short term and long term with subtotals.',
  splittable: true,
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const gains = await realizedGains(db, accountIds, params.from, params.to);
    const columns = [col('account_code', 'Account'), col('security_name', 'Security'), col('buy_date', 'Bought', 'date'), col('sell_date', 'Sold', 'date'),
      col('quantity', 'Quantity', 'quantity'), col('cost', 'Cost', 'money'), col('proceeds', 'Proceeds', 'money'), signed('gain', 'Gain'),
      col('holding_days', 'Days held', 'integer')];
    const part = (term) => {
      const rows = gains.rows.filter((r) => r.term === term);
      return { rows, cost: f4(sumBy(rows, 'cost')), proceeds: f4(sumBy(rows, 'proceeds')), gain: f4(sumBy(rows, 'gain')) };
    };
    const short = part('short');
    const long = part('long');
    const section = (title, p) => ({ title, columns, rows: p.rows, totals: { security_name: `Total ${title.toLowerCase()}`, cost: p.cost, proceeds: p.proceeds, gain: p.gain } });
    return {
      title: 'Capital gains statement',
      subtitle: periodLine(params.from, params.to),
      sections: [
        section('Short term', short),
        section('Long term', long),
        {
          title: 'Summary',
          columns: [col('term', 'Term'), col('closures', 'Lots closed', 'integer'), col('cost', 'Cost', 'money'), col('proceeds', 'Proceeds', 'money'), signed('gain', 'Gain')],
          rows: [['Short term', short], ['Long term', long]].map(([term, p]) => ({ term, closures: p.rows.length, cost: p.cost, proceeds: p.proceeds, gain: p.gain })),
          totals: { term: 'Total', closures: gains.rows.length, cost: gains.totals.cost, proceeds: gains.totals.proceeds, gain: gains.totals.gain },
        },
      ],
      notes: ['Bought is the acquisition date used for the holding period. A gain is long term when the days held exceed the threshold for the kind of security (set in Parameters).'],
    };
  },
});

function incomeReport({ code, name, kind, description }) {
  registerReport({
    code, name, category: 'Income and gains', description, splittable: true,
    params: [FROM_FY, TO],
    async run(db, { accountIds, params }) {
      const res = await income(db, accountIds, params.from, params.to, kind);
      return {
        title: name,
        subtitle: periodLine(params.from, params.to),
        columns: res.columns.map((c) => ({ ...c, type: c.type || 'text' })),
        rows: res.rows,
        totals: { type_name: 'Total', gross: res.totals.gross, tds: res.totals.tds, charges: res.totals.charges, net: res.totals.net },
      };
    },
  });
}
incomeReport({ code: 'dividend-statement', name: 'Dividend statement', kind: 'dividend', description: 'Dividends received, with tax deducted and the net amount.' });
incomeReport({ code: 'interest-statement', name: 'Interest statement', kind: 'interest', description: 'Interest received on securities and bank balances, with tax deducted.' });

registerReport({
  code: 'expense-statement',
  name: 'Expense statement',
  category: 'Income and gains',
  description: 'Fees and expenses paid, with a summary by kind.',
  splittable: true,
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const res = await expenses(db, accountIds, params.from, params.to);
    const kinds = Object.entries(res.totals.by_kind).filter(([, v]) => !D(v).isZero()).map(([kind, total]) => ({ kind: humanize(kind), total }));
    return {
      title: 'Expense statement',
      subtitle: periodLine(params.from, params.to),
      sections: [
        {
          title: 'Expenses paid',
          columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('amount', 'Amount', 'money'), col('taxes', 'Taxes', 'money'),
            col('total', 'Total', 'money'), col('narration', 'Narration')],
          rows: res.rows,
          totals: { type_name: 'Total', amount: res.totals.amount, taxes: res.totals.taxes, total: res.totals.total },
        },
        { title: 'By kind', columns: [col('kind', 'Kind'), col('total', 'Total', 'money')], rows: kinds, totals: { kind: 'Total', total: res.totals.total } },
      ],
    };
  },
});

registerReport({
  code: 'tds-summary',
  name: 'Tax deducted summary',
  category: 'Income and gains',
  description: 'Tax deducted at source: on income received and as separate tax transactions.',
  splittable: true,
  params: [FROM_FY, TO],
  async run(db, { accountIds, params }) {
    const onIncome = (await income(db, accountIds, params.from, params.to)).rows.filter((r) => D(r.tds).gt(0));
    const direct = (await expenses(db, accountIds, params.from, params.to)).rows.filter((r) => r.kind === 'tax');
    const accounts = new Map();
    const add = (r, key, amount) => {
      if (!accounts.has(r.account_id)) accounts.set(r.account_id, { account_code: r.account_code, account_name: r.account_name, on_income: D(0), direct: D(0) });
      accounts.get(r.account_id)[key] = accounts.get(r.account_id)[key].plus(D(amount));
    };
    for (const r of onIncome) add(r, 'on_income', r.tds);
    for (const r of direct) add(r, 'direct', r.total);
    const summary = [...accounts.values()].sort((a, b) => a.account_code.localeCompare(b.account_code))
      .map((a) => ({ ...a, on_income: f4(a.on_income), direct: f4(a.direct), total: f4(a.on_income.plus(a.direct)) }));
    return {
      title: 'Tax deducted summary',
      subtitle: periodLine(params.from, params.to),
      sections: [
        {
          title: 'By account',
          columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('on_income', 'Deducted on income', 'money'), col('direct', 'Tax transactions', 'money'), col('total', 'Total', 'money')],
          rows: summary,
          totals: { account_name: 'Total', on_income: f4(sumBy(summary, 'on_income')), direct: f4(sumBy(summary, 'direct')), total: f4(sumBy(summary, 'total')) },
        },
        {
          title: 'Deducted on income',
          columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'), col('gross', 'Gross income', 'money'), col('tds', 'Tax deducted', 'money')],
          rows: onIncome,
          totals: { type_name: 'Total', gross: f4(sumBy(onIncome, 'gross')), tds: f4(sumBy(onIncome, 'tds')) },
        },
        {
          title: 'Tax transactions',
          columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('total', 'Amount', 'money'), col('narration', 'Narration')],
          rows: direct,
          totals: { type_name: 'Total', total: f4(sumBy(direct, 'total')) },
        },
      ],
    };
  },
});

registerReport({
  code: 'lots-turning-long-term',
  name: 'Lots turning long term',
  category: 'Income and gains',
  description: 'Short-term lots that become long term within the next N days.',
  splittable: true,
  params: [AS_OF, { name: 'days', label: 'Within days', type: 'integer', required: true, default: 90, min: 1, max: 3660 }],
  async run(db, { accountIds, params }) {
    const lots = (await openLots(db, accountIds, params.as_of)).rows.filter((l) => l.term === 'short' && l.side !== 'short');
    const thresholds = await termThresholds(db);
    const securityIds = [...new Set(lots.map((l) => l.security_id))];
    const rules = new Map((await many(db, `
      select s.id, ${HOLDING_COLS} from security s left join security_subtype ss on ss.id = s.security_subtype_id where s.id = any($1)`, [securityIds]))
      .map((r) => [r.id, holdingRule(r, thresholds)]));
    const months = (days) => (days % 365 === 0 ? `${(days / 365) * 12} months` : `${days} days`);
    const rows = lots.map((l) => {
      // The first long-term date comes from the shared holding-period rule; a security that is never long term has none.
      const on = longTermOn(l.acquired_date, rules.get(l.security_id));
      return { ...l, long_term_on: on, days_left: on ? daysBetween(params.as_of, on) : null };
    }).filter((l) => l.days_left !== null && l.days_left > 0 && l.days_left <= params.days)
      .sort((a, b) => a.days_left - b.days_left || a.account_code.localeCompare(b.account_code) || a.security_name.localeCompare(b.security_name));
    const bySecurity = groupBy(rows, (r) => r.security_id).size;
    return {
      title: 'Lots turning long term',
      subtitle: `${asOfLine(params.as_of)}, within ${params.days} days`,
      columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('acquired_date', 'Acquired', 'date'), col('quantity', 'Quantity', 'quantity'),
        col('cost', 'Cost', 'money'), col('market_value', 'Market value', 'money'), signed('unrealized_gain', 'Unrealized gain'), col('holding_days', 'Days held', 'integer'),
        col('long_term_on', 'Long term on', 'date'), col('days_left', 'Days left', 'integer')],
      rows,
      totals: { security_name: `${rows.length} lot${rows.length === 1 ? '' : 's'} in ${bySecurity} securit${bySecurity === 1 ? 'y' : 'ies'}`, cost: f4(sumBy(rows, 'cost')), market_value: f4(sumBy(rows, 'market_value')), unrealized_gain: f4(sumBy(rows, 'unrealized_gain')) },
      notes: [`Long term after ${months(thresholds.equity)} for equity and equity-oriented funds, ${months(thresholds.listed)} for other listed securities and ${months(thresholds.other)} for everything else. Securities that are never long term (${thresholds.specifiedFundFrom ? `debt fund units bought from ${thresholds.specifiedFundFrom}, ` : ''}market linked debentures${thresholds.unlistedDebtAlwaysShort ? ', unlisted bonds' : ''}) are left out.`],
    };
  },
});
