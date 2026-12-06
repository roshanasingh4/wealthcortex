// Statements, exposure reports and schedule retries, on the hand-checkable book in testing.js (read its header first).

import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, makeAccount, makeFamilyGroup, makeOwner, postTxn } from '../../../test/helpers.js';
import { D } from '../../lib/money.js';
import { registerReport } from '../../lib/reports.js';
import './index.js';
import { exportContext, exportReport, pdfPageCount } from './export/index.js';
import { concentrationMeasures, settledPosition } from './definitions/exposure.js';
import { advanceTaxPeriods, arrangeGains, financialYearLabel, incomeByBasis } from './definitions/statements.js';
import { runReport } from './runner.js';
import { retryPlan, runDueSchedules } from './schedule.js';
import { seedBook } from './testing.js';

const db = { query };
const admin = { id: null, roles: ['admin'] };
let s;
let A; let FAMILY;
const run = (code, params = {}) => runReport(db, code, params, admin);
const section = (out, title) => out.sections.find((x) => x.title === title);
const data = (sec) => sec.rows.filter((r) => !r._style);
const sum = (rows, key) => rows.reduce((t, r) => t.plus(D(r[key] ?? 0)), D(0));
const pct = (part, whole) => D(part).div(D(whole)).times(100).toFixed(4);

beforeAll(async () => {
  s = await seedBook();
  A = { scope_kind: 'account', scope_id: s.a.id };
  FAMILY = { scope_kind: 'family_group', scope_id: s.group.id };
});

describe('financial years and tax periods (pure)', () => {
  it('labels a financial year from 1 April to 31 March', () => {
    expect(financialYearLabel('2025-03-31')).toBe('2024-25');
    expect(financialYearLabel('2025-04-01')).toBe('2025-26');
    expect(financialYearLabel('1999-12-01')).toBe('1999-00');
    expect(financialYearLabel('2010-01-15')).toBe('2009-10');
  });

  it('splits a year into five periods that cover it exactly, in a leap year too', () => {
    const periods = advanceTaxPeriods(2023);
    expect(periods.map((p) => [p.from, p.to])).toEqual([
      ['2023-04-01', '2023-06-15'], ['2023-06-16', '2023-09-15'], ['2023-09-16', '2023-12-15'], ['2023-12-16', '2024-03-15'], ['2024-03-16', '2024-03-31'],
    ]);
    // every day of the year falls in exactly one period: 76 + 92 + 91 + 91 + 16 = 366 days (29 February 2024 is in the fourth)
    const days = periods.map((p) => (new Date(p.to) - new Date(p.from)) / 86400000 + 1);
    expect(days).toEqual([76, 92, 91, 91, 16]);
  });

  it('arranges gains by year, class and term, by period and by security, each adding up to the whole', () => {
    const row = (o) => ({ security_id: 1, security_name: 'Alpha', isin: 'INE000A01010', asset_class: 'Equity', asset_class_order: 10, quantity: '10', ...o });
    const rows = [
      row({ sell_date: '2024-06-15', term: 'short', cost: '1000', proceeds: '1500', gain: '500' }), // FY 2024-25, first period (15 June is its last day)
      row({ sell_date: '2024-06-16', term: 'long', cost: '2000', proceeds: '1800', gain: '-200' }), // second period
      row({ sell_date: '2025-03-16', term: 'short', cost: '300', proceeds: '330', gain: '30' }), // fifth period
      row({ sell_date: '2025-04-01', term: 'short', cost: '400', proceeds: '500', gain: '100' }), // FY 2025-26, first period
      row({ security_id: 2, security_name: 'Bond', asset_class: 'Debt', asset_class_order: 20, sell_date: '2025-03-15', term: 'long', cost: '5000', proceeds: '5600', gain: '600' }), // fourth period
    ];
    const out = arrangeGains(rows);
    expect(out.by_year).toEqual([
      { financial_year: '2024-25', asset_class: 'Equity', term: 'Short term', closures: 2, cost: '1300.0000', proceeds: '1830.0000', gain: '530.0000' },
      { financial_year: '2024-25', asset_class: 'Equity', term: 'Long term', closures: 1, cost: '2000.0000', proceeds: '1800.0000', gain: '-200.0000' },
      { financial_year: '2024-25', asset_class: 'Debt', term: 'Long term', closures: 1, cost: '5000.0000', proceeds: '5600.0000', gain: '600.0000' },
      { financial_year: '2025-26', asset_class: 'Equity', term: 'Short term', closures: 1, cost: '400.0000', proceeds: '500.0000', gain: '100.0000' },
    ]);
    expect(out.by_period.map((p) => [p.financial_year, p.period, p.short_term_gain, p.long_term_gain, p.gain])).toEqual([
      ['2024-25', '1 Apr to 15 Jun', '500.0000', '0.0000', '500.0000'],
      ['2024-25', '16 Jun to 15 Sep', '0.0000', '-200.0000', '-200.0000'],
      ['2024-25', '16 Sep to 15 Dec', '0.0000', '0.0000', '0.0000'],
      ['2024-25', '16 Dec to 15 Mar', '0.0000', '600.0000', '600.0000'],
      ['2024-25', '16 Mar to 31 Mar', '30.0000', '0.0000', '30.0000'],
      ['2025-26', '1 Apr to 15 Jun', '100.0000', '0.0000', '100.0000'],
      ['2025-26', '16 Jun to 15 Sep', '0.0000', '0.0000', '0.0000'],
      ['2025-26', '16 Sep to 15 Dec', '0.0000', '0.0000', '0.0000'],
      ['2025-26', '16 Dec to 15 Mar', '0.0000', '0.0000', '0.0000'],
      ['2025-26', '16 Mar to 31 Mar', '0.0000', '0.0000', '0.0000'],
    ]);
    expect(out.by_security.map((r) => [r.security_name, r.term, r.quantity, r.gain])).toEqual([
      ['Alpha', 'Short term', '30.000000', '630.0000'], ['Alpha', 'Long term', '10.000000', '-200.0000'], ['Bond', 'Long term', '10.000000', '600.0000'],
    ]);
    // 500 - 200 + 30 + 100 + 600 = 1,030 whichever way it is cut
    for (const list of [out.by_year, out.by_period, out.by_security]) expect(sum(list, 'gain').toFixed(4)).toBe('1030.0000');
  });
});

