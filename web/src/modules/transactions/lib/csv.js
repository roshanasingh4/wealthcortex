// CSV built in the browser from rows already on screen.

function cell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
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
