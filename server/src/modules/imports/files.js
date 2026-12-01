// Reading uploaded files into headings and rows of text. CSV (any of , ; tab |) and XLSX.
import zlib from 'node:zlib';
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { badRequest } from '../../http.js';
import { Decimal } from '../../lib/money.js';
import { looksLikeText, sniffType } from '../../lib/safeCell.js';

export const DELIMITERS = [',', ';', '\t', '|'];

// What one uploaded file may hold. A file past any of these is refused before its rows are validated or stored.
export const FILE_LIMITS = Object.freeze({
  rows: 50000, // data rows
  columns: 200,
  cells: 2000000, // rows x columns actually present
  cellLength: 2000, // characters in one cell
  headerLength: 200,
  xlsxEntries: 2000, // files inside the workbook's zip
  xlsxInflatedBytes: 100 * 1024 * 1024, // the whole workbook once decompressed
});

const tooBig = (message) => badRequest(message, [{ path: 'file', message: 'Too large' }]);
const n = (v) => v.toLocaleString('en-US');
const TOO_MANY_ROWS = `The file has more than ${n(FILE_LIMITS.rows)} rows. Split it into smaller files and upload them one by one.`;
const TOO_MANY_COLUMNS = `The file has more than ${FILE_LIMITS.columns} columns`;
const TOO_MANY_CELLS = `The file has more than ${n(FILE_LIMITS.cells)} cells. Split it into smaller files and upload them one by one.`;
const cellTooLong = (rowNo) => tooBig(`Row ${rowNo} has a cell longer than ${n(FILE_LIMITS.cellLength)} characters`);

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
  if (width > FILE_LIMITS.columns) throw tooBig(TOO_MANY_COLUMNS);
  const seen = new Map();
  const headers = rawHeaders.slice(0, width).map((h, i) => {
    // Control characters never belong in a heading, and a heading is a key of plain objects from here on:
    // one named like a built-in property of every object (constructor, __proto__, toString...) is renamed.
    let name = h.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, FILE_LIMITS.headerLength) || `Column ${i + 1}`;
    if (name in Object.prototype) name = `${name} (column)`;
    const n = (seen.get(name.toLowerCase()) || 0) + 1;
    seen.set(name.toLowerCase(), n);
    if (n > 1) name = `${name} (${n})`;
    return name;
  });
  const rows = [];
  for (let i = headerIndex + 1; i < records.length; i++) {
    const cells = records[i];
    if (!cells || !cells.some((c) => c !== '' && c !== null && c !== undefined)) continue;
    if (rows.length >= FILE_LIMITS.rows) throw tooBig(TOO_MANY_ROWS);
    const raw = {};
    headers.forEach((h, j) => {
      const value = cells[j] === null || cells[j] === undefined ? '' : String(cells[j]).trim();
      if (value.length > FILE_LIMITS.cellLength) throw cellTooLong(i + 1);
      raw[h] = value;
    });
    rows.push({ row_no: i + 1, raw });
  }
  return { headers, rows };
}

const notText = () => badRequest('This file is not a CSV or an Excel workbook. Save it as .csv or .xlsx and upload it again.', [{ path: 'file', message: 'Unsupported format' }]);

