import ExcelJS from 'exceljs';
import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, loginAs } from '../../../test/helpers.js';
import { D } from '../../lib/money.js';
import { allReports } from '../../lib/reports.js';
import { yieldToMaturity } from './bond.js';
import { nextAnniversary } from './definitions/management.js';
import { pdfPageCount } from './export/index.js';
import './index.js';
import { runReport } from './runner.js';
import { seedBook } from './testing.js';

const db = { query };
const admin = { id: null, roles: ['admin'] };
let s;
let A; let B; let FAMILY;
const run = (code, params = {}) => runReport(db, code, params, admin);
const section = (out, title) => out.sections.find((x) => x.title === title);
const data = (sec) => sec.rows.filter((r) => !r._style);
const pick = (rows, ...keys) => rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
const sum = (rows, key) => rows.reduce((t, r) => t.plus(D(r[key])), D(0));
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

beforeAll(async () => {
  s = await seedBook();
  A = { scope_kind: 'account', scope_id: s.a.id };
  B = { scope_kind: 'account', scope_id: s.b.id };
  FAMILY = { scope_kind: 'family_group', scope_id: s.group.id };
});

describe('registry', () => {
  it('registers the core reports with unique kebab-case codes and valid parameter definitions', () => {
    const defs = allReports().filter((d) => !d.code.startsWith('test-'));
    expect(defs.length).toBeGreaterThanOrEqual(33);
    for (const d of defs) {
      expect(d.code).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(d.description).toBeTruthy();
      for (const p of d.params) {
        expect(['text', 'integer', 'decimal', 'date', 'boolean', 'select', 'ref']).toContain(p.type);
        if (p.type === 'select') expect(p.options.length).toBeGreaterThan(0);
        if (p.type === 'ref') expect(p.resource).toBeTruthy();
      }
    }
    const byCategory = (c) => defs.filter((d) => d.category === c).map((d) => d.code).sort();
    expect(byCategory('Appraisal')).toEqual(['allocation-by-classification', 'client-statement', 'concentration', 'diversification', 'holdings', 'portfolio-appraisal', 'portfolio-summary',
      'settled-holdings', 'top-holdings', 'whole-wealth']);
    expect(byCategory('Fixed income')).toEqual(['fixed-income-portfolio', 'maturity-ladder', 'projected-cash-flows']);
    expect(byCategory('Operations')).toEqual(['missing-prices', 'negative-cash', 'reversed-transactions']);
  });

  it('every core report runs on the sample book and on an empty coverage', async () => {
    const empty = await query("insert into strategy (code, name) values ('EMPTY', 'Nobody') returning id");
    for (const d of allReports().filter((x) => !x.code.startsWith('test-'))) {
      for (const scope of [FAMILY, { scope_kind: 'strategy', scope_id: empty.rows[0].id }]) {
        const out = await run(d.code, scope);
        expect(out.sections.length, d.code).toBeGreaterThan(0);
        for (const sec of out.sections) {
          expect(sec.columns.length, d.code).toBeGreaterThan(0);
          const keys = new Set(sec.columns.map((c) => c.key));
          for (const k of Object.keys(sec.totals ?? {})) expect(keys.has(k), `${d.code}: total "${k}" has no column`).toBe(true);
        }
      }
    }
  });
});

