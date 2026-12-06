import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../db.js';
import {
  api, loginAs, makeAccount, makeBenchmark, makeBroker, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb,
} from '../../../test/helpers.js';
import { allotPending, computeNav, publishNav, subscribe } from '../funds/service.js';
import { computeReturns } from '../performance/service.js';
import { pdfPageCount } from '../reports/export/index.js';
import { runReport } from '../reports/runner.js';
import {
  aifFundSummary, ageBucket, assetsByCategory, averageAssets, clientAssetsSummary, clientCategory, complaintsSummary, disclosureStatement, feesAndExpenses,
  investmentCategory, largeHoldings, performanceByStrategy, portfolioTurnover, relatedParties, shares, turnoverPct,
} from './builders.js';
import { REGULATORY_REPORT_CODES } from './reports.js';
import { compareSnapshots, listComplaints } from './service.js';

const db = { query };
const binary = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};
const FROM = '2024-10-01';
const TO = '2025-03-31';
let core; let incomeStrategy; let a; let b; let c; let alpha; let beta; let bond; let liquid; let broker; let issuer;
let ids; let ctx;
let compliance; let compliance2; let ops; let viewer; let admin;

// Period 1 Oct 2024 to 31 Mar 2025 (182 days). Opening values are at the close of 30 Sep 2024.
//
// A (resident individual, discretionary, Core): 1 Apr 2024 deposit 1,000,000; 2 Apr buy Alpha 2,000 @ 100 + brokerage 200 -> cash 799,800
//   15 Nov buy Alpha 1,000 @ 120, brokerage 120, taxes 30 (-120,150) -> 679,650      10 Dec sell Alpha 500 @ 130, brokerage 65 (+64,935) -> 744,585
//   10 Jan deposit 200,000 -> 944,585      1 Feb management fee 5,000 + tax 900 -> 938,685      15 Feb withdrawal 50,000 -> 888,685
//   1 Mar dividend 2,500 less tax 250 -> 890,935
// B (company, non-discretionary, Core): 1 Apr 2024 deposit 500,000; 2 Apr buy Bond 200 @ 1,000 -> cash 300,000
//   15 Oct buy Liquid fund 1,000 @ 50 -> 250,000      20 Jan custody fee 1,000 -> 249,000      5 Mar performance fee 3,000 -> 246,000
// C (non-resident individual, advisory, Income, opened 1 Nov 2024): deposit 300,000; 5 Nov buy Beta (unlisted, no price) 100 @ 1,000 -> cash 200,000
//
// Prices: Alpha 110 on 30 Sep, 140 on 31 Mar. Bond 1,000 then 1,010. Liquid 50 then 52. Benchmark 1,100 -> 1,210.
// Opening: A 220,000 + 799,800 = 1,019,800; B 500,000; C 0                     -> 1,519,800
// Closing: A 350,000 + 890,935 = 1,240,935; B 202,000 + 52,000 + 246,000 = 500,000; C 100,000 + 200,000 = 300,000 -> 2,040,935
// Movement: A 74,785 on Alpha - 5,900 fee + 2,250 dividend = 71,135; B 2,000 + 2,000 - 4,000 = 0; C 0
beforeAll(async () => {
  await resetDb();
  await makeFirm({ name: 'Sample Capital Advisors', processing_date: TO });
  const benchmark = await makeBenchmark({ name: 'Sample Index' });
  for (const [date, value] of [['2024-03-31', 1000], ['2024-09-30', 1100], ['2025-03-31', 1210]]) await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [benchmark.id, date, value]);
  core = await makeStrategy({ name: 'Core Equity', benchmark_id: benchmark.id });
  incomeStrategy = await makeStrategy({ name: 'Income' });
  const o1 = await makeOwner({ name: 'Asha Meridian', kind: 'individual' });
  const o2 = await makeOwner({ name: 'Meridian Holdings', kind: 'company' });
  const o3 = await makeOwner({ name: 'Bharat Meridian', kind: 'individual' });
  a = await makeAccount({ owner_id: o1.id, name: 'Account A', strategy_id: core.id, service_type: 'discretionary' });
  b = await makeAccount({ owner_id: o2.id, name: 'Account B', strategy_id: core.id, service_type: 'non_discretionary' });
  c = await makeAccount({ owner_id: o3.id, name: 'Account C', strategy_id: incomeStrategy.id, service_type: 'advisory', residency: 'nri', inception_date: '2024-11-01' });
  issuer = await insert(db, 'issuer', { code: 'ALPHACO', name: 'Alpha Group' });
  alpha = await makeSecurity({ name: 'Alpha Industries', sector: 'Industrials', issuer_id: issuer.id });
  beta = await makeSecurity({ name: 'Beta Ventures', subtype: 'EQ_UNLISTED' });
  bond = await makeSecurity({ name: 'Alpha Group 8% 2030', subtype: 'BOND_CORP', issuer_id: issuer.id, face_value: '1000' });
  liquid = await makeSecurity({ name: 'Sample Liquid Fund', subtype: 'MF_LIQUID' });
  broker = await makeBroker({ name: 'Northfield Broking' });
  for (const [s, date, close] of [[alpha, '2024-04-02', 100], [alpha, '2024-09-30', 110], [alpha, TO, 140], [bond, '2024-09-30', 1000], [bond, TO, 1010], [liquid, '2024-10-15', 50], [liquid, TO, 52]]) await makePrice(s.id, date, close);
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  await post(a, 'DEPOSIT', '2024-04-01', { gross_amount: '1000000' });
  await post(a, 'BUY', '2024-04-02', { security_id: alpha.id, quantity: '2000', price: '100', brokerage: '200', broker_id: broker.id });
  await post(a, 'BUY', '2024-11-15', { security_id: alpha.id, quantity: '1000', price: '120', brokerage: '120', taxes: '30', broker_id: broker.id });
  await post(a, 'SELL', '2024-12-10', { security_id: alpha.id, quantity: '500', price: '130', brokerage: '65', broker_id: broker.id });
  await post(a, 'DEPOSIT', '2025-01-10', { gross_amount: '200000' });
  await post(a, 'MGMT_FEE', '2025-02-01', { gross_amount: '5000', taxes: '900', source: 'fee' });
  await post(a, 'WITHDRAWAL', '2025-02-15', { gross_amount: '50000' });
  await post(a, 'DIVIDEND', '2025-03-01', { security_id: alpha.id, gross_amount: '2500', taxes: '250' });
  await post(b, 'DEPOSIT', '2024-04-01', { gross_amount: '500000' });
  await post(b, 'BUY', '2024-04-02', { security_id: bond.id, quantity: '200', price: '1000' });
  await post(b, 'BUY', '2024-10-15', { security_id: liquid.id, quantity: '1000', price: '50' });
  await post(b, 'CUSTODY_FEE', '2025-01-20', { gross_amount: '1000' });
  await post(b, 'PERF_FEE', '2025-03-05', { gross_amount: '3000' });
  await post(c, 'DEPOSIT', '2024-11-01', { gross_amount: '300000' });
  await post(c, 'BUY', '2024-11-05', { security_id: beta.id, quantity: '100', price: '1000' });

  await insert(db, 'related_party', { issuer_id: issuer.id, relationship: 'Group company' });
  const complaint = (o) => insert(db, 'complaint', { complainant_name: 'Sample Complainant', description: 'Sample complaint', ...o });
  await complaint({ received_date: '2024-08-01', category: 'fees', status: 'resolved', resolved_date: '2024-10-21', resolution: 'Fee note explained', account_id: a.id });
  await complaint({ received_date: '2024-12-01', category: 'service', status: 'resolved', resolved_date: '2024-12-11', resolution: 'Statement re-sent' });
  await complaint({ received_date: '2025-03-01', category: 'service' });
  await complaint({ received_date: '2024-09-01', category: 'reporting' });
  await complaint({ received_date: '2025-04-05', category: 'other' });

  ids = [a.id, b.id, c.id];
  ctx = { accountIds: ids, from: FROM, to: TO };
  admin = await api();
  compliance = await loginAs('compliance');
  compliance2 = await loginAs('compliance');
  ops = await loginAs('operations');
  viewer = await loginAs('viewer');
});

