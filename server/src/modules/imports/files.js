// Reading uploaded files into headings and rows of text. CSV (any of , ; tab |) and XLSX.
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { badRequest } from '../../http.js';
import { Decimal } from '../../lib/money.js';

const DELIMITERS = [',', ';', '\t', '|'];

/** The delimiter that splits the first non-empty line into the most fields (quotes respected). */
export function detectDelimiter(text) {
  const line = text.replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  let best = ',';
  let bestCount = 0;
  for (const d of DELIMITERS) {
    let count = 0;
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) count++;
    }
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

function tidy(records) {
  // Row numbers are the spreadsheet's: the heading row is 1, the first data row 2.
  let headerIndex = records.findIndex((r) => r.some((c) => c !== ''));
  if (headerIndex < 0) headerIndex = 0;
  const rawHeaders = (records[headerIndex] || []).map((h) => String(h ?? '').trim());
  let width = rawHeaders.length;
  while (width > 0 && rawHeaders[width - 1] === '') width--;
  const seen = new Map();
  const headers = rawHeaders.slice(0, width).map((h, i) => {
    let name = h || `Column ${i + 1}`;
    const n = (seen.get(name.toLowerCase()) || 0) + 1;
    seen.set(name.toLowerCase(), n);
    if (n > 1) name = `${name} (${n})`;
    return name;
  });
  const rows = [];
  for (let i = headerIndex + 1; i < records.length; i++) {
    const cells = records[i];
    if (!cells || !cells.some((c) => c !== '' && c !== null && c !== undefined)) continue;
    const raw = {};
    headers.forEach((h, j) => {
      raw[h] = cells[j] === null || cells[j] === undefined ? '' : String(cells[j]).trim();
    });
    rows.push({ row_no: i + 1, raw });
  }
  return { headers, rows };
}

/** Parse CSV text or bytes. Returns { headers, rows: [{ row_no, raw: { heading: text } }], delimiter }. */
export function readCsv(input, { delimiter } = {}) {
  const text = (Buffer.isBuffer(input) ? input.toString('utf8') : String(input)).replace(/^﻿/, '');
  const d = delimiter || detectDelimiter(text);
  let records;
  try {
    records = parse(text, { delimiter: d, relax_column_count: true, skip_empty_lines: false, relax_quotes: true });
  } catch (err) {
    throw badRequest(`This file could not be read as CSV: ${err.message}`, [{ path: 'file', message: err.message }]);
  }
  return { ...tidy(records.map((r) => r.map((c) => (c ?? '').trim()))), delimiter: d };
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  if (typeof value === 'number') return Number.isFinite(value) ? new Decimal(value).toDecimalPlaces(10).toFixed() : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') {
    if ('result' in value) return cellText(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((t) => t.text).join('');
    if ('text' in value) return cellText(value.text);
    if ('error' in value) return '';
    if ('formula' in value || 'sharedFormula' in value) return '';
  }
  return String(value);
}

/** Parse an XLSX workbook: the named sheet, or the first one. Returns { headers, rows, sheet }. */
export async function readXlsx(buffer, { sheet } = {}) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (err) {
    throw badRequest('This file could not be read as an Excel workbook. Save it as .xlsx or .csv and upload it again.', [{ path: 'file', message: err.message }]);
  }
  const ws = sheet ? wb.worksheets.find((w) => w.name.trim().toLowerCase() === String(sheet).trim().toLowerCase()) : wb.worksheets[0];
  if (!ws) {
    const names = wb.worksheets.map((w) => w.name).join(', ');
    throw badRequest(sheet ? `The workbook has no sheet called "${sheet}". It has: ${names}` : 'The workbook has no sheets', [{ path: 'sheet', message: 'Not found' }]);
  }
  const records = [];
  ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const cells = [];
    for (let c = 1; c <= row.cellCount; c++) cells.push(cellText(row.getCell(c).value).trim());
    records[rowNumber - 1] = cells;
  });
  for (let i = 0; i < records.length; i++) records[i] ??= [];
  return { ...tidy(records), sheet: ws.name };
}

/** Read an uploaded file by its name and content. */
export async function readFile(buffer, fileName = '', options = {}) {
  if (!buffer || !buffer.length) throw badRequest('The file is empty', [{ path: 'file', message: 'Empty' }]);
  const name = String(fileName).toLowerCase();
  const zip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (name.endsWith('.xls') && !zip) {
    throw badRequest('Old .xls workbooks are not supported. Save the file as .xlsx or .csv and upload it again.', [{ path: 'file', message: 'Unsupported format' }]);
  }
  const out = zip || name.endsWith('.xlsx') ? await readXlsx(buffer, options) : readCsv(buffer, options);
  if (!out.headers.length) throw badRequest('The file has no heading row', [{ path: 'file', message: 'No headings' }]);
  return out;
}