describe('appraisal reports', () => {
  it('holdings statement: values, cash line and weights that add up to 100', async () => {
    const out = await run('holdings', A);
    expect(out).toMatchObject({ title: 'Holdings statement', subtitle: 'As of 31 Mar 2025', coverage_label: `${s.a.code} - Account A`, params: { as_of: '2025-03-31' } });
    const [sec] = out.sections;
    expect(pick(sec.rows, 'security_name', 'quantity', 'cost', 'market_value', 'unrealized_gain', 'weight_pct')).toEqual([
      { security_name: 'Alpha Industries', quantity: '300.000000', cost: '36000.0000', market_value: '60000.0000', unrealized_gain: '24000.0000', weight_pct: '5.5238' },
      { security_name: 'Sample Bond 8% 2030', quantity: '100.000000', cost: '100000.0000', market_value: '101000.0000', unrealized_gain: '1000.0000', weight_pct: '9.2984' },
      { security_name: 'Cash', quantity: null, cost: '925210.0000', market_value: '925210.0000', unrealized_gain: '0.0000', weight_pct: '85.1778' },
    ]);
    expect(sec.totals).toEqual({ cost: '1061210.0000', market_value: '1086210.0000', accrued_income: '0.0000', unrealized_gain: '25000.0000', weight_pct: '100.0000' });
    expect(sum(sec.rows, 'weight_pct').toFixed(2)).toBe('100.00');

    const family = (await run('holdings', FAMILY)).sections[0];
    expect(family.rows).toHaveLength(5);
    expect(family.totals).toMatchObject({ cost: '972410.0000', market_value: '1004610.0000', unrealized_gain: '32200.0000' });
    expect(sum(family.rows, 'weight_pct').minus(100).abs().lt('0.001')).toBe(true);

    // an earlier date is exact: before the sale A held 1500 Alpha at cost 160,100, with no price yet (carried at cost)
    const past = (await run('holdings', { ...A, as_of: '2024-06-30' })).sections[0];
    expect(pick(past.rows, 'security_name', 'quantity', 'cost', 'market_value')).toEqual([
      { security_name: 'Alpha Industries', quantity: '1500.000000', cost: '160100.0000', market_value: '160100.0000' },
      { security_name: 'Cash', quantity: null, cost: '839900.0000', market_value: '839900.0000' },
    ]);
  });

  it('holdings statement split by account gives one section group per account', async () => {
    const out = await run('holdings', { ...FAMILY, consolidate_by: 'account' });
    expect(out.groups.map((g) => g.label)).toEqual([`${s.a.code} - Account A`, `${s.b.code} - Account B`].sort());
    const b = out.sections.find((x) => x.group.endsWith('Account B'));
    expect(b.totals.market_value).toBe('-81600.0000');
  });

  it('portfolio appraisal groups with subtotals and weights of net value', async () => {
    const out = await run('portfolio-appraisal', A);
    const [sec] = out.sections;
    expect(out.title).toBe('Portfolio appraisal by asset class');
    expect(sec.rows.map((r) => [r._style ?? 'row', r.security_name, r.market_value ?? null, r.weight_pct ?? null])).toEqual([
      ['heading', 'Equity', null, null],
      ['row', 'Alpha Industries', '60000.0000', '5.5238'],
      ['subtotal', 'Total equity', '60000.0000', '5.5238'],
      ['heading', 'Fixed income', null, null],
      ['row', 'Sample Bond 8% 2030', '101000.0000', '9.2984'],
      ['subtotal', 'Total fixed income', '101000.0000', '9.2984'],
      ['heading', 'Cash and equivalents', null, null],
      ['row', 'Cash', '925210.0000', '85.1778'],
      ['subtotal', 'Total cash and equivalents', '925210.0000', '85.1778'],
    ]);
    // gain % = 24,000 / 36,000
    expect(sec.rows[1]).toMatchObject({ unrealized_gain: '24000.0000', gain_pct: '66.6667', avg_cost: '120.000000' });
    expect(sec.totals).toMatchObject({ security_name: 'Net value', cost: '1061210.0000', market_value: '1086210.0000', unrealized_gain: '25000.0000', weight_pct: '100.0000' });
    expect(sum(data(sec), 'weight_pct').toFixed(2)).toBe('100.00');
    expect(sum(sec.rows.filter((r) => r._style === 'subtotal'), 'weight_pct').toFixed(2)).toBe('100.00');

    // across the family the same security is one line: 300 + 60 units, cost 36,000 + 4,800
    const family = (await run('portfolio-appraisal', { ...FAMILY, group_by: 'sector' })).sections[0];
    expect(family.rows.filter((r) => r._style === 'heading').map((r) => r.security_name)).toEqual(['No sector', 'Industrials', 'Cash and equivalents']);
    expect(family.rows.find((r) => r.security_name === 'Alpha Industries')).toMatchObject({ quantity: '360.000000', cost: '40800.0000', market_value: '72000.0000', accounts: 2 });
    expect(family.rows.find((r) => r.security_name === 'Cash')).toMatchObject({ market_value: '831610.0000' });
    expect(family.totals.market_value).toBe('1004610.0000');
    const byType = (await run('portfolio-appraisal', { ...A, group_by: 'security_type' })).sections[0];
    expect(byType.rows.filter((r) => r._style === 'heading').map((r) => r.security_name)).toEqual(['Shares', 'Bonds and debentures', 'Cash and equivalents']);
    await expect(run('portfolio-appraisal', { ...A, group_by: 'colour' })).rejects.toMatchObject({ status: 400 });
  });

  it('diversification, summary, top holdings and whole wealth', async () => {
    const div = await run('diversification', A);
    expect(pick(section(div, 'By asset class').rows, 'name', 'holdings', 'value', 'weight_pct')).toEqual([
      { name: 'Equity', holdings: 1, value: '60000.0000', weight_pct: '5.5238' },
      { name: 'Fixed income', holdings: 1, value: '101000.0000', weight_pct: '9.2984' },
      { name: 'Cash and equivalents', holdings: 0, value: '925210.0000', weight_pct: '85.1778' },
    ]);
    expect(section(div, 'By sector').rows.map((r) => r.name)).toEqual(['No sector', 'Industrials', 'Cash and equivalents']);
    expect(section(div, 'By sector').totals).toMatchObject({ value: '1086210.0000', weight_pct: '100.0000' });

    const summary = (await run('portfolio-summary', FAMILY)).sections[0];
    expect(pick(summary.rows, 'account_name', 'market_value', 'cash', 'net_value', 'unrealized_gain')).toEqual([
      { account_name: 'Account A', market_value: '161000.0000', cash: '925210.0000', net_value: '1086210.0000', unrealized_gain: '25000.0000' },
      { account_name: 'Account B', market_value: '12000.0000', cash: '-93600.0000', net_value: '-81600.0000', unrealized_gain: '7200.0000' },
    ]);
    expect(summary.totals).toMatchObject({ net_value: '1004610.0000', cash: '831610.0000', weight_pct: '100.0000' });

    const top = await run('top-holdings', { ...FAMILY, top_n: 2 });
    expect(top.title).toBe('Top 2 holdings');
    // of a net value of 1,004,610: the bond 101,000 = 10.0537%, Alpha across both accounts 72,000 = 7.1670%, together 173,000 = 17.2206%
    expect(top.sections[0].rows).toMatchObject([
      { rank: 1, security_name: 'Sample Bond 8% 2030', accounts: 1, market_value: '101000.0000', weight_pct: '10.0537', cumulative_pct: '10.0537' },
      { rank: 2, security_name: 'Alpha Industries', accounts: 2, quantity: '360.000000', market_value: '72000.0000', weight_pct: '7.1670', cumulative_pct: '17.2206' },
    ]);
    expect(top.sections[0].totals).toMatchObject({ security_name: 'Top 2 of 2', market_value: '173000.0000', weight_pct: '17.2206' });
    expect((await run('top-holdings', { ...FAMILY, top_n: 1 })).sections[0].totals).toMatchObject({ security_name: 'Top 1 of 2', market_value: '101000.0000' });
    await expect(run('top-holdings', { top_n: 0 })).rejects.toMatchObject({ status: 400 });

    const wealth = await run('whole-wealth', A);
    expect(section(wealth, 'Whole wealth by asset class').totals).toEqual({ asset_class: 'Whole wealth', managed: '1086210.0000', held_away: '5000000.0000', total: '6086210.0000', weight_pct: '100.0000' });
    expect(section(wealth, 'Whole wealth by asset class').rows.find((r) => r.asset_class === 'Real estate')).toMatchObject({ managed: '0.0000', held_away: '5000000.0000', weight_pct: '82.1529' });
    expect(section(wealth, 'Held-away assets').rows).toMatchObject([{ owner_name: 'Asha Meridian', description: 'Residential flat', value: '5000000.0000' }]);
    // the flat belongs to owner A, and was not yet recorded at the end of 2024
    expect(section(await run('whole-wealth', B), 'Held-away assets').rows).toEqual([]);
    expect(section(await run('whole-wealth', { ...A, as_of: '2024-12-31' }), 'Held-away assets').rows).toEqual([]);
  });
});