const table = (section, i) => section.tables[i];
const rowOf = (t, key, value) => t.rows.find((r) => r[key] === value);

describe('pure helpers', () => {
  it('shares add up to exactly 100', () => {
    // 17.15 + 4.90 + 9.90 + 2.55 + 65.51 = 100.01, so the largest gives up 0.01
    expect(shares(['350000', '100000', '202000', '52000', '1336935'])).toEqual(['17.15', '4.90', '9.90', '2.55', '65.50']);
    expect(shares(['1', '1', '1'])).toEqual(['33.34', '33.33', '33.33']);
    expect(shares(['0', '0'])).toEqual([null, null]);
  });
  it('turnover is the lesser of purchases and sales over average assets', () => {
    expect(turnoverPct('120000', '65000', '1000000')).toBe('6.50');
    expect(turnoverPct('50000', '0', '500000')).toBe('0.00');
    expect(turnoverPct('65000', '120000', '1300000')).toBe('5.00');
    expect(turnoverPct('1', '1', '0')).toBeNull();
  });
  it('classifies clients, investments and complaint ages', () => {
    expect(clientCategory('individual', 'resident')).toBe('Resident individual');
    expect(clientCategory('huf', 'resident')).toBe('Resident individual');
    expect(clientCategory('individual', 'nri')).toBe('Non-resident');
    expect(clientCategory('company', 'foreign')).toBe('Non-resident');
    expect(clientCategory('trust', 'resident')).toBe('Corporate and other non-individual');
    expect(investmentCategory({ security_family: 'equity', security_subtype_code: 'EQ_UNLISTED' })).toBe('Unlisted equity');
    expect(investmentCategory({ security_family: 'equity', security_subtype_code: 'EQ_ETF' })).toBe('Listed equity');
    expect(investmentCategory({ security_family: 'discounted', security_subtype_code: 'MMD_TBILL' })).toBe('Debt: government securities');
    expect(investmentCategory({ security_family: 'discounted', security_subtype_code: 'MMD_CP' })).toBe('Debt: money market instruments');
    expect(investmentCategory({ security_family: 'option', security_subtype_code: 'OPT_INDEX' })).toBe('Derivatives');
    expect([0, 7, 8, 21, 22, 30, 31].map(ageBucket)).toEqual(['0-7 days', '0-7 days', '8-21 days', '8-21 days', '22-30 days', '22-30 days', 'Over 30 days']);
  });
});

