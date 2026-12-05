import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, query } from '../../../db.js';
import { loginAs, makeAccount, makeBenchmark, makeFirm, makeOwner, makePrice, makeSecurity, makeStrategy, postTxn, resetDb } from '../../../../test/helpers.js';
import { portfolioTurnover } from '../builders.js';
import { annualise, complaintAgeing, complaintTally, dailyAverage, financialYear, footing, monthsBetween, pct2, toUnit, turnoverRatio, twrr } from './calc.js';
import { AIF_CATEGORY_KEYS, AIF_SECTORS, deriveAifCategory, deriveAifSecurityType, deriveIaCategory, derivePmsBucket, derivePmsCategory } from './classify.js';
import { fillTemplate, groupRow, toCsv } from './engine.js';
import { TEMPLATES, VERIFICATION_LEVELS, templateFor } from './templates/index.js';

const db = { query };
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

describe('calculation rules of the formats (hand-checked)', () => {
  it('converts rupees to the unit of a format, rounding half up', () => {
    expect(toUnit('13200000', 'crore')).toBe('1.32');
    expect(toUnit('3150000', 'crore')).toBe('0.32'); // 0.315 rounds up
    expect(toUnit('1249999.99', 'crore')).toBe('0.12');
    expect(toUnit('-3150000', 'crore')).toBe('-0.32');
    expect(toUnit('250000', 'lakh')).toBe('2.50');
    expect(toUnit('1234.567', 'rupee', 2)).toBe('1234.57');
    expect(toUnit(null, 'crore')).toBeNull();
  });

  it('turnover ratio is the higher of purchases and sales over the daily average assets', () => {
    // purchases 10,00,000, sales 12,00,000, average 1,71,67,741.94 -> 12,00,000 / 1,71,67,741.94 = 0.06990
    expect(turnoverRatio('1000000', '1200000', '17167741.94')).toBe('0.0699');
    expect(turnoverRatio('1200000', '1000000', '17167741.94')).toBe('0.0699');
    expect(turnoverRatio('500', '100', '1000')).toBe('0.5000');
    expect(turnoverRatio('500', '100', '0')).toBeNull();
    // 9 days at 105, 7 at 125, 14 at 130, 1 at 132 -> 3772 / 31 = 121.677419...
    const values = [...Array(9).fill(105), ...Array(7).fill(125), ...Array(14).fill(130), 132];
    expect(dailyAverage(values, 31).toFixed(6)).toBe('121.677419');
  });

  it('time-weighted return links sub-period returns and leaves capital movements out', () => {
    // 100 grows to 105; then 20 comes in and 125 grows to 130; then 130 grows to 132.
    // 105/100 x 130/125 x 132/130 - 1 = 1.05 x 1.04 x 1.0153846... = 0.1088
    const r = twrr([{ begin: 100, end: 105 }, { begin: 105, contribution: 20, end: 130 }, { begin: 130, end: 132 }]);
    expect(r.toFixed(6)).toBe('0.108800');
    // a withdrawal: 200, 50 goes out, the remaining 150 ends at 165 -> 10%
    expect(twrr([{ begin: 200, withdrawal: 50, end: 165 }]).toFixed(4)).toBe('0.1000');
    // no capital at the start of a sub-period counts as a zero return
    expect(twrr([{ begin: 0, contribution: 0, end: 0 }, { begin: 0, contribution: 150, end: 150 }, { begin: 150, end: 155 }]).toFixed(6)).toBe('0.033333');
  });

  it('annualises only beyond one year', () => {
    expect(pct2(annualise('0.0747', 365))).toBe('7.47'); // exactly a year: as it is
    expect(pct2(annualise('0.21', 730))).toBe('10.00'); // 1.21 ^ (365/730) = 1.1
    expect(pct2(annualise('0.331', 1095))).toBe('10.00'); // 1.331 ^ (1/3) = 1.1
    expect(pct2(annualise('0.04', 31))).toBe('4.00');
    expect(annualise(null, 400)).toBeNull();
  });

  it('counts complaints as the complaint data formats define them', () => {
    const list = [
      { received_date: '2025-02-10', resolved_date: '2025-03-12' }, // carried in, resolved after 30 days
      { received_date: '2025-03-05', resolved_date: null },
      { received_date: '2024-11-20', resolved_date: null }, // pending for more than three months on 31 March
      { received_date: '2025-03-20', resolved_date: '2025-03-26' }, // 6 days
      { received_date: '2025-04-02', resolved_date: null }, // after the period
    ];
    expect(complaintTally(list, '2025-03-01', '2025-03-31')).toEqual({ opening: 2, received: 2, resolved: 2, closing: 2, over_3_months: 1, days: 36, average_days: '18.0' });
    // a complaint resolved after the period is still pending in it
    expect(complaintTally([{ received_date: '2025-03-05', resolved_date: '2025-04-10' }], '2025-03-01', '2025-03-31').closing).toBe(1);
    // exactly three months old is not "more than three months"
    expect(complaintTally([{ received_date: '2024-12-31', resolved_date: null }], '2025-03-01', '2025-03-31').over_3_months).toBe(0);
    expect(complaintAgeing(list, '2025-03-31')).toEqual({ up_to_21: 0, d22_90: 1, over_90: 1, total: 2 }); // 26 days and 131 days
  });

  it('financial years, months and footing', () => {
    expect(financialYear('2025-03-31')).toEqual({ from: '2024-04-01', to: '2025-03-31', label: '2024-25' });
    expect(financialYear('2025-04-01').label).toBe('2025-26');
    expect(financialYear('2000-01-15').label).toBe('1999-00');
    expect(monthsBetween('2024-04-01', '2024-06-15').map((m) => [m.from, m.to, m.label])).toEqual([['2024-04-01', '2024-04-30', 'April, 2024'], ['2024-05-01', '2024-05-31', 'May, 2024'], ['2024-06-01', '2024-06-15', 'June, 2024']]);
    expect(footing(['0.13', '0.19'], '0.32')).toEqual({ sum: '0.32', total: '0.32', difference: '0.00', foots: true });
    expect(footing(['0.33', '0.33', '0.33'], '1.00')).toEqual({ sum: '0.99', total: '1.00', difference: '-0.01', foots: false });
  });

  it('derives categories only where the masters can tell', () => {
    expect(derivePmsCategory('individual', 'resident')).toBe('non_corporate');
    expect(derivePmsCategory('company', 'resident')).toBe('corporate');
    expect(derivePmsCategory('huf', 'nri')).toBe('non_resident');
    expect(derivePmsCategory('company', 'foreign')).toBeNull();
    expect(deriveAifCategory('individual', 'resident')).toBe('domestic_resident_individuals');
    expect(deriveAifCategory('company', 'resident')).toBeNull(); // a bank, an insurer, another fund or another corporate
    expect(deriveIaCategory('company', 'resident')).toBe('non_ind_resident');
    expect(deriveIaCategory('company', 'foreign')).toBeNull();
    expect(derivePmsBucket({ security_family: 'debt', security_subtype_code: 'MLD_STD' }, true)).toBe('structured_debt_listed');
    expect(derivePmsBucket({ security_family: 'debt', security_subtype_code: 'BOND_CORP' }, false)).toBe('plain_debt_unlisted');
    expect(derivePmsBucket({ security_family: 'deposit', security_subtype_code: 'FD_BANK' }, false)).toBe('others');
    expect(deriveAifSecurityType({ security_family: 'equity', security_subtype_code: 'EQ_UNLISTED' }, false)).toBe('Unlisted Equity/Equity Linked');
    expect(AIF_SECTORS).toHaveLength(113);
    expect(AIF_CATEGORY_KEYS).toHaveLength(31);
  });
});