describe('accounting reports', () => {
  it('transaction statement with family and type filters', async () => {
    const all = (await run('transaction-statement', { ...A, from: '2024-04-01' })).sections[0];
    expect(all.rows).toHaveLength(9); // the reversed expense is left out
    expect(all.rows[0]).toMatchObject({ date: '2024-04-01', type_name: 'Capital deposit', net_amount: '1000000.0000' });
    expect(all.totals).toMatchObject({ type_name: '9 transactions', net_amount: '925210.0000', charges: '1540.0000' });
    const sells = (await run('transaction-statement', { ...A, from: '2024-04-01', type: 'sell' })).sections[0];
    expect(sells.rows).toMatchObject([{ date: '2024-12-02', quantity: '1200.000000', gross_amount: '180000.0000', charges: '180.0000', net_amount: '179820.0000' }]);
    const income = (await run('transaction-statement', { ...A, from: '2024-04-01', family: 'income' })).sections[0];
    expect(income.rows.map((r) => r.type_code)).toEqual(['DIVIDEND', 'INTEREST']);
    // the default period is the month of the processing date
    const march = await run('transaction-statement', A);
    expect(march.params).toMatchObject({ from: '2025-03-01', to: '2025-03-31' });
    expect(march.sections[0].rows.map((r) => r.type_code)).toEqual(['TDS']);
  });

  it('bank book: opening, movements and closing balance per account', async () => {
    const out = await run('bank-book', { ...A, from: '2024-04-01' });
    const [sec] = out.sections;
    expect(sec.title).toBe(`${s.a.code} - Account A`);
    expect(sec.rows[0]).toMatchObject({ _style: 'heading', type_name: 'Opening balance', balance: '0.0000' });
    expect(sec.rows).toHaveLength(10);
    expect(sec.rows.at(-1)).toMatchObject({ date: '2025-03-01', payment: '250.0000', balance: '925210.0000' });
    expect(sec.totals).toEqual({ type_name: 'Closing balance', receipt: '1187920.0000', payment: '262710.0000', balance: '925210.0000' });

    const q4 = (await run('bank-book', { ...A, from: '2025-01-01' })).sections[0];
    expect(q4.rows[0].balance).toBe('924220.0000');
    expect(q4.totals).toMatchObject({ receipt: '3600.0000', payment: '2610.0000', balance: '925210.0000' });

    const family = await run('bank-book', { ...FAMILY, from: '2024-04-01' });
    expect(family.sections.map((x) => x.totals.balance)).toEqual(['925210.0000', '-93600.0000']);
    expect(family.notes[0]).toContain('closing 8,31,610.00');
  });

  it('security ledger, capital register and open lots', async () => {
    const ledger = (await run('security-ledger', FAMILY)).sections[0];
    expect(ledger.rows).toHaveLength(6); // four trades in A, the transfer in and the sale in B
    expect(ledger.totals).toEqual({ type_name: 'Total', quantity_in: '1700.000000', quantity_out: '1240.000000', realized_gain: '58920.0000' });
    const bondOnly = (await run('security-ledger', { ...FAMILY, security_id: s.bond.id })).sections[0];
    expect(bondOnly.rows).toMatchObject([{ security_name: 'Sample Bond 8% 2030', quantity_in: '100.000000', cost_balance: '100000.0000' }]);

    const capital = await run('capital-register', FAMILY);
    // deposits 1,000,000 + 500,000, securities transferred in at 100 x 110, withdrawal 600,000
    expect(capital.sections[0].totals).toEqual({ type_name: 'Total', capital_in: '1511000.0000', capital_out: '600000.0000', balance: '911000.0000' });
    expect(capital.notes[0]).toContain('9,11,000.00');

    const lots = await run('open-lots', FAMILY);
    expect(pick(lots.sections[0].rows, 'account_name', 'security_name', 'quantity', 'cost', 'market_value', 'term')).toEqual([
      { account_name: 'Account A', security_name: 'Alpha Industries', quantity: '300.000000', cost: '36000.0000', market_value: '60000.0000', term: 'Short term' },
      { account_name: 'Account A', security_name: 'Sample Bond 8% 2030', quantity: '100.000000', cost: '100000.0000', market_value: '101000.0000', term: 'Short term' },
      { account_name: 'Account B', security_name: 'Alpha Industries', quantity: '60.000000', cost: '4800.0000', market_value: '12000.0000', term: 'Long term' },
    ]);
    expect(lots.sections[0].totals).toEqual({ cost: '140800.0000', market_value: '173000.0000', unrealized_gain: '32200.0000' });
    expect(lots.notes[0]).toBe('Unrealized gain on short-term lots 25,000.00; on long-term lots 7,200.00.');
  });

  it('trial balance, profit and loss and balance sheet agree with each other', async () => {
    const tb = (await run('trial-balance', A)).sections[0];
    expect(tb.totals.debit).toBe(tb.totals.credit);
    expect(Object.fromEntries(tb.rows.map((r) => [r.code, D(r.debit).minus(D(r.credit)).toFixed(0)]))).toMatchObject({
      BANK: '925210', INVESTMENTS: '136000', TDS_RECEIVABLE: '1150', CAPITAL: '-1000000', REALIZED_GAIN: '-55720', DIVIDEND_INCOME: '-5000', INTEREST_INCOME: '-4000', MGMT_FEE: '2360',
    });

    const pl = (await run('profit-loss', A)).sections[0];
    expect(pl.rows.map((r) => [r._style ?? 'row', r.name, r.amount ?? null])).toEqual(expect.arrayContaining([
      ['heading', 'Income', null], ['subtotal', 'Total income', '64720.0000'], ['heading', 'Expenses', null], ['subtotal', 'Total expenses', '2360.0000'],
    ]));
    // 55,720 + 5,000 + 4,000 - 2,360
    expect(pl.totals).toEqual({ name: 'Net profit', amount: '62360.0000' });

    const bs = await run('balance-sheet', A);
    const amounts = Object.fromEntries(bs.sections[0].rows.filter((r) => r._style === 'subtotal').map((r) => [r.name, r.amount]));
    expect(amounts).toEqual({ 'Total assets': '1062360.0000', 'Total liabilities': '0.0000', 'Total capital and surplus': '1062360.0000' });
    expect(bs.sections[0].totals).toEqual({ name: 'Total liabilities and capital', amount: '1062360.0000' });
    expect(bs.notes[0]).toContain('1,36,000.00');
    expect(bs.notes[0]).toContain('1,61,000.00');
  });

  it('brokerage summary by broker and corporate benefits', async () => {
    const brokerage = (await run('brokerage-summary', FAMILY)).sections[0];
    // Northfield: buys of 100,000 and 60,000 and the sale of 180,000; brokerage 100 + 180 = 280 -> 280 / 340,000 = 0.0824%
    expect(pick(brokerage.rows, 'broker_name', 'trades', 'turnover', 'brokerage', 'brokerage_pct')).toEqual([
      { broker_name: 'Northfield Broking', trades: 3, turnover: '340000.0000', brokerage: '280.0000', brokerage_pct: '0.0824' },
      { broker_name: 'No broker recorded', trades: 2, turnover: '106400.0000', brokerage: '0.0000', brokerage_pct: '0.0000' },
    ]);
    expect(brokerage.totals).toMatchObject({ trades: 5, turnover: '446400.0000', brokerage: '280.0000' });

    const benefits = (await run('corporate-benefits', FAMILY)).sections[0];
    expect(pick(benefits.rows, 'date', 'benefit', 'gross', 'tds', 'net')).toEqual([
      { date: '2024-09-01', benefit: 'Dividend', gross: '5000.0000', tds: '500.0000', net: '4500.0000' },
      { date: '2025-01-01', benefit: 'Interest', gross: '4000.0000', tds: '400.0000', net: '3600.0000' },
    ]);
    expect(benefits.totals).toEqual({ benefit: 'Total', gross: '9000.0000', tds: '900.0000', net: '8100.0000' });
  });
});