describe('1. clients and assets', () => {
  it('counts clients and assets by category and service type', async () => {
    const s = await clientAssetsSummary(db, ctx);
    expect(table(s, 0).rows).toEqual([
      { category: 'Resident individual', clients: 1, accounts: 1, assets: '1240935.00', pct: '60.80' },
      { category: 'Non-resident', clients: 1, accounts: 1, assets: '300000.00', pct: '14.70' },
      { category: 'Corporate and other non-individual', clients: 1, accounts: 1, assets: '500000.00', pct: '24.50' },
    ]);
    expect(table(s, 0).totals).toEqual({ clients: 3, accounts: 3, assets: '2040935.00', pct: '100.00' });
    expect(table(s, 1).rows.map((r) => [r.category, r.accounts, r.assets])).toEqual([
      ['Discretionary', 1, '1240935.00'], ['Non-discretionary', 1, '500000.00'], ['Advisory', 1, '300000.00'], ['Other services', 0, '0.00'],
    ]);
  });

  it('reconciles opening + inflows - outflows + movement = closing', async () => {
    const s = await clientAssetsSummary(db, ctx);
    const recon = table(s, 2);
    expect(rowOf(recon, 'category', 'Discretionary')).toEqual({ category: 'Discretionary', opening: '1019800.00', inflows: '200000.00', outflows: '50000.00', movement: '71135.00', closing: '1240935.00' });
    expect(rowOf(recon, 'category', 'Non-discretionary')).toMatchObject({ opening: '500000.00', inflows: '0.00', outflows: '0.00', movement: '0.00', closing: '500000.00' });
    expect(rowOf(recon, 'category', 'Advisory')).toMatchObject({ opening: '0.00', inflows: '300000.00', outflows: '0.00', movement: '0.00', closing: '300000.00' });
    expect(recon.totals).toEqual({ opening: '1519800.00', inflows: '500000.00', outflows: '50000.00', movement: '71135.00', closing: '2040935.00' });
    const t = recon.totals;
    expect(Number(t.opening) + Number(t.inflows) - Number(t.outflows) + Number(t.movement)).toBe(Number(t.closing));
    for (const r of recon.rows) expect(Number(r.opening) + Number(r.inflows) - Number(r.outflows) + Number(r.movement)).toBeCloseTo(Number(r.closing), 2);
  });

  it('can be limited to one strategy', async () => {
    const s = await clientAssetsSummary(db, { ...ctx, strategy_id: incomeStrategy.id });
    expect(table(s, 0).totals).toEqual({ clients: 1, accounts: 1, assets: '300000.00', pct: '100.00' });
    expect(table(s, 2).totals.closing).toBe('300000.00');
  });
});

describe('2. assets by investment category', () => {
  it('puts every rupee in a category and the percentages add up to 100', async () => {
    const s = await assetsByCategory(db, ctx);
    const rows = table(s, 0).rows;
    expect(rows.map((r) => [r.category, r.value, r.pct])).toEqual([
      ['Listed equity', '350000.00', '17.15'], ['Unlisted equity', '100000.00', '4.90'], ['Debt: government securities', '0.00', '0.00'],
      ['Debt: corporate bonds and debentures', '202000.00', '9.90'], ['Debt: money market instruments', '0.00', '0.00'], ['Debt: deposits', '0.00', '0.00'],
      ['Mutual funds', '52000.00', '2.55'], ['Derivatives', '0.00', '0.00'], ['Cash and equivalents', '1336935.00', '65.50'], ['Others', '0.00', '0.00'],
    ]);
    expect(table(s, 0).totals).toEqual({ value: '2040935.00', pct: '100.00' });
    expect(rows.reduce((n, r) => n + Math.round(Number(r.pct) * 100), 0)).toBe(10000);
    expect(rows.reduce((n, r) => n + Number(r.value), 0)).toBe(2040935);
  });
});

describe('3. performance by strategy', () => {
  it('shows the time-weighted return after fees against the benchmark', async () => {
    const s = await performanceByStrategy(db, ctx);
    const rows = table(s, 0).rows;
    expect(rows.filter((r) => r._style === 'heading').map((r) => [r.strategy, r.measure])).toEqual([['Core Equity', '2 accounts'], ['Income', '1 account']]);
    const coreRows = rows.filter((r) => r.strategy === 'Core Equity' && !r._style);
    // Linked daily returns of A + B: (1,519,585 / 1,519,800) x (1,712,685 / 1,719,585) x (1,740,935 / 1,662,685) - 1 = 4.2713%
    // (the deposit and the withdrawal are neutral; the factors are the trades, the fees less the dividend, and the price change).
    expect(coreRows[0]).toMatchObject({ measure: 'Portfolio, after fees', period: '4.27' });
    expect(coreRows[1]).toMatchObject({ measure: 'Benchmark: Sample Index', period: '10.00' });
    expect(coreRows[2]).toMatchObject({ measure: 'Excess over benchmark', period: '-5.73' });
    const direct = await computeReturns(db, [a.id, b.id], { from: '2024-09-30', to: TO, method: 'twr_daily' });
    expect(coreRows[0].period).toBe(Number(direct.total.return * 100).toFixed(2));
    // The strategy began on 1 Apr 2024: a year of history, no three years.
    expect(coreRows[0]['3y']).toBeNull();
    expect(coreRows[0].si).not.toBeNull();
    expect(coreRows[1].si).toBe('21.00');
    const incomeRows = rows.filter((r) => r.strategy === 'Income' && !r._style);
    expect(incomeRows[0].period).toBe('0.00');
    expect(incomeRows[1]).toMatchObject({ measure: 'Benchmark: none set', period: null });
    expect(s.notes[0]).toMatch(/time-weighted/);
  });
});

