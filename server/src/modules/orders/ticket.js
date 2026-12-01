// Deal ticket as a PDF (pdfkit).

import PDFDocument from 'pdfkit';
import { D } from '../../lib/money.js';
import { grouped, plain } from '../constraints/evaluator.js';

const money = (v) => grouped(D(v).toFixed(2), 2);

/** @param deal the object from getDeal. @returns Promise<Buffer> */
export function dealTicketPdf(deal, firmName = '') {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const b = deal.block;
    const gross = D(deal.gross_amount);
    const charges = D(deal.brokerage).plus(D(deal.taxes)).plus(D(deal.other_charges));

    if (firmName) doc.fontSize(10).fillColor('#5c6b63').text(firmName);
    doc.fontSize(18).fillColor('#16241d').text(`Deal ticket ${deal.id}`);
    doc.fontSize(10).fillColor('#5c6b63').text(`Status: ${deal.status}${deal.deal_ref ? `   Reference: ${deal.deal_ref}` : ''}`);
    doc.moveDown();

    const pair = (label, value) => {
      const y = doc.y;
      doc.fontSize(10).fillColor('#5c6b63').text(label, 48, y, { width: 150 });
      doc.fillColor('#16241d').text(String(value ?? '-'), 200, y, { width: 340 });
    };
    pair('Security', `${b.security_code} - ${b.security_name}${b.isin ? ` (${b.isin})` : ''}`);
    pair('Side', b.side === 'buy' ? 'Buy' : 'Sell');
    pair('Block', b.id);
    pair('Broker', b.broker_name || '-');
    pair('Exchange', b.exchange_name || '-');
    pair('Trade date', deal.trade_date);
    pair('Settlement date', deal.settle_date || '-');
    pair('Quantity', plain(deal.quantity, 6));
    pair('Price', plain(deal.price, 6));
    pair('Gross amount', money(gross));
    pair('Brokerage', money(deal.brokerage));
    pair('Taxes', money(deal.taxes));
    pair('Other charges', money(deal.other_charges));
    pair(b.side === 'buy' ? 'Net payable' : 'Net receivable', money(b.side === 'buy' ? gross.plus(charges) : gross.minus(charges)));
    doc.moveDown();

    doc.fontSize(12).fillColor('#16241d').text('Allocation', 48);
    doc.moveDown(0.3);
    const cols = [[48, 190, 'Account'], [240, 80, 'Quantity'], [320, 90, 'Gross'], [410, 70, 'Charges'], [480, 68, 'Transaction']];
    const line = (cells, color = '#16241d') => {
      const y = doc.y;
      doc.fontSize(9).fillColor(color);
      cells.forEach((text, i) => doc.text(String(text), cols[i][0], y, { width: cols[i][1], align: i === 0 ? 'left' : 'right', lineBreak: false }));
      doc.moveDown(0.4);
    };
    line(cols.map((c) => c[2]), '#5c6b63');
    doc.moveTo(48, doc.y).lineTo(548, doc.y).strokeColor('#d5dbd6').stroke();
    doc.moveDown(0.3);
    if (!deal.allocations.length) doc.fontSize(9).fillColor('#5c6b63').text('Not allocated yet.', 48);
    for (const a of deal.allocations) {
      if (doc.y > 760) doc.addPage();
      line([`${a.account_code} - ${a.account_name}`.slice(0, 40), plain(a.quantity, 6), money(a.gross_amount), money(D(a.brokerage).plus(D(a.taxes)).plus(D(a.other_charges))), a.txn_id ?? '-']);
    }
    doc.end();
  });
}
