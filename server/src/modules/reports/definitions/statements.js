// Client-facing statements: the statement a firm sends for a period, capital gains laid out for a tax return,
// and income on a receipt or an accrual basis. Every figure comes from the books the other reports use, so the
// sections of one statement agree with each other and with the single reports.

import { many } from '../../../db.js';
import { addDays, fyStart } from '../../../lib/dates.js';
import { D, ZERO } from '../../../lib/money.js';
import { getParam } from '../../../lib/params.js';
import { registerReport } from '../../../lib/reports.js';
import { bankBook, capitalRegister, expenses, income, openLots, realizedGains } from '../../accounting/books.js';
import { periodTable } from '../../performance/service.js';
import { accountValue, openAccruals } from '../../valuation/service.js';
import { formatDate } from '../format.js';
import { mergeBySecurity, positionLines } from './appraisal.js';
import { col, f4, FROM_FY, groupBy, humanize, options, pctOf, periodLine, signed, sumBy, TO } from './util.js';

const TERM_LABEL = { short: 'Short term', long: 'Long term' };
const TERMS = ['short', 'long'];

// ---- financial years and the periods a tax return asks for ----

/** '2024-25' for any date from 1 April 2024 to 31 March 2025. */
export function financialYearLabel(date) {
  const start = Number(fyStart(date).slice(0, 4));
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/**
 * The five periods of a financial year in which a return asks for gains to be reported, because advance tax falls
 * due on 15 June, 15 September, 15 December and 15 March: [{ label, from, to }], in order, covering the year exactly.
 * @param startYear the calendar year the financial year starts in
 */
export function advanceTaxPeriods(startYear) {
  const y = Number(startYear);
  return [
    { label: '1 Apr to 15 Jun', from: `${y}-04-01`, to: `${y}-06-15` },
    { label: '16 Jun to 15 Sep', from: `${y}-06-16`, to: `${y}-09-15` },
    { label: '16 Sep to 15 Dec', from: `${y}-09-16`, to: `${y}-12-15` },
    { label: '16 Dec to 15 Mar', from: `${y}-12-16`, to: `${y + 1}-03-15` },
    { label: '16 Mar to 31 Mar', from: `${y + 1}-03-16`, to: `${y + 1}-03-31` },
  ];
}

/** Asset class and ISIN of securities: Map(id -> { isin, asset_class, asset_class_order }). */
async function securityClasses(db, securityIds) {
  if (!securityIds.length) return new Map();
  const rows = await many(db, `
    select s.id, s.isin, ac.name as asset_class, ac.sort_order as asset_class_order
    from security s join security_type st on st.id = s.security_type_id join asset_class ac on ac.id = st.asset_class_id
    where s.id = any($1)`, [securityIds]);
  return new Map(rows.map((r) => [r.id, r]));
}

const gainTotals = (rows) => ({ cost: f4(sumBy(rows, 'cost')), proceeds: f4(sumBy(rows, 'proceeds')), gain: f4(sumBy(rows, 'gain')) });

/**
 * Realized gains of a period arranged for a tax return. Pure: takes the rows of `realizedGains` with `asset_class`
 * and `isin` added.
 * @returns { by_year, by_period, by_security } - each a list of rows whose cost, proceeds and gain add up to the
 *   totals of the rows given. The short/long split is the one the posting engine stored on each lot closure.
 */
export function arrangeGains(rows) {
  const byYear = [];
  const years = groupBy([...rows].sort((a, b) => a.sell_date.localeCompare(b.sell_date)), (r) => financialYearLabel(r.sell_date));
  const byPeriod = [];
  for (const [year, list] of years) {
    const classes = groupBy([...list].sort((a, b) => (a.asset_class_order ?? 99) - (b.asset_class_order ?? 99) || String(a.asset_class).localeCompare(String(b.asset_class))), (r) => r.asset_class ?? 'Unclassified');
    for (const [assetClass, inClass] of classes) {
      for (const term of TERMS) {
        const part = inClass.filter((r) => r.term === term);
        if (part.length) byYear.push({ financial_year: year, asset_class: assetClass, term: TERM_LABEL[term], closures: part.length, ...gainTotals(part) });
      }
    }
    for (const p of advanceTaxPeriods(fyStart(list[0].sell_date).slice(0, 4))) {
      const inPeriod = list.filter((r) => r.sell_date >= p.from && r.sell_date <= p.to);
      const of = (term) => f4(sumBy(inPeriod.filter((r) => r.term === term), 'gain'));
      byPeriod.push({ financial_year: year, period: p.label, from: p.from, to: p.to, short_term_gain: of('short'), long_term_gain: of('long'), gain: f4(sumBy(inPeriod, 'gain')) });
    }
  }
  const bySecurity = [];
  const securities = groupBy([...rows].sort((a, b) => a.security_name.localeCompare(b.security_name) || a.security_id - b.security_id), (r) => `${r.security_id}:${r.term}`);
  for (const list of securities.values()) {
    const first = list[0];
    bySecurity.push({
      security_name: first.security_name, isin: first.isin ?? null, asset_class: first.asset_class ?? 'Unclassified', term: TERM_LABEL[first.term] ?? first.term,
      quantity: sumBy(list, 'quantity').toFixed(6), ...gainTotals(list),
    });
  }
  return { by_year: byYear, by_period: byPeriod, by_security: bySecurity };
}

async function gainsWithClasses(db, accountIds, from, to) {
  const gains = await realizedGains(db, accountIds, from, to);
  const classes = await securityClasses(db, [...new Set(gains.rows.map((r) => r.security_id))]);
  const rows = gains.rows.map((r) => ({ ...r, ...(classes.get(r.security_id) ?? {}), id: undefined }));
  return { rows, totals: gains.totals };
}

registerReport({
  code: 'capital-gains-tax-statement',
  name: 'Capital gains for tax filing',
  category: 'Income and gains',
  description: 'Realized gains by financial year, asset class and term, by the periods a tax return asks for, and by security, with the lots behind them.',
  splittable: true,
  params: [FROM_FY, TO, {
    name: 'detail', label: 'Detail', type: 'select', required: true, default: 'lots',
    options: options(['lots', 'Summaries and every lot sold'], ['summary', 'Summaries only']),
  }],
  async run(db, { accountIds, params }) {
    const { rows, totals } = await gainsWithClasses(db, accountIds, params.from, params.to);
    const arranged = arrangeGains(rows);
    const total = { cost: totals.cost, proceeds: totals.proceeds, gain: totals.gain };
    const sections = [
      {
        title: 'By financial year',
        columns: [col('financial_year', 'Financial year'), col('asset_class', 'Asset class'), col('term', 'Term'), col('closures', 'Lots sold', 'integer'),
          col('proceeds', 'Sale value', 'money'), col('cost', 'Cost', 'money'), signed('gain', 'Gain')],
        rows: arranged.by_year,
        totals: { financial_year: 'Total', closures: rows.length, ...total },
      },
      {
        title: 'By period of the year',
        columns: [col('financial_year', 'Financial year'), col('period', 'Sold between'), signed('short_term_gain', 'Short-term gain'), signed('long_term_gain', 'Long-term gain'), signed('gain', 'Total gain')],
        rows: arranged.by_period,
        totals: { financial_year: 'Total', short_term_gain: totals.short_term_gain, long_term_gain: totals.long_term_gain, gain: totals.gain },
      },
      {
        title: 'By security',
        columns: [col('security_name', 'Security'), col('isin', 'ISIN'), col('asset_class', 'Asset class'), col('term', 'Term'), col('quantity', 'Quantity sold', 'quantity'),
          col('proceeds', 'Sale value', 'money'), col('cost', 'Cost', 'money'), signed('gain', 'Gain')],
        rows: arranged.by_security,
        totals: { security_name: 'Total', ...total },
      },
    ];
    if (params.detail === 'lots') {
      const perUnit = (amount, quantity) => (D(quantity).isZero() ? null : D(amount).div(D(quantity)).toFixed(4));
      sections.push({
        title: 'Lots sold',
        columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('isin', 'ISIN'), col('term_label', 'Term'), col('buy_date', 'Bought', 'date'),
          col('sell_date', 'Sold', 'date'), col('holding_days', 'Days held', 'integer'), col('quantity', 'Quantity', 'quantity'), col('sale_rate', 'Sale value per unit', 'price'),
          col('cost_rate', 'Cost per unit', 'price'), col('proceeds', 'Sale value', 'money'), col('cost', 'Cost', 'money'), signed('gain', 'Gain')],
        rows: [...rows].sort((a, b) => a.sell_date.localeCompare(b.sell_date) || a.security_name.localeCompare(b.security_name) || a.buy_date.localeCompare(b.buy_date) || a.closure_id - b.closure_id)
          .map((r) => ({ ...r, term_label: TERM_LABEL[r.term] ?? r.term, sale_rate: perUnit(r.proceeds, r.quantity), cost_rate: perUnit(r.cost, r.quantity) })),
        totals: { security_name: 'Total', ...total },
      });
    }
    return {
      title: 'Capital gains for tax filing',
      subtitle: periodLine(params.from, params.to),
      sections,
      notes: [
        'A financial year runs from 1 April to 31 March. Short term and long term are as classified when each sale was posted, from the holding-period rules in Parameters.',
        'Sale value is net of the charges on the sale and cost includes the charges on the purchase, as booked. No tax rate, exemption, set-off or indexation is applied: this statement gives the figures, not the tax.',
        'Bought is the acquisition date used for the holding period, which for transferred-in or bonus units can differ from the date they entered the account.',
      ],
    };
  },
});