describe('capital gains for tax filing', () => {
  it('gives the year, period, security and lot views of the same gains', async () => {
    const out = await run('capital-gains-tax-statement', FAMILY);
    expect(out.params).toEqual({ from: '2024-04-01', to: '2025-03-31', detail: 'lots' });
    const byYear = section(out, 'By financial year');
    expect(byYear.rows.map((r) => [r.financial_year, r.term, r.closures, r.proceeds, r.cost, r.gain])).toEqual([
      ['2024-25', 'Short term', 2, '179820.0000', '124100.0000', '55720.0000'],
      ['2024-25', 'Long term', 1, '6400.0000', '3200.0000', '3200.0000'],
    ]);
    expect(new Set(byYear.rows.map((r) => r.asset_class)).size).toBe(1);
    expect(byYear.totals).toEqual({ financial_year: 'Total', closures: 3, cost: '127300.0000', proceeds: '186220.0000', gain: '58920.0000' });
    // sold 2 Dec 2024 (third period, short term) and 3 Feb 2025 (fourth period, long term)
    expect(section(out, 'By period of the year').rows.map((r) => [r.period, r.short_term_gain, r.long_term_gain])).toEqual([
      ['1 Apr to 15 Jun', '0.0000', '0.0000'], ['16 Jun to 15 Sep', '0.0000', '0.0000'], ['16 Sep to 15 Dec', '55720.0000', '0.0000'],
      ['16 Dec to 15 Mar', '0.0000', '3200.0000'], ['16 Mar to 31 Mar', '0.0000', '0.0000'],
    ]);
    expect(section(out, 'By period of the year').totals).toEqual({ financial_year: 'Total', short_term_gain: '55720.0000', long_term_gain: '3200.0000', gain: '58920.0000' });
    expect(section(out, 'By security').rows.map((r) => [r.security_name, r.term, r.quantity, r.gain])).toEqual([
      ['Alpha Industries', 'Short term', '1200.000000', '55720.0000'], ['Alpha Industries', 'Long term', '40.000000', '3200.0000'],
    ]);
    const lots = section(out, 'Lots sold');
    // 149,850 / 1,000 = 149.85 a unit against a cost of 100,100 / 1,000 = 100.10
    expect(lots.rows[0]).toMatchObject({ sell_date: '2024-12-02', buy_date: '2024-04-10', term_label: 'Short term', sale_rate: '149.8500', cost_rate: '100.1000', gain: '49750.0000' });
    expect(lots.rows).toHaveLength(3);
    // the same totals as the capital gains statement
    const plain = await run('capital-gains', FAMILY);
    expect(section(plain, 'Summary').totals.gain).toBe(lots.totals.gain);

    const summary = await run('capital-gains-tax-statement', { ...FAMILY, detail: 'summary' });
    expect(summary.sections.map((x) => x.title)).toEqual(['By financial year', 'By period of the year', 'By security']);
  });
});