describe('4. portfolio turnover', () => {
  it('averages the daily net value over the period', async () => {
    const avg = await averageAssets(db, ids, FROM, TO);
    // A: 45 days at 1,019,800; 25 at 1,009,650; 31 at 1,019,585; 22 at 1,219,585; 14 at 1,213,685; 14 at 1,163,685; 30 at 1,165,935; 1 at 1,240,935
    //    = 199,072,420 / 182
    expect(avg.get(a.id).toFixed(4)).toBe('1093804.5055');
    // B: 111 days at 500,000; 44 at 499,000; 26 at 496,000; 1 at 500,000 = 90,852,000 / 182
    expect(avg.get(b.id).toFixed(4)).toBe('499186.8132');
    // C: 151 days at 300,000 (opened 1 Nov) = 45,300,000 / 182
    expect(avg.get(c.id).toFixed(4)).toBe('248901.0989');
  });

  it('divides the lesser of purchases and sales by average assets', async () => {
    const s = await portfolioTurnover(db, ctx);
    expect(table(s, 1).rows).toEqual([
      // 65,000 / 1,093,804.51 = 5.94%
      { strategy: 'Core Equity', account_code: a.code, account_name: 'Account A', purchases: '120000.00', sales: '65000.00', average_assets: '1093804.51', turnover_pct: '5.94' },
      { strategy: 'Core Equity', account_code: b.code, account_name: 'Account B', purchases: '50000.00', sales: '0.00', average_assets: '499186.81', turnover_pct: '0.00' },
      { strategy: 'Income', account_code: c.code, account_name: 'Account C', purchases: '100000.00', sales: '0.00', average_assets: '248901.10', turnover_pct: '0.00' },
    ]);
    // Core: 65,000 / 1,592,991.32 = 4.08%
    expect(table(s, 0).rows).toEqual([
      { strategy: 'Core Equity', accounts: 2, purchases: '170000.00', sales: '65000.00', average_assets: '1592991.32', turnover_pct: '4.08' },
      { strategy: 'Income', accounts: 1, purchases: '100000.00', sales: '0.00', average_assets: '248901.10', turnover_pct: '0.00' },
    ]);
    expect(table(s, 0).totals).toMatchObject({ purchases: '270000.00', sales: '65000.00', turnover_pct: turnoverPct('270000', '65000', '1841892.42') });
    expect(s.notes[0]).toMatch(/lesser of purchases and sales in the period \/ average assets/);
  });
});

describe('5. fees and expenses', () => {
  it('shows amounts by strategy and as a percent of average assets', async () => {
    const s = await feesAndExpenses(db, ctx);
    expect(table(s, 0).rows).toEqual([
      { strategy: 'Core Equity', average_assets: '1592991.32', management_fee: '5900.00', performance_fee: '3000.00', custody: '1000.00', brokerage: '185.00', transaction_charges: '30.00', other: '0.00', total: '10115.00' },
      { strategy: 'Income', average_assets: '248901.10', management_fee: '0.00', performance_fee: '0.00', custody: '0.00', brokerage: '0.00', transaction_charges: '0.00', other: '0.00', total: '0.00' },
    ]);
    expect(table(s, 0).totals).toMatchObject({ management_fee: '5900.00', total: '10115.00' });
    // 5,900 / 1,592,991.32 = 0.3704%; 10,115 / 1,592,991.32 = 0.6350%
    expect(table(s, 1).rows[0]).toMatchObject({ management_fee: '0.3704', performance_fee: '0.1883', custody: '0.0628', brokerage: '0.0116', transaction_charges: '0.0019', total: '0.6350' });
    expect(table(s, 1).columns.find((x) => x.key === 'total').type).toBe('percent');
  });
});

describe('6. related parties and brokers', () => {
  it('lists holdings and transactions in related-party securities and brokerage by broker', async () => {
    const s = await relatedParties(db, ctx);
    expect(table(s, 0).rows.map((r) => [r.account_code, r.security_name, r.relationship, r.value, r.pct_of_portfolio])).toEqual([
      [a.code, 'Alpha Industries', 'Group company', '350000.00', '28.20'], [b.code, 'Alpha Group 8% 2030', 'Group company', '202000.00', '40.40'],
    ]);
    // 552,000 / 2,040,935 = 27.05% of all assets
    expect(table(s, 0).totals).toEqual({ value: '552000.00', pct_of_portfolio: '27.05' });
    expect(table(s, 1).rows.map((r) => [r.trade_date, r.type_name, r.gross_amount])).toEqual([['2024-11-15', 'Buy', '120000.00'], ['2024-12-10', 'Sell', '65000.00'], ['2025-03-01', 'Dividend received', '2500.00']]);
    expect(table(s, 2).rows).toEqual([
      { broker: 'Northfield Broking', trades: 2, traded_value: '185000.00', brokerage: '185.00', pct: '100.00' },
      { broker: 'No broker recorded', trades: 2, traded_value: '150000.00', brokerage: '0.00', pct: '0.00' },
    ]);
  });

  it('ignores a relationship that ended before the period', async () => {
    await query("update related_party set valid_to = '2024-09-30'");
    expect(table(await relatedParties(db, ctx), 0).rows).toEqual([]);
    await query('update related_party set valid_to = null');
  });
});

