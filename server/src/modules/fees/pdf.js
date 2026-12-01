// Invoice PDF (pdfkit, built-in Helvetica: amounts carry the currency code rather than a symbol).

import PDFDocument from 'pdfkit';
import { one } from '../../db.js';
import { D } from '../../lib/money.js';
import { getParam } from '../../lib/params.js';
import { amountInWords } from './calc.js';
import { getInvoice } from './service.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const formatDate = (s) => (s ? `${Number(s.slice(8, 10))} ${MONTHS[Number(s.slice(5, 7)) - 1]} ${s.slice(0, 4)}` : '');

/** Indian digit grouping with 2 decimals: '12345678.9' -> '1,23,45,678.90'. */
export function formatIndian(value, decimals = 2) {
  const v = D(value);
  const [int, frac] = v.abs().toFixed(decimals).split('.');
  const head = int.length > 3 ? `${int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${int.slice(-3)}` : int;
  return `${v.isNegative() && !v.isZero() ? '-' : ''}${head}${frac ? `.${frac}` : ''}`;
}

const COMPONENT_LABEL = { management: 'Management fee', performance: 'Performance fee', entry_load: 'Entry load', exit_load: 'Exit load' };
const MAJOR = { INR: 'Rupees', USD: 'Dollars', EUR: 'Euros', GBP: 'Pounds' };
const MINOR = { INR: 'paise', USD: 'cents', EUR: 'cents', GBP: 'pence' };