describe('client statement', () => {
  it('explains the movement of value and every section agrees with the others and with the single reports', async () => {
    const out = await run('client-statement', FAMILY);
    expect(out.sections.map((x) => x.title)).toEqual(['Movement of value', 'Holdings on 31 Mar 2025', 'Asset allocation', 'Transactions', 'Realized gains',
      'Unrealized gains on 31 Mar 2025', 'Income received', 'Fees and expenses', 'Returns']);
    const movement = section(out, 'Movement of value');
    const amount = (item) => movement.rows.find((r) => r.item.startsWith(item)).amount;
    // Nothing before 1 April 2024. In: 1,000,000 + 500,000 + securities worth 11,000. Out: 600,000.
    expect(amount('Net value at the close of 31 Mar 2024')).toBe('0.0000');
    expect(amount('Capital brought in')).toBe('1511000.0000');
    expect(amount('Capital taken out')).toBe('-600000.0000');
    // Closing 1,086,210 - 81,600 = 1,004,610, so the result is 1,004,610 - 911,000 = 93,610:
    //   realized 58,920 + income 9,000 - tax deducted 900 - fees and taxes paid 2,610 (2,360 + 250) + the rest 29,200
    //   (unrealized 32,200 less the 3,000 by which the transferred-in lot's value exceeded its cost)
    expect(amount('Realized gains')).toBe('58920.0000');
    expect(amount('Income received')).toBe('9000.0000');
    expect(amount('Tax deducted at source')).toBe('-900.0000');
    expect(amount('Fees, expenses and taxes paid')).toBe('-2610.0000');
    expect(amount('Change in unrealized gains')).toBe('29200.0000');
    expect(movement.rows.find((r) => r._style === 'subtotal').amount).toBe('93610.0000');
    expect(movement.totals).toEqual({ item: 'Net value at the close of 31 Mar 2025', amount: '1004610.0000' });
    // the statement adds up: opening + in - out + the parts of the result = closing
    const parts = data(movement).reduce((t, r) => t.plus(D(r.amount)), D(0));
    expect(parts.toFixed(4)).toBe(movement.totals.amount);

    // holdings and allocation carry the closing net value
    const holdings = section(out, 'Holdings on 31 Mar 2025');
    expect(holdings.totals.value).toBe(movement.totals.amount);
    expect(sum(holdings.rows, 'value').toFixed(4)).toBe(movement.totals.amount);
    expect(sum(holdings.rows, 'weight_pct').toFixed(2)).toBe('100.00');
    expect(sum(section(out, 'Asset allocation').rows, 'value').toFixed(4)).toBe(movement.totals.amount);
    expect((await run('holdings', FAMILY)).sections[0].totals.unrealized_gain).toBe(holdings.totals.unrealized_gain);

    // the cash the transactions end on is the cash in the holdings: 925,210 - 93,600 = 831,610
    const txns = section(out, 'Transactions');
    expect(txns.totals.type_name).toBe('Cash at the end: 831610.0000');
    expect(D(txns.totals.receipt).minus(D(txns.totals.payment)).toFixed(4)).toBe('831610.0000');
    expect(sum(holdings.rows.filter((r) => r.security_code === 'CASH'), 'value').toFixed(4)).toBe('831610.0000');
    expect(sum(data(txns), 'receipt').toFixed(4)).toBe(txns.totals.receipt);

    // realized gains: by security here, the same total as the capital gains statement and the movement
    const gains = section(out, 'Realized gains');
    expect(gains.totals).toEqual({ security_name: 'Total realized', proceeds: '186220.0000', cost: '127300.0000', gain: '58920.0000' });
    expect(gains.rows.filter((r) => r._style === 'subtotal').map((r) => [r.security_name, r.gain])).toEqual([['Short term gains', '55720.0000'], ['Long term gains', '3200.0000']]);
    expect(sum(data(gains), 'gain').toFixed(4)).toBe(amount('Realized gains'));
    // unrealized: Alpha 24,000 (A) + 7,200 (B) and the bond 1,000
    const unrealized = section(out, 'Unrealized gains on 31 Mar 2025');
    expect(unrealized.totals.unrealized_gain).toBe('32200.0000');
    expect(unrealized.totals.unrealized_gain).toBe(holdings.totals.unrealized_gain);
    expect(sum(data(unrealized), 'unrealized_gain').toFixed(4)).toBe('32200.0000');

    // income and expenses are the single reports' figures
    const income = section(out, 'Income received');
    expect(income.totals).toEqual({ type_name: 'Total', gross: '9000.0000', tds: '900.0000', net: '8100.0000' });
    const dividends = (await run('dividend-statement', FAMILY)).sections[0].totals;
    const interest = (await run('interest-statement', FAMILY)).sections[0].totals;
    expect(D(dividends.gross).plus(D(interest.gross)).toFixed(4)).toBe(income.totals.gross);
    const fees = section(out, 'Fees and expenses');
    expect(fees.totals.total).toBe('2610.0000');
    expect(section(await run('expense-statement', FAMILY), 'Expenses paid').totals.total).toBe(fees.totals.total);

    const returns = section(out, 'Returns');
    expect(returns.rows.length).toBeGreaterThan(0);
    expect(returns.rows.every((r) => r.return_pct !== null)).toBe(true);
  });

  it('exports to PDF, XLSX and CSV with every section', async () => {
    const out = await run('client-statement', FAMILY);
    const ctx = await exportContext(db);
    const pdf = await exportReport(out, 'pdf', ctx);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfPageCount(pdf)).toBeGreaterThanOrEqual(2);
    const csv = (await exportReport(out, 'csv', ctx)).toString();
    for (const sec of out.sections) expect(csv).toContain(sec.title);
    expect(csv).toContain('1004610.00');
    expect((await exportReport(out, 'xlsx', ctx)).length).toBeGreaterThan(2000);
  });

  it('for part of a year starts from the value at the close of the day before', async () => {
    const out = await run('client-statement', { ...A, from: '2025-01-01', to: '2025-03-31', performance: false, transactions: false, lots: true });
    expect(out.sections.map((x) => x.title)).not.toContain('Returns');
    expect(out.sections.map((x) => x.title)).not.toContain('Transactions');
    const movement = section(out, 'Movement of value');
    const amount = (item) => movement.rows.find((r) => r.item.startsWith(item)).amount;
    // On 31 Dec 2024 nothing has a price yet, so holdings stand at cost: 36,000 + 100,000 + cash 924,220 = 1,060,220.
    // Closing 1,086,210: result 25,990 = interest 4,000 - tax 400 - fees and taxes 2,610 + unrealized 25,000 (24,000 + 1,000).
    expect(amount('Net value at the close of 31 Dec 2024')).toBe('1060220.0000');
    expect(amount('Capital brought in')).toBe('0.0000');
    expect(amount('Realized gains')).toBe('0.0000');
    expect(amount('Income received')).toBe('4000.0000');
    expect(amount('Tax deducted at source')).toBe('-400.0000');
    expect(amount('Fees, expenses and taxes paid')).toBe('-2610.0000');
    expect(amount('Change in unrealized gains')).toBe('25000.0000');
    expect(movement.totals.amount).toBe('1086210.0000');
    expect(section(out, 'Realized gains').columns.map((c) => c.key)).toContain('buy_date');
  });

  it('ends with the firm disclaimer when one is set, and splits by account', async () => {
    await query("update parameter set value = 'Past performance does not guarantee future results.' where key = 'client_statement_disclaimer'");
    const out = await run('client-statement', { ...FAMILY, consolidate_by: 'account', performance: false });
    expect(out.notes.at(-1)).toBe('Past performance does not guarantee future results.');
    expect(out.groups).toHaveLength(2);
    const closing = out.groups.map((g) => g.sections.find((x) => x.title === 'Movement of value').totals.amount);
    expect(closing).toEqual(['1086210.0000', '-81600.0000']);
    await query("update parameter set value = '' where key = 'client_statement_disclaimer'");
  });
});

