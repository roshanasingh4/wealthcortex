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
 * Render a result to a file.
 * @param result a normalised result from runReport (PDF also accepts an array: one merged document)
 * @param format 'csv' | 'xlsx' | 'pdf'
 * @param ctx { firmName, footer } from exportContext
 * @returns Promise<Buffer>
 */
export async function exportReport(result, format, ctx = {}) {
  if (!FORMATS[format]) throw badRequest('format must be csv, xlsx or pdf', [{ path: 'format', message: 'Unknown format' }]);
  if (format === 'pdf') return renderPdf(result, ctx);
  if (Array.isArray(result)) throw badRequest('Only PDF can hold several reports in one file', [{ path: 'format', message: 'Use pdf' }]);
  return format === 'csv' ? renderCsv(result) : renderXlsx(result);
}

/** "holdings-statement_sample-family_2025-03-31.pdf": title, coverage and the report's own date. */
export function fileName(result, format, label = null) {
  const date = result.params?.as_of ?? result.params?.to ?? String(result.generated_at).slice(0, 10);
  return `${[slug(result.title), slug(label ?? result.coverage_label ?? ''), date].filter(Boolean).join('_')}.${FORMATS[format].ext}`;
}
