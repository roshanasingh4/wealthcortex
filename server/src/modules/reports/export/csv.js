import { formatDatesInText } from '../format.js';
import { stringify } from 'csv-stringify/sync';
import { safeRows } from '../../../lib/safeCell.js';
import { formatDateTime, labelledTotals, plainCell } from '../format.js';

export const sectionTitle = (s) => formatDatesInText([s.group, s.title].filter(Boolean).join(' - '));

/**
 * One CSV file for the whole report. Sections follow each other, each introduced by a title row.
 * Values are plain (no digit grouping, ISO dates) so the file can be read back by a program.
 */
export function renderCsv(result) {
  const out = [[result.title]];
  if (result.subtitle) out.push([formatDatesInText(result.subtitle)]);
  if (result.coverage_label) out.push(['Coverage', result.coverage_label]);
  out.push(['Generated', formatDateTime(result.generated_at)]);
  for (const s of result.sections) {
    out.push([]);
    const title = sectionTitle(s);
    if (title) out.push([title]);
    out.push(s.columns.map((c) => c.label));
    for (const row of s.rows) out.push(s.columns.map((c) => plainCell(row[c.key], c.type)));
    const totals = labelledTotals(s);
    if (totals) out.push(s.columns.map((c) => plainCell(totals[c.key], c.type)));
  }
  if (result.notes?.length) {
    out.push([]);
    for (const n of result.notes) out.push([n]);
  }
  // Names, narrations and notes are typed by people (and loaded from files). Any cell a spreadsheet would run as
  // a formula gets a leading apostrophe; plain numbers, negative ones included, are left as they are.
  // A leading BOM makes spreadsheet programs read the file as UTF-8.
  return Buffer.from(`﻿${stringify(safeRows(out))}`, 'utf8');
}