describe('7. complaints', () => {
  it('rolls the register forward and averages the days to resolve', async () => {
    const s = await complaintsSummary(db, ctx);
    expect(table(s, 0).rows).toEqual([
      { category: 'Service', opening: 0, received: 2, resolved: 1, closing: 1, average_days: '10.0' },
      { category: 'Reporting and statements', opening: 1, received: 0, resolved: 0, closing: 1, average_days: null },
      // received 1 Aug, resolved 21 Oct: 81 days
      { category: 'Fees and charges', opening: 1, received: 0, resolved: 1, closing: 0, average_days: '81.0' },
    ]);
    const t = table(s, 0).totals;
    expect(t).toEqual({ opening: 2, received: 2, resolved: 2, closing: 2, average_days: '45.5' });
    expect(t.opening + t.received - t.resolved).toBe(t.closing);
    expect(table(s, 1).rows.map((r) => [r.received_date, r.days_open, r.age])).toEqual([['2024-09-01', 211, 'Over 30 days'], ['2025-03-01', 30, '22-30 days']]);
  });

  it('ages open complaints in the register', async () => {
    const reg = await listComplaints(db, { as_of: '2025-04-12' });
    expect(reg).toMatchObject({ open: 3, resolved: 2 });
    expect(reg.rows.filter((r) => r.status === 'open').map((r) => [r.received_date, r.days_open, r.age])).toEqual([
      ['2025-04-05', 7, '0-7 days'], ['2025-03-01', 42, 'Over 30 days'], ['2024-09-01', 223, 'Over 30 days'],
    ]);
    expect(reg.rows.find((r) => r.resolved_date === '2024-10-21').days_open).toBe(81);
    expect(reg.ageing).toEqual([{ age: '0-7 days', count: 1 }, { age: '8-21 days', count: 0 }, { age: '22-30 days', count: 0 }, { age: 'Over 30 days', count: 2 }]);
  });

  it('adds and resolves through the API', async () => {
    const made = await ops.post('/api/complaints', { received_date: '2025-04-10', complainant_name: 'Kiran Sample', category: 'transactions', description: 'Trade confirmation not received' });
    expect(made.status).toBe(201);
    expect(made.body.status).toBe('open');
    expect((await ops.post(`/api/regulatory/complaints/${made.body.id}/resolve`, { resolved_date: '2025-04-09', resolution: 'Sent' })).status).toBe(400);
    expect((await ops.post(`/api/regulatory/complaints/${made.body.id}/resolve`, { resolved_date: '2025-04-14' })).status).toBe(400);
    expect((await viewer.post(`/api/regulatory/complaints/${made.body.id}/resolve`, { resolved_date: '2025-04-14', resolution: 'Sent' })).status).toBe(403);
    const done = await ops.post(`/api/regulatory/complaints/${made.body.id}/resolve`, { resolved_date: '2025-04-14', resolution: 'Confirmation sent again' });
    expect(done.body).toMatchObject({ status: 'resolved', resolved_date: '2025-04-14', resolution: 'Confirmation sent again' });
    expect((await ops.post(`/api/regulatory/complaints/${made.body.id}/resolve`, { resolved_date: '2025-04-15', resolution: 'Twice' })).status).toBe(422);
    const list = await compliance.get('/api/regulatory/complaints', { status: 'resolved', as_of: '2025-04-30' });
    expect(list.body.rows.find((r) => r.id === made.body.id).days_open).toBe(4);
    expect((await ops.post('/api/complaints', { received_date: '2025-04-10', complainant_name: 'X', description: 'Y', status: 'resolved' })).status).toBe(400);
    await query('delete from complaint where id = $1', [made.body.id]);
  });
});

describe('9. large holdings', () => {
  it('lists securities above X% of a portfolio and issuers above Y% of all assets', async () => {
    const s = await largeHoldings(db, ctx);
    expect(table(s, 0).title).toBe('Securities above 10.00% of a portfolio, 31 Mar 2025');
    expect(table(s, 0).rows.map((r) => [r.account_code, r.security_name, r.value, r.pct_of_portfolio])).toEqual([
      [b.code, 'Alpha Group 8% 2030', '202000.00', '40.40'], [c.code, 'Beta Ventures', '100000.00', '33.33'],
      [a.code, 'Alpha Industries', '350000.00', '28.20'], [b.code, 'Sample Liquid Fund', '52000.00', '10.40'],
    ]);
    // The share and the bond are both Alpha Group: 552,000 of 2,040,935
    expect(table(s, 1).rows).toEqual([{ issuer: 'Alpha Group', securities: 2, accounts: 2, value: '552000.00', pct_of_assets: '27.05' }]);
    const tight = await largeHoldings(db, { ...ctx, security_limit_pct: '35', issuer_limit_pct: '4' });
    expect(table(tight, 0).rows.map((r) => r.security_name)).toEqual(['Alpha Group 8% 2030']);
    expect(table(tight, 1).rows.map((r) => r.issuer)).toEqual(['Alpha Group', 'Beta Ventures (no issuer recorded)']);
  });
});

