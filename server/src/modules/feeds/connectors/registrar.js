// Mutual fund registrar transaction reports ("mailback" reports ordered by a distributor or adviser):
// the CAMS transaction-wise report (WBR2) and the KFintech transaction report (MFSD201).
//
// Neither registrar publishes a specification; the column names here come from secondary sources (see the
// README). A file whose headings differ is refused with the list of what is missing, never half read.
// Investor names are read only to help match a folio to an account; PAN and bank columns are never read.
import { Decimal } from '../../../lib/money.js';
import { FeedFormatError, headerIndex, records } from '../text.js';
import { date, decimal, rowReader, text } from '../fields.js';

const dateFormats = (options) => {
  const order = String(options?.date_order || 'DMY').toUpperCase();
  const numeric = order === 'MDY' ? 'MM/DD/YYYY' : 'DD/MM/YYYY';
  return ['DD-MMM-YYYY', 'YYYY-MM-DD', numeric, 'YYYYMMDD'];
};

const money = (get, r, name, what) => r.read(name, () => decimal(get(name), { blank: true, commas: true, what }));
const abs = (v) => (v === null || v === undefined ? null : new Decimal(v).abs().toFixed());
const negative = (v) => v !== null && v !== undefined && new Decimal(v).lt(0);

function finish(layout, registrar, recs, rows, errors) {
  // The same transaction number twice in one file would be posted once and skipped once without anyone noticing.
  const seen = new Map();
  const kept = [];
  for (const row of rows) {
    const k = row.external_ref.toUpperCase();
    if (seen.has(k)) errors.push({ line: row.line, field: registrar === 'cams' ? 'TRXNNO' : 'TD_TRNO', message: `expected each transaction once, but this one is already on line ${seen.get(k)}` });
    else {
      seen.set(k, row.line);
      kept.push(row);
    }
  }
  return {
    layout, registrar, rows: kept, errors, skipped: [], total: recs.length - 1,
    notes: ['Amounts are read as the registrar states them: the amount is the value of the units at the NAV, with stamp duty, securities transaction tax and tax deducted in their own columns.'],
  };
}

// ---------------------------------------------------------------- CAMS

const CAMS_WBR2 = { id: 'cams_wbr2', label: 'CAMS transaction-wise report (WBR2)', version: 'Column names as used by the report in 2024 to 2026 CSV exports' };

export const camsTransactions = {
  code: 'cams_transactions',
  name: 'CAMS investor transactions (WBR2)',
  group: 'Registrar transactions',
  kind: 'transaction',
  template: 'transactions',
  registrar: 'cams',
  accept: '.csv,.zip',
  options: [{ key: 'date_order', label: 'Dates written as', choices: [{ value: 'DMY', label: 'Day first (04/12/2026)' }, { value: 'MDY', label: 'Month first (12/04/2026)' }] }],
  description: 'Purchases, redemptions, switches and dividends from the CAMS transaction-wise mailback report, loaded as transactions after approval.',
  fileHint: 'the WBR2 report as CSV (order it with "Exclude TICOB" so that broker-change balance lines are left out)',
  layouts: [{ ...CAMS_WBR2, verified: 'Not checked against a registrar file or specification (neither is public). Built from column names documented by open-source reverse-feed tools; verify with one of your own files before relying on it.' }],
  parse(textContent, { options } = {}) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const h = headerIndex(recs[0].cells, ['FOLIO_NO', 'PRODCODE', 'TRXNTYPE', 'TRXNNO', 'TRADDATE', 'UNITS', 'AMOUNT', 'PURPRICE'],
      ['AMC_CODE', 'SCHEME', 'INV_NAME', 'TRXNMODE', 'TRXNSTAT', 'USERCODE', 'USRTRXNO', 'POSTDATE', 'STAMP_DUTY', 'STT', 'TOTAL_TAX', 'TAX', 'TRXN_NATURE', 'TRXNSUBTYP', 'REMARKS', 'SCHEME_TYPE', 'REINVEST_FLAG']);
    if (!h.ok) {
      throw new FeedFormatError(
        'This file is not the CAMS transaction-wise report (WBR2) as this feed knows it: its first line must have the headings FOLIO_NO, PRODCODE, SCHEME, TRXNTYPE, TRXNNO, TRADDATE, PURPRICE, UNITS, AMOUNT. If your report is laid out differently, define a layout profile for it.',
        [{ path: 'file', message: `Missing: ${h.missing.join(', ')}` }],
      );
    }
    const formats = dateFormats(options);
    const rows = [];
    const errors = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const folio = r.read('FOLIO_NO', () => text(get('FOLIO_NO'), { what: 'a folio number', max: 40 }));
      const product = r.read('PRODCODE', () => text(get('PRODCODE'), { what: 'a product code', max: 40 }));
      const type = r.read('TRXNTYPE', () => text(get('TRXNTYPE'), { what: 'a transaction type', max: 20 }));
      const number = r.read('TRXNNO', () => text(get('TRXNNO'), { what: 'a transaction number', max: 40 }));
      const day = r.read('TRADDATE', () => date(get('TRADDATE'), formats));
      const units = r.read('UNITS', () => decimal(get('UNITS'), { commas: true, what: 'a number of units' }));
      const amount = r.read('AMOUNT', () => decimal(get('AMOUNT'), { commas: true, what: 'an amount' }));
      const price = r.read('PURPRICE', () => decimal(get('PURPRICE'), { commas: true, blank: true, min: 0, what: 'a NAV' }));
      const stamp = money(get, r, 'STAMP_DUTY', 'a stamp duty amount');
      const stt = money(get, r, 'STT', 'a securities transaction tax amount');
      const tax = money(get, r, h.has('TOTAL_TAX') ? 'TOTAL_TAX' : 'TAX', 'a tax amount');
      if (!r.ok) continue;
      rows.push({
        line, registrar: 'cams', folio, product, scheme: get('SCHEME'), investor: get('INV_NAME'), typeCodes: [type.toUpperCase()], nature: get('TRXN_NATURE'),
        reversal: get('TRXNMODE').toUpperCase() === 'R' || negative(units) || negative(amount),
        date: day, units: abs(units), amount: abs(amount), price: price || '', stamp_duty: abs(stamp), stt: abs(stt), tds: abs(tax),
        external_ref: `CAMS/${folio}/${number}`,
      });
    }
    return finish(CAMS_WBR2, 'cams', recs, rows, errors);
  },
};