// ---- income on a receipt or an accrual basis ----

const INCOME_LEDGER = { DIVIDEND_INCOME: 'dividend', INTEREST_INCOME: 'interest', OTHER_INCOME: 'other' };

/**
 * Income per account, security and kind for a period.
 *   received       gross cash income of the period (the income book)
 *   tds            tax deducted on it
 *   recognised     what the ledger took to income on those receipts (a coupon less the accrued interest bought with the bond)
 *   accrued_open   accrued and not yet received at the close of the day before `from`
 *   accrued_close  accrued and not yet received at the close of `to`
 *   earned         recognised + accrued_close - accrued_open (the accrual basis)
 * @returns { rows, totals } with decimals as strings (4 places)
 */
export async function incomeByBasis(db, accountIds, from, to) {
  const lines = new Map();
  const lineOf = (accountId, securityId, kind) => {
    const key = `${accountId}:${securityId ?? 0}:${kind}`;
    if (!lines.has(key)) lines.set(key, { account_id: accountId, security_id: securityId ?? null, kind, received: ZERO, tds: ZERO, recognised: ZERO, accrued_open: ZERO, accrued_close: ZERO });
    return lines.get(key);
  };
  for (const r of (await income(db, accountIds, from, to)).rows) {
    const line = lineOf(r.account_id, r.security_id, r.kind);
    line.received = line.received.plus(D(r.gross));
    line.tds = line.tds.plus(D(r.tds));
  }
  const ledger = await many(db, `
    select le.account_id, coalesce(le.security_id, t.security_id) as security_id, la.code, sum(le.credit - le.debit) as amount
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id left join txn t on t.id = le.txn_id
    where le.account_id = any($1) and le.date between $2 and $3 and la.code = any($4)
    group by le.account_id, coalesce(le.security_id, t.security_id), la.code having sum(le.credit - le.debit) <> 0`, [accountIds, from, to, Object.keys(INCOME_LEDGER)]);
  for (const r of ledger) {
    const line = lineOf(r.account_id, r.security_id, INCOME_LEDGER[r.code]);
    line.recognised = line.recognised.plus(D(r.amount));
  }
  for (const [key, asOf] of [['accrued_open', addDays(from, -1)], ['accrued_close', to]]) {
    for (const r of await openAccruals(db, accountIds, asOf)) {
      if (r.kind === 'expense' || D(r.amount).isZero()) continue;
      const line = lineOf(r.account_id, r.security_id, r.kind);
      line[key] = line[key].plus(D(r.amount));
    }
  }
  const securityIds = [...new Set([...lines.values()].map((l) => l.security_id).filter(Boolean))];
  const names = new Map((securityIds.length ? await many(db, 'select id, code, name from security where id = any($1)', [securityIds]) : []).map((s) => [s.id, s]));
  const accounts = new Map((await many(db, 'select id, code, name from account where id = any($1)', [accountIds])).map((a) => [a.id, a]));
  const kindOrder = { dividend: 0, interest: 1, other: 2 };
  const rows = [...lines.values()].map((l) => {
    const earned = l.recognised.plus(l.accrued_close).minus(l.accrued_open);
    return {
      account_id: l.account_id, account_code: accounts.get(l.account_id)?.code ?? null, account_name: accounts.get(l.account_id)?.name ?? null,
      security_id: l.security_id, security_code: names.get(l.security_id)?.code ?? null, security_name: names.get(l.security_id)?.name ?? null,
      kind: l.kind, kind_label: humanize(l.kind), received: f4(l.received), tds: f4(l.tds), net_received: f4(l.received.minus(l.tds)),
      recognised: f4(l.recognised), accrued_open: f4(l.accrued_open), accrued_close: f4(l.accrued_close), earned: f4(earned),
    };
  }).sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || String(a.account_code).localeCompare(String(b.account_code)) || String(a.security_name ?? '').localeCompare(String(b.security_name ?? '')));
  const keys = ['received', 'tds', 'net_received', 'recognised', 'accrued_open', 'accrued_close', 'earned'];
  return { rows, totals: Object.fromEntries(keys.map((k) => [k, f4(sumBy(rows, k))])) };
}

