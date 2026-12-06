import { formatDatesInText } from '../format.js';
import ExcelJS from 'exceljs';
import { safeCell } from '../../../lib/safeCell.js';
import { formatDateTime, isBlank, labelledTotals } from '../format.js';
import { sectionTitle } from './csv.js';

const NUM_FMT = { money: '#,##0.00', quantity: '#,##0.####', price: '#,##0.00##', percent: '0.00"%"', integer: '#,##0', date: 'dd mmm yyyy' };
const NUMERIC = ['money', 'quantity', 'price', 'percent', 'integer'];

const PLAIN_NUMBER = /^-?(\d+(\.\d*)?|\.\d+)(e[+-]?\d{1,3})?$/i;
/** Text for a text cell: never an object (exceljs writes { formula } objects as formulas), never a formula. */
const text = (value) => safeCell(typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value));

/**
 * A typed cell value: real numbers for numeric columns (so negative figures stay figures), a Date (UTC midnight)
 * for dates, and text otherwise. Whatever is not a plain number or date is written as text through safeCell.
 */
export function cellValue(value, type) {
  if (isBlank(value)) return null;
  if (NUMERIC.includes(type)) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : text(value);
    const s = typeof value === 'string' ? value.trim() : null;
    return s !== null && s.length <= 80 && PLAIN_NUMBER.test(s) && Number.isFinite(Number(s)) ? Number(s) : text(value);
  }
  if (type === 'date' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    if (!Number.isNaN(date.getTime())) return date;
  }
  if (type === 'date' && value instanceof Date && !Number.isNaN(value.getTime())) return value;
  return text(value);
}

/** Sheet names: at most 31 characters, none of []:*?/\ and unique within the workbook. */
export function sheetName(title, used) {
  const base = (String(title || 'Report').replace(/[[\]:*?/\\]/g, ' ').replace(/^[\s=+\-@']+/, '').replace(/\s+/g, ' ').trim() || 'Report').slice(0, 31);
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i += 1) name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
  used.add(name.toLowerCase());
  return name;
}

/**
 * One sheet per section: bold frozen header row, typed cells with number formats, a bold totals row and
 * column widths fitted to the content. A last "About" sheet carries the title, coverage, parameters and footnotes.
 */
export async function renderXlsx(result) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(result.generated_at);
  const used = new Set(['about']);
  const sections = result.sections.length ? result.sections : [{ title: result.title, columns: [{ key: 'empty', label: 'No data', type: 'text' }], rows: [], totals: null }];
  for (const s of sections) {
    const ws = wb.addWorksheet(sheetName(sectionTitle(s) || result.title, used), { views: [{ state: 'frozen', ySplit: 1 }] });
    const widths = s.columns.map((c) => String(c.label).length);
    const fit = (i, v) => { if (v !== null) widths[i] = Math.max(widths[i], v instanceof Date ? 11 : typeof v === 'number' ? v.toFixed(2).length + 3 : String(v).length); };
    const header = ws.addRow(s.columns.map((c) => text(c.label)));
    header.font = { bold: true };
    header.eachCell((cell, n) => {
      cell.border = { bottom: { style: 'thin' } };
      if (NUMERIC.includes(s.columns[n - 1].type)) cell.alignment = { horizontal: 'right' };
    });
    const write = (source, bold) => {
      const values = s.columns.map((c) => cellValue(source[c.key], c.type));
      const row = ws.addRow(values);
      values.forEach((v, i) => {
        fit(i, v);
        const fmt = NUM_FMT[s.columns[i].type];
        if (fmt && (typeof v === 'number' || v instanceof Date)) row.getCell(i + 1).numFmt = fmt;
      });
      if (bold) row.font = { bold: true };
      return row;
    };
    for (const r of s.rows) write(r, r._style === 'heading' || r._style === 'subtotal');
    const totals = labelledTotals(s);
    if (totals) {
      const row = write(totals, true);
      row.eachCell((cell) => { cell.border = { top: { style: 'thin' }, bottom: { style: 'double' } }; });
    }
    ws.columns.forEach((column, i) => { column.width = Math.min(60, Math.max(8, (widths[i] ?? 8) + 2)); });
  }
  const about = wb.addWorksheet('About');
  about.addRow(['Report', text(result.title)]).font = { bold: true };
  if (result.subtitle) about.addRow(['Period', text(formatDatesInText(result.subtitle))]);
  if (result.coverage_label) about.addRow(['Coverage', text(result.coverage_label)]);
  about.addRow(['Generated', formatDateTime(result.generated_at)]);
  for (const [k, v] of Object.entries(result.params || {})) if (!isBlank(v)) about.addRow([`Parameter: ${k}`, text(v)]);
  for (const n of result.notes || []) about.addRow(['Note', text(n)]);
  about.getColumn(1).width = 28;
  about.getColumn(2).width = 70;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