// ---------------------------------------------------------------- KFintech

const KFIN_201 = { id: 'kfintech_mfsd201', label: 'KFintech transaction report (MFSD201)', version: 'Column names as used by the report in 2024 to 2026 CSV exports' };

export const kfintechTransactions = {
  code: 'kfintech_transactions',
  name: 'KFintech investor transactions (MFSD201)',
  group: 'Registrar transactions',
  kind: 'transaction',
  template: 'transactions',
  registrar: 'kfintech',
  accept: '.csv,.zip',
  options: camsTransactions.options,
  description: 'Purchases, redemptions, switches and dividends from the KFintech transaction mailback report, loaded as transactions after approval.',
  fileHint: 'the MFSD201 report as CSV',
  layouts: [{ ...KFIN_201, verified: 'Not checked against a registrar file or specification (neither is public). Built from column names documented by open-source reverse-feed tools; verify with one of your own files before relying on it.' }],
  parse(textContent, { options } = {}) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const h = headerIndex(recs[0].cells, ['FMCODE', 'TD_ACNO', 'TD_PURRED', 'TD_TRNO', 'TD_TRDT', 'TD_UNITS', 'TD_AMT'],
      ['TD_FUND', 'SCHPLN', 'FUNDDESC', 'INVNAME', 'INV_NAME', 'TRNMODE', 'TRNSTAT', 'TD_PRDT', 'TD_POP', 'TD_NAV', 'TRFLAG', 'TD_TRTYPE', 'TRDESC', 'STT', 'STAMPDUTY', 'TDSAMOUNT', 'TD_PTRNO', 'INWARDNUM0', 'DIVOPT']);
    if (!h.ok || !(h.has('TD_NAV') || h.has('TD_POP'))) {
      throw new FeedFormatError(
        'This file is not the KFintech transaction report (MFSD201) as this feed knows it: its first line must have the headings FMCODE, TD_ACNO, TD_PURRED, TD_TRNO, TD_TRDT, TD_UNITS, TD_AMT and TD_NAV (or TD_POP). If your report is laid out differently, define a layout profile for it.',
        [{ path: 'file', message: `Missing: ${(h.missing.length ? h.missing : ['TD_NAV']).join(', ')}` }],
      );
    }
    const formats = dateFormats(options);
    const priceColumn = h.has('TD_NAV') ? 'TD_NAV' : 'TD_POP';
    const rows = [];
    const errors = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const folio = r.read('TD_ACNO', () => text(get('TD_ACNO'), { what: 'a folio number', max: 40 }));
      const fund = r.read('FMCODE', () => text(get('FMCODE'), { what: 'a fund code', max: 40 }));
      const purred = r.read('TD_PURRED', () => text(get('TD_PURRED'), { what: 'a transaction type', max: 20 }));
      const number = r.read('TD_TRNO', () => text(get('TD_TRNO'), { what: 'a transaction number', max: 40 }));
      const day = r.read('TD_TRDT', () => date(get('TD_TRDT'), formats));
      const units = r.read('TD_UNITS', () => decimal(get('TD_UNITS'), { commas: true, what: 'a number of units' }));
      const amount = r.read('TD_AMT', () => decimal(get('TD_AMT'), { commas: true, what: 'an amount' }));
      const price = r.read(priceColumn, () => decimal(get(priceColumn), { commas: true, blank: true, min: 0, what: 'a NAV' }));
      const stamp = money(get, r, 'STAMPDUTY', 'a stamp duty amount');
      const stt = money(get, r, 'STT', 'a securities transaction tax amount');
      const tax = money(get, r, 'TDSAMOUNT', 'a tax amount');
      if (!r.ok) continue;
      // A transfer or switch is told by TRFLAG; the purchase/redemption head only says which way the units moved.
      const flag = get('TRFLAG').toUpperCase();
      rows.push({
        line, registrar: 'kfintech', folio, product: get('SCHPLN') || fund, scheme: get('FUNDDESC'), investor: get('INVNAME') || get('INV_NAME'),
        typeCodes: [flag, purred.toUpperCase()].filter(Boolean), nature: get('TRDESC'),
        reversal: get('TRNMODE').toUpperCase() === 'R' || negative(units) || negative(amount),
        date: day, units: abs(units), amount: abs(amount), price: price || '', stamp_duty: abs(stamp), stt: abs(stt), tds: abs(tax),
        external_ref: `KFIN/${folio}/${number}`,
      });
    }
    return finish(KFIN_201, 'kfintech', recs, rows, errors);
  },
};