describe('8. investor disclosure statement', () => {
  it('ties value, flows, holdings, income, fees and performance for one account', async () => {
    const s = await disclosureStatement(db, { accountId: a.id, from: FROM, to: TO });
    expect(s.summary).toEqual({ opening: '1019800.00', inflows: '200000.00', outflows: '50000.00', movement: '71135.00', closing: '1240935.00', income: '2500.00', fees: '6115.00' });
    expect(s.tables.map((t) => t.title)).toEqual(['Account details', 'Portfolio value', 'Holdings on 31 Mar 2025', 'Transactions in the period', 'Income received', 'Fees and charges', 'Performance against benchmark']);
    expect(s.tables[2].rows.map((r) => [r.security_name, r.value, r.weight_pct])).toEqual([['Alpha Industries', '350000.00', '28.20'], ['Cash and bank', '890935.00', '71.80']]);
    expect(s.tables[2].totals).toMatchObject({ value: '1240935.00', weight_pct: '100.00' });
    expect(s.tables[3].rows).toHaveLength(6);
    expect(s.tables[4].totals).toEqual({ gross: '2500.00', tax: '250.00', net: '2250.00' });
    expect(s.tables[5].rows.map((r) => [r.charge, r.amount])).toEqual([['Management fee', '5900.00'], ['Brokerage on purchases and sales', '185.00'], ['Taxes and other charges on purchases and sales', '30.00']]);
    const direct = await computeReturns(db, [a.id], { from: '2024-09-30', to: TO, method: 'twr_daily' });
    expect(s.tables[6].rows[0]).toMatchObject({ portfolio: Number(direct.total.return * 100).toFixed(2), benchmark: '10.00' });
    expect(s.tables[6].rows[1].period).toMatch(/^Since inception, 2024-04-01/);
    expect(s.notes.at(-1)).toMatch(/Past performance is not a guarantee/);
  });

  it('runs as a report for one account, takes a disclaimer and renders as a PDF', async () => {
    const result = await runReport(db, 'investor-disclosure-statement', { scope_kind: 'account', scope_id: a.id, from: FROM, to: TO, disclaimer: 'Sample disclaimer text.' }, admin.user);
    expect(result.title).toBe(`Investor disclosure statement: ${a.code} Account A`);
    expect(result.sections).toHaveLength(7);
    expect(result.notes.at(-1)).toBe('Sample disclaimer text.');
    await expect(runReport(db, 'investor-disclosure-statement', { from: FROM, to: TO }, admin.user)).rejects.toMatchObject({ status: 400 });
    const split = await runReport(db, 'investor-disclosure-statement', { from: FROM, to: TO, consolidate_by: 'account' }, admin.user);
    expect(split.groups).toHaveLength(3);
    const pdf = await admin.get('/api/reports/investor-disclosure-statement/run', { scope_kind: 'account', scope_id: a.id, from: FROM, to: TO, format: 'pdf' }).buffer(true).parse(binary);
    expect(pdf.status).toBe(200);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfPageCount(pdf.body)).toBeGreaterThanOrEqual(1);
  });

  it('generates a stored statement for every account in the coverage', async () => {
    const res = await compliance.post('/api/regulatory/disclosure/generate-all', { from: FROM, to: TO, scope_kind: 'strategy', scope_id: core.id });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ accounts: 2, generated: 2, failed: [] });
    const stored = (await query('select code, format, status from report_run where id = any($1)', [res.body.runs.map((r) => r.id)])).rows;
    expect(stored).toEqual([{ code: 'investor-disclosure-statement', format: 'pdf', status: 'done' }, { code: 'investor-disclosure-statement', format: 'pdf', status: 'done' }]);
    expect((await query("select status, summary from job_run where id = $1", [res.body.job_run_id])).rows[0]).toMatchObject({ status: 'done', summary: { accounts: 2, generated: 2 } });
    expect((await viewer.post('/api/regulatory/disclosure/generate-all', { from: FROM, to: TO })).status).toBe(403);
  });
});

describe('compliance reports', () => {
  it('registers every builder as a report in the Compliance category', async () => {
    const catalogue = await compliance.get('/api/reports');
    const codes = catalogue.body.categories.find((x) => x.category === 'Compliance').reports.map((r) => r.code);
    // Other modules (constraints) also register Compliance reports when they are loaded; ours must all be there.
    expect(codes.filter((code) => REGULATORY_REPORT_CODES.includes(code)).sort()).toEqual([...REGULATORY_REPORT_CODES].sort());
    expect(REGULATORY_REPORT_CODES).toHaveLength(10);
    // A viewer sees only the client statement.
    const forViewer = (await viewer.get('/api/reports')).body.categories.find((x) => x.category === 'Compliance').reports.map((r) => r.code);
    expect(forViewer.filter((code) => REGULATORY_REPORT_CODES.includes(code))).toEqual(['investor-disclosure-statement']);
    const result = await runReport(db, 'reg-client-assets-summary', { from: FROM, to: TO }, compliance.user);
    expect(result.sections[2].totals.closing).toBe('2040935.00');
    expect(result.notes.at(-1)).toMatch(/prepared to assist regulatory filing/);
    const one = await runReport(db, 'reg-portfolio-turnover', { from: FROM, to: TO, strategy_id: core.id }, compliance.user);
    expect(one.sections[0].rows).toHaveLength(1);
    const large = await runReport(db, 'reg-large-holdings', { from: FROM, to: TO, security_limit_pct: '35' }, compliance.user);
    expect(large.sections[0].rows).toHaveLength(1);
  });
});