describe('template definitions and the engine', () => {
  it('every template carries a version, an effective date, a source and a verification level', () => {
    for (const t of TEMPLATES) {
      expect(t.version, t.code).toMatch(/^\d{4}\.\d{2}$/);
      expect(t.effective_from, t.code).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(t.source.reference && t.source.title && t.source.date, t.code).toBeTruthy();
      expect(Object.keys(VERIFICATION_LEVELS), t.code).toContain(t.verification);
      expect(t.known_gaps.length, t.code).toBeGreaterThan(0);
      const keys = t.sheets.flatMap((s) => s.tables.map((x) => x.key));
      expect(new Set(keys).size, t.code).toBe(keys.length);
    }
    expect(templateFor('pms-monthly-sebi', '2026-03-31').version).toBe('2025.07');
    expect(templateFor('nothing')).toBeNull();
  });

  it('the monthly report keeps the order and headings of the annexure', () => {
    const t = templateFor('pms-monthly-sebi');
    expect(t.sheets.flatMap((s) => s.tables.map((x) => x.title))).toEqual([
      'Type of Services Offered', 'A. Break-up of clients of the Portfolio Manager', 'B. Break-up of assets under management of the Portfolio Manager', 'C. Funds Inflow/ Outflow', 'D. Transaction Data', 'E. Performance Data',
      'F. Break-up of clients of the Portfolio Manager', 'G. Break-up of assets under management of the Portfolio Manager', 'H. Funds Inflow/ Outflow', 'I. Transaction Data', 'J. Performance Data',
      'K. Break-up of client base of the Portfolio Manager', 'L. Break-up of clients of the Portfolio Manager', 'M. Break-up of assets under management of the Portfolio Manager', 'Data on Complaints',
    ]);
    const a = t.sheets[1].tables[0];
    expect(groupRow(a.columns)).toEqual([{ label: '', span: 1 }, { label: 'Domestic Clients', span: 3 }, { label: 'Foreign Clients', span: 3 }, { label: '', span: 1 }]);
    expect(a.columns.map((c) => c.label)).toEqual(['Particulars', 'PF/EPFO', 'Corporates', 'Non-Corporates', 'Non Residents', 'FPI', 'Others', 'Total']);
    const e = t.sheets[1].tables[4];
    expect(e.columns.slice(3).map((c) => c.label)).toEqual(['1 Month', '3 Months', '6 months', '1 Year', '2 Year', '3 Year', '4 Year', '5 Year', 'Since Inception']);
    expect(t.unit).toBe('crore');
  });

  it('fills a layout: units, blanks, NA, totals and text made safe for a spreadsheet', () => {
    const template = {
      code: 'x', name: 'X', version: '2025.01', effective_from: '2025-01-01', source: { reference: 'r', date: '2025-01-01', title: 't' }, verification: 'verified', verification_note: 'n', known_gaps: ['g'], unit: 'crore', title: 'Month of {month}',
      sheets: [{ name: 'S', tables: [
        { key: 'fixed', title: 'Fixed', columns: [{ key: 'label', label: 'Particulars', type: 'text' }, { key: 'a', label: 'A', group: 'G' }, { key: 'b', label: 'B', group: 'G' }], rows: [{ key: 'n', label: 'Clients', type: 'count' }, { key: 'v', label: 'Assets', type: 'amount' }] },
        { key: 'list', title: 'List', dynamic: true, totalLabel: 'Total', columns: [{ key: 'sl', label: 'No', type: 'serial' }, { key: 'name', label: 'Name', type: 'text' }, { key: 'r', label: 'Return', type: 'percent' }, { key: 'v', label: 'Value', type: 'amount' }] },
      ] }],
    };
    const doc = fillTemplate(template, {
      fixed: { n: { a: 2, b: 0 }, v: { a: '13200000', b: null } },
      list: { rows: [{ name: '=cmd()', r: '4.00', v: '5000000' }, { name: 'Second', r: null, v: '3150000' }], total: { v: '8150000' } },
    }, { month: 'March 2025', period_from_iso: '2025-03-01', period_to_iso: '2025-03-31' });
    expect(doc.title).toBe('Month of March 2025');
    const [fixed, list] = doc.sheets[0].tables;
    expect(fixed.groups).toEqual([{ label: '', span: 1 }, { label: 'G', span: 2 }]);
    expect(fixed.rows.map((r) => r.cells)).toEqual([['Clients', '2', '0'], ['Assets', '1.32', '']]);
    expect(list.rows.map((r) => r.cells)).toEqual([[1, '=cmd()', '4.00', '0.50'], [2, 'Second', 'NA', '0.32'], ['', 'Total', '', '0.82']]);
    expect(list.rows[2].total).toBe(true);
    const csv = toCsv(doc).toString('utf8');
    expect(csv).toContain("'=cmd()");
    expect(csv).toContain('Template version,2025.01 (effective from 01/01/2025)');
    expect(csv).toContain('compliance officer must review');
  });
});

// Month of March 2025 (financial year 2024-25). Amounts in lakh (L) below; 100 L = 1 crore.
//
// A (resident individual, discretionary, Core): 1 Apr 2024 deposit 100 L; 2 Apr buy Alpha 50,000 @ 100 (50 L) -> cash 50 L
//   10 Mar 2025 deposit 20 L -> cash 70 L      17 Mar sell Alpha 10,000 @ 120 (12 L) -> cash 82 L      20 Mar buy Bond 10 @ 1,00,000 (10 L) -> cash 72 L
// B (company, discretionary, Core): 1 Apr 2024 deposit 50 L, nothing else.
// C (non-resident individual, non-discretionary, opened 1 Feb 2025): deposit 30 L; 5 Mar buy Alpha 10,000 @ 110 (11 L) -> cash 19 L
// Alpha: 100 from 2 Apr 2024, 110 on 28 Feb 2025, 120 on 17 Mar, 125 on 31 Mar. Bond 1,00,000 throughout. Benchmark 1,000 (31 Mar 2024), 1,100 (28 Feb 2025), 1,210 (31 Mar 2025).
//
// A by day in March: 1-9: 55 + 50 = 105; 10-16: 125; 17-30: 130 (48 + 82, then 48 + 10 + 72); 31: 50 + 10 + 72 = 132.   Sum 945 + 875 + 1,820 + 132 = 3,772
// B: 50 every day (1,550). Discretionary daily average = 5,322 / 31 = 171.677419 L. Turnover = higher(10, 12) / 171.677419 = 0.0699
// C by day: 1-16: 30; 17-30: 12 + 19 = 31; 31: 12.5 + 19 = 31.5. Sum 480 + 434 + 31.5 = 945.5; average 30.5; turnover 11 / 30.5 = 0.3607
//   over the year to 31 Mar: (28 x 30 + 945.5) / 365 = 4.891781; 11 / 4.891781 = 2.2487
// Core (A + B) one month: 155 -> (17 Mar) 180 / 175 -> (31 Mar) 182 / 180 = 182 / 175 - 1 = 4.00%. Since inception: 155 / 150 x 182 / 175 - 1 = 7.47% (365 days, not annualised)
// C one month: 31.5 / 30 - 1 = 5.00%. A alone over the year: 105 / 100 x 130 / 125 x 132 / 130 - 1 = 10.88%
let a; let b; let c; let core; let alpha; let bond; let benchmark;
let compliance; let compliance2; let ops; let viewer;
const MARCH = { period_from: '2025-03-01', period_to: '2025-03-31' };
const table = (doc, key) => doc.sheets.flatMap((s) => s.tables).find((t) => t.key === key);
const cells = (doc, key) => table(doc, key).rows.map((r) => r.cells);