/** The invoice as a PDF. @returns Promise<Buffer> */
export async function invoicePdf(db, invoiceId) {
  const invoice = await getInvoice(db, invoiceId);
  const firm = (await one(db, 'select * from firm order by id limit 1')) ?? { name: 'WealthCortex', base_currency: 'INR' };
  const account = await one(db, `
    select a.code, a.name, a.address, a.email, o.name as owner_name, o.code as owner_code, s.name as strategy_name
    from account a join owner o on o.id = a.owner_id left join strategy s on s.id = a.strategy_id where a.id = $1`, [invoice.account_id]);
  const footer = await getParam(db, 'report_footer', '');
  const currency = firm.base_currency || 'INR';

  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Invoice ${invoice.number}`, Author: firm.name } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const ink = '#1c1c1a';
  const muted = '#6b6b66';
  const ruleLine = (y, weight = 0.5) => doc.moveTo(left, y).lineTo(right, y).lineWidth(weight).strokeColor('#9a9a94').stroke();

  // Firm header
  doc.fillColor(ink).font('Helvetica-Bold').fontSize(16).text(firm.name, left, 48, { width: width * 0.62 });
  doc.font('Helvetica').fontSize(9).fillColor(muted);
  for (const line of [firm.address, firm.registration_no ? `Registration no. ${firm.registration_no}` : null, firm.tax_id ? `GSTIN ${firm.tax_id}` : null].filter(Boolean)) doc.text(line, { width: width * 0.62 });
  const headerBottom = doc.y;
  doc.font('Helvetica-Bold').fontSize(13).fillColor(ink).text(invoice.status === 'posted' ? 'Tax invoice' : `Invoice (${invoice.status})`, left, 48, { width, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(muted)
    .text(`Invoice no. ${invoice.number}`, { width, align: 'right' })
    .text(`Date ${formatDate(invoice.invoice_date)}`, { width, align: 'right' });
  let y = Math.max(headerBottom, doc.y) + 12;
  ruleLine(y, 1);
  y += 12;

  // Client and account
  const address = account?.address && typeof account.address === 'object' ? ['line1', 'line2', 'city', 'state', 'pin', 'postal_code', 'country'].map((k) => account.address[k]).filter(Boolean).join(', ') : '';
  doc.font('Helvetica').fontSize(8).fillColor(muted).text('Billed to', left, y);
  doc.text('Period', left + width / 2, y);
  doc.font('Helvetica-Bold').fontSize(10).fillColor(ink).text(account?.owner_name ?? '', left, y + 11, { width: width / 2 - 12 });
  doc.font('Helvetica').fontSize(9).text(`Account ${account?.code ?? ''} - ${account?.name ?? ''}`, { width: width / 2 - 12 });
  if (account?.strategy_name) doc.text(`Strategy: ${account.strategy_name}`, { width: width / 2 - 12 });
  if (address) doc.fillColor(muted).text(address, { width: width / 2 - 12 });
  const clientBottom = doc.y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(ink).text(`${formatDate(invoice.period_from)} to ${formatDate(invoice.period_to)}`, left + width / 2, y + 11);
  doc.font('Helvetica').fontSize(9);
  if (invoice.fee_template_name) doc.text(`Fee template: ${invoice.fee_template_name}`, left + width / 2);
  doc.text(`Amounts in ${currency}`, left + width / 2);
  y = Math.max(clientBottom, doc.y) + 16;

  // Lines
  const cols = [
    { key: 'description', label: 'Description', x: left, w: width - 330, align: 'left' },
    { key: 'basis', label: 'Basis', x: right - 330, w: 100, align: 'right' },
    { key: 'rate', label: 'Rate %', x: right - 225, w: 60, align: 'right' },
    { key: 'days', label: 'Days', x: right - 160, w: 40, align: 'right' },
    { key: 'amount', label: 'Amount', x: right - 115, w: 115, align: 'right' },
  ];
  const head = (at) => {
    doc.font('Helvetica-Bold').fontSize(8).fillColor(muted);
    for (const c of cols) doc.text(c.label, c.x, at, { width: c.w, align: c.align });
    ruleLine(at + 13);
    return at + 19;
  };
  y = head(y);
  doc.font('Helvetica').fontSize(9).fillColor(ink);
  for (const line of invoice.lines) {
    const cells = {
      description: line.description, basis: line.basis_amount === null ? '' : formatIndian(line.basis_amount),
      rate: line.rate_pct === null ? '' : D(line.rate_pct).toDecimalPlaces(4).toString(), days: line.days ?? '', amount: formatIndian(line.amount),
    };
    const height = doc.heightOfString(cells.description, { width: cols[0].w }) + 6;
    if (y + height > doc.page.height - 150) {
      doc.addPage();
      y = head(doc.page.margins.top);
      doc.font('Helvetica').fontSize(9).fillColor(ink);
    }
    for (const c of cols) doc.text(String(cells[c.key]), c.x, y, { width: c.w, align: c.align });
    y += height;
  }
  ruleLine(y);
  y += 8;

  // Totals
  const totalRow = (label, value, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 10 : 9).fillColor(ink);
    doc.text(label, right - 330, y, { width: 205, align: 'right' });
    doc.text(value, right - 115, y, { width: 115, align: 'right' });
    y += bold ? 16 : 14;
  };
  const byComponent = new Map();
  for (const line of invoice.lines) byComponent.set(line.component, (byComponent.get(line.component) ?? D(0)).plus(D(line.amount)));
  if (byComponent.size > 1) for (const [component, amount] of byComponent) totalRow(COMPONENT_LABEL[component], formatIndian(amount));
  totalRow('Fees before tax', formatIndian(invoice.subtotal));
  totalRow(`GST at ${D(invoice.tax_rate_pct).toString()}%`, formatIndian(invoice.tax));
  ruleLine(y - 2);
  y += 4;
  totalRow(`Total ${currency}`, formatIndian(invoice.total), true);
  y += 4;
  doc.font('Helvetica').fontSize(9).fillColor(ink).text(`Amount in words: ${amountInWords(invoice.total, { major: MAJOR[currency] ?? currency, minor: MINOR[currency] ?? 'hundredths' })}`, left, y, { width });
  y = doc.y + 10;

  if (invoice.credit_notes.length) {
    doc.font('Helvetica-Bold').fontSize(9).text('Credit notes', left, y);
    doc.font('Helvetica').fontSize(9);
    for (const note of invoice.credit_notes) doc.text(`${note.number}, ${formatDate(note.date)}: ${formatIndian(note.total)} (fee ${formatIndian(note.amount)}, tax ${formatIndian(note.tax)}). ${note.reason}`, { width });
    y = doc.y + 10;
  }
  doc.font('Helvetica').fontSize(8).fillColor(muted).text(
    invoice.status === 'posted' ? 'This amount has been charged to the bank account of the portfolio.' : 'This invoice has not been posted to the portfolio yet.', left, y, { width });

  if (footer) {
    const footerHeight = doc.heightOfString(footer, { width });
    const bottom = doc.page.height - doc.page.margins.bottom - footerHeight;
    if (doc.y + 12 > bottom) doc.addPage();
    ruleLine(doc.page.height - doc.page.margins.bottom - footerHeight - 6);
    doc.font('Helvetica').fontSize(8).fillColor(muted).text(footer, left, doc.page.height - doc.page.margins.bottom - footerHeight, { width, lineBreak: true });
  }
  doc.end();
  return { buffer: await done, filename: `${invoice.number.replaceAll('/', '-')}.pdf` };
}
