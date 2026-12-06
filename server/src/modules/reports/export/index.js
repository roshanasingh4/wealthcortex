// Exporters: one normalised report result in, one file out.

import { one } from '../../../db.js';
import { badRequest } from '../../../http.js';
import { getParam } from '../../../lib/params.js';
import { slug } from '../format.js';
import { renderCsv } from './csv.js';
import { renderPdf } from './pdf.js';
import { renderXlsx } from './xlsx.js';

export { renderCsv } from './csv.js';
export { renderXlsx } from './xlsx.js';
export { renderPdf, pdfPageCount } from './pdf.js';

export const FORMATS = {
  csv: { ext: 'csv', contentType: 'text/csv; charset=utf-8' },
  xlsx: { ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pdf: { ext: 'pdf', contentType: 'application/pdf' },
};

/** What the PDF prints around the report: the firm's name and the `report_footer` parameter. */
export async function exportContext(db) {
  const firm = await one(db, 'select name from firm order by id limit 1');
  return { firmName: firm?.name ?? '', footer: (await getParam(db, 'report_footer', '')) || '' };
}

/**
 * Rows a file may hold. A PDF or a workbook is built whole in memory (measured at 2,000 accounts: about 35 KB a row
 * for a PDF and 20 KB for a workbook), so a whole-firm file at 10,000 accounts would exhaust the server's memory and
 * stop it for everybody. CSV is plain text and has no limit. docs/performance.md
 */
export const FILE_ROW_LIMITS = { pdf: 20000, xlsx: 100000 };

/**
 * Render a result to a file.
 * @param result a normalised result from runReport (PDF also accepts an array: one merged document)
 * @param format 'csv' | 'xlsx' | 'pdf'
 * @param ctx { firmName, footer } from exportContext
 * @returns Promise<Buffer>
 */
export async function exportReport(result, format, ctx = {}) {
  if (!FORMATS[format]) throw badRequest('format must be csv, xlsx or pdf', [{ path: 'format', message: 'Unknown format' }]);
  const rows = (Array.isArray(result) ? result : [result]).reduce((n, r) => n + (Number(r?.row_count) || 0), 0);
  const limit = FILE_ROW_LIMITS[format];
  if (limit && rows > limit) {
    const n = (v) => Number(v).toLocaleString('en-IN');
    throw badRequest(`This report has ${n(rows)} rows, more than a ${format === 'pdf' ? 'PDF' : 'spreadsheet'} can be built from (at most ${n(limit)}). Download it as CSV, or narrow the coverage or the period.`,
      [{ path: 'format', message: 'Too many rows for this format' }]);
  }
  if (format === 'pdf') return renderPdf(result, ctx);
  if (Array.isArray(result)) throw badRequest('Only PDF can hold several reports in one file', [{ path: 'format', message: 'Use pdf' }]);
  return format === 'csv' ? renderCsv(result) : renderXlsx(result);
}

/** "holdings-statement_sample-family_2025-03-31.pdf": title, coverage and the report's own date. */
export function fileName(result, format, label = null) {
  const date = result.params?.as_of ?? result.params?.to ?? String(result.generated_at).slice(0, 10);
  return `${[slug(result.title), slug(label ?? result.coverage_label ?? ''), date].filter(Boolean).join('_')}.${FORMATS[format].ext}`;
}