/** Parse CSV text or bytes. Returns { headers, rows: [{ row_no, raw: { heading: text } }], delimiter }. */
export function readCsv(input, { delimiter } = {}) {
  if (Buffer.isBuffer(input) && !looksLikeText(input)) throw notText();
  const text = (Buffer.isBuffer(input) ? input.toString('utf8') : String(input)).replace(/^﻿/, '');
  const d = DELIMITERS.includes(delimiter) ? delimiter : detectDelimiter(text);
  let records;
  let cells = 0;
  try {
    records = parse(text, {
      delimiter: d, relax_column_count: true, skip_empty_lines: false, relax_quotes: true,
      // Stop reading as soon as the file is past a limit, instead of building all of it in memory first.
      max_record_size: FILE_LIMITS.columns * (FILE_LIMITS.cellLength + 8),
      on_record(record, info) {
        if (record.length > FILE_LIMITS.columns * 2) throw tooBig(TOO_MANY_COLUMNS);
        cells += record.length;
        if (cells > FILE_LIMITS.cells) throw tooBig(TOO_MANY_CELLS);
        // Blank lines are skipped by tidy(), so the exact row limit is applied there; this one only stops runaways.
        if (info.records > FILE_LIMITS.rows * 4) throw tooBig(TOO_MANY_ROWS);
        return record;
      },
    });
  } catch (err) {
    if (err?.status) throw err;
    if (err?.code === 'CSV_MAX_RECORD_SIZE') throw tooBig('A row of the file is too long to be read. Check that the file is a CSV with one record per line.');
    const message = String(err.message).slice(0, 300);
    throw badRequest(`This file could not be read as CSV: ${message}`, [{ path: 'file', message }]);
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

const NOT_A_WORKBOOK = 'This file could not be read as an Excel workbook. Save it as .xlsx or .csv and upload it again.';
const notWorkbook = (reason) => badRequest(NOT_A_WORKBOOK, [{ path: 'file', message: reason }]);

function countOf(haystack, needle, limit) {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) if (++count > limit) break;
  return count;
}

/**
 * Check a workbook's zip container before any spreadsheet library sees it (zip bombs, huge sheets).
 *
 * Every entry is decompressed here with a hard output limit, so the size counted is what the data really
 * inflates to, not what the zip headers claim. Refused: more than FILE_LIMITS.xlsxEntries entries, more than
 * FILE_LIMITS.xlsxInflatedBytes in total, encrypted or Zip64 archives, compression methods other than stored and
 * deflate, entries that run outside the file, and any worksheet with more rows or cells than an import may hold.
 * Returns { entries, inflatedBytes }.
 */
export function inspectXlsxContainer(buffer) {
  if (!Buffer.isBuffer(buffer) || sniffType(buffer) !== 'zip') throw notWorkbook('Not a zip container');
  // End of central directory: the last 22 bytes, or earlier when the archive carries a comment (at most 64 KB).
  let eocd = -1;
  for (let i = buffer.length - 22, stop = Math.max(0, buffer.length - 22 - 0xffff); i >= stop; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw notWorkbook('No zip directory');
  const total = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirStart = buffer.readUInt32LE(eocd + 16);
  if (total === 0xffff || dirStart === 0xffffffff || dirSize === 0xffffffff) throw notWorkbook('Zip64 archives are not supported');
  if (total > FILE_LIMITS.xlsxEntries) throw tooBig('This workbook has too many parts to be read');
  if (dirStart + dirSize > eocd) throw notWorkbook('Damaged zip directory');

  let at = dirStart;
  let budget = FILE_LIMITS.xlsxInflatedBytes;
  const overBudget = () => tooBig(`This workbook is larger than ${FILE_LIMITS.xlsxInflatedBytes / 1024 / 1024} MB once opened. Split it into smaller files and upload them one by one.`);
  for (let i = 0; i < total; i++) {
    if (at + 46 > eocd || buffer.readUInt32LE(at) !== 0x02014b50) throw notWorkbook('Damaged zip directory');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const compressed = buffer.readUInt32LE(at + 20);
    const declared = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw notWorkbook('Password-protected workbooks are not supported');
    if (compressed === 0xffffffff || declared === 0xffffffff || local === 0xffffffff) throw notWorkbook('Zip64 archives are not supported');
    if (method !== 0 && method !== 8) throw notWorkbook('Unsupported compression');
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw notWorkbook('Damaged zip entry');
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (dataStart + compressed > buffer.length) throw notWorkbook('Damaged zip entry');
    const data = buffer.subarray(dataStart, dataStart + compressed);
    let inflated;
    if (method === 0) {
      if (data.length > budget) throw overBudget();
      inflated = data;
    } else {
      try {
        // maxOutputLength makes zlib stop (and throw) instead of producing more than what is left of the budget.
        inflated = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, budget) });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') throw overBudget();
        throw notWorkbook('Damaged zip entry');
      }
      if (inflated.length > budget) throw overBudget();
    }
    budget -= inflated.length;
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) {
      if (countOf(inflated, '<row', FILE_LIMITS.rows + 1000) > FILE_LIMITS.rows + 1000) throw tooBig(TOO_MANY_ROWS);
      if (countOf(inflated, '<c ', FILE_LIMITS.cells) > FILE_LIMITS.cells) throw tooBig(TOO_MANY_CELLS);
    }
  }
  return { entries: total, inflatedBytes: FILE_LIMITS.xlsxInflatedBytes - budget };
}

/** Parse an XLSX workbook: the named sheet, or the first one. Returns { headers, rows, sheet }. */
export async function readXlsx(buffer, { sheet } = {}) {
  inspectXlsxContainer(buffer);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (err) {
    throw notWorkbook(String(err?.message || 'Unreadable').slice(0, 200));
  }
  const ws = sheet ? wb.worksheets.find((w) => w.name.trim().toLowerCase() === String(sheet).trim().toLowerCase()) : wb.worksheets[0];
  if (!ws) {
    const names = wb.worksheets.slice(0, 20).map((w) => String(w.name).slice(0, 40)).join(', ');
    throw badRequest(sheet ? `The workbook has no sheet called "${String(sheet).slice(0, 40)}". It has: ${names}` : 'The workbook has no sheets', [{ path: 'sheet', message: 'Not found' }]);
  }
  // A row far down an otherwise empty sheet would make a huge sparse array; blank rows cost nothing in tidy().
  if (ws.rowCount > FILE_LIMITS.rows * 4) throw tooBig(TOO_MANY_ROWS);
  if (ws.columnCount > FILE_LIMITS.columns * 2) throw tooBig(TOO_MANY_COLUMNS);
  const records = [];
  let count = 0;
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (row.cellCount > FILE_LIMITS.columns * 2) throw tooBig(TOO_MANY_COLUMNS);
    count += row.cellCount;
    if (count > FILE_LIMITS.cells) throw tooBig(TOO_MANY_CELLS);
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
  // The content decides what the file is, never its name: a workbook is a zip, a CSV is plain text, and
  // anything else (old .xls, PDF, images, executables) is refused.
  const kind = sniffType(buffer);
  const zip = kind === 'zip';
  if (kind === 'ole' || (name.endsWith('.xls') && !zip)) {
    throw badRequest('Old .xls workbooks are not supported. Save the file as .xlsx or .csv and upload it again.', [{ path: 'file', message: 'Unsupported format' }]);
  }
  if (kind && !zip) throw notText();
  if (!zip && name.endsWith('.xlsx')) throw notWorkbook('Not a zip container');
  if (!zip && !looksLikeText(buffer)) throw notText();
  const out = zip ? await readXlsx(buffer, options) : readCsv(buffer, options);
  if (!out.headers.length) throw badRequest('The file has no heading row', [{ path: 'file', message: 'No headings' }]);
  return out;
}