describe('filing workflow', () => {
  let filing;
  it('builds the pack and stores the figures', async () => {
    expect((await viewer.post('/api/regulatory/filings', { kind: 'portfolio_manager', period_from: FROM, period_to: TO })).status).toBe(403);
    expect((await compliance.post('/api/regulatory/filings', { kind: 'unknown', period_from: FROM, period_to: TO })).status).toBe(400);
    expect((await compliance.post('/api/regulatory/filings', { kind: 'portfolio_manager', period_from: TO, period_to: FROM })).status).toBe(400);
    const res = await compliance.post('/api/regulatory/filings', { kind: 'portfolio_manager', period_from: FROM, period_to: TO, notes: 'Half-year pack' });
    expect(res.status).toBe(201);
    filing = res.body;
    expect(filing).toMatchObject({ status: 'draft', kind: 'portfolio_manager', prepared_by: compliance.user.id, period_from: FROM, period_to: TO, notes: 'Half-year pack', kind_label: 'Portfolio manager periodic report' });
    expect(filing.snapshot.sections.map((s) => s.key)).toEqual(['client-assets', 'assets-by-category', 'performance', 'turnover', 'fees-expenses', 'related-parties', 'complaints', 'large-holdings']);
    expect(filing.snapshot.sections[0].tables[2].totals).toEqual({ opening: '1519800.00', inflows: '500000.00', outflows: '50000.00', movement: '71135.00', closing: '2040935.00' });
    expect(filing.snapshot.notes[0]).toMatch(/not an official format/);
    const list = await compliance.get('/api/regulatory/filings');
    expect(list.body.rows).toHaveLength(1);
    expect(list.body.rows[0].snapshot).toBeUndefined();
    expect(list.body.kinds.map((k) => k.value)).toEqual(['portfolio_manager', 'alternative_fund']);
    expect((await viewer.get(`/api/regulatory/filings/${filing.id}`)).status).toBe(403);
  });

  it('exports a non-empty PDF and Excel file', async () => {
    const pdf = await compliance.get(`/api/regulatory/filings/${filing.id}/export`, { format: 'pdf' }).buffer(true).parse(binary);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toMatch(/regulatory-filing-\d+_portfolio-manager_2025-03-31\.pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.body.length).toBeGreaterThan(5000);
    expect(pdfPageCount(pdf.body)).toBeGreaterThanOrEqual(8); // each section starts on a new page
    const xlsx = await compliance.get(`/api/regulatory/filings/${filing.id}/export`, { format: 'xlsx' }).buffer(true).parse(binary);
    expect(xlsx.status).toBe(200);
    expect(xlsx.body.subarray(0, 2).toString()).toBe('PK');
    expect(xlsx.body.length).toBeGreaterThan(5000);
    expect((await compliance.get(`/api/regulatory/filings/${filing.id}/export`, { format: 'csv' })).status).toBe(400);
  });

  it('needs a different compliance user to review, and a review before filing', async () => {
    expect((await compliance.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' })).status).toBe(422);
    const own = await compliance.post(`/api/regulatory/filings/${filing.id}/review`);
    expect(own.status).toBe(403);
    expect(own.body.error.message).toMatch(/someone else has to review/);
    expect((await ops.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(403);
    const ok = await compliance2.post(`/api/regulatory/filings/${filing.id}/review`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'reviewed', reviewed_by: compliance2.user.id });
    expect((await compliance2.post(`/api/regulatory/filings/${filing.id}/review`)).status).toBe(422);
    expect((await compliance.post(`/api/regulatory/filings/${filing.id}/file`, {})).status).toBe(400);
    expect((await compliance.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-03-01' })).status).toBe(400);
    const filed = await compliance.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-20' });
    expect(filed.body).toMatchObject({ status: 'filed', filed_on: '2025-04-20', filed_by: compliance.user.id });
  });

  it('never changes once filed, even when the books change', async () => {
    await postTxn({ account_id: a.id, type: 'DEPOSIT', trade_date: TO, gross_amount: '10000' });
    for (const res of [
      await compliance.post(`/api/regulatory/filings/${filing.id}/rebuild`), await compliance.put(`/api/regulatory/filings/${filing.id}`, { notes: 'Changed' }),
      await compliance.delete(`/api/regulatory/filings/${filing.id}`), await compliance2.post(`/api/regulatory/filings/${filing.id}/review`),
      await compliance.post(`/api/regulatory/filings/${filing.id}/file`, { filed_on: '2025-04-21' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/has been filed/);
    }
    const again = await compliance.get(`/api/regulatory/filings/${filing.id}`);
    expect(again.body).toMatchObject({ status: 'filed', filed_on: '2025-04-20', notes: 'Half-year pack' });
    expect(again.body.snapshot).toEqual(filing.snapshot);
  });

  it('compares two filings figure by figure', async () => {
    const second = (await ops.post('/api/regulatory/filings', { kind: 'portfolio_manager', period_from: FROM, period_to: TO })).body;
    expect(second.snapshot.sections[0].tables[2].totals.closing).toBe('2050935.00');
    const cmp = await compliance.get(`/api/regulatory/filings/${filing.id}/compare/${second.id}`);
    expect(cmp.status).toBe(200);
    expect(cmp.body.a).toMatchObject({ id: filing.id, status: 'filed' });
    expect(cmp.body.b).toMatchObject({ id: second.id, status: 'draft' });
    const recon = cmp.body.sections[0].tables[2];
    const disc = recon.rows.find((r) => r.label === 'Discretionary');
    expect(disc).toMatchObject({ status: 'both', changed: true });
    expect(disc.values.closing).toEqual({ a: '1240935.00', b: '1250935.00', diff: '10000.00' });
    expect(disc.values.inflows).toEqual({ a: '200000.00', b: '210000.00', diff: '10000.00' });
    expect(disc.values.movement.diff).toBe('0.00');
    expect(recon.rows.find((r) => r.label === 'Advisory')).toMatchObject({ changed: false });
    expect(recon.rows.find((r) => r.is_total).values.closing.diff).toBe('10000.00');
    expect(cmp.body.changed).toBeGreaterThan(0);
    // A draft can be rebuilt, edited and deleted.
    expect((await ops.put(`/api/regulatory/filings/${second.id}`, { notes: 'Second draft' })).body.notes).toBe('Second draft');
    expect((await ops.post(`/api/regulatory/filings/${second.id}/rebuild`)).body.status).toBe('draft');
    expect((await ops.delete(`/api/regulatory/filings/${second.id}`)).status).toBe(204);
    expect((await compliance.get(`/api/regulatory/filings/${second.id}`)).status).toBe(404);
  });

  it('matches rows that appear in only one snapshot', () => {
    const t = (rows) => ({ sections: [{ key: 'k', title: 'K', tables: [{ title: 'T', columns: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'n', label: 'N', type: 'integer' }], rows }] }] });
    const out = compareSnapshots(t([{ name: 'x', n: 1 }, { name: 'y', n: 2 }]), t([{ name: 'y', n: 5 }, { name: 'z', n: 3 }]));
    expect(out[0].tables[0].rows).toEqual([
      { label: 'x', status: 'only_a', changed: true, is_total: false, values: { n: { a: 1, b: null, diff: null } } },
      { label: 'y', status: 'both', changed: true, is_total: false, values: { n: { a: 2, b: 5, diff: '3' } } },
      { label: 'z', status: 'only_b', changed: true, is_total: false, values: { n: { a: null, b: 3, diff: null } } },
    ]);
  });
});

describe('10. alternative fund summary', () => {
  it('shows corpus, drawn amounts, net assets, NAV and investors by category', async () => {
    // Fund: investor 1 (resident individual) commits 2,000,000 and subscribes 1,000,000 on 1 Mar at NAV 10 -> 100,000 units.
    // Investor 2 (company) commits 1,000,000 and holds no units yet. A 50% drawdown on 15 Mar calls 1,500,000.
    // The fund buys the bond 300 @ 1,000 on 10 Mar: 303,000 at 31 Mar + 700,000 cash = 1,003,000.
    const strategy = await makeStrategy({ name: 'Sample Credit Fund', kind: 'aif' });
    const trust = await makeOwner({ name: 'Sample Fund Trust', kind: 'trust' });
    const fa = await makeAccount({ owner_id: trust.id, name: 'Sample Credit Fund assets', service_type: 'fund_account', strategy_id: strategy.id });
    const inv1 = await makeAccount({ name: 'Investor One', service_type: 'fund_investor', strategy_id: strategy.id });
    const company = await makeOwner({ name: 'Investor Two Limited', kind: 'company' });
    const inv2 = await makeAccount({ owner_id: company.id, name: 'Investor Two', service_type: 'fund_investor', strategy_id: strategy.id });
    const fund = await insert(db, 'fund', { strategy_id: strategy.id, fund_account_id: fa.id, name: 'Sample Credit Fund', launch_date: '2025-03-01' });
    await insert(db, 'commitment', { account_id: inv1.id, amount: '2000000', date: '2025-02-15' });
    await insert(db, 'commitment', { account_id: inv2.id, amount: '1000000', date: '2025-02-15' });
    const drawdown = await insert(db, 'drawdown', { scope_kind: 'strategy', scope_id: strategy.id, date: '2025-03-15', pct: '50' });
    for (const [acct, due] of [[inv1, '1000000'], [inv2, '500000']]) await insert(db, 'drawdown_payment', { drawdown_id: drawdown.id, account_id: acct.id, amount_due: due });
    await subscribe(db, { fund_id: fund.id, investor_account_id: inv1.id, date: '2025-03-01', amount: '1000000' }, ops.user);
    const nav = await computeNav(db, fund.id, '2025-03-01', ops.user);
    await publishNav(db, nav.navs[0].id, admin.user);
    await allotPending(db, fund.id, '2025-03-01', ops.user);
    await postTxn({ account_id: fa.id, type: 'BUY', trade_date: '2025-03-10', security_id: bond.id, quantity: '300', price: '1000' });

    const s = await aifFundSummary(db, { to: TO });
    expect(table(s, 0).rows).toEqual([{
      fund: 'Sample Credit Fund', corpus: '3000000.00', drawn: '1500000.00', received: '0.00', undrawn: '1500000.00', investments: '303000.00', net_assets: '1003000.00',
      units: '100000.0000', nav_date: '2025-03-01', nav_per_unit: '10.0000', investors: 2,
    }]);
    expect(table(s, 1).rows).toEqual([
      { fund: 'Sample Credit Fund', category: 'Resident individual', investors: 1, committed: '2000000.00', units: '100000.0000', pct_of_units: '100.00' },
      { fund: 'Sample Credit Fund', category: 'Non-resident', investors: 0, committed: '0.00', units: '0.0000', pct_of_units: '0.00' },
      { fund: 'Sample Credit Fund', category: 'Corporate and other non-individual', investors: 1, committed: '1000000.00', units: '0.0000', pct_of_units: '0.00' },
    ]);
    expect(table(s, 2).rows).toEqual([{ fund: 'Sample Credit Fund', label: 'Bonds and debentures', value: '303000.00', pct: '100.00' }]);
    expect(table(s, 3).rows).toEqual([{ fund: 'Sample Credit Fund', label: 'No sector recorded', value: '303000.00', pct: '100.00' }]);

    // The fund pack covers the fund account only; the portfolio manager pack leaves fund accounts out.
    const pack = await compliance.post('/api/regulatory/filings', { kind: 'alternative_fund', period_from: FROM, period_to: TO });
    expect(pack.status).toBe(201);
    expect(pack.body.snapshot.sections.map((x) => x.key)).toEqual(['aif-summary', 'assets-by-category', 'fees-expenses', 'related-parties', 'complaints', 'large-holdings']);
    expect(pack.body.snapshot.sections[1].tables[0].totals.value).toBe('1003000.00');
    const pms = await compliance.post('/api/regulatory/filings', { kind: 'portfolio_manager', period_from: FROM, period_to: TO });
    expect(pms.body.snapshot.sections[1].tables[0].totals.value).toBe('2050935.00');
  });
});
