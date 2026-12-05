// Reading another system's export: find the heading row, map its columns to the fields of a dataset and turn
// the rows into typed records, putting up with the usual quirks of report exports (title lines above the
// headings, blank lines, headings repeated on every page, subtotal and total lines, thousands separators,
// negative numbers in brackets, dd/mm/yyyy and dd-Mon-yyyy dates).

import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { badRequest } from '../../http.js';
import { sniffType, looksLikeText } from '../../lib/safeCell.js';
import { detectDelimiter, FILE_LIMITS, inspectXlsxContainer } from '../imports/files.js';
import { normalizeHeader, parseDate, parseNumber } from '../imports/parse.js';

export const MAX_ROWS = 50000;
const HEADER_SEARCH_ROWS = 40;
const TOTAL_WORDS = /^(sub\s*-?\s*total|grand\s+total|total|totals|net\s+total|sum|closing\s+balance|opening\s+balance|page\s+\d+)\b/i;

const text = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.result !== undefined) return text(v.result); // formula cell: its cached value
    if (v.text !== undefined) return String(v.text);
    if (Array.isArray(v.richText)) return v.richText.map((p) => p.text).join('');
    if (v.error) return '';
    return '';
  }
  return String(v);
};

/** Bytes of a CSV or XLSX file -> { rows: string[][], sheet, sheets }. The content decides the format, never the name. */
export async function readMatrix(buffer, { sheet = null } = {}) {
  if (!buffer?.length) throw badRequest('The file is empty', [{ path: 'file', message: 'Empty' }]);
  const kind = sniffType(buffer);
  if (kind === 'zip') {
    inspectXlsxContainer(buffer);
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer);
    } catch {
      throw badRequest('This workbook could not be read. Save it again as .xlsx or .csv and upload it again.', [{ path: 'file', message: 'Unreadable' }]);
    }
    const sheets = wb.worksheets.map((w) => w.name);
    const ws = sheet ? wb.worksheets.find((w) => w.name.trim().toLowerCase() === String(sheet).trim().toLowerCase()) : wb.worksheets[0];
    if (!ws) throw badRequest(sheet ? `The workbook has no sheet called "${String(sheet).slice(0, 40)}"` : 'The workbook has no sheets', [{ path: 'sheet', message: 'Not found' }]);
    if (ws.rowCount > MAX_ROWS * 2) throw badRequest(`The sheet has more than ${MAX_ROWS} rows. Split it and upload the parts.`, [{ path: 'file', message: 'Too many rows' }]);
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      const cells = [];
      const width = Math.min(row.cellCount, FILE_LIMITS.columns * 2);
      for (let c = 1; c <= width; c += 1) cells.push(text(row.getCell(c).value).trim());
      rows[n - 1] = cells;
    });
    for (let i = 0; i < rows.length; i += 1) rows[i] ??= [];
    return { rows, sheet: ws.name, sheets };
  }
  if (kind || !looksLikeText(buffer)) throw badRequest('This file is not a CSV or an Excel workbook. Save it as .csv or .xlsx and upload it again.', [{ path: 'file', message: 'Unsupported format' }]);
  const body = buffer.toString('utf8').replace(/^﻿/, '');
  let rows;
  try {
    rows = parse(body, { delimiter: detectDelimiter(body), relax_column_count: true, relax_quotes: true, skip_empty_lines: false });
  } catch {
    throw badRequest('This file could not be read as CSV. Check that it is a plain text export.', [{ path: 'file', message: 'Unreadable' }]);
  }
  if (rows.length > MAX_ROWS * 2) throw badRequest(`The file has more than ${MAX_ROWS} rows. Split it and upload the parts.`, [{ path: 'file', message: 'Too many rows' }]);
  return { rows: rows.map((r) => r.map((c) => String(c ?? '').trim())), sheet: null, sheets: [] };
}

const norm = (h) => normalizeHeader(h);

/** Map of normalised heading -> field name for a dataset (its own names, labels and synonyms). */
function synonymIndex(dataset) {
  const index = new Map();
  for (const f of dataset.fields) for (const s of [f.name, f.label, ...(f.synonyms ?? [])]) index.set(norm(s), f.name);
  return index;
}

/**
 * Find the heading row: the row among the first 40 with the most cells that name a field of the dataset
 * (or, with an explicit mapping, the most cells that are headings named in the mapping).
 * @returns index of the row, or -1
 */
export function findHeaderRow(rows, dataset, mapping = null) {
  const index = synonymIndex(dataset);
  const mapped = mapping ? new Set(Object.values(mapping).filter(Boolean).map(norm)) : null;
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < Math.min(rows.length, HEADER_SEARCH_ROWS); i += 1) {
    const cells = rows[i].filter((c) => c !== '');
    const score = cells.filter((c) => (mapped ? mapped.has(norm(c)) : index.has(norm(c)))).length;
    if (score > bestScore) { best = i; bestScore = score; }
  }
  return bestScore >= (mapped ? 1 : 2) ? best : -1;
}