describe('exposure reports', () => {
  it('allocation by a classification uses the value in force on the date', async () => {
    const none = await run('allocation-by-classification', FAMILY);
    expect(none.notes[0]).toMatch(/No classification has been defined/);
    const dim = (await query("insert into dimension (code, name) values ('MCAP', 'Market cap') returning id")).rows[0].id;
    const value = async (code, name) => (await query('insert into dimension_value (dimension_id, code, name) values ($1, $2, $3) returning id', [dim, code, name])).rows[0].id;
    const large = await value('L', 'Large cap');
    const mid = await value('M', 'Mid cap');
    const assign = (valueId, from) => query('insert into security_dimension_value (security_id, dimension_id, dimension_value_id, valid_from) values ($1, $2, $3, $4)', [s.alpha.id, dim, valueId, from]);
    await assign(large, '2024-01-01');
    await assign(mid, '2025-06-01');

    const out = await run('allocation-by-classification', { ...FAMILY, dimension_id: dim });
    expect(out.title).toBe('Allocation by market cap');
    const by = section(out, 'By market cap');
    // Alpha 60,000 + 12,000 = 72,000 is large cap on 31 March 2025; the bond has no value for this classification;
    // cash 831,610. Net value 1,004,610.
    expect(by.rows.map((r) => [r.name, r.holdings, r.value, r.weight_pct])).toEqual([
      ['Large cap', 1, '72000.0000', pct(72000, 1004610)],
      ['Not classified', 1, '101000.0000', pct(101000, 1004610)],
      ['Cash and other net assets', 0, '831610.0000', pct(831610, 1004610)],
    ]);
    expect(by.totals).toMatchObject({ name: 'Net value', holdings: 2, value: '1004610.0000', weight_pct: '100.0000' });
    expect(sum(data(section(out, 'Holdings')), 'value').toFixed(4)).toBe('1004610.0000');
    // from 1 June 2025 the same holding is mid cap
    const later = await run('allocation-by-classification', { ...FAMILY, as_of: '2025-06-30', detail: false });
    expect(later.sections).toHaveLength(1);
    expect(later.sections[0].rows[0]).toMatchObject({ name: 'Mid cap', value: '72000.0000' });
  });

  it('concentration measures (pure)', () => {
    // shares 0.5, 0.3, 0.2: index 0.25 + 0.09 + 0.04 = 0.38, effective number 1 / 0.38 = 2.6316
    expect(concentrationMeasures(['50', '30', '20'])).toEqual({ count: 3, largest_pct: '50.0000', top5_pct: '100.0000', top10_pct: '100.0000', hhi: '0.3800', effective_number: '2.6316' });
    // four equal holdings: 4 x 0.0625 = 0.25, effective number 4
    expect(concentrationMeasures([25, 25, 25, 25])).toMatchObject({ hhi: '0.2500', effective_number: '4.0000', largest_pct: '25.0000' });
    // twelve holdings of 1: the largest five are 5/12, the largest ten 10/12
    expect(concentrationMeasures(Array(12).fill(1))).toMatchObject({ top5_pct: '41.6667', top10_pct: '83.3333' });
    // short or worthless positions are left out; nothing held gives no measures
    expect(concentrationMeasures(['-5', '0'])).toEqual({ count: 0, largest_pct: null, top5_pct: null, top10_pct: null, hhi: null, effective_number: null });
  });

  it('concentration report ranks holdings with a running total and flags those above the limit', async () => {
    const out = await run('concentration', FAMILY);
    const top = section(out, 'Largest holdings');
    expect(top.rows.map((r) => [r.rank, r.security_name, r.value, r.weight_pct, r.cumulative_pct, r.flag])).toEqual([
      [1, 'Sample Bond 8% 2030', '101000.0000', pct(101000, 1004610), pct(101000, 1004610), 'Above limit'],
      [2, 'Alpha Industries', '72000.0000', pct(72000, 1004610), pct(173000, 1004610), ''],
    ]);
    // of investments of 173,000: bond 101/173 = 58.3815%; index (101^2 + 72^2) / 173^2 = 15,385 / 29,929 = 0.5140; 1 / 0.51405 = 1.9453
    const measures = Object.fromEntries(section(out, 'Measures').rows.map((r) => [r.measure, r.value]));
    expect(measures).toMatchObject({
      Holdings: '2', 'Largest holding, share of investments': '58.3815%', 'Concentration index (sum of squared shares)': '0.5140',
      'Effective number of holdings': '1.9453', 'Holdings above 10.00% of net value': '1',
    });
    expect(section(out, 'By issuer').rows).toHaveLength(2);
    const strict = await run('concentration', { ...FAMILY, limit_pct: '5', top_n: 1 });
    expect(section(strict, 'Largest holdings').rows).toHaveLength(1);
    expect(Object.fromEntries(section(strict, 'Measures').rows.map((r) => [r.measure, r.value]))['Holdings above 5.00% of net value']).toBe('2');
  });

  it('settled holdings take out trades that have not settled yet', async () => {
    const group = await makeFamilyGroup({ name: 'Harbour Family' });
    const owner = await makeOwner({ family_group_id: group.id, name: 'Chitra Harbour' });
    const c = await makeAccount({ owner_id: owner.id, name: 'Account C', inception_date: '2025-03-01' });
    const post = (type, trade_date, settle_date, o = {}) => postTxn({ account_id: c.id, type, trade_date, settle_date, ...o });
    await post('DEPOSIT', '2025-03-03', '2025-03-03', { gross_amount: '100000' });
    await post('BUY', '2025-03-27', '2025-03-28', { security_id: s.beta.id, quantity: '100', price: '50' });
    await post('BUY', '2025-03-31', '2025-04-01', { security_id: s.beta.id, quantity: '40', price: '50' });
    await post('SELL', '2025-03-31', '2025-04-02', { security_id: s.beta.id, quantity: '30', price: '60' });
    // By trade date: 100 + 40 - 30 = 110 units and 100,000 - 5,000 - 2,000 + 1,800 = 94,800 cash.
    // Settled: only the first purchase, so 100 units and 95,000 cash.
    const res = await settledPosition(db, [c.id], '2025-03-31');
    expect(res.trades).toBe(2);
    expect(res.positions).toMatchObject([{ security_name: 'Beta Mills', quantity: '110.000000', to_receive: '40.000000', to_deliver: '30.000000', settled_quantity: '100.000000' }]);
    expect(res.cash).toMatchObject([{ cash: '94800.0000', to_receive: '1800.0000', to_pay: '2000.0000', settled_cash: '95000.0000' }]);
    // a day later the purchase has settled and the sale has not
    const next = await settledPosition(db, [c.id], '2025-04-01');
    expect(next.positions[0]).toMatchObject({ to_receive: '0.000000', to_deliver: '30.000000', settled_quantity: '140.000000' });
    expect(next.cash[0]).toMatchObject({ to_pay: '0.0000', settled_cash: '93000.0000' });
    // once everything has settled the two views are the same
    const done = await settledPosition(db, [c.id], '2025-04-02');
    expect(done.positions[0]).toMatchObject({ quantity: '110.000000', settled_quantity: '110.000000' });
    expect(done.cash[0]).toMatchObject({ cash: '94800.0000', settled_cash: '94800.0000' });

    const out = await run('settled-holdings', { scope_kind: 'account', scope_id: c.id, unsettled_only: true });
    expect(section(out, 'Holdings').rows).toHaveLength(1);
    expect(section(out, 'Cash').totals).toMatchObject({ cash: '94800.0000', settled_cash: '95000.0000' });
    expect(out.notes[0]).toBe('2 trades done on or before the date settle after it.');
    // an account with nothing pending has nothing to list
    expect(section(await run('settled-holdings', { ...A, unsettled_only: true }), 'Holdings').rows).toEqual([]);
  });
});