describe('income and gains reports', () => {
  it('capital gains statement: per closure, short and long term subtotals, default period the financial year', async () => {
    const out = await run('capital-gains', FAMILY);
    expect(out.params).toEqual({ from: '2024-04-01', to: '2025-03-31' });
    expect(out.subtitle).toBe('1 Apr 2024 to 31 Mar 2025');
    const short = section(out, 'Short term');
    expect(pick(short.rows, 'buy_date', 'sell_date', 'quantity', 'cost', 'proceeds', 'gain', 'holding_days')).toEqual([
      { buy_date: '2024-04-10', sell_date: '2024-12-02', quantity: '1000.000000', cost: '100100.0000', proceeds: '149850.0000', gain: '49750.0000', holding_days: 236 },
      { buy_date: '2024-06-10', sell_date: '2024-12-02', quantity: '200.000000', cost: '24000.0000', proceeds: '29970.0000', gain: '5970.0000', holding_days: 175 },
    ]);
    expect(short.totals).toEqual({ security_name: 'Total short term', cost: '124100.0000', proceeds: '179820.0000', gain: '55720.0000' });
    const long = section(out, 'Long term');
    expect(long.rows).toMatchObject([{ account_name: 'Account B', buy_date: '2022-01-10', sell_date: '2025-02-03', quantity: '40.000000', cost: '3200.0000', proceeds: '6400.0000', gain: '3200.0000' }]);
    expect(long.totals.gain).toBe('3200.0000');
    expect(section(out, 'Summary').rows.map((r) => [r.term, r.closures, r.gain])).toEqual([['Short term', 2, '55720.0000'], ['Long term', 1, '3200.0000']]);
    expect(section(out, 'Summary').totals).toEqual({ term: 'Total', closures: 3, cost: '127300.0000', proceeds: '186220.0000', gain: '58920.0000' });

    // the next financial year has no sales yet; a date in it moves the default start to 1 April 2025
    const next = await run('capital-gains', { ...FAMILY, to: '2025-04-30' });
    expect(next.params.from).toBe('2025-04-01');
    expect(section(next, 'Summary').totals.gain).toBe('0.0000');
  });

  it('dividend, interest and expense statements and the tax deducted summary', async () => {
    const dividends = (await run('dividend-statement', FAMILY)).sections[0];
    expect(dividends.rows).toMatchObject([{ date: '2024-09-01', security_name: 'Alpha Industries', gross: '5000.0000', tds: '500.0000', net: '4500.0000' }]);
    expect(dividends.totals).toEqual({ type_name: 'Total', gross: '5000.0000', tds: '500.0000', charges: '0.0000', net: '4500.0000' });
    expect((await run('interest-statement', FAMILY)).sections[0].totals).toMatchObject({ gross: '4000.0000', tds: '400.0000', net: '3600.0000' });
    expect((await run('dividend-statement', { ...FAMILY, from: '2024-10-01' })).sections[0].rows).toEqual([]);

    const exp = await run('expense-statement', FAMILY);
    expect(pick(section(exp, 'Expenses paid').rows, 'date', 'amount', 'taxes', 'total')).toEqual([
      { date: '2025-01-15', amount: '2000.0000', taxes: '360.0000', total: '2360.0000' },
      { date: '2025-03-01', amount: '250.0000', taxes: '0.0000', total: '250.0000' },
    ]);
    expect(section(exp, 'By kind').rows).toEqual([{ kind: 'Management fee', total: '2360.0000' }, { kind: 'Tax', total: '250.0000' }]);
    expect(section(exp, 'By kind').totals.total).toBe('2610.0000');

    const tds = await run('tds-summary', FAMILY);
    expect(section(tds, 'By account').rows).toEqual([{ account_code: s.a.code, account_name: 'Account A', on_income: '900.0000', direct: '250.0000', total: '1150.0000' }]);
    expect(section(tds, 'Deducted on income').totals).toMatchObject({ gross: '9000.0000', tds: '900.0000' });
    expect(section(tds, 'Tax transactions').totals.total).toBe('250.0000');
  });

  it('lots turning long term in the next N days', async () => {
    // Alpha bought 2024-06-10 has been held 294 days on 2025-03-31; equity is long term after 365 days, so on day 366 = 2025-06-11, 72 days away
    const out = await run('lots-turning-long-term', FAMILY);
    expect(out.params.days).toBe(90);
    expect(pick(out.sections[0].rows, 'account_name', 'security_name', 'acquired_date', 'quantity', 'holding_days', 'long_term_on', 'days_left')).toEqual([
      { account_name: 'Account A', security_name: 'Alpha Industries', acquired_date: '2024-06-10', quantity: '300.000000', holding_days: 294, long_term_on: '2025-06-11', days_left: 72 },
    ]);
    expect(out.sections[0].totals).toMatchObject({ security_name: '1 lot in 1 security', cost: '36000.0000', unrealized_gain: '24000.0000' });
    expect((await run('lots-turning-long-term', { ...FAMILY, days: 71 })).sections[0].rows).toEqual([]);
    expect((await run('lots-turning-long-term', { ...FAMILY, days: 72 })).sections[0].rows).toHaveLength(1);
    // the bond (bought 2024-07-01) is unlisted, so it is never long term and is left out, with a note saying so
    const bondRow = async () => (await run('lots-turning-long-term', { ...FAMILY, days: 3660 })).sections[0].rows.find((r) => r.security_name.startsWith('Sample Bond'));
    expect(await bondRow()).toBeUndefined();
    expect(JSON.stringify(out)).toMatch(/12 months for equity.*12 months for other listed securities.*24 months for everything else.*never long term.*unlisted bonds/);
    // listed, it is long term after 12 months like any listed security: from 2025-07-02
    const { rows: [exchange] } = await query("insert into exchange (code, name) values ('EXLT', 'Sample Exchange') returning id");
    await query("update security set exchange_id = $1 where name like 'Sample Bond%'", [exchange.id]);
    try {
      expect(await bondRow()).toMatchObject({ long_term_on: '2025-07-02', days_left: 93 });
    } finally {
      await query("update security set exchange_id = null where name like 'Sample Bond%'");
    }
    // on the day itself the lot is long term and no longer listed
    expect((await run('lots-turning-long-term', { ...A, as_of: '2025-06-11', days: 3 })).sections[0].rows).toEqual([]);
    expect((await run('lots-turning-long-term', { ...A, as_of: '2025-06-10', days: 3 })).sections[0].rows).toMatchObject([{ days_left: 1 }]);
  });
});

