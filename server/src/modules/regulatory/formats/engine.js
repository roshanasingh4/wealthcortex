// Turns a template definition and the figures for a period into a filled document, and a document into files.
// Nothing here knows any particular format: layouts live in templates/, figures come from data/.

import ExcelJS from 'exceljs';
import { stringify } from 'csv-stringify/sync';
import { D, Decimal } from '../../../lib/money.js';
import { safeCell } from '../../../lib/safeCell.js';
import { toUnit } from './calc.js';
import { REVIEW_LINE, VERIFICATION_LEVELS } from './templates/index.js';

const NUMERIC = ['amount', 'count', 'percent', 'ratio', 'days', 'quantity', 'price'];
const DECIMALS = { count: 0, percent: 2, ratio: 4, days: 1, quantity: 4, price: 4 };
const fill = (text, vars) => (typeof text === 'string' ? text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k]))) : text);
export const displayDate = (iso) => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso ?? '');

function cell(value, type, unit, decimals) {
  if (type === 'serial') return value ?? '';
  if (type === 'date') return displayDate(value);
  if (!NUMERIC.includes(type)) return value === null || value === undefined ? '' : String(value);
  if (value === null || value === undefined || value === '') return type === 'percent' || type === 'ratio' ? 'NA' : '';
  if (type === 'amount') return toUnit(value, unit, decimals);
  return D(value).toFixed(DECIMALS[type]);
}

/** Group header cells for a list of columns: [{ label, span }] or null when no column is grouped. */
export function groupRow(columns) {
  if (!columns.some((c) => c.group)) return null;
  const out = [];
  for (const c of columns) {
    const last = out[out.length - 1];
    if (last && c.group && last.label === c.group) last.span += 1;
    else out.push({ label: c.group ?? '', span: 1 });
  }
  return out;
}

/**
 * Fill a template with figures.
 * @param data { <table key>: fixed-row tables { <row key>: { <column key>: value } | value }; dynamic tables { rows: [...], total } }
 *   Amounts are rupees (the engine converts to the template's unit); percentages are already in percent.
 * @param vars placeholders for titles and headings ({period_to}, {month}, ...)
 */
export function fillTemplate(template, data, vars = {}) {
  const sheets = template.sheets.map((sheet) => ({
    name: sheet.name, heading: fill(sheet.heading ?? null, vars),
    tables: sheet.tables.map((table) => {
      const unit = table.unit ?? template.unit; const decimals = unit === 'crore' ? 2 : (table.decimals ?? template.decimals ?? 2);
      const columns = table.columns.map((c) => ({ ...c, label: fill(c.label, vars) }));
      const given = data[table.key];
      const rows = [];
      const line = (source, { rowType = null, label = null, serial = null, total = false } = {}) => ({
        total,
        cells: columns.map((c) => {
          const type = c.type === 'serial' || c.type === 'text' || c.type === 'date' ? c.type : (rowType ?? c.type ?? 'text');
          if (c.type === 'serial') return serial ?? '';
          if (c.key === 'label' && label !== null) return label;
          const value = source?.[c.key];
          // a total row leaves a column it does not total empty, rather than "NA"
          if (total && (value === null || value === undefined)) return '';
          return cell(value, type, unit, decimals);
        }),
        types: columns.map((c) => (c.type === 'serial' || c.type === 'text' || c.type === 'date' ? c.type : (rowType ?? c.type ?? 'text'))),
      });
      if (table.dynamic) {
        (given?.rows ?? []).forEach((r, i) => rows.push(line(r, { serial: r._noSerial ? '' : (r._serial ?? i + 1), total: r._style === 'total' })));
        if (table.totalLabel && given?.total) {
          const first = columns.find((c) => c.type !== 'serial');
          rows.push(line({ ...given.total, [first.key]: table.totalLabel }, { total: true, label: first.key === 'label' ? table.totalLabel : null }));
        }
      } else {
        let n = 0;
        for (const r of table.rows) {
          const raw = given?.[r.key];
          const source = raw !== null && typeof raw === 'object' && !Decimal.isDecimal(raw) ? raw : { value: raw };
          if (!r.noSerial) n += 1;
          rows.push(line(source, { rowType: r.type ?? null, label: r.label, serial: r.noSerial ? '' : n, total: !!r.total }));
        }
      }
      return { key: table.key, title: fill(table.title, vars), subtitle: fill(table.subtitle ?? null, vars), groups: groupRow(columns), header: columns.map((c) => c.label), rows, notes: (table.notes ?? []).map((n) => fill(n, vars)), empty: table.dynamic && !rows.length };
    }),
  }));
  return {
    format_code: template.code, name: template.name, template_version: template.version, effective_from: template.effective_from, source: template.source,
    verification: template.verification, verification_label: VERIFICATION_LEVELS[template.verification], verification_note: template.verification_note, known_gaps: template.known_gaps,
    title: fill(template.title, vars), entity: vars.entity ?? null, registration_no: vars.registration_no ?? null, subject: vars.subject ?? null,
    period_from: vars.period_from_iso, period_to: vars.period_to_iso, unit: template.unit, sheets,
  };
}

