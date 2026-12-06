import PDFDocument from 'pdfkit';
import { formatCell, formatDatesInText, formatDateTime, isNumericType, labelledTotals } from '../format.js';
import { sectionTitle } from './csv.js';

const MARGIN = 36;
const FOOTER_H = 22;
const PAD = 4;
const FONT = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const ITALIC = 'Helvetica-Oblique';
const INK = '#16241d';
const MUTED = '#5c6b63';
const RULE = '#c9d1cb';
/** More columns than this and the report is laid out on A4 landscape. */
export const PORTRAIT_MAX_COLUMNS = 6;

/** The standard PDF fonts cover Latin-1 only; swap what they cannot draw. */
export const pdfSafe = (s) => String(s ?? '')
  .replace(/[‒-―]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/₹/g, 'Rs ')
  .replace(/…/g, '...').replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');

export const layoutOf = (result) => (Math.max(0, ...result.sections.map((s) => s.columns.length)) > PORTRAIT_MAX_COLUMNS ? 'landscape' : 'portrait');

/** Cut text to a width, ending with "..." when it does not fit. */
function fit(doc, text, width) {
  if (doc.widthOfString(text) <= width) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(`${text.slice(0, mid)}...`) <= width) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}...` : '';
}

/** Column widths that fill the page: numerals keep their natural width, text columns share what is left. */
function columnWidths(doc, section, available, fontSize) {
  const texts = (c) => {
    const out = [pdfSafe(c.label)];
    for (const r of section.rows.slice(0, 300)) out.push(pdfSafe(formatCell(r[c.key], c.type)));
    if (section.totals) out.push(pdfSafe(formatCell(section.totals[c.key], c.type) || 'Total'));
    return out;
  };
  doc.font(BOLD).fontSize(fontSize);
  const natural = section.columns.map((c) => Math.max(...texts(c).map((t) => doc.widthOfString(t))) + PAD * 2 + 1);
  const numeric = section.columns.map((c) => isNumericType(c.type) || c.type === 'date');
  const fixed = natural.reduce((s, w, i) => s + (numeric[i] ? w : 0), 0);
  const flexible = natural.reduce((s, w, i) => s + (numeric[i] ? 0 : Math.min(w, 220)), 0);
  let widths;
  if (fixed + flexible <= available) {
    // Spare room goes to the text columns (or evenly when there are none).
    const spare = available - fixed - flexible;
    const flexCount = numeric.filter((n) => !n).length;
    widths = natural.map((w, i) => (numeric[i] ? w + (flexCount ? 0 : spare / natural.length) : Math.min(w, 220) + spare * (Math.min(w, 220) / flexible)));
  } else if (fixed < available * 0.8 && flexible > 0) {
    const ratio = (available - fixed) / flexible;
    widths = natural.map((w, i) => (numeric[i] ? w : Math.min(w, 220) * ratio));
  } else {
    const ratio = available / (fixed + flexible);
    widths = natural.map((w, i) => (numeric[i] ? w : Math.min(w, 220)) * ratio);
  }
  return widths;
}

/**
 * Render one or more report results into a single PDF (each report starts on a new page).
 * A4, landscape for wide tables; firm name, title, coverage and date line; ruled tables with right-aligned
 * numerals in Indian digit grouping, the header repeated after every page break; totals; footnotes;
 * "Page n of m" and the footer text on every page.
 * @param results one normalised result or an array of them
 * @param ctx { firmName, footer }
 * @returns Promise<Buffer>
 */
export function renderPdf(results, { firmName = '', footer = '' } = {}) {
  const list = Array.isArray(results) ? results : [results];
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, autoFirstPage: false, bufferPages: true, info: { Title: pdfSafe(list.map((r) => r.title).join(', ')), Creator: 'WealthCortex' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  let y = 0;
  let layout = 'portrait';
  const width = () => doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - FOOTER_H;
  const newPage = () => { doc.addPage({ size: 'A4', layout, margin: MARGIN }); y = MARGIN; };
  const line = (x1, x2, at, color = RULE, w = 0.5) => doc.moveTo(x1, at).lineTo(x2, at).lineWidth(w).strokeColor(color).stroke();
  const text = (str, x, at, opts = {}) => doc.text(str, x, at, { lineBreak: false, ...opts });

  for (const result of list) {
    layout = layoutOf(result);
    newPage();
    if (firmName) {
      doc.font(BOLD).fontSize(9).fillColor(MUTED);
      text(fit(doc, pdfSafe(firmName), width()), MARGIN, y);
      y += 14;
    }
    doc.font(BOLD).fontSize(15).fillColor(INK);
    text(fit(doc, pdfSafe(result.title), width()), MARGIN, y);
    y += 20;
    const meta = [formatDatesInText(result.subtitle), result.coverage_label ? `Coverage: ${result.coverage_label}` : null, `Generated ${formatDateTime(result.generated_at)}`].filter(Boolean).join('  |  ');
    doc.font(FONT).fontSize(8.5).fillColor(MUTED);
    text(fit(doc, pdfSafe(meta), width()), MARGIN, y);
    y += 14;
    line(MARGIN, MARGIN + width(), y, INK, 0.8);
    y += 10;

    for (const section of result.sections) {
      const count = section.columns.length;
      const fontSize = count > 14 ? 6 : count > 10 ? 7 : 8;
      const rowH = fontSize + 6.5;
      const title = pdfSafe(sectionTitle(section));
      const widths = columnWidths(doc, section, width(), fontSize);
      const xs = widths.reduce((acc, w) => [...acc, acc[acc.length - 1] + w], [MARGIN]);

      const drawCells = (values, { bold = false, color = INK } = {}) => {
        doc.font(bold ? BOLD : FONT).fontSize(fontSize).fillColor(color);
        section.columns.forEach((c, i) => {
          const raw = values[i];
          if (!raw) return;
          const inner = widths[i] - PAD * 2;
          const str = fit(doc, raw, inner);
          const right = isNumericType(c.type);
          text(str, right ? xs[i] + widths[i] - PAD - doc.widthOfString(str) : xs[i] + PAD, y + 3.5);
        });
      };
      const drawHeader = () => {
        drawCells(section.columns.map((c) => pdfSafe(c.label)), { bold: true, color: MUTED });
        y += rowH;
        line(MARGIN, MARGIN + width(), y, INK, 0.7);
      };
      const ensure = (needed, repeatHeader = true) => {
        if (y + needed <= bottom()) return;
        newPage();
        if (title) {
          doc.font(BOLD).fontSize(9).fillColor(MUTED);
          text(fit(doc, `${title} (continued)`, width()), MARGIN, y);
          y += 14;
        }
        if (repeatHeader) drawHeader();
      };

      // Keep a section title with its header and at least two rows.
      if (y + (title ? 16 : 0) + rowH * 3 > bottom()) newPage();
      if (title) {
        doc.font(BOLD).fontSize(10.5).fillColor(INK);
        text(fit(doc, title, width()), MARGIN, y);
        y += 16;
      }
      drawHeader();
      if (!section.rows.length) {
        doc.font(ITALIC).fontSize(fontSize).fillColor(MUTED);
        text('No rows for this selection.', MARGIN + PAD, y + 3.5);
        y += rowH;
      }
      for (const row of section.rows) {
        ensure(rowH);
        const strong = row._style === 'heading' || row._style === 'subtotal';
        if (row._style === 'subtotal') line(MARGIN, MARGIN + width(), y, MUTED, 0.5);
        drawCells(section.columns.map((c) => pdfSafe(formatCell(row[c.key], c.type))), { bold: strong });
        y += rowH;
        line(MARGIN, MARGIN + width(), y, RULE, 0.3);
      }
      if (section.totals) {
        ensure(rowH + 4);
        line(MARGIN, MARGIN + width(), y, INK, 0.7);
        const totals = labelledTotals(section);
        drawCells(section.columns.map((c, i) => pdfSafe(formatCell(totals[c.key], c.type) || (i === 0 ? totals[c.key] ?? '' : ''))), { bold: true });
        y += rowH;
        line(MARGIN, MARGIN + width(), y, INK, 0.7);
        line(MARGIN, MARGIN + width(), y + 2, INK, 0.7);
      }
      y += 16;
    }

    if (result.notes?.length) {
      doc.font(FONT).fontSize(7.5);
      for (const [i, note] of result.notes.entries()) {
        const str = `${i + 1}. ${pdfSafe(note)}`;
        const h = doc.heightOfString(str, { width: width() });
        if (y + h > bottom()) newPage();
        doc.font(FONT).fontSize(7.5).fillColor(MUTED).text(str, MARGIN, y, { width: width() });
        y += h + 3;
      }
    }
  }

  if (!list.length) newPage();
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    // Writing below the bottom margin would otherwise start a new page.
    doc.page.margins.bottom = 0;
    const at = doc.page.height - MARGIN - 8;
    const w = doc.page.width - MARGIN * 2;
    line(MARGIN, MARGIN + w, at - 5, RULE, 0.5);
    doc.font(FONT).fontSize(7.5).fillColor(MUTED);
    const label = `Page ${i + 1} of ${range.count}`;
    const labelW = doc.widthOfString(label);
    text(label, MARGIN + w - labelW, at);
    if (footer) text(fit(doc, pdfSafe(footer), w - labelW - 16), MARGIN, at);
  }
  doc.end();
  return done;
}

/** Number of pages in a PDF produced by renderPdf (counts page objects). */
export const pdfPageCount = (buffer) => (buffer.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