registerReport({
  code: 'income-statement',
  name: 'Income statement',
  category: 'Income and gains',
  description: 'Dividends, interest and other income by security, either as received or as earned (received plus the change in income accrued and not yet received), with tax deducted.',
  splittable: true,
  params: [FROM_FY, TO, {
    name: 'basis', label: 'Basis', type: 'select', required: true, default: 'receipt',
    options: options(['receipt', 'As received'], ['accrual', 'As earned (accrual)']),
  }],
  async run(db, { accountIds, params }) {
    const res = await incomeByBasis(db, accountIds, params.from, params.to);
    const accrual = params.basis === 'accrual';
    const rows = res.rows.filter((r) => (accrual ? true : !D(r.received).isZero() || !D(r.tds).isZero()));
    const total = (k) => f4(sumBy(rows, k));
    const columns = accrual
      ? [col('kind_label', 'Income'), col('account_code', 'Account'), col('security_name', 'Security'), col('received', 'Received', 'money'), col('recognised', 'Taken to income', 'money'),
        col('accrued_open', 'Accrued at start', 'money'), col('accrued_close', 'Accrued at end', 'money'), col('earned', 'Earned in the period', 'money'), col('tds', 'Tax deducted', 'money')]
      : [col('kind_label', 'Income'), col('account_code', 'Account'), col('security_name', 'Security'), col('received', 'Received', 'money'), col('tds', 'Tax deducted', 'money'), col('net_received', 'Net received', 'money')];
    const byKind = [...groupBy(rows, (r) => r.kind_label).entries()].map(([kind, list]) => ({
      kind_label: kind, received: f4(sumBy(list, 'received')), tds: f4(sumBy(list, 'tds')), net_received: f4(sumBy(list, 'net_received')), earned: f4(sumBy(list, 'earned')),
    }));
    return {
      title: accrual ? 'Income statement, as earned' : 'Income statement, as received',
      subtitle: periodLine(params.from, params.to),
      sections: [
        {
          title: 'By security', columns, rows,
          totals: Object.fromEntries([['kind_label', 'Total'], ...columns.filter((c) => c.type === 'money').map((c) => [c.key, total(c.key)])]),
        },
        {
          title: 'By kind of income',
          columns: [col('kind_label', 'Income'), col(accrual ? 'earned' : 'received', accrual ? 'Earned in the period' : 'Received', 'money'), col('tds', 'Tax deducted', 'money'),
            ...(accrual ? [] : [col('net_received', 'Net received', 'money')])],
          rows: byKind,
          totals: { kind_label: 'Total', [accrual ? 'earned' : 'received']: total(accrual ? 'earned' : 'received'), tds: total('tds'), ...(accrual ? {} : { net_received: total('net_received') }) },
        },
      ],
      notes: accrual
        ? ['Earned in the period is what was taken to income on receipts, plus income accrued and not yet received at the end, less what was accrued at the start.',
          'Taken to income leaves out the part of a coupon that repays accrued interest bought with a bond. Accrued income comes from the daily accrual run; a day that was not run is not in it.']
        : ['Received is the gross amount of each receipt in the period, before tax deducted at source. Income accrued and not yet received is not included; choose the accrual basis to see it.'],
    };
  },
});