/** The lines of the "About this file" sheet and of the foot of the CSV. */
export function aboutLines(doc, meta = {}) {
  return [
    ['Format', doc.name], ['Template version', `${doc.template_version} (effective from ${displayDate(doc.effective_from)})`],
    ['Source', `${doc.source.title}. ${doc.source.reference}, ${displayDate(doc.source.date)}`], ['Verification', `${doc.verification_label}. ${doc.verification_note}`],
    ...doc.known_gaps.map((g, i) => [i === 0 ? 'Known gaps' : '', g]),
    ['Period', `${displayDate(doc.period_from)} to ${displayDate(doc.period_to)}`], ...(meta.generated_by ? [['Generated by', meta.generated_by]] : []), ...(meta.generated_at ? [['Generated at', meta.generated_at]] : []),
    ['Review', REVIEW_LINE],
  ];
}

const isNumber = (v) => typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v);
const numFmt = (v) => { const dp = v.includes('.') ? v.split('.')[1].length : 0; return dp ? `#,##0.${'0'.repeat(dp)}` : '#,##0'; };

/** The document as an Excel workbook: one worksheet per sheet of the layout, then "About this file". */
export async function toXlsx(doc, meta = {}) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(meta.generated_at ?? Date.now());
  const bold = { bold: true };
  const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  const used = new Set();
  doc.sheets.forEach((sheet, index) => {
    let name = sheet.name.replace(/[\\/*?:[\]]/g, ' ').slice(0, 31);
    while (used.has(name)) name = `${name.slice(0, 28)} ${used.size}`;
    used.add(name);
    const ws = wb.addWorksheet(name);
    const add = (values, font) => { const row = ws.addRow(values.map((v) => (typeof v === 'string' ? safeCell(v) : v))); if (font) row.font = font; return row; };
    if (index === 0) {
      add([doc.title], { bold: true, size: 13 });
      if (doc.entity) add([doc.entity]);
      if (doc.registration_no) add([`Registration number: ${doc.registration_no}`]);
      if (doc.subject) add([doc.subject]);
      ws.addRow([]);
    }
    if (sheet.heading) { add([sheet.heading], { bold: true, size: 12 }); ws.addRow([]); }
    for (const t of sheet.tables) {
      add([t.title], bold);
      if (t.subtitle) add([t.subtitle]);
      if (t.groups) {
        const row = ws.addRow([]);
        let col = 1;
        for (const g of t.groups) {
          row.getCell(col).value = safeCell(g.label);
          if (g.span > 1) ws.mergeCells(row.number, col, row.number, col + g.span - 1);
          for (let c = col; c < col + g.span; c += 1) { row.getCell(c).border = border; row.getCell(c).font = bold; row.getCell(c).alignment = { horizontal: 'center', wrapText: true }; }
          col += g.span;
        }
      }
      const head = add(t.header, bold);
      head.eachCell((c) => { c.border = border; c.alignment = { wrapText: true, vertical: 'top' }; });
      for (const r of t.rows) {
        const row = ws.addRow(r.cells.map((v, i) => (NUMERIC.includes(r.types[i]) && isNumber(v) ? Number(v) : (typeof v === 'string' ? safeCell(v) : v))));
        r.cells.forEach((v, i) => { const c = row.getCell(i + 1); c.border = border; if (NUMERIC.includes(r.types[i]) && isNumber(v)) c.numFmt = numFmt(v); });
        if (r.total) row.font = bold;
      }
      for (const n of t.notes) add([n], { italic: true });
      ws.addRow([]);
    }
    ws.columns.forEach((c, i) => { c.width = i === 0 ? 14 : 22; });
    if (ws.columns.length > 1) ws.getColumn(2).width = 44;
  });
  const about = wb.addWorksheet('About this file');
  for (const line of aboutLines(doc, meta)) about.addRow(line.map((v) => safeCell(String(v))));
  about.getColumn(1).width = 22; about.getColumn(2).width = 120;
  about.getColumn(1).font = bold;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** The document as one CSV file: every table in the order of the layout, each under its sheet name and title. */
export function toCsv(doc, meta = {}) {
  const lines = [[doc.title]];
  if (doc.entity) lines.push([doc.entity]);
  if (doc.registration_no) lines.push([`Registration number: ${doc.registration_no}`]);
  if (doc.subject) lines.push([doc.subject]);
  for (const sheet of doc.sheets) {
    lines.push([], [`Sheet: ${sheet.name}`]);
    if (sheet.heading) lines.push([sheet.heading]);
    for (const t of sheet.tables) {
      lines.push([], [t.title]);
      if (t.subtitle) lines.push([t.subtitle]);
      if (t.groups) lines.push(t.groups.flatMap((g) => [g.label, ...Array(g.span - 1).fill('')]));
      lines.push(t.header);
      for (const r of t.rows) lines.push(r.cells);
      for (const n of t.notes) lines.push([n]);
    }
  }
  lines.push([], ['About this file'], ...aboutLines(doc, meta));
  return Buffer.from(`﻿${stringify(lines.map((l) => l.map((v) => (typeof v === 'string' ? safeCell(v) : v))))}`, 'utf8');
}
