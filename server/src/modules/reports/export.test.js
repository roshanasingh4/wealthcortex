import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { exportReport, fileName, pdfPageCount, renderCsv, renderPdf, renderXlsx } from './export/index.js';
import { layoutOf, pdfSafe } from './export/pdf.js';
import { cellValue, sheetName } from './export/xlsx.js';

const columns = [
  { key: 'security_name', label: 'Security', type: 'text' },
  { key: 'bought', label: 'Bought', type: 'date' },
  { key: 'quantity', label: 'Quantity', type: 'quantity' },
  { key: 'price', label: 'Price', type: 'price' },
  { key: 'market_value', label: 'Market value', type: 'money' },
  { key: 'weight_pct', label: 'Weight', type: 'percent' },
  { key: 'lots', label: 'Lots', type: 'integer' },
];
const result = {
  code: 'sample', title: 'Sample holdings', subtitle: 'As of 31 Mar 2025', coverage_label: 'Meridian Family', generated_at: '2025-04-01T06:30:00.000Z',
  params: { as_of: '2025-03-31' },
  sections: [
    {
      title: 'Equity', columns,
      rows: [
        { security_name: 'Alpha Industries', bought: '2024-06-10', quantity: '300.000000', price: '200.000000', market_value: '6000000.0000', weight_pct: '60.0000', lots: 1 },
        { security_name: 'Beta, "Mills" — Ltd', bought: '2024-07-01', quantity: '12.500000', price: '10.123456', market_value: '-126.5432', weight_pct: '40.0000', lots: 2 },
        { _style: 'subtotal', security_name: 'Total equity', market_value: '5999873.4568' },
      ],
      totals: { market_value: '5999873.4568', weight_pct: '100.0000' },
    },
    { title: 'Debt', group: 'Account A', columns: columns.slice(0, 5), rows: [], totals: null },
  ],
  notes: ['Weights are of net value.'],
  row_count: 3,
};