// ---- the client statement ----

/**
 * Everything a period statement shows, from the same service functions the single reports use.
 * The movement of value is: opening net value + capital in - capital out + result = closing net value, where the
 * result is split into realized gains, income received, tax deducted on income, fees and expenses, and the rest
 * (the change in unrealized gain, accrued income and amounts payable), which is the balancing figure.
 */
export async function statementFigures(db, accountIds, from, to) {
  const openingDate = addDays(from, -1);
  const opening = sumBy(await accountValue(db, accountIds, openingDate), 'net_value');
  const position = await positionLines(db, accountIds, to);
  const capital = await capitalRegister(db, accountIds, from, to);
  const gains = await realizedGains(db, accountIds, from, to);
  const received = await income(db, accountIds, from, to);
  const paid = await expenses(db, accountIds, from, to);
  const book = await bankBook(db, accountIds, from, to);
  const lots = await openLots(db, accountIds, to);
  const closing = position.net;
  const result = closing.minus(opening).minus(D(capital.totals.capital_in)).plus(D(capital.totals.capital_out));
  const other = result.minus(D(gains.totals.gain)).minus(D(received.totals.gross)).plus(D(received.totals.tds)).plus(D(paid.totals.total));
  return {
    opening_date: openingDate, opening: f4(opening), closing: f4(closing), capital_in: capital.totals.capital_in, capital_out: capital.totals.capital_out,
    result: f4(result), realized_gain: gains.totals.gain, income: received.totals.gross, tds: received.totals.tds, expenses: paid.totals.total, other: f4(other),
    position, capital, gains, received, paid, book, lots,
  };
}

