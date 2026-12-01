import { describe, expect, it } from 'vitest';
import { detectDelimiter, readCsv, readXlsx } from './files.js';
import { ParseError, excelSerialToDate, matchHeaders, normalizeHeader, parseBoolean, parseChoice, parseDate, parseInteger, parseNumber } from './parse.js';
import ExcelJS from 'exceljs';

describe('parseDate', () => {
  it('reads every supported format', () => {
    expect(parseDate('2025-01-31')).toBe('2025-01-31');
    expect(parseDate('2025/1/5')).toBe('2025-01-05');
    expect(parseDate('31/01/2025')).toBe('2025-01-31');
    expect(parseDate('5/2/2025')).toBe('2025-02-05'); // day first
    expect(parseDate('31-01-2025')).toBe('2025-01-31');
    expect(parseDate('31.01.2025')).toBe('2025-01-31');
    expect(parseDate('31-Jan-2025')).toBe('2025-01-31');
    expect(parseDate('01-sep-2025')).toBe('2025-09-01');
    expect(parseDate('7 March 2025')).toBe('2025-03-07');
    expect(parseDate(' 2025-01-31 ')).toBe('2025-01-31');
    expect(parseDate('2025-01-31T00:00:00Z')).toBe('2025-01-31');
    expect(parseDate(new Date(Date.UTC(2024, 1, 29)))).toBe('2024-02-29');
  });

  it('reads Excel serials', () => {
    expect(excelSerialToDate(1)).toBe('1899-12-31');
    expect(excelSerialToDate(25569)).toBe('1970-01-01');
    expect(parseDate(45688)).toBe('2025-01-31');
    expect(parseDate('45688')).toBe('2025-01-31');
    expect(parseDate('45382')).toBe('2024-03-31');
    expect(parseDate(45688.75)).toBe('2025-01-31');
  });

  it('returns null for a blank and rejects what is not a date', () => {
    expect(parseDate('')).toBeNull();
    expect(parseDate('   ')).toBeNull();
    expect(parseDate(null)).toBeNull();
    expect(() => parseDate('31/02/2025')).toThrow(ParseError);
    expect(() => parseDate('2025-13-01')).toThrow(/not a real date/);
    expect(() => parseDate('29-Feb-2025')).toThrow(ParseError);
    expect(() => parseDate('31-Foo-2025')).toThrow(/unknown month/);
    expect(() => parseDate('yesterday')).toThrow(/not a date/);
    expect(() => parseDate('01/02/25')).toThrow(ParseError);
    expect(() => parseDate('123')).toThrow(ParseError);
  });
});

describe('parseNumber', () => {
  it('reads plain, Western and Indian grouping', () => {
    expect(parseNumber('1234.50')).toBe('1234.5');
    expect(parseNumber('1,234,567.89')).toBe('1234567.89');
    expect(parseNumber('12,34,567.89')).toBe('1234567.89');
    expect(parseNumber('1,00,000')).toBe('100000');
    expect(parseNumber('100,000')).toBe('100000');
    expect(parseNumber('0.000001')).toBe('0.000001');
    expect(parseNumber('.5')).toBe('0.5');
    expect(parseNumber(' 42 ')).toBe('42');
    expect(parseNumber(251.4)).toBe('251.4');
    expect(parseNumber(0.1 + 0.2)).toBe('0.3');
    expect(parseNumber('1.5E+3')).toBe('1500');
    expect(parseNumber('₹ 1,500.00')).toBe('1500');
    expect(parseNumber('Rs. 2,50,000')).toBe('250000');
  });

  it('reads negatives, Dr/Cr and percent', () => {
    expect(parseNumber('-1,500.25')).toBe('-1500.25');
    expect(parseNumber('(1,500.25)')).toBe('-1500.25');
    expect(parseNumber('1500.25-')).toBe('-1500.25');
    expect(parseNumber('1,500.25 Dr')).toBe('-1500.25');
    expect(parseNumber('1,500.25 Cr')).toBe('1500.25');
    expect(parseNumber('1500.25CR')).toBe('1500.25');
    expect(parseNumber('(100) Dr')).toBe('100'); // two negatives
    expect(parseNumber('12.5%')).toBe('12.5');
    expect(parseNumber('-0.00')).toBe('0');
    expect(parseNumber('+7')).toBe('7');
  });

  it('returns null for a blank and rejects what is not a number', () => {
    expect(parseNumber('')).toBeNull();
    expect(parseNumber(null)).toBeNull();
    for (const bad of ['abc', '1,23', '12,3456', '1.2.3', '1,234,56', '--5', '5 apples', '1 234x']) {
      expect(() => parseNumber(bad), bad).toThrow(ParseError);
    }
  });

  it('parseInteger wants whole numbers', () => {
    expect(parseInteger('1,000')).toBe(1000);
    expect(parseInteger('2.0')).toBe(2);
    expect(() => parseInteger('2.5')).toThrow(/whole number/);
    expect(parseInteger('')).toBeNull();
  });
});

