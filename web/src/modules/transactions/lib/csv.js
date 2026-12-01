// CSV built in the browser from rows already on screen.

// Spreadsheet formula injection. Excel, LibreOffice and Google Sheets run a text cell that
// starts with = + - @ (or a tab or carriage return) as a formula when the file is opened or
// the text is pasted. Such cells get a leading apostrophe, which a spreadsheet shows as
// plain text. Plain numbers ("-1250.50", "+3", "1e5") are left alone so they stay numbers.
// The same rule as the server's exports (server/src/lib/safeCell.js).
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DANGEROUS_START = /^[=+\-@\t\r\n]/;

/** Text that is safe in a spreadsheet cell: a would-be formula gets a leading apostrophe. */
export function safeCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!DANGEROUS_START.test(text)) return text;
  if (PLAIN_NUMBER.test(text.trim()) && !/^[\t\r\n]/.test(text)) return text;
  return `'${text}`;
}

/** One CSV cell: neutralised, then quoted when it holds a comma, a quote or a line break. */
export function cell(value) {
  const text = safeCell(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows of cells as tab-separated text for the clipboard ("Copy for a spreadsheet"). */
export function toTsv(lines) {
  return lines.map((line) => line.map((c) => safeCell(c).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
}

/**
 * toCsv([{ key, label }], rows, extraLines?) -> text. Values are written raw (unformatted
 * decimals and ISO dates) so a spreadsheet reads them as numbers and dates.
 * `extraLines` are arrays of cells appended after the rows (totals).
 */
export function toCsv(columns, rows, extraLines = []) {
  const lines = [columns.map((c) => cell(c.label)).join(',')];
  for (const row of rows || []) lines.push(columns.map((c) => cell(typeof c.value === 'function' ? c.value(row) : row[c.key])).join(','));
  for (const line of extraLines) lines.push(line.map(cell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** Hands the text to the browser as a file download. */
export function saveCsv(filename, text) {
  const blob = new Blob([`﻿${text}`], { type: 'text/csv;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