beforeAll(async () => {
  await resetDb();
  await query("update parameter set value = '' where key like 'regulatory\\_%\\_registration\\_no' or key in ('regulatory_aif_name', 'regulatory_aif_category')"); // parameters survive resetDb
  await makeFirm({ name: 'Sample Capital Advisors', processing_date: '2025-03-31' });
  benchmark = await makeBenchmark({ name: 'Sample 50 TRI' });
  for (const [date, value] of [['2024-03-31', 1000], ['2025-02-28', 1100], ['2025-03-31', 1210]]) await query('insert into benchmark_value (benchmark_id, date, value) values ($1, $2, $3)', [benchmark.id, date, value]);
  core = await makeStrategy({ name: 'Core Equity' });
  const o1 = await makeOwner({ name: 'Asha Meridian', kind: 'individual' });
  const o2 = await makeOwner({ name: 'Meridian Holdings', kind: 'company' });
  const o3 = await makeOwner({ name: 'Bharat Meridian', kind: 'individual' });
  a = await makeAccount({ owner_id: o1.id, name: 'Account A', strategy_id: core.id, service_type: 'discretionary' });
  b = await makeAccount({ owner_id: o2.id, name: 'Account B', strategy_id: core.id, service_type: 'discretionary' });
  c = await makeAccount({ owner_id: o3.id, name: 'Account C', service_type: 'non_discretionary', residency: 'nri', inception_date: '2025-02-01' });
  const issuer = await insert(db, 'issuer', { code: 'ALPHACO', name: 'Alpha Group' });
  alpha = await makeSecurity({ name: 'Alpha Industries', issuer_id: issuer.id });
  bond = await makeSecurity({ name: 'Sample Bond 8% 2030', subtype: 'BOND_CORP', face_value: '100000' });
  for (const [s, date, close] of [[alpha, '2024-04-02', 100], [alpha, '2025-02-28', 110], [alpha, '2025-03-17', 120], [alpha, '2025-03-31', 125], [bond, '2025-03-20', 100000]]) await makePrice(s.id, date, close);
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  await post(a, 'DEPOSIT', '2024-04-01', { gross_amount: '10000000' });
  await post(a, 'BUY', '2024-04-02', { security_id: alpha.id, quantity: '50000', price: '100' });
  await post(a, 'DEPOSIT', '2025-03-10', { gross_amount: '2000000' });
  await post(a, 'SELL', '2025-03-17', { security_id: alpha.id, quantity: '10000', price: '120' });
  await post(a, 'BUY', '2025-03-20', { security_id: bond.id, quantity: '10', price: '100000' });
  await post(b, 'DEPOSIT', '2024-04-01', { gross_amount: '5000000' });
  await post(c, 'DEPOSIT', '2025-02-01', { gross_amount: '3000000' });
  await post(c, 'BUY', '2025-03-05', { security_id: alpha.id, quantity: '10000', price: '110' });
  const complaint = (o) => insert(db, 'complaint', { complainant_name: 'Sample Complainant', description: 'Sample complaint', ...o });
  await complaint({ received_date: '2025-02-10', account_id: a.id, source: 'scores', status: 'resolved', resolved_date: '2025-03-12', resolution: 'Explained' });
  await complaint({ received_date: '2025-03-05', account_id: b.id });
  await complaint({ received_date: '2024-11-20', account_id: a.id });
  await complaint({ received_date: '2025-03-20', source: 'other', activity: 'pms', investor_category: 'fpi', status: 'resolved', resolved_date: '2025-03-26', resolution: 'Closed' });
  compliance = await loginAs('compliance'); compliance2 = await loginAs('compliance'); ops = await loginAs('operations'); viewer = await loginAs('viewer');
});

