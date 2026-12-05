// The offline anonymiser. Every name, number and figure below is invented.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import ExcelJS from 'exceljs';
import {
  anonymiseRows, classifyHeader, createContext, guardCell, loadKey, main, parseNumber, pseudonym, readCsvTable,
  scaleFactor, scaleNumberText,
} from './anonymise.js';

const KEY = Buffer.from('11'.repeat(32), 'hex');
const OTHER_KEY = Buffer.from('22'.repeat(32), 'hex');
const num = (text) => new Decimal(String(text).replace(/[(),\s]/g, ''));

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-anonymise-'));
  fs.mkdirSync(path.join(dir, 'in'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const at = (...parts) => path.join(dir, ...parts);
const write = (name, text) => fs.writeFileSync(at('in', name), text);
const csv = (name) => readCsvTable(fs.readFileSync(at('out', name))).rows;
async function run(...args) {
  const out = [];
  const err = [];
  const code = await main(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const keyArgs = () => ['--key-file', at('secret', 'anonymise.key')];

const HOLDINGS = [
  'Holding statement as on 31/03/2024,,,,,,,',
  'Client Name:,Asha Verma,,,,,,',
  ',,,,,,,',
  'Client Name,PAN,Folio No,ISIN,Security Name,Quantity,Price,Market Value',
  'Asha Verma,ABCPV1234K,12345678/90,INE000A01001,Northwind Mills Ltd,100,"1,250.50","1,25,050.00"',
  'Asha Verma,ABCPV1234K,12345678/90,INF000B01002,Lakeside Flexi Cap Fund,250.125,40.0000,"10,005.00"',
  'Total for Asha Verma,,,,,,,"1,35,055.00"',
  'Client Name,PAN,Folio No,ISIN,Security Name,Quantity,Price,Market Value',
  'Ravi Menon,AAAPM4321Z,55501234,INE000A01001,Northwind Mills Ltd,40,"1,250.50","50,020.00"',
  'Grand Total,,,,,,,"1,85,075.00"',
].join('\n');

const TRANSACTIONS = [
  'Date,Investor,Account No,Narration,Amount,Trade Date',
  '01/04/2024,ASHA  VERMA,000123456789,NEFT from Asha Verma PAN ABCPV1234K mob 9876543210 asha.verma@mail.test,"(12,34,567.50)",05-Apr-2024',
  '02/04/2024,Ravi Menon,000987654321,Dividend Northwind Mills Ltd INE000A01001 a/c 000123456789,-500.00,06-Apr-2024',
  '03/04/2024,Ravi Menon,000987654321,=HYPERLINK("http://example.invalid"),"1,000.00",07-Apr-2024',
].join('\n');

describe('pseudonym', () => {
  it('is stable for the same key and value, whatever the spacing or case', () => {
    expect(pseudonym('name', 'Asha Verma', KEY)).toBe(pseudonym('name', '  ASHA   verma ', KEY));
    expect(pseudonym('name', 'Mr. Asha Verma', KEY)).toBe(pseudonym('name', 'Asha Verma', KEY));
    expect(pseudonym('phone', '+91 98765 43210', KEY)).toBe(pseudonym('phone', '9876543210', KEY));
    expect(pseudonym('pan', 'abcpv1234k', KEY)).toBe(pseudonym('pan', 'ABCPV1234K', KEY));
  });

  it('changes with the key and with the value', () => {
    expect(pseudonym('name', 'Asha Verma', KEY)).not.toBe(pseudonym('name', 'Asha Verma', OTHER_KEY));
    expect(pseudonym('name', 'Asha Verma', KEY)).not.toBe(pseudonym('name', 'Ravi Menon', KEY));
  });

  it('gives well-formed, obviously fake shapes', () => {
    expect(pseudonym('name', 'Asha Verma', KEY)).toMatch(/^Client-[A-Z2-9]{6}$/);
    const pan = pseudonym('pan', 'ABCPV1234K', KEY);
    expect(pan).toMatch(/^ZZ[A-Z]P[A-Z][0-9]{4}[A-Z]$/); // PAN-shaped, starts ZZ, holder type carried over
    expect(pseudonym('pan', 'AAACT1234K', KEY)[3]).toBe('C');
    expect(pseudonym('aadhaar', '2345 6789 0123', KEY)).toMatch(/^0000 \d{4} \d{4}$/);
    expect(pseudonym('aadhaar', '234567890123', KEY)).toMatch(/^0000\d{8}$/);
    expect(pseudonym('account', '000123456789', KEY)).toMatch(/^ACC-[A-Z2-9]{8}$/);
    expect(pseudonym('folio', '123/45', KEY)).toMatch(/^FOL-/);
    expect(pseudonym('dpid', 'IN300000', KEY)).toMatch(/^DP-/);
    expect(pseudonym('clientid', '10000001', KEY)).toMatch(/^CID-/);
    expect(pseudonym('ifsc', 'ABCD0123456', KEY)).toMatch(/^ZZZZ0[A-Z2-9]{6}$/);
    expect(pseudonym('email', 'Asha.Verma@mail.test', KEY)).toMatch(/^person-[a-z2-9]{8}@example\.invalid$/);
    expect(pseudonym('phone', '9876543210', KEY)).toMatch(/^91-00000-\d{5}$/);
    expect(pseudonym('address', '12 Lake Road', KEY)).toMatch(/^Address-[A-Z2-9]{6}$/);
    expect(() => pseudonym('isin', 'INE000A01001', KEY)).toThrow();
  });
});

describe('scaleFactor', () => {
  it('is fixed for a key, between 0.5 and 1.5 and never close to 1', () => {
    expect(scaleFactor(KEY)).toBe(scaleFactor(KEY));
    expect(scaleFactor(KEY)).not.toBe(scaleFactor(OTHER_KEY));
    for (let i = 0; i < 200; i++) {
      const f = Number(scaleFactor(Buffer.from(`key-${i}`)));
      expect(f).toBeGreaterThanOrEqual(0.5);
      expect(f).toBeLessThanOrEqual(1.5);
      expect(Math.abs(f - 1)).toBeGreaterThanOrEqual(0.0999);
    }
  });
});

describe('classifyHeader', () => {
  it.each([
    ['Client Name', 'name'], ['INVESTOR', 'name'], ['Holder Name', 'name'], ['Nominee', 'name'], ['Guardian', 'name'],
    ['Joint Holder 2', 'name'], ['RM Name', 'name'], ['Account Name', 'name'], ['Name', 'name'],
    ['PAN', 'pan'], ['PAN No.', 'pan'], ['pan_number', 'pan'], ['Aadhaar No', 'aadhaar'], ['Tax ID', 'id'],
    ['Folio No', 'folio'], ['Account No', 'account'], ['Bank A/c', 'account'], ['Bank A/c No.', 'account'], ['Demat Account', 'account'],
    ['DP ID', 'dpid'], ['Client ID', 'clientid'], ['Client Code', 'clientid'], ['IFSC', 'ifsc'], ['IFSC Code', 'ifsc'],
    ['Address 1', 'address'], ['City', 'address'], ['Pin Code', 'address'], ['Mobile', 'phone'], ['Phone No', 'phone'],
    ['Email', 'email'], ['E-mail ID', 'email'],
    ['ISIN', 'keep'], ['Security Name', 'keep'], ['Scheme Name', 'keep'], ['Symbol', 'keep'], ['Bank Name', 'keep'],
    ['Price', 'keep'], ['NAV', 'keep'], ['Avg Cost', 'keep'], ['Interest Rate', 'keep'], ['Weight %', 'keep'], ['Face Value', 'keep'],
    ['Trade Date', 'keep'], ['Value Date', 'keep'], ['Date of Birth', 'keep'], ['Transaction Type', 'keep'], ['Account Type', 'keep'],
    ['Quantity', 'quantity'], ['Qty', 'quantity'], ['Units', 'quantity'], ['No. of Shares', 'quantity'], ['Balance Units', 'quantity'],
    ['Amount', 'amount'], ['Market Value', 'amount'], ['Market value as on date', 'amount'], ['Total Cost', 'amount'],
    ['Realised Gain', 'amount'], ['Holding Value', 'amount'], ['Brokerage', 'amount'], ['Debit', 'amount'],
    ['Narration', 'text'], ['Remarks', 'text'], ['', 'text'], ['Something else', 'text'],
  ])('%s -> %s', (heading, kind) => {
    expect(classifyHeader(heading)).toBe(kind);
  });
});

describe('numbers', () => {
  it('reads the usual export formats and nothing else', () => {
    expect(parseNumber('12,34,567.50').style).toBe('indian');
    expect(parseNumber('1,234,567.50').style).toBe('western');
    expect(parseNumber('12,345').style).toBe('either');
    expect(parseNumber('(1,234.50)')).not.toBeNull();
    expect(parseNumber('Rs. 500')).not.toBeNull();
    for (const text of ['01/04/2024', '05-Apr-2024', 'INE000A01001', '1,2,3', '(12', '12.5%', '=1+1', 'abc', '']) expect(parseNumber(text)).toBeNull();
  });

  it('scales and keeps the way the number was written', () => {
    expect(scaleNumberText('(12,34,567.50)', '0.5')).toBe('(6,17,283.75)');
    expect(scaleNumberText('1,234,567.50', '2')).toBe('2,469,135.00');
    expect(scaleNumberText('-500.00', '1.5')).toBe('-750.00');
    expect(scaleNumberText('99,999.99', '1.5', { indian: true })).toBe('1,49,999.99'); // 149999.985 rounds half up
    expect(scaleNumberText('99,999.99', '1.5', { indian: false })).toBe('149,999.99');
    expect(scaleNumberText('Rs. 1000', '0.5')).toBe('Rs. 500');
    expect(scaleNumberText('250.00 Dr', '2')).toBe('500.00 Dr');
    expect(scaleNumberText('100', '0.7313', { minDecimals: 4 })).toBe('73.1300');
    expect(scaleNumberText('05-Apr-2024', '2')).toBeNull();
  });
});

describe('anonymiseRows', () => {
  const rows = () => readCsvTable(Buffer.from(HOLDINGS)).rows;

  it('replaces identifiers and keeps securities, quantities, prices and the layout', () => {
    const { rows: out, report } = anonymiseRows(rows(), { key: KEY });
    const asha = pseudonym('name', 'Asha Verma', KEY);
    expect(report.headerRows).toEqual([4]);
    expect(report.counts).toMatchObject({ title: 2, blank: 1, header: 1, repeat: 1, subtotal: 2, data: 3 });
    expect(out).toHaveLength(10);
    // title rows: the label stays, the name after it and inside the sentence goes
    expect(out[0][0]).toBe('Holding statement as on 31/03/2024');
    expect(out[1].slice(0, 2)).toEqual(['Client Name:', asha]);
    expect(out[2].every((c) => c === '')).toBe(true);
    // header and repeated header rows are untouched and in place
    expect(out[3]).toEqual(rows()[3]);
    expect(out[7]).toEqual(rows()[7]);
    // data
    expect(out[4].slice(0, 3)).toEqual([asha, pseudonym('pan', 'ABCPV1234K', KEY), pseudonym('folio', '12345678/90', KEY)]);
    expect(out[4].slice(3)).toEqual(['INE000A01001', 'Northwind Mills Ltd', '100', '1,250.50', '1,25,050.00']);
    expect(out[5][0]).toBe(asha);
    expect(out[5].slice(3)).toEqual(['INF000B01002', 'Lakeside Flexi Cap Fund', '250.125', '40.0000', '10,005.00']);
    expect(out[8][0]).toBe(pseudonym('name', 'Ravi Menon', KEY));
    // subtotal rows keep their label; the client name inside the label is replaced
    expect(out[6][0]).toBe(`Total for ${asha}`);
    expect(out[6][7]).toBe('1,35,055.00');
    expect(out[9][0]).toBe('Grand Total');
    expect(JSON.stringify(out)).not.toMatch(/Asha|Verma|Ravi|Menon|ABCPV1234K|AAAPM4321Z|12345678/);
    const name = report.columns.find((c) => c.header === 'Client Name');
    expect(name).toMatchObject({ kind: 'name', replaced: 3, distinct: 2 });
  });

  it('with scaling, multiplies quantities and amounts by one factor and leaves prices: quantity x price = value', () => {
    const { rows: out } = anonymiseRows(rows(), { key: KEY, scale: true });
    const f = new Decimal(scaleFactor(KEY));
    for (const i of [4, 5, 8]) {
      const [qty, price, value] = out[i].slice(5);
      expect(price).toBe(rows()[i][6]); // price untouched
      expect(num(qty).minus(num(rows()[i][5]).mul(f)).abs().lte('0.00005')).toBe(true);
      expect(num(qty).mul(num(price)).minus(num(value)).abs().lte('0.07')).toBe(true); // within rounding
      expect(value).toMatch(/^\d{1,2}(,\d{2})*,\d{3}\.\d{2}$|^\d{1,3}\.\d{2}$/); // Indian grouping, 2 decimals kept
      expect(qty).toMatch(/\.\d{4}$/);
    }
    // totals are scaled too, so they still add up
    expect(num(out[6][7]).minus(num(out[4][7]).plus(num(out[5][7]))).abs().lte('0.02')).toBe(true);
    expect(out[4][3]).toBe('INE000A01001');
    expect(JSON.stringify(out)).not.toContain(scaleFactor(KEY));
  });

  it('replaces PAN, e-mail, mobile, Aadhaar and known names inside narration, and never an ISIN', () => {
    const table = [
      ['Investor', 'Narration', 'ISIN', 'Amount'],
      ['Asha Verma', 'Refund to ASHA VERMA (pan abcpv1234k) ph +91 98765 43210, uid 2345 6789 0123, asha.verma@mail.test; ISIN INE000A01001', 'INE000A01001', '10.00'],
      ['Ravi Menon', 'Paid 1,250.50 on 01/04/2024 for INF000B01002', 'INF000B01002', '1250.50'],
    ];
    const { rows: out, report } = anonymiseRows(table, { key: KEY });
    expect(out[1][1]).toBe(`Refund to ${pseudonym('name', 'Asha Verma', KEY)} (pan ${pseudonym('pan', 'ABCPV1234K', KEY)}) ph ${pseudonym('phone', '9876543210', KEY)}, uid ${pseudonym('aadhaar', '2345 6789 0123', KEY)}, ${pseudonym('email', 'asha.verma@mail.test', KEY)}; ISIN INE000A01001`);
    expect(out[2].slice(1)).toEqual(table[2].slice(1));
    expect(out[1][2]).toBe('INE000A01001');
    expect(report.columns[1].hits).toEqual({ 'known name': 1, pan: 1, phone: 1, aadhaar: 1, email: 1 });
  });

  it('honours column options', () => {
    const table = [
      ['Member', 'Ref', 'Nominee', 'Lien', 'Free'],
      ['Asha Verma', 'ZX-99812', 'Kiran Verma', '1,000.00', '10'],
    ];
    const overrides = { name: ['member'], id: ['REF'], keep: ['Nominee'], amount: ['Lien'], quantity: ['Free'] };
    const { rows: out, report } = anonymiseRows(table, { key: KEY, scale: true, overrides });
    const f = new Decimal(scaleFactor(KEY));
    expect(out[1][0]).toBe(pseudonym('name', 'Asha Verma', KEY));
    expect(out[1][1]).toBe(pseudonym('id', 'ZX-99812', KEY));
    expect(out[1][2]).toBe('Kiran Verma');
    expect(num(out[1][3]).eq(new Decimal(1000).mul(f).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))).toBe(true);
    expect(num(out[1][4]).eq(new Decimal(10).mul(f).toDecimalPlaces(4, Decimal.ROUND_HALF_UP))).toBe(true);
    expect(report.columns.map((c) => c.source)).toEqual(['option', 'option', 'option', 'option', 'option']);
  });

  it('shares one mapping across tables through a context', () => {
    const ctx = createContext({ key: KEY });
    const a = anonymiseRows([['Client Name', 'Amount'], ['Asha Verma', '1']], { context: ctx });
    const b = anonymiseRows([['Narration', 'Amount'], ['Transfer to asha verma', '1']], { context: ctx });
    expect(b.rows[1][0]).toBe(`Transfer to ${a.rows[1][0]}`);
    expect(b.mapping).toEqual([{ kind: 'name', original: 'Asha Verma', pseudonym: a.rows[1][0] }]);
  });

  it('leaves placeholders alone and does not take a client called "Total ..." for a subtotal', () => {
    const { rows: out } = anonymiseRows([['Client Name', 'PAN', 'Amount'], ['Total Solutions Ltd', 'AAACT1234K', '5'], ['N/A', '-', '0']], { key: KEY });
    expect(out[1][0]).toBe(pseudonym('name', 'Total Solutions Ltd', KEY));
    expect(out[1][1]).toBe(pseudonym('pan', 'AAACT1234K', KEY));
    expect(out[2]).toEqual(['N/A', '-', '0']);
  });

  it('guards text cells against formula injection without touching negative numbers', () => {
    expect(guardCell('=HYPERLINK("http://example.invalid")')).toBe('\'=HYPERLINK("http://example.invalid")');
    expect(guardCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(guardCell('+cmd|x')).toBe("'+cmd|x");
    expect(guardCell('-1,234.50')).toBe('-1,234.50');
    expect(guardCell('-')).toBe('-');
    const { rows: out } = anonymiseRows([['Client Name', 'Narration', 'Amount'], ['=1+1', '-2+3', '-1,000.00']], { key: KEY });
    expect(out[1][0]).toMatch(/^Client-/);
    expect(out[1][1]).toBe("'-2+3");
    expect(out[1][2]).toBe('-1,000.00');
  });
});

describe('the command', () => {
  it('anonymises a folder consistently across files and never leaks the key', async () => {
    write('holdings.csv', HOLDINGS);
    write('transactions.csv', `﻿${TRANSACTIONS.replace(/\n/g, '\r\n')}`);
    write('notes.pdf', 'not a spreadsheet');
    const { code, out, err } = await run(at('in'), at('out'), ...keyArgs(), '--report', at('report.txt'));
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(fs.readdirSync(at('out')).sort()).toEqual(['file-1.csv', 'file-2.csv']);

    const keyHex = fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim();
    expect(keyHex).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(fs.statSync(at('secret', 'anonymise.key')).mode & 0o777).toBe(0o600);
    const key = Buffer.from(keyHex, 'hex');
    const everything = [out, fs.readFileSync(at('report.txt'), 'utf8'), ...fs.readdirSync(at('out')).map((f) => fs.readFileSync(at('out', f), 'latin1'))].join('\n');
    expect(everything).not.toContain(keyHex);
    expect(everything).not.toContain(key.toString('base64'));
    expect(everything).not.toContain(scaleFactor(key));

    const holdings = csv('file-1.csv');
    const tx = csv('file-2.csv');
    const asha = pseudonym('name', 'Asha Verma', key);
    expect(holdings[4][0]).toBe(asha);
    expect(tx[1][1]).toBe(asha); // "ASHA  VERMA" in the other file
    expect(tx[1][2]).toBe(pseudonym('account', '000123456789', key));
    expect(tx[1][3]).toBe(`NEFT from ${asha} PAN ${holdings[4][1]} mob ${pseudonym('phone', '9876543210', key)} ${pseudonym('email', 'asha.verma@mail.test', key)}`);
    // the account number of one row is found inside the narration of another
    expect(tx[2][3]).toBe(`Dividend Northwind Mills Ltd INE000A01001 a/c ${tx[1][2]}`);
    expect(tx[3][3].startsWith("'=HYPERLINK")).toBe(true);
    // dates and amounts intact (no scaling asked)
    expect(tx.map((r) => r[0])).toEqual(['Date', '01/04/2024', '02/04/2024', '03/04/2024']);
    expect(tx.map((r) => r[5]).slice(1)).toEqual(['05-Apr-2024', '06-Apr-2024', '07-Apr-2024']);
    expect(tx.map((r) => r[4]).slice(1)).toEqual(['(12,34,567.50)', '-500.00', '1,000.00']);
    // the way the file was written survives: byte-order mark and Windows line ends
    const raw = fs.readFileSync(at('out', 'file-2.csv'), 'utf8');
    expect(raw.charCodeAt(0)).toBe(0xfeff);
    expect(raw).toContain('\r\n');
    for (const f of ['file-1.csv', 'file-2.csv']) expect(fs.readFileSync(at('out', f), 'utf8')).not.toMatch(/Asha|Verma|Ravi|Menon|ABCPV1234K|AAAPM4321Z|9876543210|mail\.test|000123456789/i);

    expect(out).toContain('REVIEW EVERY OUTPUT FILE BEFORE YOU SHARE IT');
    expect(out).toContain('file-1.csv  (from holdings.csv)');
    expect(out).toMatch(/Client Name: names, 3 cells, 2 distinct/);
    expect(out).toMatch(/Narration: .*known name/);
    expect(out).toContain('notes.pdf');
    const report = fs.readFileSync(at('report.txt'), 'utf8');
    expect(report).toContain('REVIEW EVERY OUTPUT FILE');
    expect(report).not.toMatch(/holdings\.csv|Asha|ABCPV1234K/);

    // a second run with the same key gives byte-identical files; a new key gives different pseudonyms
    await run(at('in'), at('out2'), ...keyArgs());
    expect(fs.readFileSync(at('out2', 'file-1.csv'))).toEqual(fs.readFileSync(at('out', 'file-1.csv')));
    const rotated = await run(at('in'), at('out3'), ...keyArgs(), '--new-key');
    expect(rotated.code).toBe(0);
    expect(fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim()).not.toBe(keyHex);
    expect(readCsvTable(fs.readFileSync(at('out3', 'file-1.csv'))).rows[4][0]).not.toBe(asha);
    expect(rotated.out).not.toContain(fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim());
  });

  it('scales amounts and quantities with --scale-amounts, keeping brackets, separators, prices and dates', async () => {
    write('holdings.csv', HOLDINGS);
    write('transactions.csv', TRANSACTIONS);
    const { code } = await run(at('in'), at('out'), ...keyArgs(), '--scale-amounts');
    expect(code).toBe(0);
    const f = new Decimal(scaleFactor(Buffer.from(fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim(), 'hex')));
    const tx = csv('file-2.csv');
    expect(tx[1][4]).toMatch(/^\(\d{1,2}(,\d{2})*,\d{3}\.\d{2}\)$/); // still bracketed, still Indian grouping
    expect(num(tx[1][4]).eq(new Decimal('1234567.50').mul(f).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))).toBe(true);
    expect(tx[2][4]).toBe(`-${new Decimal(500).mul(f).toFixed(2, Decimal.ROUND_HALF_UP)}`);
    expect(tx[1][0]).toBe('01/04/2024');
    expect(tx[1][5]).toBe('05-Apr-2024');
    const h = csv('file-1.csv');
    expect(h[4][6]).toBe('1,250.50');
    expect(num(h[4][5]).mul(num(h[4][6])).minus(num(h[4][7])).abs().lte('0.07')).toBe(true);
  });

  it('round-trips a workbook with two sheets and drops properties, comments and formulas', async () => {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Asha Verma';
    wb.lastModifiedBy = 'Asha Verma';
    wb.company = 'Verma Family Office';
    const one = wb.addWorksheet('Asha Verma holdings');
    one.addRows([
      ['Portfolio statement'],
      [],
      ['Client Name', 'PAN', 'ISIN', 'Quantity', 'Price', 'Market Value', 'Valuation Date', 'Mobile'],
      ['Asha Verma', 'ABCPV1234K', 'INE000A01001', 100, 1250.5, 125050, new Date(Date.UTC(2024, 2, 31)), 9876543210],
      ['Total', null, null, null, null, { formula: 'SUM(F4:F4)', result: 125050 }],
    ]);
    one.getCell('A4').note = 'Call Asha Verma on 9876543210';
    one.getCell('F4').numFmt = '#,##0.00';
    one.mergeCells('A1:C1');
    const two = wb.addWorksheet('Transactions');
    two.addRows([
      ['Date', 'Investor', 'Narration', 'Amount'],
      ['01/04/2024', 'Asha Verma', 'Cheque from Asha Verma', -500.25],
    ]);
    fs.writeFileSync(at('in', 'Asha_Verma_book.xlsx'), Buffer.from(await wb.xlsx.writeBuffer()));

    const { code, out } = await run(at('in', 'Asha_Verma_book.xlsx'), at('out'), ...keyArgs(), '--scale-amounts', '--keep-file-names');
    expect(code).toBe(0);
    expect(fs.readdirSync(at('out'))).toEqual(['file-1.xlsx']); // the input name held a client name
    expect(out).toContain('input name not kept');
    const key = Buffer.from(fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim(), 'hex');
    const f = new Decimal(scaleFactor(key));
    const asha = pseudonym('name', 'Asha Verma', key);

    const bytes = fs.readFileSync(at('out', 'file-1.xlsx'));
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(bytes);
    expect(result.worksheets.map((w) => w.name)).toEqual([`${asha} holdings`, 'Transactions']);
    expect([result.creator, result.lastModifiedBy, result.company].join('|')).not.toMatch(/Verma/);
    const a = result.worksheets[0];
    expect(a.getCell('A1').value).toBe('Portfolio statement');
    expect(a.getCell('A3').value).toBe('Client Name');
    expect(a.getCell('A4').value).toBe(asha);
    expect(a.getCell('A4').note).toBeUndefined();
    expect(a.getCell('B4').value).toBe(pseudonym('pan', 'ABCPV1234K', key));
    expect(a.getCell('C4').value).toBe('INE000A01001');
    expect(a.getCell('E4').value).toBe(1250.5);
    expect(a.getCell('G4').value).toEqual(new Date(Date.UTC(2024, 2, 31)));
    expect(a.getCell('H4').value).toBe(pseudonym('phone', '9876543210', key));
    const qty = new Decimal(a.getCell('D4').value);
    const value = new Decimal(a.getCell('F4').value);
    expect(qty.eq(new Decimal(100).mul(f).toDecimalPlaces(4, Decimal.ROUND_HALF_UP))).toBe(true);
    expect(qty.mul('1250.5').minus(value).abs().lte('0.07')).toBe(true);
    expect(a.getCell('F4').numFmt).toBe('#,##0.00');
    expect(a.getCell('A5').value).toBe('Total');
    expect(new Decimal(a.getCell('F5').value).eq(value)).toBe(true); // the formula became its (scaled) value
    const b = result.worksheets[1];
    expect(b.getCell('A2').value).toBe('01/04/2024');
    expect(b.getCell('B2').value).toBe(asha);
    expect(b.getCell('C2').value).toBe(`Cheque from ${asha}`);
    expect(new Decimal(b.getCell('D2').value).eq(new Decimal('-500.25').mul(f).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))).toBe(true);

    // nothing identifying in any cell of any sheet
    const texts = [];
    result.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => texts.push(String(cell.value)))));
    expect(texts.join('\n')).not.toMatch(/Asha|Verma|ABCPV1234K|9876543210/);
  });

  it('refuses unsafe places for the output, the key and the mapping', async () => {
    write('holdings.csv', HOLDINGS);
    const cases = [
      [[at('in'), at('in')], /output folder is the input folder/],
      [[at('in'), at('in', 'anonymised')], /output folder is the input folder, or inside it/],
      [[at('in'), at('out'), '--key-file', at('out', 'anonymise.key')], /key file would be inside the output folder/],
      [[at('in'), at('out'), '--key-file', at('out', 'deep', 'k.key')], /key file would be inside the output folder/],
      [[at('in'), at('out'), ...keyArgs(), '--mapping-file', at('out', 'mapping.csv')], /mapping file would be inside the output folder/],
      [[at('in'), at('out'), ...keyArgs(), '--mapping-file', at('in', 'holdings.csv')], /overwrite an input file/],
      [[at('in', 'holdings.csv'), at('in'), ...keyArgs(), '--keep-file-names'], /overwrite an input file/],
      [[at('in')], /Give the input/],
      [[at('nowhere'), at('out'), ...keyArgs()], /does not exist/],
      [[at('in'), at('out'), ...keyArgs(), '--frobnicate'], /Unknown option/],
      [[at('in'), at('out'), ...keyArgs(), '--header-row', 'x'], /row number/],
    ];
    for (const [args, message] of cases) {
      const { code, err } = await run(...args);
      expect(err).toMatch(message);
      expect(code).toBe(1);
      expect(err).not.toMatch(/\n\s+at /); // no stack trace
    }
    expect(fs.existsSync(at('out'))).toBe(false);
    expect(fs.existsSync(at('secret'))).toBe(false);
    expect(fs.readdirSync(at('in'))).toEqual(['holdings.csv']);
    expect(fs.readFileSync(at('in', 'holdings.csv'), 'utf8')).toBe(HOLDINGS);
  });

  it('fails with a plain message and writes nothing when a file cannot be read', async () => {
    write('holdings.csv', HOLDINGS);
    write('broken.xlsx', 'this is not a workbook');
    const plain = await run(at('in'), at('out'), ...keyArgs());
    expect(plain.code).toBe(2);
    expect(plain.err).toMatch(/broken\.xlsx could not be read/);
    expect(plain.err).not.toMatch(/\n\s+at /);
    expect(fs.existsSync(at('out'))).toBe(false);
    const debug = await run(at('in'), at('out'), ...keyArgs(), '--debug');
    expect(debug.code).toBe(2);
    expect(debug.err).toMatch(/\n\s+at /);
  });

  it('writes nothing on a dry run, not even a key', async () => {
    write('holdings.csv', HOLDINGS);
    const { code, out } = await run(at('in'), at('out'), ...keyArgs(), '--dry-run', '--scale-amounts', '--mapping-file', at('private', 'mapping.csv'));
    expect(code).toBe(0);
    expect(out).toContain('Dry run: nothing was written');
    expect(out).toMatch(/Client Name: names, 3 cells, 2 distinct/);
    expect(out).toContain('REVIEW EVERY OUTPUT FILE');
    expect(fs.readdirSync(dir)).toEqual(['in']);
    expect(fs.readdirSync(at('in'))).toEqual(['holdings.csv']);
  });

  it('writes the mapping only where asked, with a warning, and reads options from a config file', async () => {
    write('clients.csv', ['Member,Ref,Lien', 'Asha Verma,ZX-99812,"1,000.00"'].join('\n'));
    fs.writeFileSync(at('options.json'), JSON.stringify({ nameColumns: ['Member'], idColumns: 'Ref', amountColumns: ['Lien', 'Missing column'], scaleAmounts: true }));
    const { code, out } = await run(at('in'), at('out'), ...keyArgs(), '--config', at('options.json'), '--mapping-file', at('private', 'mapping.csv'), '--keep-file-names');
    expect(code).toBe(0);
    const key = Buffer.from(fs.readFileSync(at('secret', 'anonymise.key'), 'utf8').trim(), 'hex');
    expect(fs.readdirSync(at('out'))).toEqual(['clients.csv']);
    const rows = csv('clients.csv');
    expect(rows[1][0]).toBe(pseudonym('name', 'Asha Verma', key));
    expect(rows[1][1]).toBe(pseudonym('id', 'ZX-99812', key));
    expect(rows[1][2]).not.toBe('1,000.00');
    expect(out).toMatch(/NEVER share it/);
    expect(out).toMatch(/not found in any file: Missing column/);
    const mapping = readCsvTable(fs.readFileSync(at('private', 'mapping.csv'))).rows;
    expect(mapping[0]).toEqual(['kind', 'original', 'pseudonym']);
    expect(mapping).toContainEqual(['name', 'Asha Verma', rows[1][0]]);
    expect(fs.readFileSync(at('private', 'mapping.csv'), 'utf8')).not.toContain(key.toString('hex'));
  });

  it('keeps one key per key file and refuses a damaged one', () => {
    const file = at('k', 'a.key');
    const first = loadKey(file);
    expect(first.created).toBe(true);
    expect(first.key).toHaveLength(32);
    expect(loadKey(file).key.equals(first.key)).toBe(true);
    expect(loadKey(file, { rotate: true }).key.equals(first.key)).toBe(false);
    expect(loadKey(at('k', 'none.key'), { ephemeral: true }).key).toHaveLength(32);
    expect(fs.existsSync(at('k', 'none.key'))).toBe(false);
    fs.writeFileSync(file, 'not a key');
    expect(() => loadKey(file)).toThrow(/does not hold a valid key/);
  });

  it('prints help', async () => {
    const { code, out } = await run('--help');
    expect(code).toBe(0);
    expect(out).toContain('npm run anonymise -w server --');
  });
});