describe('parseBoolean and parseChoice', () => {
  it('reads yes/no in its usual spellings', () => {
    for (const v of ['y', 'Y', 'yes', 'YES', 'true', 'True', '1', true]) expect(parseBoolean(v), String(v)).toBe(true);
    for (const v of ['n', 'N', 'no', 'No', 'false', 'FALSE', '0', false]) expect(parseBoolean(v), String(v)).toBe(false);
    expect(parseBoolean('')).toBeNull();
    expect(() => parseBoolean('maybe')).toThrow(ParseError);
  });

  it('matches options loosely and returns the stored value', () => {
    expect(parseChoice('dividend', ['DIVIDEND', 'INTEREST'])).toBe('DIVIDEND');
    expect(parseChoice('Non Discretionary', [{ value: 'non_discretionary', label: 'Non-discretionary' }])).toBe('non_discretionary');
    expect(parseChoice('act/365', ['ACT/365', 'ACT/360'])).toBe('ACT/365');
    expect(() => parseChoice('weekly', ['monthly'])).toThrow(/not one of: monthly/);
  });
});

describe('matchHeaders', () => {
  const columns = [
    { key: 'security', label: 'Security code or ISIN', required: true, aliases: ['isin', 'scrip code'] },
    { key: 'date', label: 'Date', required: true, aliases: ['price date'] },
    { key: 'close', label: 'Close', required: true, aliases: ['closing price', 'nav'] },
    { key: 'source', label: 'Source', required: false, aliases: [] },
  ];

  it('normalises headings', () => {
    expect(normalizeHeader(' Trade  Date ')).toBe('tradedate');
    expect(normalizeHeader('TRADE_DATE')).toBe('tradedate');
    expect(normalizeHeader('Trade-Date (dd/mm)')).toBe('tradedateddmm');
  });

  it('matches by key, label and alias whatever the case, spacing or punctuation', () => {
    const out = matchHeaders(['ISIN', 'PRICE_DATE', 'Closing  Price', 'Remarks'], columns);
    expect(out.mapping).toEqual({ ISIN: 'security', PRICE_DATE: 'date', 'Closing  Price': 'close' });
    expect(out.missing_required).toEqual([]);
    expect(out.unmapped_headers).toEqual(['Remarks']);
    expect(matchHeaders(['security code or isin', 'DATE', 'close', 'SOURCE'], columns).mapping).toEqual({ 'security code or isin': 'security', DATE: 'date', close: 'close', SOURCE: 'source' });
  });

  it('reports required columns the file does not have', () => {
    const out = matchHeaders(['Scrip Code', 'Rate'], columns);
    expect(out.mapping).toEqual({ 'Scrip Code': 'security' });
    expect(out.missing_required.map((c) => c.key)).toEqual(['date', 'close']);
  });

  it('gives a column to the first heading that matches it', () => {
    const out = matchHeaders(['ISIN', 'Scrip code', 'Date', 'NAV'], columns);
    expect(out.mapping).toEqual({ ISIN: 'security', Date: 'date', NAV: 'close' });
    expect(out.unmapped_headers).toEqual(['Scrip code']);
  });

  it('lets an explicit mapping override the automatic one, including leaving a heading out', () => {
    const out = matchHeaders(['ISIN', 'Scrip code', 'Dt', 'Rate', 'Close'], columns, { 'scrip CODE': 'security', Dt: 'date', Rate: 'close', ISIN: '' });
    expect(out.mapping).toEqual({ 'Scrip code': 'security', Dt: 'date', Rate: 'close' });
    expect(out.missing_required).toEqual([]);
    expect(out.unmapped_headers).toEqual(['ISIN', 'Close']);
  });
});

