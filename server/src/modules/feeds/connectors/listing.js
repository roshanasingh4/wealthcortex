// Exchange lists of listed securities, for the security master.
import { FeedFormatError, headerIndex, records } from '../text.js';
import { decimal, isin, rowReader, text } from '../fields.js';

const NSE_EQUITY_L = { id: 'nse_equity_l', label: 'NSE EQUITY_L.csv', version: '8 columns, as published in December 2026' };

export const nseListed = {
  code: 'nse_listed_securities',
  name: 'NSE listed securities',
  group: 'Security master',
  kind: 'master',
  template: 'securities',
  exchange: 'NSE',
  accept: '.csv,.zip',
  description: 'Every equity share listed on NSE: symbol, company name, series, ISIN, face value and market lot. Choose which to add to the security master.',
  fileHint: 'EQUITY_L.csv',
  layouts: [{ ...NSE_EQUITY_L, verified: 'Checked against the file NSE published in December 2026.' }],
  parse(textContent) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const h = headerIndex(recs[0].cells, ['SYMBOL', 'NAME OF COMPANY', 'SERIES', 'ISIN NUMBER', 'FACE VALUE'], ['DATE OF LISTING', 'PAID UP VALUE', 'MARKET LOT']);
    if (!h.ok) {
      throw new FeedFormatError(
        'This file is not the NSE list of securities: its first line must have the headings SYMBOL, NAME OF COMPANY, SERIES, DATE OF LISTING, PAID UP VALUE, MARKET LOT, ISIN NUMBER, FACE VALUE.',
        [{ path: 'file', message: `Missing: ${h.missing.join(', ')}` }],
      );
    }
    const rows = [];
    const errors = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const symbol = r.read('SYMBOL', () => text(get('SYMBOL'), { what: 'a symbol', max: 60 }));
      const name = r.read('NAME OF COMPANY', () => text(get('NAME OF COMPANY'), { what: 'a company name', max: 300 }));
      const isinCode = r.read('ISIN NUMBER', () => isin(get('ISIN NUMBER')));
      const face = r.read('FACE VALUE', () => decimal(get('FACE VALUE'), { what: 'a face value', positive: true }));
      const lot = r.read('MARKET LOT', () => decimal(get('MARKET LOT'), { what: 'a market lot', positive: true, blank: true }));
      if (!r.ok) continue;
      rows.push({
        line, isins: [isinCode], refs: { nse_symbol: symbol }, key: `isin:${isinCode}`, label: `${symbol} ${name}`,
        draft: { code: symbol, name, isin: isinCode, security_subtype: 'EQ_LISTED', exchange: 'NSE', face_value: face, lot_size: lot || '' },
      });
    }
    return { layout: NSE_EQUITY_L, notes: [], rows, errors, skipped: [], total: recs.length - 1 };
  },
};

const BSE_SCRIPS = { id: 'bse_list_of_scrips', label: 'BSE "List of scrips" download', version: 'Column names as the BSE website download carried them in 2024' };

export const bseListed = {
  code: 'bse_listed_securities',
  name: 'BSE list of scrips',
  group: 'Security master',
  kind: 'master',
  template: 'securities',
  exchange: 'BSE',
  accept: '.csv,.zip',
  description: 'The equity scrips listed on BSE: scrip code, symbol, name, ISIN and face value. Choose which to add to the security master.',
  fileHint: 'the Equity.csv downloaded from "List of scrips" on the BSE website',
  layouts: [{ ...BSE_SCRIPS, verified: 'Not checked against a file: BSE refused the automated download. Built from the column names of the website download; a file with different headings is refused with the list of what is missing.' }],
  parse(textContent) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const h = headerIndex(recs[0].cells, ['Security Code', 'Security Id', 'Security Name', 'ISIN No', 'Face Value'], ['Issuer Name', 'Status', 'Group', 'Industry', 'Instrument', 'Sector Name', 'Industry New Name', 'Igroup Name', 'ISubgroup Name']);
    if (!h.ok) {
      throw new FeedFormatError(
        'This file is not the BSE list of scrips: its first line must have the headings Security Code, Issuer Name, Security Id, Security Name, Status, Group, Face Value, ISIN No, ...',
        [{ path: 'file', message: `Missing: ${h.missing.join(', ')}` }],
      );
    }
    const rows = [];
    const errors = [];
    const skipped = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const scrip = get('Security Code');
      if (!/^\d{4,7}$/.test(scrip)) r.fail('Security Code', `expected a scrip code of digits, found "${scrip.slice(0, 40)}"`);
      const symbol = r.read('Security Id', () => text(get('Security Id'), { what: 'a security id', max: 60 }));
      const name = r.read('Security Name', () => text(get('Security Name'), { what: 'a security name', max: 300 }));
      const isinCode = r.read('ISIN No', () => isin(get('ISIN No'), { blank: true }));
      const face = r.read('Face Value', () => decimal(get('Face Value'), { what: 'a face value', positive: true, blank: true }));
      if (!r.ok) continue;
      const label = `${scrip} ${symbol} ${name}`;
      const status = get('Status');
      if (h.has('Status') && status && !/^active$/i.test(status)) {
        skipped.push({ line, label, message: `Its status on BSE is "${status}".` });
        continue;
      }
      if (!isinCode) {
        skipped.push({ line, label, message: 'The file gives no ISIN for it.' });
        continue;
      }
      const instrument = get('Instrument');
      if (h.has('Instrument') && instrument && !/^equity$/i.test(instrument)) {
        skipped.push({ line, label, message: `It is listed as "${instrument}", not an equity share. Add it in Securities.` });
        continue;
      }
      rows.push({
        line, isins: [isinCode], refs: { bse_code: scrip, bse_symbol: symbol }, key: `isin:${isinCode}`, label,
        draft: { code: symbol, name, isin: isinCode, security_subtype: 'EQ_LISTED', exchange: 'BSE', face_value: face || '', sector: get('Sector Name') || '' },
      });
    }
    return { layout: BSE_SCRIPS, notes: [], rows, errors, skipped, total: recs.length - 1 };
  },
};