describe('CSV export', () => {
  it('writes one file with a title row per section and plain values', () => {
    const buffer = renderCsv(result);
    const text = buffer.toString('utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const rows = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true });
    expect(rows[0]).toEqual(['Sample holdings']);
    expect(rows).toContainEqual(['Coverage', 'Meridian Family']);
    const header = rows.findIndex((r) => r[0] === 'Security');
    expect(rows[header - 1]).toEqual(['Equity']);
    expect(rows[header]).toEqual(columns.map((c) => c.label));
    expect(rows[header + 1]).toEqual(['Alpha Industries', '2024-06-10', '300', '200.0000', '6000000.00', '60.00', '1']);
    expect(rows[header + 2]).toEqual(['Beta, "Mills" — Ltd', '2024-07-01', '12.5', '10.1235', '-126.54', '40.00', '2']);
    expect(rows[header + 4]).toEqual(['Total', '', '', '', '5999873.46', '100.00', '']);
    expect(rows).toContainEqual(['Account A - Debt']);
    expect(rows.at(-1)).toEqual(['Weights are of net value.']);
  });
});

describe('XLSX export', () => {
  it('writes one sheet per section with typed cells, a bold frozen header and a totals row', async () => {
    const buffer = await renderXlsx(result);
    expect(buffer.length).toBeGreaterThan(1000);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Equity', 'Account A - Debt', 'About']);

    const ws = wb.getWorksheet('Equity');
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(ws.getRow(1).values.slice(1)).toEqual(columns.map((c) => c.label));
    expect(ws.getRow(1).font.bold).toBe(true);
    expect(ws.getCell('A2').value).toBe('Alpha Industries');
    expect(ws.getCell('B2').value).toEqual(new Date('2024-06-10T00:00:00Z'));
    expect(ws.getCell('B2').numFmt).toBe('dd mmm yyyy');
    expect(ws.getCell('C2').value).toBe(300);
    expect(ws.getCell('D3').value).toBe(10.123456);
    expect(ws.getCell('E2').value).toBe(6000000);
    expect(ws.getCell('E2').type).toBe(ExcelJS.ValueType.Number);
    expect(ws.getCell('E2').numFmt).toBe('#,##0.00');
    expect(ws.getCell('E3').value).toBe(-126.5432);
    expect(ws.getCell('F2').value).toBe(60);
    expect(ws.getCell('G3').value).toBe(2);
    // subtotal row, then the totals row
    expect(ws.getCell('A4').value).toBe('Total equity');
    expect(ws.getRow(4).font.bold).toBe(true);
    expect(ws.getCell('A5').value).toBe('Total');
    expect(ws.getCell('E5').value).toBe(5999873.4568);
    expect(ws.getRow(5).font.bold).toBe(true);
    expect(ws.getColumn(1).width).toBeGreaterThanOrEqual('Beta, "Mills" — Ltd'.length);
    expect(ws.rowCount).toBe(5);

    expect(wb.getWorksheet('Account A - Debt').rowCount).toBe(1);
    const about = wb.getWorksheet('About');
    expect(about.getCell('B1').value).toBe('Sample holdings');
    expect(about.getColumn(2).values).toContain('Meridian Family');
  });

  it('types cells and keeps sheet names legal and unique', () => {
    expect(cellValue('12.50', 'money')).toBe(12.5);
    expect(cellValue(null, 'money')).toBeNull();
    expect(cellValue('n/a', 'money')).toBe('n/a');
    expect(cellValue('2025-03-31', 'date')).toEqual(new Date('2025-03-31T00:00:00Z'));
    expect(cellValue('Alpha', 'text')).toBe('Alpha');
    const used = new Set();
    expect(sheetName('A/B: holdings [all]', used)).toBe('A B holdings all');
    expect(sheetName('A/B: holdings [all]', used)).toBe('A B holdings all 2');
    expect(sheetName('x'.repeat(40), used)).toHaveLength(31);
    expect(sheetName('', used)).toBe('Report');
  });
});

describe('PDF export', () => {
  it('produces a PDF with at least one page, landscape for wide tables', async () => {
    const buffer = await renderPdf(result, { firmName: 'Sample Capital Advisors', footer: 'For the addressee only.' });
    expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(buffer.subarray(-6).toString('latin1')).toContain('%%EOF');
    expect(pdfPageCount(buffer)).toBe(1);
    expect(layoutOf(result)).toBe('landscape');
    expect(buffer.toString('latin1')).toMatch(/\/MediaBox \[0 0 841\.89 595\.28\]/);
    expect(layoutOf({ sections: [{ columns: columns.slice(0, 4) }] })).toBe('portrait');
  });

  it('breaks long tables across pages and merges several reports into one document', async () => {
    const many = { ...result, sections: [{ ...result.sections[0], rows: Array.from({ length: 150 }, (_, i) => ({ ...result.sections[0].rows[0], security_name: `Security ${i + 1}` })) }] };
    const long = await renderPdf(many);
    expect(pdfPageCount(long)).toBeGreaterThanOrEqual(4);
    const merged = await renderPdf([result, many, { ...result, sections: [] }]);
    expect(pdfPageCount(merged)).toBe(1 + pdfPageCount(long) + 1);
  });

  it('replaces characters the standard fonts cannot draw', () => {
    expect(pdfSafe('Beta — Mills ₹5 “quoted”…\nnext')).toBe('Beta - Mills Rs 5 "quoted"... next');
    expect(pdfSafe('नमस्ते')).toBe('??????');
    expect(pdfSafe(null)).toBe('');
  });
});

describe('exportReport', () => {
  it('dispatches by format and names the file', async () => {
    expect((await exportReport(result, 'pdf')).subarray(0, 4).toString()).toBe('%PDF');
    expect((await exportReport(result, 'csv')).toString('utf8')).toContain('Sample holdings');
    expect((await exportReport(result, 'xlsx')).subarray(0, 2).toString()).toBe('PK');
    await expect(exportReport(result, 'docx')).rejects.toMatchObject({ status: 400 });
    await expect(exportReport([result, result], 'csv')).rejects.toMatchObject({ status: 400 });
    expect(fileName(result, 'pdf')).toBe('sample-holdings_meridian-family_2025-03-31.pdf');
    expect(fileName({ ...result, params: {}, coverage_label: null }, 'xlsx')).toBe('sample-holdings_2025-04-01.xlsx');
  });
});