registerReport({
  code: 'client-statement',
  name: 'Client statement',
  category: 'Appraisal',
  description: 'The statement for a period in one document: movement of value, holdings, allocation, transactions, realized and unrealized gains, income, fees and expenses, and returns against the benchmark.',
  splittable: true,
  params: [FROM_FY, TO,
    { name: 'transactions', label: 'List the transactions', type: 'boolean', default: true },
    { name: 'lots', label: 'List every lot sold', type: 'boolean', default: false, help: 'Otherwise realized gains are shown by security' },
    { name: 'performance', label: 'Show returns', type: 'boolean', default: true }],
  async run(db, { accountIds, params }) {
    const { from, to } = params;
    const x = await statementFigures(db, accountIds, from, to);
    const sections = [];
    const neg = (v) => f4(D(v).neg());

    sections.push({
      title: 'Movement of value',
      columns: [col('item', 'Item'), signed('amount', 'Amount')],
      rows: [
        { item: `Net value at the close of ${formatDate(x.opening_date)}`, amount: x.opening },
        { item: 'Capital brought in', amount: x.capital_in },
        { item: 'Capital taken out', amount: neg(x.capital_out) },
        { _style: 'heading', item: 'Result for the period' },
        { item: 'Realized gains', amount: x.realized_gain },
        { item: 'Income received', amount: x.income },
        { item: 'Tax deducted at source on income', amount: neg(x.tds) },
        { item: 'Fees, expenses and taxes paid', amount: neg(x.expenses) },
        { item: 'Change in unrealized gains, accrued income and amounts payable', amount: x.other },
        { _style: 'subtotal', item: 'Result for the period', amount: x.result },
      ],
      totals: { item: `Net value at the close of ${formatDate(to)}`, amount: x.closing },
    });

    const net = x.position.net;
    const lines = x.position.rows;
    sections.push({
      title: `Holdings on ${formatDate(to)}`,
      columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('isin', 'ISIN'), col('asset_class', 'Asset class'), col('quantity', 'Quantity', 'quantity'),
        col('cost', 'Cost', 'money'), col('price', 'Price', 'price'), col('value', 'Value', 'money'), signed('unrealized_gain', 'Unrealized gain'), col('weight_pct', 'Weight', 'percent')],
      rows: lines.map((r) => ({ ...r, weight_pct: pctOf(r.value, net) })),
      totals: { security_name: 'Net value', cost: f4(sumBy(lines, 'cost')), value: f4(sumBy(lines, 'value')), unrealized_gain: f4(sumBy(lines, 'unrealized_gain')), weight_pct: net.isZero() ? null : '100.0000' },
    });

    const classes = [...groupBy(mergeBySecurity(lines), (r) => r.asset_class).entries()]
      .map(([name, list]) => ({ asset_class: name, order: Math.min(...list.map((r) => r.asset_class_order ?? 99)), value: f4(sumBy(list, 'value')), weight_pct: pctOf(sumBy(list, 'value'), net) }))
      .sort((a, b) => a.order - b.order || a.asset_class.localeCompare(b.asset_class));
    sections.push({
      title: 'Asset allocation',
      columns: [col('asset_class', 'Asset class'), col('value', 'Value', 'money'), col('weight_pct', 'Weight', 'percent')],
      rows: classes,
      totals: { asset_class: 'Net value', value: f4(net), weight_pct: net.isZero() ? null : '100.0000' },
    });

    if (params.transactions) {
      sections.push({
        title: 'Transactions',
        columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'), col('narration', 'Narration'),
          col('receipt', 'Money in', 'money'), col('payment', 'Money out', 'money')],
        rows: [
          { _style: 'heading', type_name: `Cash at the start: ${f4(x.book.totals.opening)}` },
          ...[...x.book.rows].sort((a, b) => a.date.localeCompare(b.date) || a.txn_id - b.txn_id),
        ],
        totals: { type_name: `Cash at the end: ${f4(x.book.totals.closing)}`, receipt: x.book.totals.receipts, payment: x.book.totals.payments },
      });
    }

    const gainRows = x.gains.rows;
    const gainColumns = params.lots
      ? [col('account_code', 'Account'), col('security_name', 'Security'), col('term_label', 'Term'), col('buy_date', 'Bought', 'date'), col('sell_date', 'Sold', 'date'),
        col('quantity', 'Quantity', 'quantity'), col('proceeds', 'Sale value', 'money'), col('cost', 'Cost', 'money'), signed('gain', 'Gain')]
      : [col('security_name', 'Security'), col('term_label', 'Term'), col('quantity', 'Quantity', 'quantity'), col('proceeds', 'Sale value', 'money'), col('cost', 'Cost', 'money'), signed('gain', 'Gain')];
    const gainLines = params.lots
      ? gainRows.map((r) => ({ ...r, term_label: TERM_LABEL[r.term] ?? r.term }))
      : arrangeGains(gainRows).by_security.map((r) => ({ ...r, term_label: r.term }));
    sections.push({
      title: 'Realized gains',
      columns: gainColumns,
      rows: [
        ...gainLines,
        ...TERMS.map((t) => ({ _style: 'subtotal', security_name: `${TERM_LABEL[t]} gains`, gain: x.gains.totals[`${t}_term_gain`] })),
      ],
      totals: { security_name: 'Total realized', proceeds: x.gains.totals.proceeds, cost: x.gains.totals.cost, gain: x.gains.totals.gain },
    });

    const lotRows = x.lots.rows;
    const unrealized = [...groupBy(lotRows, (r) => `${r.security_id}:${r.term}`).values()].map((list) => ({
      security_name: list[0].security_name, term_label: TERM_LABEL[list[0].term], quantity: sumBy(list, 'quantity').toFixed(6), cost: f4(sumBy(list, 'cost')),
      market_value: f4(sumBy(list, 'market_value')), unrealized_gain: f4(sumBy(list, 'unrealized_gain')),
    })).sort((a, b) => a.security_name.localeCompare(b.security_name) || a.term_label.localeCompare(b.term_label));
    sections.push({
      title: `Unrealized gains on ${formatDate(to)}`,
      columns: [col('security_name', 'Security'), col('term_label', 'If sold today'), col('quantity', 'Quantity', 'quantity'), col('cost', 'Cost', 'money'),
        col('market_value', 'Market value', 'money'), signed('unrealized_gain', 'Unrealized gain')],
      rows: [
        ...unrealized,
        ...TERMS.map((t) => ({ _style: 'subtotal', security_name: `${TERM_LABEL[t]} if sold today`, unrealized_gain: x.lots.totals[`${t}_term_gain`] })),
      ],
      totals: { security_name: 'Total unrealized', cost: x.lots.totals.cost, market_value: x.lots.totals.market_value, unrealized_gain: x.lots.totals.unrealized_gain },
    });

    sections.push({
      title: 'Income received',
      columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'), col('gross', 'Gross', 'money'),
        col('tds', 'Tax deducted', 'money'), col('net', 'Net', 'money')],
      rows: x.received.rows,
      totals: { type_name: 'Total', gross: x.received.totals.gross, tds: x.received.totals.tds, net: x.received.totals.net },
    });

    sections.push({
      title: 'Fees and expenses',
      columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('narration', 'Narration'), col('amount', 'Amount', 'money'),
        col('taxes', 'Taxes', 'money'), col('total', 'Total', 'money')],
      rows: x.paid.rows,
      totals: { type_name: 'Total', amount: x.paid.totals.amount, taxes: x.paid.totals.taxes, total: x.paid.totals.total },
    });

    const notes = [
      'Net value is holdings at market price plus cash, accrued income and other assets, less amounts payable. The result for the period is the change in net value that capital brought in or taken out does not explain.',
      'Realized gains are sale value less cost for the lots sold in the period. Short term and long term follow the holding-period rules in force when each sale was posted; no tax is worked out here.',
    ];
    if (lines.some((r) => r.priced === false)) notes.push('A holding with no price on or before the statement date is carried at cost.');

    if (params.performance && accountIds.length) {
      const table = await periodTable(db, accountIds, to);
      const periods = table.periods.filter((p) => p.available);
      const benchmark = table.benchmark?.name ?? null;
      sections.push({
        title: 'Returns',
        columns: [col('label', 'Period'), col('from', 'From the close of', 'date'), signed('return_pct', 'Return', 'percent'),
          ...(benchmark ? [signed('benchmark_return_pct', benchmark, 'percent'), signed('excess_return_pct', 'Difference', 'percent')] : [])],
        rows: periods.map((p) => ({ label: p.annualized ? `${p.label} (a year)` : p.label, from: p.from, return_pct: p.return_pct, benchmark_return_pct: p.benchmark_return_pct, excess_return_pct: p.excess_return_pct })),
      });
      notes.push('Returns are after fees and expenses, measured to the statement date. Periods marked "(a year)" are annualized; shorter periods are not.', ...table.notes);
    }
    const disclaimer = String((await getParam(db, 'client_statement_disclaimer', '')) || '').trim();
    if (disclaimer) notes.push(disclaimer);

    return { title: 'Client statement', subtitle: periodLine(from, to), sections, notes: [...new Set(notes)] };
  },
});
