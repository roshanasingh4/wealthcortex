import { describe, expect, it } from 'vitest';
import { csvToTsv } from '../../accounting/books.js';
import { cell, safeCell, toCsv, toTsv } from './csv.js';

describe('safeCell', () => {
  it('prefixes a single quote to text a spreadsheet would run as a formula', () => {
    expect(safeCell('=HYPERLINK("http://example.test","x")')).toBe('\'=HYPERLINK("http://example.test","x")');
    expect(safeCell('+cmd|x')).toBe("'+cmd|x");
    expect(safeCell('-2+3')).toBe("'-2+3");
    expect(safeCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(safeCell('\t=1+1')).toBe("'\t=1+1");
    expect(safeCell('\r=1+1')).toBe("'\r=1+1");
  });

  it('leaves plain numbers, ordinary text and blanks alone', () => {
    expect(safeCell('-1250.50')).toBe('-1250.50');
    expect(safeCell('+3')).toBe('+3');
    expect(safeCell('-1e5')).toBe('-1e5');
    expect(safeCell(-42.5)).toBe('-42.5');
    expect(safeCell('Asha = Meera')).toBe('Asha = Meera');
    expect(safeCell('2026-03-12')).toBe('2026-03-12');
    expect(safeCell(null)).toBe('');
    expect(safeCell(undefined)).toBe('');
    expect(safeCell("'=already")).toBe("'=already");
  });
});

describe('toCsv', () => {
  it('neutralises headers, values and extra lines, and still quotes', () => {
    const csv = toCsv(
      [{ key: 'name', label: 'Name' }, { key: 'amount', label: '=Amount' }, { label: 'Note', value: (row) => row.note }],
      [{ name: '=1+1', amount: '-100.00', note: '@x, "y"' }],
      [['-Total', '-100.00', '']],
    );
    expect(csv).toBe(['Name,\'=Amount,Note', '\'=1+1,-100.00,"\'@x, ""y"""', "'-Total,-100.00,", ''].join('\r\n'));
  });

  it('quotes without changing safe text', () => {
    expect(cell('a,b')).toBe('"a,b"');
    expect(cell('plain')).toBe('plain');
  });
});

describe('tab-separated text for the clipboard', () => {
  it('neutralises cells and flattens tabs and line breaks', () => {
    expect(toTsv([['Name', 'Amount'], ['=1+1', '-5'], ['two\tparts', 'a\nb']])).toBe("Name\tAmount\n'=1+1\t-5\ntwo parts\ta b");
  });

  it('keeps a formula neutralised through CSV to TSV without doubling the quote', () => {
    const csv = toCsv([{ key: 'narration', label: 'Narration' }, { key: 'amount', label: 'Amount' }], [{ narration: '=cmd()', amount: '-12.00' }]);
    expect(csvToTsv(csv)).toBe("Narration\tAmount\n'=cmd()\t-12.00");
    // Text that never went through toCsv is caught on the way out as well.
    expect(csvToTsv('a,=1+1\r\n')).toBe("a\t'=1+1");
  });
});