describe('fixed income reports', () => {
  it('portfolio with days to maturity and yield to maturity', async () => {
    const [sec] = (await run('fixed-income-portfolio', FAMILY)).sections;
    const expected = yieldToMaturity({ price: 1010, face: 1000, couponRate: 8, frequency: 2, settle: '2025-03-31', maturity: '2030-01-01' });
    expect(sec.rows).toHaveLength(1);
    expect(sec.rows[0]).toMatchObject({
      security_name: 'Sample Bond 8% 2030', quantity: '100.000000', face_value: '100000.0000', maturity_date: '2030-01-01', days_to_maturity: 1737,
      cost: '100000.0000', market_value: '101000.0000', ytm_pct: expected, weight_pct: '100.0000',
    });
    expect(D(sec.rows[0].coupon_rate).toFixed(2)).toBe('8.00');
    // bought above par, so the yield is a little under the 8% coupon
    expect(Number(expected)).toBeGreaterThan(7.6);
    expect(Number(expected)).toBeLessThan(7.9);
    expect(sec.totals).toMatchObject({ face_value: '100000.0000', market_value: '101000.0000', ytm_pct: expected });
  });

  it('maturity ladder and projected cash flows', async () => {
    const ladder = (await run('maturity-ladder', FAMILY)).sections[0];
    expect(ladder.rows).toEqual([{ bucket: '2030', holdings: 1, face_value: '100000.0000', cost: '100000.0000', market_value: '101000.0000', avg_coupon: '8.0000', weight_pct: '100.0000' }]);

    const flows = await run('projected-cash-flows', FAMILY);
    // 100 bonds x 1,000 x 8% / 2 = 4,000 on each coupon date
    expect(pick(section(flows, 'Each payment').rows, 'date', 'kind', 'amount')).toEqual([
      { date: '2025-07-01', kind: 'Interest', amount: '4000.0000' },
      { date: '2026-01-01', kind: 'Interest', amount: '4000.0000' },
    ]);
    expect(section(flows, 'By month').rows).toEqual([
      { month: '2025-07-01', coupon: '4000.0000', principal: '0.0000', amount: '4000.0000' },
      { month: '2026-01-01', coupon: '4000.0000', principal: '0.0000', amount: '4000.0000' },
    ]);
    expect(section(flows, 'By month').totals).toEqual({ coupon: '8000.0000', principal: '0.0000', amount: '8000.0000' });

    // a recorded schedule replaces the generated dates: 55 per unit x 100 units
    await query("insert into debt_schedule (security_id, date, kind, amount) values ($1, '2025-09-30', 'coupon', 55), ($1, '2029-09-30', 'principal', 1000)", [s.bond.id]);
    expect(pick(section(await run('projected-cash-flows', FAMILY), 'Each payment').rows, 'date', 'amount')).toEqual([{ date: '2025-09-30', amount: '5500.0000' }]);
    await query('delete from debt_schedule where security_id = $1', [s.bond.id]);
  });
});

describe('management reports', () => {
  it('assets under management by strategy, relationship manager and service type', async () => {
    const byStrategy = (await run('aum', FAMILY)).sections[0];
    expect(pick(byStrategy.rows, 'name', 'accounts', 'net_value')).toEqual([
      { name: 'Core Equity', accounts: 1, net_value: '1086210.0000' },
      { name: 'Income', accounts: 1, net_value: '-81600.0000' },
    ]);
    expect(byStrategy.totals).toMatchObject({ clients: 1, accounts: 2, net_value: '1004610.0000', weight_pct: '100.0000' });
    expect(sum(byStrategy.rows, 'weight_pct').toFixed(2)).toBe('100.00');
    expect((await run('aum', { ...FAMILY, by: 'relationship_manager' })).sections[0].rows).toMatchObject([{ name: 'Rhea Manager', accounts: 2, net_value: '1004610.0000' }]);
    expect((await run('aum', { ...FAMILY, by: 'service_type' })).sections[0].rows[0].name).toBe('Discretionary');
    expect((await run('aum', { ...FAMILY, by: 'distributor' })).sections[0].rows[0].name).toBe('Direct (no distributor)');
  });

  it('top clients, new accounts and flows, client master and review dates', async () => {
    const top = await run('top-clients', { ...FAMILY, level: 'account', top_n: 1 });
    expect(top.sections[0].rows).toMatchObject([{ rank: 1, name: `${s.a.code} - Account A`, net_value: '1086210.0000' }]);
    expect((await run('top-clients', FAMILY)).sections[0].rows).toMatchObject([{ name: 'Meridian Family', accounts: 2, net_value: '1004610.0000', weight_pct: '100.0000' }]);

    const flows = await run('new-accounts-flows', { ...FAMILY, from: '2024-04-01' });
    expect(pick(section(flows, 'Accounts opened').rows, 'inception_date', 'account_name', 'net')).toEqual([
      { inception_date: '2024-04-01', account_name: 'Account A', net: '1000000.0000' },
      { inception_date: '2024-04-20', account_name: 'Account B', net: '-89000.0000' },
    ]);
    expect(section(flows, 'Capital flows by account').totals).toEqual({ account_name: 'Total', capital_in: '1511000.0000', capital_out: '600000.0000', net: '911000.0000' });
    expect(section(await run('new-accounts-flows', FAMILY), 'Accounts opened').rows).toEqual([]);

    const master = (await run('client-master', FAMILY)).sections[0];
    expect(pick(master.rows, 'family_group', 'owner_name', 'account_name', 'strategy', 'status', 'relationship_manager')).toEqual([
      { family_group: 'Meridian Family', owner_name: 'Asha Meridian', account_name: 'Account A', strategy: 'Core Equity', status: 'Active', relationship_manager: 'Rhea Manager' },
      { family_group: 'Meridian Family', owner_name: 'Bharat Meridian', account_name: 'Account B', strategy: 'Income', status: 'Active', relationship_manager: 'Rhea Manager' },
    ]);
    expect((await run('client-master', { ...FAMILY, status: 'closed' })).sections[0].rows).toEqual([]);

    const due = (await run('account-anniversaries', FAMILY)).sections[0];
    expect(pick(due.rows, 'account_name', 'anniversary', 'days_away', 'years')).toEqual([
      { account_name: 'Account A', anniversary: '2025-04-01', days_away: 1, years: 1 },
      { account_name: 'Account B', anniversary: '2025-04-20', days_away: 20, years: 1 },
    ]);
    expect((await run('account-anniversaries', { ...FAMILY, days: 10 })).sections[0].rows).toHaveLength(1);
    expect(nextAnniversary('2024-02-29', '2025-02-01')).toEqual({ date: '2025-02-28', years: 1 });
    expect(nextAnniversary('2020-06-15', '2025-06-15')).toEqual({ date: '2025-06-15', years: 5 });
    expect(nextAnniversary('2020-06-15', '2025-06-16')).toEqual({ date: '2026-06-15', years: 6 });
  });

  it('management reports are limited by role', async () => {
    await expect(runReport(db, 'aum', FAMILY, { id: 1, roles: ['viewer'] })).rejects.toMatchObject({ status: 403 });
    await expect(runReport(db, 'aum', FAMILY, { id: null, roles: ['relationship_manager'] })).resolves.toBeTruthy();
  });
});