describe('income as received and as earned', () => {
  it('receipt basis lists what came in, with tax deducted', async () => {
    const out = await run('income-statement', FAMILY);
    expect(out.title).toBe('Income statement, as received');
    expect(section(out, 'By security').rows.map((r) => [r.kind_label, r.security_name, r.received, r.tds, r.net_received])).toEqual([
      ['Dividend', 'Alpha Industries', '5000.0000', '500.0000', '4500.0000'],
      ['Interest', 'Sample Bond 8% 2030', '4000.0000', '400.0000', '3600.0000'],
    ]);
    expect(section(out, 'By security').totals).toEqual({ kind_label: 'Total', received: '9000.0000', tds: '900.0000', net_received: '8100.0000' });
    expect(section(out, 'By kind of income').totals).toEqual({ kind_label: 'Total', received: '9000.0000', tds: '900.0000', net_received: '8100.0000' });
  });

  it('accrual basis adds income accrued at the end and takes off what was accrued at the start', async () => {
    const coupon = (await query("select t.id from txn t join txn_type tt on tt.id = t.txn_type_id where t.account_id = $1 and tt.code = 'INTEREST'", [s.a.id])).rows[0].id;
    const accrue = (date, amount, settledBy = null) => query(
      "insert into income_accrual (account_id, security_id, date, kind, amount, settled_txn_id) values ($1, $2, $3, 'interest', $4, $5)", [s.a.id, s.bond.id, date, amount, settledBy]);
    await accrue('2024-12-31', '3900', coupon); // accrued up to the coupon of 1 January 2025, which settled it
    await accrue('2025-01-31', '650');
    await accrue('2025-02-28', '650');
    await accrue('2025-03-31', '650');
    try {
      // January to March: the coupon of 4,000 was received, 3,900 of it already accrued at the start, and 1,950 is
      // accrued at the end: earned 4,000 + 1,950 - 3,900 = 2,050.
      const quarter = await incomeByBasis(db, [s.a.id], '2025-01-01', '2025-03-31');
      expect(quarter.rows).toMatchObject([{ kind: 'interest', security_name: 'Sample Bond 8% 2030', received: '4000.0000', recognised: '4000.0000',
        accrued_open: '3900.0000', accrued_close: '1950.0000', earned: '2050.0000', tds: '400.0000' }]);
      // The whole year: nothing accrued at the start, so 4,000 + 1,950 = 5,950 of interest; the dividend is as received.
      const out = await run('income-statement', { ...A, basis: 'accrual' });
      expect(out.title).toBe('Income statement, as earned');
      expect(section(out, 'By security').rows.map((r) => [r.kind_label, r.received, r.accrued_open, r.accrued_close, r.earned])).toEqual([
        ['Dividend', '5000.0000', '0.0000', '0.0000', '5000.0000'],
        ['Interest', '4000.0000', '0.0000', '1950.0000', '5950.0000'],
      ]);
      expect(section(out, 'By kind of income').totals).toEqual({ kind_label: 'Total', earned: '10950.0000', tds: '900.0000' });
      // December alone: nothing received, 3,900 accrued and still outstanding at the month end
      const december = await incomeByBasis(db, [s.a.id], '2024-12-01', '2024-12-31');
      expect(december.totals).toMatchObject({ received: '0.0000', accrued_close: '3900.0000', earned: '3900.0000' });
      // two periods that follow each other add up to the whole: 3,900 (to December) + 2,050 = 5,950 of interest
      const toDecember = await incomeByBasis(db, [s.a.id], '2024-04-01', '2024-12-31');
      expect(D(toDecember.totals.earned).plus(D(quarter.totals.earned)).toFixed(4)).toBe('10950.0000');
    } finally {
      await query("delete from income_accrual where account_id = $1 and kind = 'interest'", [s.a.id]);
    }
  });
});