describe('portfolio manager monthly report', () => {
  it('lists the catalogue with version, source and verification level', async () => {
    const res = await compliance.get('/api/regulatory/formats');
    expect(res.status).toBe(200);
    expect(res.body.formats.map((f) => f.code)).toEqual(['pms-monthly-sebi', 'pms-client-quarterly', 'pms-complaints-website', 'pms-disclosure-tables', 'aif-quarterly-activity', 'aif-complaints', 'ia-complaints-website', 'ia-periodic-half-yearly']);
    const monthly = res.body.formats[0];
    expect(monthly).toMatchObject({ version: '2025.07', effective_from: '2025-07-16', verification: 'verified', unit: 'crore', period: 'month' });
    expect(monthly.source.reference).toContain('Annexure 5A');
    expect(res.body.formats.find((f) => f.code === 'ia-periodic-half-yearly').verification).toBe('regulation_text');
    expect(res.body.review_line).toContain('compliance officer must review');
    expect(res.body.not_covered.map((n) => n.name)).toContain('Alternative fund annual activity report');
    expect((await viewer.get('/api/regulatory/formats')).status).toBe(403);
  });

  it('validation lists what is missing before anything is generated', async () => {
    const res = await compliance.post('/api/regulatory/formats/pms-monthly-sebi/validate', MARCH);
    expect(res.status).toBe(200);
    expect(res.body.can_generate).toBe(false);
    const codes = res.body.validation.map((v) => `${v.level}:${v.code}`);
    expect(codes).toContain('error:strategy_missing');
    expect(codes).toContain('error:benchmark_missing');
    expect(codes).toContain('warning:investor_category_derived');
    expect(codes).toContain('warning:registration_missing');
    expect(codes).toContain('warning:before_effective');
    expect(res.body.validation.find((v) => v.code === 'benchmark_missing').message).toContain('Core Equity');
    const refused = await compliance.post('/api/regulatory/formats/pms-monthly-sebi/generate', MARCH);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.map((d) => d.path)).toContain('benchmark_missing');
    expect((await query('select count(*)::int as n from regulatory_format_filing')).rows[0].n).toBe(0);
  });

  it('a period that is not a calendar month is an error; a bad format or date is refused', async () => {
    const res = await compliance.post('/api/regulatory/formats/pms-monthly-sebi/validate', { period_from: '2025-03-02', period_to: '2025-03-31' });
    expect(res.body.validation.map((v) => v.code)).toContain('period_not_month');
    expect((await compliance.post('/api/regulatory/formats/unknown/validate', MARCH)).status).toBe(404);
    expect((await compliance.post('/api/regulatory/formats/pms-monthly-sebi/validate', { period_from: '2025-03-01', period_to: 'x' })).status).toBe(400);
  });

  it('reproduces the annexure with hand-checked figures in Rs. crore', async () => {
    await compliance.post('/api/regulatory-strategy-classes', { strategy_id: core.id, sebi_strategy: 'equity', approach_name: 'Core Equity Approach', benchmark_id: benchmark.id }).expect(201);
    for (const [account, investor_category] of [[a, 'non_corporate'], [b, 'corporate'], [c, 'non_resident']]) await compliance.post('/api/regulatory-account-classes', { account_id: account.id, investor_category }).expect(201);
    await query("update parameter set value = 'INP000000000' where key = 'regulatory_pms_registration_no'");
    const res = await compliance.post('/api/regulatory/formats/pms-monthly-sebi/validate', MARCH);
    expect(res.status).toBe(200);
    expect(res.body.validation.filter((v) => v.level === 'error')).toEqual([]);
    expect(res.body.can_generate).toBe(true);
    const doc = res.body.document;
    expect(doc.title).toBe('Report for the month of March 2025 FY 2024-25');
    expect(doc.registration_no).toBe('INP000000000');
    expect(cells(doc, 'services')).toEqual([[1, 'Discretionary Service', 'Yes'], [2, 'Non-Discretionary Service', 'Yes'], [3, 'Advisory Service', 'No'], [4, 'Co-investment Service', 'No']]);
    // A: 132 L and 50 L
    expect(cells(doc, 'd_clients')).toEqual([
      ['No. of unique Clients as on last day of the month', '0', '1', '1', '0', '0', '0', '2'],
      ['Assets under Management (AUM) as on last day of the month', '0.00', '0.50', '1.32', '0.00', '0.00', '0.00', '1.82'],
    ]);
    // B: Alpha 50 L listed equity, bond 10 L (no exchange: unlisted plain debt), cash 72 + 50 = 122 L under Others
    expect(cells(doc, 'd_assets')).toEqual([
      ['Core Equity Approach', '0.50', '0.00', '0.00', '0.10', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '1.22', '1.82'],
      ['Total', '0.50', '0.00', '0.00', '0.10', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '1.22', '1.82'],
    ]);
    // C: 20 L in the month; 100 + 20 + 50 = 170 L in the financial year
    expect(cells(doc, 'd_flows')[0]).toEqual(['Core Equity Approach', '0.20', '0.00', '0.20', '1.70', '0.00', '1.70']);
    expect(table(doc, 'd_flows').header[4]).toBe('Inflow during the FY since April 01 to 31/03/2025 (in INR crores)');
    // D: sales 12 L, purchases 10 L, 12 / 171.677419
    expect(cells(doc, 'd_transactions')).toEqual([[1, 'Sales in the month (in INR crores)', '0.12'], [2, 'Purchases in the month (in INR crores)', '0.10'], [3, 'Portfolio Turnover Ratio = (Higher of Purchases or Sales in the month /Average AUM)', '0.0699']]);
    expect(D2(res.body.figures.discretionary_average_aum)).toBe('17167741.94');
    // E: 1 month 4.00, since inception 7.47; two years and beyond do not exist yet
    const [approach, bench] = cells(doc, 'd_performance');
    expect(approach).toEqual(['Equity', 'Core Equity Approach', '1.82', '4.00', '7.47', '7.47', '7.47', 'NA', 'NA', 'NA', 'NA', '7.47']);
    expect(bench.slice(0, 4)).toEqual(['', 'Benchmark: Sample 50 TRI', '', '10.00']);
    expect(bench[11]).toBe('21.00');
    // II: C alone. 31.5 L -> 0.32 (0.315 rounds up); equity 12.5 L -> 0.13; cash 19 L
    expect(cells(doc, 'n_clients')[1]).toEqual(['Assets under Management (AUM) as on last day of the month', '0.00', '0.00', '0.00', '0.32', '0.00', '0.00', '0.32']);
    expect(cells(doc, 'n_assets')).toEqual([['0.13', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.19', '0.32']]);
    expect(cells(doc, 'n_flows')).toEqual([['0.00', '0.00', '0.00', '0.30', '0.00', '0.30']]);
    expect(cells(doc, 'n_transactions').map((r) => r[2])).toEqual(['0.00', '0.11', '0.3607']);
    expect(cells(doc, 'n_performance')).toEqual([['0.32', '5.00', 'NA', '0.3607', '2.2487']]);
    // V: by type of client
    expect(cells(doc, 'complaints')).toEqual([
      ['Domestic - PF/EPFO', '0', '0', '0', '0'], ['Domestic Corporates', '0', '1', '0', '1'], ['Domestic Non-Corporates', '2', '0', '1', '1'], ['Foreign – NR', '0', '0', '0', '0'],
      ['Foreign – FPI', '0', '1', '1', '0'], ['Foreign - Others', '0', '0', '0', '0'], ['Total', '2', '2', '2', '2'],
    ]);
    // cross-checks against the valuation service's daily record
    expect(res.body.cross_checks.length).toBeGreaterThanOrEqual(8);
    expect(res.body.cross_checks.filter((x) => !x.ok)).toEqual([]);
    const aum = res.body.cross_checks.find((x) => x.check.startsWith('Discretionary: assets under management agree'));
    expect(aum).toMatchObject({ expected: '18200000.00', reported: '18200000.00', difference: '0.00', ok: true });
    expect(res.body.cross_checks.find((x) => x.check.startsWith('Discretionary: net inflow for the financial year'))).toMatchObject({ expected: '17000000.00', reported: '17000000.00' });
  });

  it('the regulator\'s turnover (higher of) differs from the working report\'s (lesser of)', async () => {
    const working = await portfolioTurnover(db, { accountIds: [a.id, b.id], from: '2025-03-01', to: '2025-03-31' });
    // lesser of 10 L and 12 L over the same 171.677419 L average, as a percent: 5.82; the regulator's ratio is 0.0699
    expect(working.tables[0].totals.turnover_pct).toBe('5.82');
  });

  it('a failed cross-check stops generation', async () => {
    await query('update account_value_daily set net_value = net_value + 100000 where account_id = $1 and date = $2', [b.id, '2025-03-31']);
    const res = await compliance.post('/api/regulatory/formats/pms-monthly-sebi/validate', MARCH);
    const failed = res.body.validation.find((v) => v.code === 'cross_check_failed');
    expect(failed.level).toBe('error');
    expect(failed.message).toContain('difference -100000.00');
    expect(res.body.can_generate).toBe(false);
    await query('update account_value_daily set net_value = net_value - 100000 where account_id = $1 and date = $2', [b.id, '2025-03-31']);
  });
});

const D2 = (v) => Number(v).toFixed(2);

describe('generation and the filing register', () => {
  let entry;
  it('generates Excel and CSV, records the hashes and who generated them', async () => {
    expect((await viewer.post('/api/regulatory/formats/pms-monthly-sebi/generate', MARCH)).status).toBe(403);
    const res = await ops.post('/api/regulatory/formats/pms-monthly-sebi/generate', { ...MARCH, notes: 'March report' });
    expect(res.status).toBe(201);
    entry = res.body;
    expect(entry).toMatchObject({ format_code: 'pms-monthly-sebi', template_version: '2025.07', period_from: '2025-03-01', period_to: '2025-03-31', status: 'generated', generated_by: ops.user.id, notes: 'March report', subject_kind: 'firm' });
    expect(entry.sha256_xlsx).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.file_name).toBe('pms-monthly-sebi_2025-03-31_v2025.07');
    const xlsx = await compliance.get(`/api/regulatory/format-filings/${entry.id}/download?format=xlsx`).buffer().parse(binary);
    expect(xlsx.status).toBe(200);
    expect(createHash('sha256').update(xlsx.body).digest('hex')).toBe(entry.sha256_xlsx);
    expect(xlsx.headers['x-content-sha256']).toBe(entry.sha256_xlsx);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Services', 'I Discretionary', 'II Non-discretionary', 'III Advisory', 'IV Co-investment', 'V Complaints', 'About this file']);
    const sheet = wb.getWorksheet('I Discretionary');
    const values = []; sheet.eachRow((row) => values.push(row.values.slice(1)));
    const aumRow = values.find((r) => r[0] === 'Assets under Management (AUM) as on last day of the month');
    expect(aumRow.slice(1)).toEqual([0, 0.5, 1.32, 0, 0, 0, 1.82]); // numbers, not text
    expect(values.some((r) => r[1] === 'Domestic Clients')).toBe(true);
    const about = []; wb.getWorksheet('About this file').eachRow((row) => about.push(row.values.slice(1).join(' | ')));
    expect(about.join('\n')).toContain('Template version | 2025.07');
    expect(about.join('\n')).toContain('Verified against the published annexure or template');
    expect(about.join('\n')).toContain('compliance officer must review');
    const csv = await compliance.get(`/api/regulatory/format-filings/${entry.id}/download?format=csv`).buffer().parse(binary);
    expect(createHash('sha256').update(csv.body).digest('hex')).toBe(entry.sha256_csv);
    expect(csv.body.toString('utf8')).toContain('Assets under Management (AUM) as on last day of the month,0.00,0.50,1.32,0.00,0.00,0.00,1.82');
    expect((await compliance.get(`/api/regulatory/format-filings/${entry.id}/download?format=pdf`)).status).toBe(400);
  });

  it('needs a second person to review before it can be marked as filed, and is frozen after', async () => {
    const maker = await loginAs('compliance');
    const made = (await maker.post('/api/regulatory/formats/pms-complaints-website/generate', MARCH)).body;
    expect((await maker.post(`/api/regulatory/format-filings/${made.id}/review`, {})).status).toBe(403);
    expect((await compliance.post(`/api/regulatory/format-filings/${entry.id}/file`, { filed_on: '2025-04-07' })).status).toBe(422); // not reviewed yet
    expect((await ops.post(`/api/regulatory/format-filings/${entry.id}/review`, {})).status).toBe(403); // operations cannot review
    const reviewed = await compliance.post(`/api/regulatory/format-filings/${entry.id}/review`, {});
    expect(reviewed.body).toMatchObject({ status: 'reviewed', reviewed_by: compliance.user.id });
    expect((await compliance2.post(`/api/regulatory/format-filings/${entry.id}/review`, {})).status).toBe(422);
    expect((await ops.delete(`/api/regulatory/format-filings/${entry.id}`)).status).toBe(422);
    expect((await compliance2.post(`/api/regulatory/format-filings/${entry.id}/file`, { filed_on: '2025-03-30' })).status).toBe(400);
    const filed = await compliance2.post(`/api/regulatory/format-filings/${entry.id}/file`, { filed_on: '2025-04-07', filing_reference: 'Portal acknowledgement 1234' });
    expect(filed.body).toMatchObject({ status: 'filed', filed_on: '2025-04-07', filed_by: compliance2.user.id, filing_reference: 'Portal acknowledgement 1234' });
    for (const call of [compliance.post(`/api/regulatory/format-filings/${entry.id}/review`, {}), compliance.post(`/api/regulatory/format-filings/${entry.id}/file`, { filed_on: '2025-04-08' }), ops.delete(`/api/regulatory/format-filings/${entry.id}`)]) expect((await call).status).toBe(409);
    expect((await ops.delete(`/api/regulatory/format-filings/${made.id}`)).status).toBe(204);
    const list = await compliance.get('/api/regulatory/format-filings');
    expect(list.body.rows.map((r) => [r.id, r.status, r.format_name])).toEqual([[entry.id, 'filed', 'Portfolio manager monthly report to SEBI']]);
    expect(list.body.rows[0].file_xlsx).toBeUndefined();
    const actions = (await query("select action from audit_log where entity = 'regulatory_format_filing' and entity_id = $1 order by id", [entry.id])).rows.map((r) => r.action);
    expect(actions).toEqual(['generate', 'review', 'file']);
    const one = await compliance.get(`/api/regulatory/format-filings/${entry.id}`);
    expect(one.body.document.sheets).toHaveLength(6);
    expect(one.body.cross_checks.every((x) => x.ok)).toBe(true);
  });

  it('a user limited to some clients, and a viewer, cannot use the formats or the register', async () => {
    const limited = await loginAs('compliance', 'operations');
    await insert(db, 'user_scope', { user_id: limited.user.id, scope_kind: 'account', scope_id: a.id });
    const calls = [
      ['get', '/api/regulatory/formats'], ['post', '/api/regulatory/formats/pms-monthly-sebi/validate', MARCH], ['post', '/api/regulatory/formats/pms-monthly-sebi/generate', MARCH],
      ['post', '/api/regulatory/formats/pms-client-quarterly/validate', { period_from: '2025-01-01', period_to: '2025-03-31', subject_id: a.id }],
      ['get', '/api/regulatory/format-filings'], ['get', `/api/regulatory/format-filings/${entry.id}`], ['get', `/api/regulatory/format-filings/${entry.id}/download`],
      ['post', `/api/regulatory/format-filings/${entry.id}/review`], ['post', `/api/regulatory/format-filings/${entry.id}/file`, { filed_on: '2025-04-07' }], ['delete', `/api/regulatory/format-filings/${entry.id}`],
    ];
    for (const who of [limited, viewer]) for (const [method, url, body] of calls) expect([method, url, (await who[method](url, body)).status]).toEqual([method, url, 403]);
    // classifications are written by compliance only
    expect((await ops.post('/api/regulatory-strategy-classes', { strategy_id: core.id, sebi_strategy: 'debt' })).status).toBe(403);
  });
});

describe('complaint data formats', () => {
  it('portfolio manager website format: by source, monthly trend and annual trend', async () => {
    const res = await compliance.post('/api/regulatory/formats/pms-complaints-website/validate', MARCH);
    expect(res.body.can_generate).toBe(true);
    const doc = res.body.document;
    expect(table(doc, 'period').title).toBe('Data for the month ending - 31/03/2025');
    expect(table(doc, 'period').header).toEqual(['Sr. No.', 'Received from', 'Pending at the end of last month', 'Received', 'Resolved*', 'Total Pending#', 'Pending complaints > 3 months', 'Average Resolution time^ (in days)']);
    expect(cells(doc, 'period')).toEqual([
      [1, 'Directly from Investors', '1', '1', '0', '2', '1', ''], [2, 'SEBI (SCORES)', '1', '0', '1', '0', '0', '30.0'], [3, 'Other Sources (if any)', '0', '1', '1', '0', '0', '6.0'], ['', 'Grand Total', '2', '2', '2', '2', '1', '18.0'],
    ]);
    const monthly = cells(doc, 'monthly');
    expect(monthly).toHaveLength(13);
    expect(monthly[0]).toEqual([1, 'April, 2024', '0', '0', '0', '0']);
    expect(monthly[7]).toEqual([8, 'November, 2024', '0', '1', '0', '1']);
    expect(monthly[10]).toEqual([11, 'February, 2025', '1', '1', '0', '2']);
    expect(monthly[11]).toEqual([12, 'March, 2025', '2', '2', '2', '2']);
    expect(monthly[12]).toEqual(['', 'Grand Total', '0', '4', '2', '2']);
    expect(table(doc, 'annual').header).toEqual(['SN', 'Year', 'Carried forward from previous year', 'Received', 'Resolved**', 'Pending##']);
    expect(cells(doc, 'annual').map((r) => r.slice(1))).toEqual([['2021-22', '0', '0', '0', '0'], ['2022-23', '0', '0', '0', '0'], ['2023-24', '0', '0', '0', '0'], ['2024-25', '0', '4', '2', '2'], ['Grand Total', '0', '4', '2', '2']]);
    expect(res.body.cross_checks.every((x) => x.ok)).toBe(true);
  });

  it('a complaint with no account and no activity is an error in every complaints format', async () => {
    const row = await insert(db, 'complaint', { complainant_name: 'Prospect', description: 'No account', received_date: '2025-03-25' });
    for (const code of ['pms-complaints-website', 'aif-complaints', 'ia-complaints-website']) {
      const res = await compliance.post(`/api/regulatory/formats/${code}/validate`, code === 'aif-complaints' ? { period_from: '2025-01-01', period_to: '2025-03-31' } : MARCH);
      expect(res.body.validation.map((v) => v.code), code).toContain('complaint_activity_missing');
      expect(res.body.can_generate, code).toBe(false);
    }
    // the adviser format counts only complaints marked as about investment advice, and shows impersonation on its own line
    await compliance.put(`/api/complaints/${row.id}`, { activity: 'ia', source: 'scores' }).expect(200);
    await insert(db, 'complaint', { complainant_name: 'Prospect two', description: 'Impersonation', received_date: '2025-03-28', activity: 'ia', impersonation: true });
    const ia = await compliance.post('/api/regulatory/formats/ia-complaints-website/validate', MARCH);
    expect(ia.body.can_generate).toBe(true);
    expect(cells(ia.body.document, 'period')[3]).toEqual(['', 'Grand Total', '0', '1', '0', '1', '0', '']);
    expect(table(ia.body.document, 'period').notes[0]).toBe('Number of complaints received during month against the IA due to impersonation by some other entity: 1');
    const aif = await compliance.post('/api/regulatory/formats/aif-complaints/validate', { period_from: '2025-01-01', period_to: '2025-03-31' });
    expect(table(aif.body.document, 'period').title).toBe('Investor complaints data for the quarter ending 31/03/2025');
    expect(cells(aif.body.document, 'annual').map((r) => r[1])).toEqual(['2022-23', '2023-24', '2024-25', 'Total']);
    expect(cells(aif.body.document, 'period')[3]).toEqual(['', 'Total', '0', '0', '0', '0', '0', '']);
  });
});

describe('quarterly report to a client and disclosure document tables', () => {
  const QUARTER = { period_from: '2025-01-01', period_to: '2025-03-31' };
  it('client report follows the annexure, in rupees', async () => {
    expect((await compliance.post('/api/regulatory/formats/pms-client-quarterly/validate', QUARTER)).status).toBe(400); // no account chosen
    const res = await compliance.post('/api/regulatory/formats/pms-client-quarterly/validate', { ...QUARTER, subject_id: a.id });
    expect(res.status).toBe(200);
    expect(res.body.validation.filter((v) => v.level === 'error')).toEqual([]);
    const doc = res.body.document;
    expect(doc.title).toBe('Account Statement for Quarter ended 31/03/2025');
    expect(doc.sheets.map((s) => s.heading)).toEqual(['A. Account Overview', 'B. Portfolio Details', 'C. Performance of Portfolio', 'D. Transaction Details', 'E. Other Important Information']);
    const overview = Object.fromEntries(cells(doc, 'overview'));
    expect(overview).toMatchObject({ 'Name of the Client': 'Asha Meridian', 'Type of Portfolio Management Service': 'Discretionary', 'Investment approach for the account': 'Core Equity Approach', 'Benchmark for the investment approach': 'Sample 50 TRI', 'Amount managed under the Investment Approach': '13200000.00', '% AUM under investment approach': '100.00', 'Account Activation date': '01/04/2024' });
    // Alpha 40,000 at cost 100 and price 125; bond at cost; cash 72 L
    const allocation = Object.fromEntries(cells(doc, 'allocation').map(([label, ...rest]) => [label, rest]));
    expect(allocation.Equity).toEqual(['4000000.00', '5000000.00', '37.88']);
    expect(allocation['Plain Debt']).toEqual(['1000000.00', '1000000.00', '7.58']);
    expect(allocation['Cash and equivalent']).toEqual(['7200000.00', '7200000.00', '54.55']);
    expect(allocation.Total).toEqual(['12200000.00', '13200000.00', '100.00']);
    // opening 100 L (Alpha at 100) + 20 L in + 2 L realised (10,000 x 20) + 10 L unrealised (40,000 x 25) = 132 L
    const summary = Object.fromEntries(cells(doc, 'summary'));
    expect(summary).toMatchObject({ 'Portfolio Value at the beginning of quarter': '10000000.00', 'Portfolio Value at the end of quarter': '13200000.00', '1. Capital Inflow': '2000000.00', '2. Capital Outflow': '0.00', '10. Realized Gain/Loss': '200000.00', '11. Unrealized Gain/Loss': '1000000.00', 'Commission paid to Distributor': '' });
    expect(cells(doc, 'performance')).toEqual([['Returns of Client Portfolio', '10.88', 'NA', 'NA', 'NA', '10.88'], ['Aggregate Returns of Investment Approach', '7.47', 'NA', 'NA', 'NA', '7.47'], ['Benchmark Performance', '21.00', 'NA', 'NA', 'NA', '21.00']]);
    expect(cells(doc, 'capital')).toEqual([['01/04/2024', '10000000.00', '0.00', '10000000.00'], ['10/03/2025', '2000000.00', '0.00', '2000000.00'], ['Total', '12000000.00', '0.00', '12000000.00']]);
    expect(cells(doc, 'investments')).toEqual([['Alpha Industries', '17/03/2025', 'Sell', '10000.0000', '120.0000', '120.0000', '1200000.00'], ['Sample Bond 8% 2030', '20/03/2025', 'Buy', '10.0000', '100000.0000', '100000.0000', '1000000.00']]);
    expect(cells(doc, 'holdings').map((r) => [r[0], r[5], r[6]])).toEqual([['Alpha Industries', '5000000.00', '37.88'], ['Sample Bond 8% 2030', '1000000.00', '7.58'], ['Cash & Cash Equivalent', '7200000.00', '54.55'], ['Total', '13200000.00', '100.00']]);
    expect(res.body.cross_checks.every((x) => x.ok)).toBe(true);
    // related parties: Alpha Group in the register -> the sale and the holding, in Rs. crore
    await insert(db, 'related_party', { security_id: alpha.id, relationship: 'Group company' });
    const again = (await compliance.post('/api/regulatory/formats/pms-client-quarterly/validate', { ...QUARTER, subject_id: a.id })).body.document;
    expect(cells(again, 'related_transactions')).toHaveLength(1);
    expect(cells(again, 'related_transactions')[0].slice(0, 2)).toEqual([1, 'Alpha Group']);
    expect(cells(again, 'related_transactions')[0].slice(-2)).toEqual(['0.12', '0.12']);
    // 50 L of 132 L, and of the firm's 213.5 L
    expect(cells(again, 'related_holdings')[0].slice(-4)).toEqual(['0.40', '0.50', '37.88', '23.42']);
    const made = await ops.post('/api/regulatory/formats/pms-client-quarterly/generate', { ...QUARTER, subject_id: a.id });
    expect(made.body).toMatchObject({ subject_kind: 'account', subject_id: a.id, file_name: `pms-client-quarterly_2025-03-31_account-${a.id}_v2025.07` });
    expect(made.body.subject_label).toContain('Account A');
  });

  it('disclosure document tables: client representation, performance by financial year, related parties', async () => {
    const res = await compliance.post('/api/regulatory/formats/pms-disclosure-tables/validate', QUARTER);
    expect(res.body.validation.filter((v) => v.level === 'error')).toEqual([]);
    const doc = res.body.document;
    const clients = cells(doc, 'clients');
    expect(clients[0][0]).toBe('As on 31/03/2022');
    // 31 Mar 2025: discretionary 182 L, non-discretionary 31.5 L -> 0.32, total 213.5 L -> 2.14
    expect(clients.slice(-4)).toEqual([['As on 31/03/2025', '', '', ''], ['Others', '2', '1.82', 'Discretionary'], ['Others', '1', '0.32', 'Non-Discretionary'], ['Total', '3', '2.14', '']]);
    expect(table(doc, 'performance').header).toEqual(['Investment Approach', 'Particulars', 'Current Year (April 01 – 31/03/2025)', 'Year 1 (2023-24)', 'Year 2 (2022-23)', 'Year 3 (2021-22)']);
    expect(cells(doc, 'performance').map((r) => r.slice(2))).toEqual([['7.47', 'NA', 'NA', 'NA'], ['21.00', 'NA', 'NA', 'NA']]);
    // Alpha held by A (40,000) at cost 40 L, value 50 L; C is non-discretionary and holds 10,000 (cost 11 L, value 12.5 L) with no approach
    expect(cells(doc, 'related')).toEqual([[1, 'Core Equity Approach', 'Alpha Group', '0.40', '0.50', '23.42'], [2, 'No investment approach', 'Alpha Group', '0.11', '0.13', '5.85']]);
    await compliance.put(`/api/regulatory-account-classes/${(await query('select id from regulatory_account_class where account_id = $1', [b.id])).rows[0].id}`, { is_associate: true }).expect(200);
    const again = cells((await compliance.post('/api/regulatory/formats/pms-disclosure-tables/validate', QUARTER)).body.document, 'clients');
    expect(again.slice(-5)).toEqual([['As on 31/03/2025', '', '', ''], ['Associates / group companies', '1', '0.50', 'Discretionary'], ['Others', '1', '1.32', 'Discretionary'], ['Others', '1', '0.32', 'Non-Discretionary'], ['Total', '3', '2.14', '']]);
  });
});

describe('fund and adviser formats', () => {
  const QUARTER = { period_from: '2025-04-01', period_to: '2025-06-30' };
  let i2;
  // Fund account: 5 crore in, 2 crore invested in an unlisted company now valued at 2.5 crore.
  // Investor 1 (resident individual): committed 3 crore, paid 2. Investor 2 (a company): committed 5 crore, paid 3.
  beforeAll(async () => {
    const strategy = await makeStrategy({ name: 'Growth Fund I', kind: 'aif' });
    const fundAccount = await makeAccount({ name: 'Growth Fund I account', strategy_id: strategy.id, service_type: 'fund_account', owner_id: (await makeOwner({ name: 'Growth Fund I', kind: 'trust' })).id });
    await insert(db, 'fund', { strategy_id: strategy.id, fund_account_id: fundAccount.id, name: 'Growth Fund I', launch_date: '2024-04-01' });
    const venture = await makeSecurity({ name: 'Beta Ventures', subtype: 'EQ_UNLISTED', sector: 'software' });
    await makePrice(venture.id, '2025-06-30', 250000);
    await postTxn({ account_id: fundAccount.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '50000000' });
    await postTxn({ account_id: fundAccount.id, type: 'BUY', trade_date: '2024-05-10', security_id: venture.id, quantity: '100', price: '200000' });
    const i1 = await makeAccount({ name: 'Investor one', strategy_id: strategy.id, service_type: 'fund_investor', owner_id: (await makeOwner({ name: 'Chitra Sample', kind: 'individual' })).id });
    i2 = await makeAccount({ name: 'Investor two', strategy_id: strategy.id, service_type: 'fund_investor', owner_id: (await makeOwner({ name: 'Northfield Bank', kind: 'company' })).id });
    const drawdown = await insert(db, 'drawdown', { scope_kind: 'strategy', scope_id: strategy.id, date: '2024-05-01', pct: '60' });
    for (const [account, committed, paid] of [[i1, '30000000', '20000000'], [i2, '50000000', '30000000']]) {
      await insert(db, 'commitment', { account_id: account.id, amount: committed, date: '2024-04-15' });
      await insert(db, 'drawdown_payment', { drawdown_id: drawdown.id, account_id: account.id, amount_due: paid, amount_paid: paid, paid_date: '2024-05-01' });
    }
  });

  it('fund quarterly activity report: missing details are errors; figures in Rs. crore once they are set', async () => {
    const first = await compliance.post('/api/regulatory/formats/aif-quarterly-activity/validate', QUARTER);
    const codes = first.body.validation.filter((v) => v.level === 'error').map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(['name_missing', 'registration_no_missing', 'category_missing', 'aif_investor_category_missing']));
    expect(first.body.validation.find((v) => v.code === 'aif_investor_category_derived').level).toBe('warning');
    expect(first.body.validation.map((v) => v.code)).not.toContain('aif_sector_missing'); // "software" matches the list's "Software"
    await query("update parameter set value = case key when 'regulatory_aif_name' then 'Sample Growth Trust' when 'regulatory_aif_registration_no' then 'IN/AIF2/00-00/0000' else 'Category-2 AIF' end where key in ('regulatory_aif_name', 'regulatory_aif_registration_no', 'regulatory_aif_category')");
    await compliance.post('/api/regulatory-account-classes', { account_id: i2.id, aif_investor_category: 'domestic_banks' }).expect(201);
    const res = await compliance.post('/api/regulatory/formats/aif-quarterly-activity/validate', QUARTER);
    expect(res.body.validation.filter((v) => v.level === 'error')).toEqual([]);
    const doc = res.body.document;
    expect(doc.sheets.map((s) => s.name)).toEqual(['1. General Information on AIF', '4. Information on Investors', '5. Sector List']);
    expect(doc.entity).toBe('Sample Growth Trust');
    expect(cells(doc, 'general')).toEqual([[1, 'Name of the AIF*', 'Sample Growth Trust'], [2, 'Registration Number*', 'IN/AIF2/00-00/0000'], [3, 'Category and Sub-category of the AIF* [Refer Note 1]', 'Category-2 AIF']]);
    expect(table(doc, 'capital').title).toBe('Table 2: Details of Capital raised and invested (Rs. Cr)');
    expect(cells(doc, 'capital')).toEqual([[1, 'Growth Fund I', '8.00', '5.00', '0.00', '2.00', '0.00', '0.00']]);
    expect(cells(doc, 'holdings')).toEqual([[1, 'Growth Fund I', 'Company', 'Unlisted Equity/Equity Linked', 'Software', '2.00', '2.50']]);
    const header = table(doc, 'investor_numbers').header;
    expect(header).toHaveLength(34);
    const at = (key, label) => cells(doc, key)[0][header.indexOf(label)];
    expect(table(doc, 'investor_numbers').groups.filter((g) => g.label).map((g) => [g.label, g.span])).toEqual([['Sponsor', 5], ['Manager', 5], ['Domestic', 14], ['Foreign', 4]]);
    expect([at('investor_numbers', 'Banks'), at('investor_numbers', 'Resident Individuals'), at('investor_numbers', 'Total')]).toEqual(['1', '1', '2']);
    expect([at('investor_commitments', 'Banks'), at('investor_commitments', 'Resident Individuals'), at('investor_commitments', 'Total')]).toEqual(['5.00', '3.00', '8.00']);
    expect([at('investor_funds', 'Banks'), at('investor_funds', 'Resident Individuals'), at('investor_funds', 'Total')]).toEqual(['3.00', '2.00', '5.00']);
    expect(cells(doc, 'sectors')).toHaveLength(113);
    expect(cells(doc, 'sectors')[112]).toEqual([113, 'Others']);
    // 2.5 crore of holdings + 3 crore of cash = the fund account's 5.5 crore in the daily record
    expect(res.body.cross_checks.find((x) => x.check.includes('daily valuation record'))).toMatchObject({ expected: '55000000.00', reported: '55000000.00', ok: true });
    expect(res.body.cross_checks.every((x) => x.ok)).toBe(true);
    const march = await compliance.post('/api/regulatory/formats/aif-quarterly-activity/validate', { period_from: '2025-01-01', period_to: '2025-03-31' });
    expect(march.body.validation.map((v) => v.code)).toContain('march_quarter');
  });

  it('adviser half-yearly report: clients, fees and assets under advice in rupees', async () => {
    const HALF = { period_from: '2024-10-01', period_to: '2025-03-31' };
    // Advisory client opened 1 Dec 2024 with 10 L, 4 L in Alpha at 100 (valued 5 L at 125); fee 10,000 on 1 Mar. A second client opened and closed inside the period.
    const adv = await makeAccount({ name: 'Advisory one', service_type: 'advisory', inception_date: '2024-12-01', owner_id: (await makeOwner({ name: 'Devika Sample', kind: 'individual' })).id });
    await makeAccount({ name: 'Advisory two', service_type: 'advisory', inception_date: '2024-11-01', closed_date: '2025-01-15', status: 'closed', owner_id: (await makeOwner({ name: 'Sample Traders', kind: 'company' })).id });
    await postTxn({ account_id: adv.id, type: 'DEPOSIT', trade_date: '2024-12-01', gross_amount: '1000000' });
    await postTxn({ account_id: adv.id, type: 'BUY', trade_date: '2024-12-02', security_id: alpha.id, quantity: '4000', price: '100' });
    await postTxn({ account_id: adv.id, type: 'MGMT_FEE', trade_date: '2025-03-01', gross_amount: '10000', source: 'fee' });
    const res = await compliance.post('/api/regulatory/formats/ia-periodic-half-yearly/validate', HALF);
    expect(res.status).toBe(200);
    expect(res.body.format.verification).toBe('regulation_text');
    const doc = res.body.document;
    const rows = Object.fromEntries(cells(doc, 'clients').map(([label, ...rest]) => [label, rest]));
    expect(table(doc, 'clients').header).toEqual(['Particulars', 'Resident (A)', 'Non-Resident (B)', 'FPI (C)', 'Resident (D)', 'Non-Resident (E)', 'FPI (F)', 'Total (A+B+C+D+E+F)']);
    expect(rows['Number of clients at the end of the previous half yearly period (i)']).toEqual(['0', '0', '0', '0', '0', '0', '0']);
    expect(rows['Number of client agreements entered into during the period (ii)']).toEqual(['1', '0', '0', '1', '0', '0', '2']);
    expect(rows['Number of client agreements expired/terminated during the period (iii)']).toEqual(['0', '0', '0', '1', '0', '0', '1']);
    expect(rows['Number of clients at the end of the period (iv = i + ii - iii)']).toEqual(['1', '0', '0', '0', '0', '0', '1']);
    expect(rows['Maximum number of client agreements in force on a single day during the period']).toEqual(['1', '0', '0', '1', '0', '0', '2']);
    expect(rows['Total Fees (a + b + c = d) (in Rs.)'][6]).toBe('10000');
    expect(rows['Total Fees under fixed fee mode (a) (in Rs.)']).toEqual(['', '', '', '', '', '', '']);
    // 4,000 x 125 = 5,00,000 of equity; cash 10,00,000 - 4,00,000 - 10,000 = 5,90,000
    expect(rows['Net Assets under Advice as at the end of the period (in Rs.): Equity'][6]).toBe('500000');
    expect(rows['Net Assets under Advice: Other SEBI regulated products and other investment products'][6]).toBe('590000');
    expect(rows['Net Assets under Advice: Total']).toEqual(['1090000', '0', '0', '0', '0', '0', '1090000']);
    const complaints = Object.fromEntries(cells(doc, 'complaints').map(([label, ...rest]) => [label, rest]));
    expect(complaints['Number of complaints received during the period (b)']).toEqual(['1', '0', '1']); // the impersonation complaint is left out
    expect(complaints['Ageing of pending complaints: up to 21 days']).toEqual(['1', '0', '1']);
    expect(res.body.cross_checks.every((x) => x.ok)).toBe(true);
  });
});