/** Suggest field -> heading from the headings alone. */
export function suggestMapping(headers, dataset) {
  const index = synonymIndex(dataset);
  const mapping = {};
  for (const h of headers) {
    const field = index.get(norm(h));
    if (field && !mapping[field]) mapping[field] = h;
  }
  return mapping;
}

function parseCell(field, raw, options) {
  if (raw === '' || raw === null || raw === undefined) return null;
  if (field.type === 'date') return parseDate(raw);
  if (field.type === 'number' || field.type === 'percent') {
    let n = parseNumber(raw);
    if (n !== null && field.negate && options?.[field.negate]) n = n.startsWith('-') ? n.slice(1) : (n === '0' ? n : `-${n}`);
    return n;
  }
  return String(raw).trim().slice(0, 500);
}

/**
 * Turn a matrix into records of a dataset.
 * @param mapping { field: heading } (missing fields fall back to the suggestion from the headings)
 * @param options { header_row (1-based, optional), ...dataset options }
 * @returns { header_row, headers, mapping, records: [{ row_no, ...fields, _raw }], skipped: [{ row_no, reason }], errors: [{ row_no, field, message }], unmapped_required: [field] }
 */
export function parseDataset(rows, dataset, mapping = null, options = {}) {
  const explicit = Number.isInteger(options.header_row) && options.header_row >= 1 && options.header_row <= rows.length ? options.header_row - 1 : null;
  const headerIndex = explicit ?? findHeaderRow(rows, dataset, mapping);
  if (headerIndex < 0) {
    throw badRequest(`No heading row was found. A ${dataset.label.toLowerCase()} file needs headings such as: ${dataset.fields.filter((f) => f.required).map((f) => f.label).join(', ')}.`,
      [{ path: 'file', message: 'No headings' }]);
  }
  const headers = rows[headerIndex].map((h, i) => (h === '' ? `Column ${i + 1}` : h.slice(0, 120)));
  const finalMapping = { ...suggestMapping(headers, dataset), ...Object.fromEntries(Object.entries(mapping ?? {}).filter(([k, v]) => v && dataset.fields.some((f) => f.name === k))) };
  const column = {};
  for (const [field, heading] of Object.entries(finalMapping)) {
    const at = headers.findIndex((h) => norm(h) === norm(heading));
    if (at >= 0) column[field] = at; else delete finalMapping[field];
  }
  const unmappedRequired = dataset.fields.filter((f) => f.required && column[f.name] === undefined).map((f) => f.name);
  const headerKey = rows[headerIndex].map(norm).join('|');
  const records = [];
  const skipped = [];
  const errors = [];
  const keyFields = dataset.fields.filter((f) => f.key);
  for (let i = headerIndex + 1; i < rows.length; i += 1) {
    const cells = rows[i] ?? [];
    const rowNo = i + 1;
    if (!cells.some((c) => c !== '')) continue; // blank line
    if (cells.map(norm).join('|') === headerKey) { skipped.push({ row_no: rowNo, reason: 'Repeated heading row' }); continue; }
    const first = cells.find((c) => c !== '') ?? '';
    if (TOTAL_WORDS.test(first) || cells.some((c) => /^(sub\s*-?\s*total|grand\s+total|total)\s*:?$/i.test(c))) { skipped.push({ row_no: rowNo, reason: 'Total or subtotal row' }); continue; }
    const record = { row_no: rowNo };
    let bad = false;
    for (const f of dataset.fields) {
      const at = column[f.name];
      const raw = at === undefined ? '' : (cells[at] ?? '');
      try {
        record[f.name] = parseCell(f, raw, options);
      } catch (err) {
        record[f.name] = null;
        errors.push({ row_no: rowNo, field: f.name, message: String(err.message).slice(0, 200) });
        bad = true;
      }
    }
    // A line with none of the identifying fields is a subtotal, a section heading or a footer note.
    if (keyFields.length && keyFields.every((f) => record[f.name] === null)) { skipped.push({ row_no: rowNo, reason: 'No identifying fields (section heading, subtotal or note)' }); errors.splice(0, errors.length, ...errors.filter((e) => e.row_no !== rowNo)); continue; }
    const missing = dataset.fields.filter((f) => f.required && column[f.name] !== undefined && record[f.name] === null && !errors.some((e) => e.row_no === rowNo && e.field === f.name));
    for (const f of missing) { errors.push({ row_no: rowNo, field: f.name, message: `${f.label} is missing` }); bad = true; }
    record._raw = Object.fromEntries(headers.map((h, j) => [h, cells[j] ?? '']).filter(([, v]) => v !== ''));
    record._bad = bad;
    records.push(record);
    if (records.length > MAX_ROWS) throw badRequest(`The file has more than ${MAX_ROWS} data rows. Split it and upload the parts.`, [{ path: 'file', message: 'Too many rows' }]);
  }
  return { header_row: headerIndex + 1, headers, mapping: finalMapping, records, skipped, errors, unmapped_required: unmappedRequired };
}