describe('operations reports', () => {
  it('missing prices only for held securities, negative cash and reversed transactions', async () => {
    // prices dated 2025-03-28 are three days old on the processing date, and thirteen on 10 April
    expect((await run('missing-prices', FAMILY)).sections[0].rows).toEqual([]);
    const stale = (await run('missing-prices', { ...FAMILY, as_of: '2025-04-10' })).sections[0];
    expect(pick(stale.rows, 'name', 'last_price_date', 'days_stale', 'accounts', 'quantity', 'market_value')).toEqual([
      { name: 'Sample Bond 8% 2030', last_price_date: '2025-03-28', days_stale: 13, accounts: 1, quantity: '100.000000', market_value: '101000.0000' },
      { name: 'Alpha Industries', last_price_date: '2025-03-28', days_stale: 13, accounts: 2, quantity: '360.000000', market_value: '72000.0000' },
    ]);
    expect(stale.rows.map((r) => r.name)).not.toContain('Beta Mills'); // never priced, but nobody holds it

    const negative = (await run('negative-cash', FAMILY)).sections[0];
    expect(negative.rows).toMatchObject([{ account_name: 'Account B', owner_name: 'Bharat Meridian', balance: '-93600.0000', last_movement: '2025-03-10' }]);
    expect((await run('negative-cash', { ...FAMILY, as_of: '2025-03-09' })).sections[0].rows).toEqual([]);

    const reversed = (await run('reversed-transactions', { ...FAMILY, from: '2024-04-01' })).sections[0];
    expect(reversed.rows).toMatchObject([{ date: '2025-02-01', txn_id: String(s.wrong.txn.id), type_name: 'Expense paid', gross_amount: '111.0000', action: 'Reversed', reversed_by: 'System', reason: 'Entered twice' }]);
    await expect(runReport(db, 'reversed-transactions', FAMILY, { id: 1, roles: ['viewer'] })).rejects.toMatchObject({ status: 403 });
  });
});