describe('reading files', () => {
  it('detects the delimiter and ignores delimiters inside quotes', () => {
    expect(detectDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(detectDelimiter('a\tb\tc')).toBe('\t');
    expect(detectDelimiter('a|b|c')).toBe('|');
    expect(detectDelimiter('"x,y,z";b;c')).toBe(';');
    expect(detectDelimiter('﻿\n\na;b')).toBe(';');
  });

  it('reads CSV with a BOM, quoted fields, blank lines and spreadsheet row numbers', () => {
    const text = '﻿Security;Date;Close;Note\r\nALPHA;31/01/2025;"1.234,5";"said ""hi""; twice"\r\n\r\n;;;\r\nBETA;01/02/2025;10;\r\n';
    const out = readCsv(Buffer.from(text));
    expect(out.delimiter).toBe(';');
    expect(out.headers).toEqual(['Security', 'Date', 'Close', 'Note']);
    expect(out.rows).toEqual([
      { row_no: 2, raw: { Security: 'ALPHA', Date: '31/01/2025', Close: '1.234,5', Note: 'said "hi"; twice' } },
      { row_no: 5, raw: { Security: 'BETA', Date: '01/02/2025', Close: '10', Note: '' } },
    ]);
  });

  it('names blank and repeated headings, and tolerates short rows', () => {
    const out = readCsv('Code,,Code,Value\nA,x\n');
    expect(out.headers).toEqual(['Code', 'Column 2', 'Code (2)', 'Value']);
    expect(out.rows[0].raw).toEqual({ Code: 'A', 'Column 2': 'x', 'Code (2)': '', Value: '' });
  });

  it('reads the first sheet of a workbook, or a named one, with dates and numbers as text', async () => {
    const wb = new ExcelJS.Workbook();
    const first = wb.addWorksheet('Prices');
    first.addRow(['Security', 'Date', 'Close']);
    first.addRow(['ALPHA', new Date(Date.UTC(2025, 0, 31)), 251.4]);
    first.addRow([]);
    first.addRow(['BETA', '01-Feb-2025', { formula: 'C2*2', result: 502.8 }]);
    const second = wb.addWorksheet('Other');
    second.addRow(['Code']);
    second.addRow(['Z']);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());

    const out = await readXlsx(buffer);
    expect(out.sheet).toBe('Prices');
    expect(out.headers).toEqual(['Security', 'Date', 'Close']);
    expect(out.rows).toEqual([
      { row_no: 2, raw: { Security: 'ALPHA', Date: '2025-01-31', Close: '251.4' } },
      { row_no: 4, raw: { Security: 'BETA', Date: '01-Feb-2025', Close: '502.8' } },
    ]);
    expect((await readXlsx(buffer, { sheet: 'other' })).rows).toEqual([{ row_no: 2, raw: { Code: 'Z' } }]);
    await expect(readXlsx(buffer, { sheet: 'Missing' })).rejects.toThrow(/no sheet called "Missing"/);
  });
});