describe('scheduled reports that fail', () => {
  const now = new Date('2025-04-01T01:05:00Z');
  const regular = new Date('2025-04-02T01:00:00Z');

  it('retryPlan (pure): unexpected failures are tried again a limited number of times, never past the next regular run', () => {
    const policy = { retries: 2, minutes: 30 };
    expect(retryPlan({ expected: false }, 0, policy, now, regular)).toEqual({ retry: true, at: new Date('2025-04-01T01:35:00Z') });
    expect(retryPlan({ expected: false }, 1, policy, now, regular).retry).toBe(true);
    expect(retryPlan({ expected: false }, 2, policy, now, regular)).toEqual({ retry: false, at: null });
    expect(retryPlan({ expected: true }, 0, policy, now, regular)).toEqual({ retry: false, at: null });
    expect(retryPlan({ expected: false }, 0, { retries: 0, minutes: 30 }, now, regular).retry).toBe(false);
    // a wait that would run into the next regular date is not a retry
    expect(retryPlan({ expected: false }, 0, { retries: 2, minutes: 1440 }, now, regular).retry).toBe(false);
  });

  it('a schedule that fails unexpectedly is retried, then succeeds, and its history shows both attempts', async () => {
    let broken = true;
    registerReport({
      code: 'test-flaky', name: 'Flaky', category: 'Operations', description: 'Fails until told otherwise', coverage: false,
      async run() {
        if (broken) throw new Error('connection reset');
        return { title: 'Flaky', columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [{ a: 'ok' }] };
      },
    });
    const client = await api();
    const created = await client.post('/api/report-schedules', { name: 'Flaky nightly', report_code: 'test-flaky', frequency: 'daily', format: 'csv' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const due = () => query("update report_schedule set next_run_at = now() - interval '1 minute' where id = $1", [id]);
    const others = () => query('update report_schedule set next_run_at = now() + interval \'1 day\' where id <> $1', [id]);
    await others();
    await due();

    // fixed times well away from the 01:00 UTC run hour, so the retry always falls before the next regular run
    const t0 = new Date('2030-01-10T05:00:00Z');
    const first = await runDueSchedules(db, t0, client.user);
    expect(first).toMatchObject({ due: 1, succeeded: 0, failed: 0, retrying: 1 });
    expect(first.runs[0]).toMatchObject({ status: 'retrying', attempt: 1, error: 'The report could not be produced' });
    let row = (await query('select attempts, last_status, next_run_at from report_schedule where id = $1', [id])).rows[0];
    expect(row).toMatchObject({ attempts: 1, last_status: 'retrying' });
    // tried again in 30 minutes, not tomorrow
    expect(Math.round((new Date(row.next_run_at) - t0) / 60000)).toBe(30);

    broken = false;
    await due();
    const second = await runDueSchedules(db, new Date('2030-01-10T05:31:00Z'), client.user);
    expect(second.runs[0]).toMatchObject({ status: 'done', attempt: 2 });
    row = (await query('select attempts, last_status from report_schedule where id = $1', [id])).rows[0];
    expect(row).toEqual({ attempts: 0, last_status: 'done' });

    const history = await client.get(`/api/report-schedules/${id}/runs`);
    expect(history.status).toBe(200);
    expect(history.body.totals).toEqual({ done: 1, failed: 1 });
    expect(history.body.rows.map((r) => r.status)).toEqual(['done', 'failed']);
    expect(history.body.rows[1].error).toBe('The report could not be produced');
    expect(history.body.rows[0]).not.toHaveProperty('file');

    // with no retries allowed the failure stands until the next regular date
    await query("update parameter set value = '0' where key = 'report_schedule_retries'");
    broken = true;
    await due();
    const third = await runDueSchedules(db, new Date('2030-01-10T05:40:00Z'), client.user);
    expect(third).toMatchObject({ failed: 1, retrying: 0 });
    row = (await query('select attempts, last_status, next_run_at from report_schedule where id = $1', [id])).rows[0];
    expect(row).toMatchObject({ attempts: 0, last_status: 'failed' });
    expect(new Date(row.next_run_at).toISOString()).toBe('2030-01-11T01:00:00.000Z');
    await query("update parameter set value = '2' where key = 'report_schedule_retries'");
    expect((await client.get('/api/report-schedules/999999/runs')).status).toBe(404);
  });

  it('a pack with one file per account keeps going past an account that fails, and the retry produces only that one', async () => {
    let failing = s.b.id;
    registerReport({
      code: 'test-per-account', name: 'Per account check', category: 'Operations', description: 'Fails for one account',
      async run(_db, { accountIds }) {
        if (accountIds.includes(failing)) throw new Error('lost the connection');
        return { title: 'Per account check', columns: [{ key: 'a', label: 'Accounts', type: 'text' }], rows: [{ a: String(accountIds.length) }] };
      },
    });
    const client = await api();
    const pack = await client.post('/api/report-packs', { name: 'Family letters', items: [{ report_code: 'test-per-account' }] });
    expect(pack.status).toBe(201);
    const created = await client.post('/api/report-schedules', { name: 'Family letters monthly', report_pack_id: pack.body.id, output: 'per_account', frequency: 'daily', ...FAMILY });
    expect(created.status).toBe(201);
    const id = created.body.id;
    await query("update report_schedule set next_run_at = now() + interval '1 day' where id <> $1", [id]);
    await query("update report_schedule set next_run_at = now() - interval '1 minute' where id = $1", [id]);

    const first = await runDueSchedules(db, new Date('2030-02-10T05:00:00Z'), client.user);
    expect(first.runs[0]).toMatchObject({ status: 'retrying', attempt: 1, files: 1, failed_account_ids: [s.b.id] });
    expect(first.runs[0].error).toBe(`1 of 2 account files could not be produced. First: ${s.b.code} - ${s.b.name}: The report could not be produced`);
    expect(first.runs[0].run_ids).toHaveLength(1);
    expect((await query('select retry_account_ids from report_schedule where id = $1', [id])).rows[0].retry_account_ids.map(Number)).toEqual([s.b.id]);

    // the retry produces the account that failed, and not again the one already produced
    failing = null;
    await query("update report_schedule set next_run_at = now() - interval '1 minute' where id = $1", [id]);
    const second = await runDueSchedules(db, new Date('2030-02-10T05:31:00Z'), client.user);
    expect(second.runs[0]).toMatchObject({ status: 'done', attempt: 2, files: 1 });
    expect((await query('select attempts, retry_account_ids from report_schedule where id = $1', [id])).rows[0]).toEqual({ attempts: 0, retry_account_ids: null });

    const history = (await client.get(`/api/report-schedules/${id}/runs`)).body;
    expect(history.totals).toEqual({ done: 2, failed: 1 });
    const byAccount = history.rows.map((r) => [r.status, r.coverage_label]);
    expect(byAccount.filter(([st]) => st === 'done').map(([, l]) => l).sort()).toEqual([`${s.a.code} - ${s.a.name}`, `${s.b.code} - ${s.b.name}`].sort());
    expect(history.rows.find((r) => r.status === 'failed')).toMatchObject({ coverage_label: `${s.b.code} - ${s.b.name}`, error: 'The report could not be produced' });

    // run by hand, a pack still stops at the first failure
    failing = s.a.id;
    const byHand = await client.post(`/api/report-packs/${pack.body.id}/run`, { ...FAMILY, output: 'per_account' });
    expect(byHand.status).toBe(500);
  });

  it('a merged pack that fails is recorded in the schedule history', async () => {
    registerReport({
      code: 'test-merged-broken', name: 'Always broken', category: 'Operations', description: 'Fails', coverage: false,
      async run() { throw new Error('disk full'); },
    });
    const client = await api();
    const pack = await client.post('/api/report-packs', { name: 'Broken pack', items: [{ report_code: 'test-merged-broken' }] });
    const created = await client.post('/api/report-schedules', { name: 'Broken pack nightly', report_pack_id: pack.body.id, output: 'merged', frequency: 'daily' });
    const id = created.body.id;
    await query("update report_schedule set next_run_at = now() + interval '1 day' where id <> $1", [id]);
    await query("update report_schedule set next_run_at = now() - interval '1 minute' where id = $1", [id]);
    const out = await runDueSchedules(db, new Date('2030-03-10T05:00:00Z'), client.user);
    expect(out.runs[0]).toMatchObject({ status: 'retrying', error: 'The report could not be produced' });
    const history = (await client.get(`/api/report-schedules/${id}/runs`)).body;
    expect(history.rows).toHaveLength(1);
    expect(history.rows[0]).toMatchObject({ status: 'failed', title: 'Broken pack', error: 'The report could not be produced' });
    expect((await query('select retry_account_ids from report_schedule where id = $1', [id])).rows[0].retry_account_ids).toBeNull();
  });
});

describe('ledger reports', () => {
  it('trial balance with movements: opening + debits - credits = closing, every pair of columns in balance', async () => {
    const { trialBalanceMovement } = await import('../accounting/books.js');
    const tb = await trialBalanceMovement(db, [s.a.id], '2025-01-01', '2025-03-31');
    const by = Object.fromEntries(tb.rows.map((r) => [r.code, r]));
    // At the close of 31 Dec 2024: bank 924,220, investments at cost 136,000, tax deducted on the dividend 500,
    // against capital 1,000,000, realized gain 55,720 and dividend income 5,000 (1,060,720 on each side).
    expect(by.BANK).toMatchObject({ opening_debit: '924220.0000', opening_credit: '0.0000', closing_debit: '925210.0000' });
    expect(by.INVESTMENTS).toMatchObject({ opening_debit: '136000.0000', debit: '0.0000', credit: '0.0000', closing_debit: '136000.0000' });
    expect(by.CAPITAL).toMatchObject({ opening_credit: '1000000.0000', closing_credit: '1000000.0000' });
    expect(by.REALIZED_GAIN.opening_credit).toBe('55720.0000');
    // In the quarter: tax deducted on the coupon 400 and a tax payment of 250; interest 4,000; fee 2,360.
    expect(by.TDS_RECEIVABLE).toMatchObject({ opening_debit: '500.0000', debit: '650.0000', credit: '0.0000', closing_debit: '1150.0000' });
    expect(by.INTEREST_INCOME).toMatchObject({ opening_credit: '0.0000', credit: '4000.0000', closing_credit: '4000.0000' });
    expect(by.MGMT_FEE).toMatchObject({ debit: '2360.0000', closing_debit: '2360.0000' });
    // bank: +3,600 coupon - 2,360 fee - 250 tax = +990 (the expense entered twice and its reversal cancel)
    expect(D(by.BANK.debit).minus(D(by.BANK.credit)).toFixed(4)).toBe('990.0000');
    expect(tb.totals.opening_debit).toBe('1060720.0000');
    expect(tb.totals.opening_credit).toBe('1060720.0000');
    expect(tb.totals.debit).toBe(tb.totals.credit);
    expect(tb.totals.closing_debit).toBe(tb.totals.closing_credit);
    expect(tb.totals.difference).toBe('0.0000');
    // the closing side is the ordinary trial balance of that date
    const plain = (await run('trial-balance', A)).sections[0];
    expect(tb.totals.closing_debit).toBe(plain.totals.debit);
    const report = (await run('trial-balance-movement', { ...A, from: '2025-01-01' })).sections[0];
    expect(report.totals).toMatchObject({ name: 'Total', opening_debit: '1060720.0000', closing_credit: tb.totals.closing_credit });
  });

  it('general ledger: entries with a running balance that ends on the trial balance figure', async () => {
    const out = await run('general-ledger', { ...A, from: '2024-04-01', ledger: 'tds_receivable' });
    expect(out.sections).toHaveLength(1);
    const sec = out.sections[0];
    expect(sec.title).toMatch(/\(TDS_RECEIVABLE\)$/);
    expect(sec.rows[0]).toMatchObject({ _style: 'heading', narration: 'Opening balance', balance: '0.0000' });
    // 500 on the dividend, 400 on the coupon, 250 paid directly
    expect(data(sec).map((r) => [r.date, r.debit, r.balance])).toEqual([['2024-09-01', '500.0000', '500.0000'], ['2025-01-01', '400.0000', '900.0000'], ['2025-03-01', '250.0000', '1150.0000']]);
    expect(sec.totals).toEqual({ narration: 'Closing balance', debit: '1150.0000', credit: '0.0000', balance: '1150.0000' });

    // the bank account in the ledger ends where the bank book does, and a credit-side account runs positive
    const all = await run('general-ledger', { ...A, from: '2024-04-01' });
    const bank = all.sections.find((x) => x.title.endsWith('(BANK)'));
    expect(bank.totals.balance).toBe('925210.0000');
    expect(all.sections.find((x) => x.title.endsWith('(CAPITAL)')).totals.balance).toBe('1000000.0000');
    // a later period opens on the earlier closing balance
    const march = await run('general-ledger', { ...A, from: '2025-03-01', ledger: 'BANK' });
    expect(march.sections[0].rows[0].balance).toBe('925460.0000');
    expect(march.sections[0].totals.balance).toBe('925210.0000');
    await expect(run('general-ledger', { ...A, ledger: 'NOPE' })).rejects.toMatchObject({ status: 400 });

    const client = await api();
    const res = await client.get('/api/accounting/general-ledger', { scope_kind: 'account', scope_id: s.a.id, from: '2024-04-01', to: '2025-03-31', ledger: 'BANK' });
    expect(res.status).toBe(200);
    expect(res.body.groups).toMatchObject([{ code: 'BANK', opening: '0.0000', closing: '925210.0000' }]);
    expect((await client.get('/api/accounting/general-ledger', { from: '2024-04-01', to: '2025-03-31', ledger: 'NOPE' })).status).toBe(400);
    const moves = await client.get('/api/accounting/trial-balance-movement', { scope_kind: 'account', scope_id: s.a.id, from: '2025-01-01', to: '2025-03-31' });
    expect(moves.body.totals.difference).toBe('0.0000');
  });
});