describe('routes', () => {
  let client;
  let viewer;
  beforeAll(async () => {
    client = await api();
    viewer = await loginAs('viewer');
    await query("update parameter set value = 'Prepared for the addressee only.' where key = 'report_footer'");
  });

  it('GET /reports lists the catalogue by category with parameter definitions and resolved defaults', async () => {
    const res = await client.get('/api/reports');
    expect(res.status).toBe(200);
    const categories = res.body.categories.map((c) => c.category);
    expect(categories.slice(0, 3)).toEqual(['Appraisal', 'Accounting', 'Income and gains']);
    expect(categories.indexOf('Fixed income')).toBeLessThan(categories.indexOf('Management'));
    const appraisal = res.body.categories[0].reports.find((r) => r.code === 'portfolio-appraisal');
    expect(appraisal).toMatchObject({ name: 'Portfolio appraisal', coverage: true, splittable: true });
    expect(appraisal.params).toMatchObject([{ name: 'as_of', type: 'date', required: true, default: 'processing_date' }, { name: 'group_by', type: 'select', default: 'asset_class' }]);
    expect(res.body.defaults).toEqual({ processing_date: '2025-03-31', month_start: '2025-03-01', fy_start: '2024-04-01', year_ago: '2024-03-31' });
    expect(res.body.consolidate_levels).toEqual(['account', 'owner', 'family_group', 'strategy', 'firm']);
    // a viewer does not see reports restricted to other roles
    const seen = (await viewer.get('/api/reports')).body.categories.flatMap((c) => c.reports.map((r) => r.code));
    expect(seen).toContain('holdings');
    expect(seen).not.toContain('aum');
    expect((await client.get('/api/reports/holdings')).body).toMatchObject({ code: 'holdings', defaults: { processing_date: '2025-03-31' } });
    expect((await client.get('/api/reports/nope')).status).toBe(404);
    expect((await client.raw().get('/api/reports')).status).toBe(401);
  });

  it('POST /reports/:code/run returns the JSON result and validates', async () => {
    const res = await client.post('/api/reports/holdings/run', A);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ code: 'holdings', title: 'Holdings statement', row_count: 3 });
    expect(res.body.sections[0].totals.market_value).toBe('1086210.0000');
    const bad = await client.post('/api/reports/holdings/run', { ...A, as_of: 'yesterday' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual([{ path: 'as_of', message: 'Must be a date (YYYY-MM-DD)' }]);
    expect((await client.post('/api/reports/nope/run', {})).status).toBe(404);
    expect((await viewer.post('/api/reports/aum/run', {})).status).toBe(403);
    expect((await client.post('/api/reports/holdings/run', { ...A, format: 'docx' })).status).toBe(400);
    expect((await query('select count(*)::int as n from report_run')).rows[0].n).toBe(0);
  });

  it('exports to XLSX, CSV and PDF, storing each file in the library', async () => {
    const xlsx = await client.post('/api/reports/holdings/run', { ...A, format: 'xlsx' }).buffer(true).parse(binary);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(xlsx.headers['content-disposition']).toBe(`attachment; filename="holdings-statement_${s.a.code.toLowerCase()}-account-a_2025-03-31.xlsx"`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body);
    const ws = wb.worksheets[0];
    expect(ws.getCell('B2').value).toBe('Alpha Industries');
    expect(ws.getCell('J2').value).toBe(60000);
    expect(ws.getCell('J5').value).toBe(1086210);

    // GET with the parameters in the query string is the same endpoint (used for browser downloads)
    const csv = await client.get('/api/reports/capital-gains/run', { ...FAMILY, format: 'csv' });
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('Short term');
    expect(csv.text).toContain(',Total short term,,,,124100.00,179820.00,55720.00,\n');

    const pdf = await client.post('/api/reports/holdings/run?format=pdf', A).buffer(true).parse(binary);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfPageCount(pdf.body)).toBeGreaterThanOrEqual(1);

    const lib = await client.get('/api/reports/runs');
    expect(lib.body.total).toBe(3);
    expect(lib.body.rows.map((r) => r.format).sort()).toEqual(['csv', 'pdf', 'xlsx']);
    const row = lib.body.rows.find((r) => r.format === 'xlsx');
    expect(row).toMatchObject({
      id: Number(xlsx.headers['x-report-run-id']), code: 'holdings', title: 'Holdings statement', status: 'done', scope_kind: 'account', scope_id: s.a.id,
      coverage_label: `${s.a.code} - Account A`, row_count: 3, params: { as_of: '2025-03-31' }, requested_by: client.user.id, requested_by_name: client.user.name,
    });
    expect(row.file).toBeUndefined();
    expect(row.file_size).toBe(xlsx.body.length);
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('library: filter, download, visibility and delete', async () => {
    expect((await client.get('/api/reports/runs', { code: 'capital-gains' })).body.rows.map((r) => r.code)).toEqual(['capital-gains']);
    expect((await client.get('/api/reports/runs', { requested_by: 999999 })).body.total).toBe(0);
    const todayUtc = new Date().toISOString().slice(0, 10);
    expect((await client.get('/api/reports/runs', { from: '2000-01-01', to: '2000-12-31' })).body.total).toBe(0);
    expect((await client.get('/api/reports/runs', { from: '2000-01-01', to: '2999-01-01', pageSize: 2 })).body).toMatchObject({ total: 3, pageSize: 2 });
    expect(todayUtc).toMatch(/^\d{4}/);

    const { id } = (await client.get('/api/reports/runs', { code: 'capital-gains' })).body.rows[0];
    const file = await client.get(`/api/reports/runs/${id}/download`);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toContain('capital-gains-statement_meridian-family_2025-03-31.csv');
    expect(file.text).toContain('Total short term');

    // another user neither sees nor can fetch or delete it; their own runs are theirs
    expect((await viewer.get('/api/reports/runs')).body.total).toBe(0);
    expect((await viewer.get(`/api/reports/runs/${id}/download`)).status).toBe(404);
    expect((await viewer.delete(`/api/reports/runs/${id}`)).status).toBe(403); // a viewer deletes nothing
    const rm = await loginAs('relationship_manager');
    expect((await rm.delete(`/api/reports/runs/${id}`)).status).toBe(404);
    await viewer.get('/api/reports/holdings/run', { format: 'csv' });
    expect((await viewer.get('/api/reports/runs')).body.rows.map((r) => r.requested_by)).toEqual([viewer.user.id]);
    expect((await client.get('/api/reports/runs')).body.total).toBe(4);

    expect((await client.delete(`/api/reports/runs/${id}`)).status).toBe(204);
    expect((await client.get(`/api/reports/runs/${id}/download`)).status).toBe(404);
    expect((await client.delete('/api/reports/runs/abc')).status).toBe(404);
  });

  it('packs: create, validate, update, run merged and per account', async () => {
    const bad = await client.post('/api/report-packs', { name: 'Broken', items: [{ report_code: 'nope' }, { report_code: 'top-holdings', params: { top_n: 'many' } }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path)).toEqual(['items.0.report_code', 'items.1.params.top_n']);
    expect((await client.post('/api/report-packs', { name: 'Empty', items: [] })).status).toBe(400);
    expect((await viewer.post('/api/report-packs', { name: 'Mine', items: [{ report_code: 'holdings' }] })).status).toBe(403);

    const created = await client.post('/api/report-packs', {
      name: 'Quarterly client pack', description: 'Sent every quarter',
      items: [{ report_code: 'holdings', params: {} }, { report_code: 'capital-gains', params: { from: '2024-04-01' } }, { report_code: 'top-holdings', params: { top_n: 5 } }],
    });
    expect(created.status).toBe(201);
    expect(created.body.items.map((i) => [i.position, i.report_code, i.report_name, i.params])).toEqual([
      [1, 'holdings', 'Holdings statement', {}], [2, 'capital-gains', 'Capital gains statement', { from: '2024-04-01' }], [3, 'top-holdings', 'Top holdings', { top_n: 5 }],
    ]);
    const packId = created.body.id;
    expect((await client.post('/api/report-packs', { name: 'quarterly CLIENT pack', items: [{ report_code: 'holdings' }] })).status).toBe(409);

    const updated = await client.put(`/api/report-packs/${packId}`, { name: 'Quarterly client pack', items: [{ report_code: 'capital-gains', params: {} }, { report_code: 'holdings', params: {} }] });
    expect(updated.body.items.map((i) => i.report_code)).toEqual(['capital-gains', 'holdings']);
    expect((await client.get('/api/report-packs')).body.rows).toMatchObject([{ id: packId, name: 'Quarterly client pack', items: [{ report_code: 'capital-gains' }, { report_code: 'holdings' }] }]);
    expect((await client.get(`/api/report-packs/${packId}`)).body.items).toHaveLength(2);

    const merged = await client.post(`/api/report-packs/${packId}/run`, { ...FAMILY, output: 'merged' });
    expect(merged.status).toBe(201);
    expect(merged.body.run_ids).toHaveLength(1);
    const file = await client.get(`/api/reports/runs/${merged.body.run_ids[0]}/download`).buffer(true).parse(binary);
    expect(file.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfPageCount(file.body)).toBeGreaterThanOrEqual(2); // each report starts on a new page
    expect(file.headers['content-disposition']).toMatch(/quarterly-client-pack_meridian-family_\d{4}-\d{2}-\d{2}\.pdf/);

    const each = await client.post(`/api/report-packs/${packId}/run`, { ...FAMILY, output: 'per_account' });
    expect(each.body.runs.map((r) => r.account_id)).toEqual([s.a.id, s.b.id]);
    const stored = (await client.get('/api/reports/runs', { code: `pack:${packId}` })).body.rows;
    expect(stored).toHaveLength(3);
    expect(stored.map((r) => r.coverage_label).sort()).toEqual([`${s.a.code} - Account A`, `${s.b.code} - Account B`, 'Meridian Family'].sort());
    expect(stored[0]).toMatchObject({ format: 'pdf', pack_name: 'Quarterly client pack', report_pack_id: packId, title: 'Quarterly client pack' });

    expect((await client.post(`/api/report-packs/${packId}/run`, { output: 'zip' })).status).toBe(400);
    expect((await client.post('/api/report-packs/999999/run', {})).status).toBe(404);
    // a pack holding a report the user's role cannot run is refused as a whole
    const mgmt = await client.post('/api/report-packs', { name: 'Management pack', items: [{ report_code: 'aum' }] });
    expect((await viewer.post(`/api/report-packs/${mgmt.body.id}/run`, {})).status).toBe(403);
    expect((await client.delete(`/api/report-packs/${mgmt.body.id}`)).status).toBe(204);
    expect((await client.get(`/api/report-packs/${mgmt.body.id}`)).status).toBe(404);
  });

  it('schedules: create, validate, pause and resume', async () => {
    const invalid = await client.post('/api/report-schedules', { name: 'Weekly', report_code: 'holdings', frequency: 'weekly' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.details).toMatchObject([{ path: 'run_day' }]);
    expect((await client.post('/api/report-schedules', { name: 'Both', report_code: 'holdings', report_pack_id: 1, frequency: 'daily' })).status).toBe(400);
    expect((await client.post('/api/report-schedules', { name: 'Neither', frequency: 'daily' })).status).toBe(400);
    expect((await client.post('/api/report-schedules', { name: 'Unknown', report_code: 'nope', frequency: 'daily' })).status).toBe(400);
    expect((await client.post('/api/report-schedules', { name: 'Bad param', report_code: 'top-holdings', params: { top_n: 'x' }, frequency: 'daily' })).status).toBe(400);
    expect((await viewer.post('/api/report-schedules', { name: 'Mine', report_code: 'holdings', frequency: 'daily' })).status).toBe(403);

    const before = Date.now();
    const created = await client.post('/api/report-schedules', {
      name: 'Monthly holdings', report_code: 'holdings', params: { consolidate_by: 'account', junk: 1 }, ...FAMILY, frequency: 'monthly', run_day: 31, format: 'xlsx',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'Monthly holdings', report_code: 'holdings', report_name: 'Holdings statement', params: { consolidate_by: 'account' }, scope_kind: 'family_group',
      scope_id: s.group.id, frequency: 'monthly', run_day: 31, format: 'xlsx', active: true, run_as: client.user.id, last_run_at: null,
    });
    expect(new Date(created.body.next_run_at).getTime()).toBeGreaterThan(before);
    const id = created.body.id;

    const paused = await client.post(`/api/report-schedules/${id}/pause`);
    expect(paused.body).toMatchObject({ active: false, next_run_at: null });
    const resumed = await client.post(`/api/report-schedules/${id}/resume`);
    expect(resumed.body.active).toBe(true);
    expect(resumed.body.next_run_at).toBe(created.body.next_run_at);
    const edited = await client.put(`/api/report-schedules/${id}`, { name: 'Daily holdings', report_code: 'holdings', ...FAMILY, frequency: 'daily', format: 'csv' });
    expect(edited.body).toMatchObject({ name: 'Daily holdings', frequency: 'daily', run_day: null, format: 'csv', params: {} });
    expect((await client.get('/api/report-schedules')).body.rows.map((r) => r.name)).toEqual(['Daily holdings']);
    expect((await client.get('/api/report-schedules/999999')).status).toBe(404);
  });

  it('run-due runs what is due, records a job and moves next_run_at on', async () => {
    const [schedule] = (await client.get('/api/report-schedules')).body.rows;
    // nothing is due yet
    const idle = await client.post('/api/report-schedules/run-due');
    expect(idle.body).toMatchObject({ due: 0, succeeded: 0, failed: 0 });
    expect((await viewer.post('/api/report-schedules/run-due')).status).toBe(403);

    const pack = (await client.get('/api/report-packs')).body.rows[0];
    const packSchedule = await client.post('/api/report-schedules', { name: 'Pack per account', report_pack_id: pack.id, ...FAMILY, output: 'per_account', frequency: 'quarterly', run_day: 1, format: 'csv' });
    expect(packSchedule.body).toMatchObject({ format: 'pdf', output: 'per_account', pack_name: 'Quarterly client pack' });
    // a schedule whose owner has been deactivated fails without stopping the others
    const orphan = await client.post('/api/report-schedules', { name: 'Orphan', report_code: 'holdings', frequency: 'daily' });
    const gone = await loginAs('operations');
    await query('update report_schedule set run_as = $2 where id = $1', [orphan.body.id, gone.user.id]);
    await query('update app_user set active = false where id = $1', [gone.user.id]);
    await query("update report_schedule set next_run_at = now() - interval '1 hour'");

    const before = Date.now();
    const res = await client.post('/api/report-schedules/run-due');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ due: 3, succeeded: 2, failed: 1 });
    const byName = Object.fromEntries(res.body.runs.map((r) => [r.name, r]));
    expect(byName['Daily holdings']).toMatchObject({ status: 'done', error: null });
    expect(byName['Daily holdings'].run_ids).toHaveLength(1);
    expect(byName['Pack per account'].run_ids).toHaveLength(2);
    expect(byName.Orphan).toMatchObject({ status: 'failed', run_ids: [] });
    expect(byName.Orphan.error).toMatch(/no longer exists or is inactive/);

    const job = (await query('select * from job_run where id = $1', [res.body.job_run_id])).rows[0];
    expect(job).toMatchObject({ job: 'report_schedules', status: 'done', business_date: '2025-03-31', summary: { due: 3, succeeded: 2, failed: 1 } });
    expect(job.finished_at).not.toBeNull();

    const after = (await client.get(`/api/report-schedules/${schedule.id}`)).body;
    expect(after.last_status).toBe('done');
    expect(new Date(after.last_run_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(after.next_run_at).getTime()).toBeGreaterThan(Date.now());
    expect((await client.get(`/api/report-schedules/${orphan.body.id}`)).body).toMatchObject({ last_status: 'failed' });

    const run = (await client.get('/api/reports/runs', { code: 'holdings' })).body.rows.find((r) => r.report_schedule_id === schedule.id);
    expect(run).toMatchObject({ format: 'csv', status: 'done', schedule_name: 'Daily holdings', coverage_label: 'Meridian Family', requested_by: client.user.id });
    // running again straight away finds nothing due
    expect((await client.post('/api/report-schedules/run-due')).body.due).toBe(0);
    expect((await client.delete(`/api/report-schedules/${orphan.body.id}`)).status).toBe(204);
  });
});
