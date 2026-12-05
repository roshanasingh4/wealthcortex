// The parsers on their own: layout detection, dates and numbers of each format, and row-level errors.
// Fixtures are invented rows in the published layouts (see fixtures/).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { amfiNav, amfiSchemes, fundOption, subtypeForCategory } from './connectors/amfi.js';
import { nseCorporateActions, readPurpose } from './connectors/corporateActions.js';
import { bseCash, nseCash, nseDerivatives } from './connectors/exchange.js';
import { bseListed, nseListed } from './connectors/listing.js';
import { camsTransactions, kfintechTransactions } from './connectors/registrar.js';
import { FieldError, date, decimal, isin, ratio } from './fields.js';
import { FeedFormatError, readText, records, unzipSingle } from './text.js';
import { zipOf } from './testkit.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(dir, name));
const parse = (connector, name, options) => {
  const { text, name: inner } = readText(fixture(name), name);
  return connector.parse(text, { fileName: inner, options });
};

describe('cells', () => {
  it('reads each date format strictly', () => {
    expect(date('2026-12-04', ['YYYY-MM-DD'])).toBe('2026-12-04');
    expect(date('04-Dec-2026', ['DD-MMM-YYYY'])).toBe('2026-12-04');
    expect(date('05-JUL-2024', ['DD-MMM-YYYY'])).toBe('2024-07-05');
    expect(date('05-Jul-24', ['DD-MMM-YY'])).toBe('2024-07-05');
    expect(date('04/12/2026', ['DD/MM/YYYY'])).toBe('2026-12-04');
    expect(date('12/04/2026', ['MM/DD/YYYY'])).toBe('2026-12-04');
    expect(date('04/12/2026 10:15:00', ['DD/MM/YYYY'])).toBe('2026-12-04');
    expect(date('-', ['DD-MMM-YYYY'], { blank: true })).toBeNull();
    expect(() => date('31-Feb-2026', ['DD-MMM-YYYY'])).toThrow(FieldError);
    expect(() => date('2026/12/04', ['YYYY-MM-DD'])).toThrow('expected a date like 2026-12-04, found "2026/12/04"');
    expect(() => date('', ['YYYY-MM-DD'])).toThrow('found nothing');
  });

  it('reads numbers without guessing', () => {
    expect(decimal('1508.35')).toBe('1508.35');
    expect(decimal('990')).toBe('990');
    expect(decimal('-185025')).toBe('-185025');
    expect(decimal('1,23,456.50', { commas: true })).toBe('123456.5');
    expect(() => decimal('1,23,456.50')).toThrow('expected a number, found "1,23,456.50"');
    expect(() => decimal('1e5')).toThrow(FieldError);
    expect(() => decimal('0', { positive: true, what: 'a closing price' })).toThrow('expected a closing price above zero');
    expect(decimal('', { blank: true })).toBeNull();
  });

  it('checks an ISIN and reduces a ratio', () => {
    expect(isin(' ine002a01018 ')).toBe('INE002A01018');
    expect(() => isin('Redeemed')).toThrow('expected an ISIN');
    expect(ratio('10', '2')).toEqual(['5', '1']);
    expect(ratio('10', '4')).toEqual(['5', '2']);
    expect(ratio('1', '10')).toEqual(['1', '10']);
    expect(ratio('2.5', '0.5')).toEqual(['5', '1']);
  });

  it('numbers records by the line they start on, blank lines included', () => {
    const recs = records('a,b\n\n1,2\n"x\ny",3\n4,5\n');
    expect(recs.map((r) => r.line)).toEqual([1, 3, 4, 6]);
    expect(recs[2].cells).toEqual(['x\ny', '3']);
  });
});

describe('zip container', () => {
  it('reads the one file inside a zip', () => {
    const zipped = zipOf('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv', fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv'));
    const { text, name } = readText(zipped, 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv.zip');
    expect(name).toBe('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv');
    expect(nseCash.parse(text, { fileName: name }).rows).toHaveLength(8);
  });

  it('refuses a zip with several files, a damaged one, and one that expands too far', () => {
    expect(() => unzipSingle(zipOf('a.csv', Buffer.from('a'), 'b.csv', Buffer.from('b')))).toThrow('it holds 2 files');
    const zipped = zipOf('a.csv', Buffer.from('SYMBOL\n'));
    expect(() => unzipSingle(zipped.subarray(0, zipped.length - 30))).toThrow(FeedFormatError);
    // 70 MB of zeros deflates to a few kilobytes: the limit is on what comes out.
    const bomb = zipOf('big.csv', Buffer.alloc(70 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(200 * 1024);
    expect(() => unzipSingle(bomb)).toThrow('the file inside is too large');
  });

  it('refuses a file that is not text', () => {
    expect(() => readText(Buffer.concat([Buffer.from('ab'), Buffer.alloc(8), Buffer.from('cd')]), 'x.xls')).toThrow('This file is not text');
    expect(zlib.inflateRawSync).toBeTypeOf('function');
  });
});

describe('NSE equity bhavcopy', () => {
  it('reads the UDiFF layout', () => {
    const out = parse(nseCash, 'BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv');
    expect(out.layout.id).toBe('udiff');
    expect(out.total).toBe(8);
    expect(out.errors).toEqual([]);
    const reliance = out.rows[0];
    expect(reliance).toMatchObject({ line: 2, date: '2026-12-04', close: '1508.35', isins: ['INE002A01018'], refs: { nse_symbol: 'RELIANCE' }, key: 'isin:INE002A01018' });
    // The main-board series ranks ahead of a block-deal series of the same ISIN.
    const infy = out.rows.filter((r) => r.refs.nse_symbol === 'INFY');
    expect(infy.map((r) => r.rank)).toEqual([0, 5]);
    // What the master would need for a new one: an equity, a gold bond; a government security cannot be added from a price file.
    expect(out.rows.find((r) => r.refs.nse_symbol === 'ALPHAIND').draft).toMatchObject({ code: 'ALPHAIND', isin: 'INE000X01015', security_subtype: 'EQ_LISTED', exchange: 'NSE' });
    expect(out.rows.find((r) => r.refs.nse_symbol === 'SGBSMP30').draft.security_subtype).toBe('GOLD_SGB');
    expect(out.rows.find((r) => r.refs.nse_symbol === '725GS2035').draft.refused).toMatch(/debt instrument/);
  });

  it('reads the layout used until July 2024 and the full bhavdata layout', () => {
    const old = parse(nseCash, 'cm05JUL2024bhav.csv');
    expect(old.layout.id).toBe('nse_cm_legacy');
    expect(old.rows.map((r) => [r.refs.nse_symbol, r.date, r.close])).toEqual([['RELIANCE', '2024-07-05', '3180.05'], ['TCS', '2024-07-05', '4011.3'], ['ALPHAIND', '2024-07-05', '199.85']]);
    const full = parse(nseCash, 'sec_bhavdata_full_04122026.csv');
    expect(full.layout.id).toBe('nse_sec_bhavdata_full');
    expect(full.rows.map((r) => [r.key, r.date, r.close])).toEqual([['nse_symbol:RELIANCE', '2026-12-04', '1508.35'], ['nse_symbol:ALPHAIND', '2026-12-04', '251.4'], ['nse_symbol:BETACHEM', '2026-12-04', '88.45']]);
    expect(full.notes[0]).toMatch(/no ISIN column/);
  });

  it('says which line and field is wrong, and what was expected', () => {
    const text = fixture('BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv').toString()
      .replace('2026-12-04,2026-12-04,CM,NSE,STK,11536', '04/12/2026,2026-12-04,CM,NSE,STK,11536')
      .replace('INE000X01015,ALPHAIND', 'NOTANISIN,ALPHAIND')
      .replace(',88.45,88.40,', ',eighty,88.40,');
    const out = nseCash.parse(text, {});
    expect(out.rows).toHaveLength(5);
    expect(out.errors).toEqual([
      { line: 3, field: 'TradDt', message: 'expected a date like 2026-12-04, found "04/12/2026"' },
      { line: 6, field: 'ISIN', message: 'expected an ISIN (12 characters, such as INE000A01010), found "NOTANISIN"' },
      { line: 7, field: 'ClsPric', message: 'expected a closing price, found "eighty"' },
    ]);
  });

  it('refuses another exchange\'s file and a file with other headings', () => {
    expect(() => parse(nseCash, 'BhavCopy_BSE_CM_0_0_0_20261204_F_0000.CSV')).toThrow('This is a BSE cash market file, not the NSE equity bhavcopy');
    expect(() => parse(nseCash, 'BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv')).toThrow('This is a NSE futures and options file');
    expect(() => parse(nseCash, 'EQUITY_L.csv')).toThrow(FeedFormatError);
    expect(() => nseCash.parse('', {})).toThrow('The file is empty');
  });
});

describe('BSE equity bhavcopy', () => {
  it('reads the UDiFF layout with the scrip code and symbol', () => {
    const out = parse(bseCash, 'BhavCopy_BSE_CM_0_0_0_20261204_F_0000.CSV');
    expect(out.layout.id).toBe('udiff');
    expect(out.rows).toHaveLength(4);
    expect(out.rows[2]).toMatchObject({ date: '2026-12-04', close: '251.3', isins: ['INE000X01015'], refs: { bse_code: '590001', bse_symbol: 'ALPHAIND' } });
  });

  it('reads both older layouts; the one without a date takes it from the file name', () => {
    const withIsin = parse(bseCash, 'EQ_ISINCODE_050724.CSV');
    expect(withIsin.layout.id).toBe('bse_eq_isincode');
    expect(withIsin.rows.map((r) => [r.refs.bse_code, r.date, r.close, r.isins[0]])).toEqual([['500325', '2024-07-05', '3179.8', 'INE002A01018'], ['590001', '2024-07-05', '199.75', 'INE000X01015']]);
    const plain = parse(bseCash, 'EQ050724.CSV');
    expect(plain.layout.id).toBe('bse_eq_plain');
    expect(plain.rows.map((r) => [r.key, r.date])).toEqual([['bse_code:500325', '2024-07-05'], ['bse_code:590001', '2024-07-05']]);
    const { text } = readText(fixture('EQ050724.CSV'), 'x');
    expect(() => bseCash.parse(text, { fileName: 'prices.csv' })).toThrow('the date is read from the file name');
  });
});

describe('NSE futures and options bhavcopy', () => {
  it('reads contracts with close and settlement prices', () => {
    const out = parse(nseDerivatives, 'BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv');
    expect(out.layout.id).toBe('udiff');
    expect(out.rows).toHaveLength(5);
    expect(out.rows[0]).toMatchObject({ close: '252.1', settle: '252.3', contract: { underlying: 'ALPHAIND', expiry: '2026-12-29', kind: 'future', strike: null }, refs: { nse_contract: 'ALPHAIND26DECFUT' }, group: 'ALPHAIND|future' });
    expect(out.rows[1].contract).toEqual({ underlying: 'ALPHAIND', expiry: '2026-12-29', kind: 'call', strike: '260' });
    // A contract that did not trade has no close: the settlement price stands in.
    expect(out.rows[2]).toMatchObject({ close: '1.95', settle: '1.95', contract: { kind: 'put', strike: '240' } });
    expect(out.rows[4].groupLabel).toBe('SAMPLEIDX index futures');
  });

  it('reads the layout used until July 2024', () => {
    const out = parse(nseDerivatives, 'fo05JUL2024bhav.csv');
    expect(out.layout.id).toBe('nse_fo_legacy');
    expect(out.rows.map((r) => [r.contract.kind, r.contract.expiry, r.contract.strike, r.close, r.date])).toEqual([['future', '2024-07-25', null, '200.35', '2024-07-05'], ['call', '2024-07-25', '210', '2.25', '2024-07-05']]);
  });
});

describe('AMFI', () => {
  it('reads the NAV file with its section and fund house lines', () => {
    const out = parse(amfiNav, 'NAVAll.txt');
    expect(out.layout.id).toBe('amfi_nav_8');
    expect(out.total).toBe(8);
    expect(out.errors).toEqual([]);
    expect(out.rows).toHaveLength(7);
    expect(out.rows[0]).toMatchObject({ line: 7, date: '2026-12-04', close: '152.431', isins: ['INF000S01011'], refs: { amfi_code: '900101' }, code: 'AMFI900101' });
    expect(out.rows[0].draft).toMatchObject({ name: 'Sample Large Cap Fund - Direct Plan - Growth', security_subtype: 'MF_EQ_OPEN', fund_plan: 'Direct', fund_option: 'growth' });
    // Two ISINs on one line: payout and reinvestment of the same scheme code.
    expect(out.rows[1]).toMatchObject({ isins: ['INF000S01029', 'INF000S01037'] });
    expect(out.rows[1].draft.fund_option).toBe('payout');
    expect(out.rows.find((r) => r.refs.amfi_code === '900201').draft.security_subtype).toBe('MF_LIQUID');
    // A word where the ISIN should be is not used as one; the scheme code still identifies the row.
    expect(out.rows.find((r) => r.refs.amfi_code === '900202').isins).toEqual([]);
    expect(out.notes[0]).toMatch(/1 ISIN field holds something that is not an ISIN/);
    // Each NAV keeps its own date, however old.
    expect(out.rows.find((r) => r.refs.amfi_code === '900302').date).toBe('2018-07-02');
    // An index fund's category does not say equity or debt: no type is guessed.
    expect(out.rows.find((r) => r.refs.amfi_code === '900401').draft.security_subtype).toBe('');
    expect(out.skipped).toEqual([{ line: 20, label: '900301 Specimen Overnight Fund', message: 'AMFI published no NAV for this scheme.' }]);
  });

  it('reads the earlier six-field layout', () => {
    const out = parse(amfiNav, 'NAVAll_six_fields.txt');
    expect(out.layout.id).toBe('amfi_nav_6');
    expect(out.rows.map((r) => [r.refs.amfi_code, r.date, r.close])).toEqual([['900101', '2024-07-05', '101.101'], ['900103', '2024-07-05', '95.5']]);
    expect(out.rows[0].draft).toMatchObject({ fund_plan: 'Direct', fund_option: 'growth' });
  });

  it('reports a line with the wrong number of fields or a bad value', () => {
    const text = fixture('NAVAll.txt').toString().replace('900103;INF000S01045;-;', '900103;INF000S01045;').replace('18.4400;04-Dec-2026', '18.4400;2026-12-04').replace('900201;', '9002X1;');
    const out = amfiNav.parse(text, {});
    expect(out.errors).toEqual([
      { line: 9, field: '', message: 'expected 8 fields separated by semicolons, found 7' },
      { line: 15, field: 'Scheme Code', message: 'expected a scheme code of digits, found "9002X1"' },
      { line: 27, field: 'Date', message: 'expected a date like 04-Dec-2026, found "2026-12-04"' },
    ]);
    expect(() => amfiNav.parse('Scheme Code;Scheme Name;NAV\n1;x;2\n', {})).toThrow('This file is not an AMFI NAV file');
  });

  it('reads the scheme master, splitting the two ISINs run together in the last column', () => {
    const out = parse(amfiSchemes, 'amfi_scheme_master.csv');
    expect(out.rows).toHaveLength(5);
    expect(out.rows[1]).toMatchObject({ isins: ['INF000S01029', 'INF000S01037'], refs: { amfi_code: '900102' } });
    expect(out.rows[1].draft).toMatchObject({ code: 'AMFI900102', name: 'Sample Large Cap Fund - Direct Plan - IDCW', isin: 'INF000S01029', security_subtype: 'MF_EQ_OPEN', fund_plan: 'Direct', fund_option: 'payout' });
    expect(out.rows[2].draft.security_subtype).toBe('MF_LIQUID');
    expect(out.rows[4].draft).toMatchObject({ isin: '', security_subtype: 'MF_DEBT_OPEN', fund_option: '' });
  });

  it('classifies categories and options only when the words say so', () => {
    expect(subtypeForCategory('Equity Scheme - Large & Mid Cap Fund')).toBe('MF_EQ_OPEN');
    expect(subtypeForCategory('Debt Scheme - Banking and PSU Fund')).toBe('MF_DEBT_OPEN');
    expect(subtypeForCategory('Hybrid Scheme - Arbitrage Fund')).toBe('MF_HYB_OPEN');
    expect(subtypeForCategory('Other Scheme - FoF Overseas')).toBeNull();
    expect(fundOption('IDCW Reinvestment Option')).toBe('reinvest');
    expect(fundOption('Monthly IDCW')).toBe('payout');
    expect(fundOption('Growth Option')).toBe('growth');
    expect(fundOption('')).toBeNull();
  });
});

describe('listed securities', () => {
  it('reads the NSE list', () => {
    const out = parse(nseListed, 'EQUITY_L.csv');
    expect(out.rows).toHaveLength(4);
    expect(out.rows[2].draft).toEqual({ code: 'ALPHAIND', name: 'Alpha Industries Limited', isin: 'INE000X01015', security_subtype: 'EQ_LISTED', exchange: 'NSE', face_value: '2', lot_size: '1' });
    const bad = nseListed.parse(fixture('EQUITY_L.csv').toString().replace('INE467B01029,1', 'INE467B0102,one'), {});
    expect(bad.errors).toEqual([
      { line: 3, field: 'ISIN NUMBER', message: 'expected an ISIN (12 characters, such as INE000A01010), found "INE467B0102"' },
      { line: 3, field: 'FACE VALUE', message: 'expected a face value, found "one"' },
    ]);
  });

  it('reads the BSE list and leaves out scrips that are not active', () => {
    const out = parse(bseListed, 'bse_list_of_scrips.csv');
    expect(out.rows.map((r) => r.draft.code)).toEqual(['RELIANCE', 'ALPHAIND', 'GAMMATEX']);
    expect(out.rows[1]).toMatchObject({ refs: { bse_code: '590001', bse_symbol: 'ALPHAIND' }, draft: { face_value: '2', exchange: 'BSE', sector: 'Industrials' } });
    expect(out.skipped).toEqual([{ line: 5, label: '590010 DELTAFIN DELTA FINANCE LTD.', message: 'Its status on BSE is "Suspended".' }]);
    expect(() => parse(bseListed, 'EQUITY_L.csv')).toThrow('This file is not the BSE list of scrips');
  });
});

describe('NSE corporate actions', () => {
  it('reads what a purpose states and nothing more', () => {
    expect(readPurpose('Interim Dividend - Rs 2.50 Per Share')).toEqual({ kind: 'dividend', amount: '2.5', parts: 1 });
    expect(readPurpose('Dividend - Re 1 Per Share')).toMatchObject({ kind: 'dividend', amount: '1' });
    expect(readPurpose('Dividend - Rs 5 Per Share/Special Dividend - Rs 2 Per Share')).toEqual({ kind: 'dividend', amount: '7', parts: 2 });
    expect(readPurpose('Dividend - Rs 3 Per Share & Special Dividend Re 1 Per Share')).toMatchObject({ amount: '4', parts: 2 });
    expect(readPurpose('Bonus 1:2')).toEqual({ kind: 'bonus', ratio_num: '1', ratio_den: '2' });
    // Rs 10 to Rs 2: five shares for each one held. Rs 10 to Rs 4: five for every two.
    expect(readPurpose('Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share')).toEqual({ kind: 'split', ratio_num: '5', ratio_den: '1' });
    expect(readPurpose('Face Value Split (Sub-Division) - From Rs 5 /- Per Share To Re 1/- Per Share')).toEqual({ kind: 'split', ratio_num: '5', ratio_den: '1' });
    expect(readPurpose('Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 4/- Per Share')).toEqual({ kind: 'split', ratio_num: '5', ratio_den: '2' });
    expect(readPurpose('Rights 3:10 @ Premium Rs 15/-')).toEqual({ kind: 'rights', ratio_num: '3', ratio_den: '10' });
    for (const p of ['Buy Back', 'Interest Payment', 'Demerger', 'Dividend', 'Scheme Of Arrangement - Bonus Ncrps 1:1',
      'Distribution - Rs 3.91 Per Unit Consists Of Rs 1.20 Per Unit As Interest/ Re 0.97 Per Unit As Dividend']) {
      expect(readPurpose(p).skip, p).toBeTypeOf('string');
    }
  });

  it('turns announcements into draft actions and lists the rest with the reason', () => {
    const out = parse(nseCorporateActions, 'CF-CA-equities.csv');
    expect(out.total).toBe(8);
    expect(out.rows.map((r) => [r.line, r.refs.nse_symbol, r.action.kind, r.action.ex_date, r.action.amount, r.action.ratio_num, r.action.ratio_den])).toEqual([
      [2, 'ALPHAIND', 'dividend', '2026-12-10', '2.5', '', ''],
      [3, 'ALPHAIND', 'bonus', '2026-12-18', '', '1', '2'],
      [4, 'BETACHEM', 'split', '2026-12-11', '', '5', '1'],
      [5, 'BETACHEM', 'dividend', '2026-12-21', '4', '', ''],
      [6, 'GAMMATEX', 'rights', '2026-12-14', '', '3', '10'],
      [9, 'OMEGAPWR', 'dividend', '2026-12-16', '4', '', ''],
    ]);
    expect(out.rows[3].action.narration).toBe('Dividend - Rs 3 Per Share & Special Dividend Re 1 Per Share (amounts added together)');
    expect(out.skipped.map((s) => s.line)).toEqual([7, 8]);
    expect(out.skipped[0].message).toMatch(/^"Buy Back" is not a cash dividend/);
  });
});

describe('registrar transaction reports', () => {
  it('reads the CAMS transaction-wise report', () => {
    const out = parse(camsTransactions, 'cams_wbr2.csv');
    expect(out.layout.id).toBe('cams_wbr2');
    expect(out.errors).toEqual([]);
    expect(out.rows).toHaveLength(7);
    expect(out.rows[0]).toMatchObject({
      line: 2, folio: '1001234/56', product: 'SMLCDG', typeCodes: ['P'], date: '2026-12-02', units: '66.663', amount: '10000', price: '150', stamp_duty: '0.5', stt: '0',
      external_ref: 'CAMS/1001234/56/70010001', reversal: false, investor: 'Sample Investor One',
    });
    expect(out.rows[4]).toMatchObject({ typeCodes: ['DP'], units: '0', amount: '412', tds: '41.2' });
    // A rejection comes with negative figures and mode R: flagged, with the figures made positive.
    expect(out.rows[5]).toMatchObject({ reversal: true, units: '32.893', amount: '5000' });
  });

  it('reads month-first dates only when told to, and reports what it cannot read', () => {
    const text = fixture('cams_wbr2.csv').toString().replace(/02-Dec-2026/g, '12/02/2026');
    expect(camsTransactions.parse(text, { options: { date_order: 'MDY' } }).rows[0].date).toBe('2026-12-02');
    expect(camsTransactions.parse(text, {}).rows[0].date).toBe('2026-02-12');
    const bad = camsTransactions.parse(fixture('cams_wbr2.csv').toString().replace('66.663,10000.00', 'sixty,10000.00').replace('U9002,03-Dec-2026', 'U9002,31-Nov-2026'), {});
    expect(bad.errors).toEqual([
      { line: 2, field: 'UNITS', message: 'expected a number of units, found "sixty"' },
      { line: 3, field: 'TRADDATE', message: 'expected a date like 04-Dec-2026 or 2026-12-04 or 04/12/2026 or 20261204, found "31-Nov-2026"' },
    ]);
    expect(() => parse(camsTransactions, 'kfintech_mfsd201.csv')).toThrow('This file is not the CAMS transaction-wise report');
  });

  it('flags a transaction number that appears twice', () => {
    const text = fixture('cams_wbr2.csv').toString().replace('70010002', '70010001');
    const out = camsTransactions.parse(text, {});
    expect(out.errors).toEqual([{ line: 3, field: 'TRXNNO', message: 'expected each transaction once, but this one is already on line 2' }]);
    expect(out.rows).toHaveLength(6);
  });

  it('reads the KFintech transaction report; a switch is told by its flag', () => {
    const out = parse(kfintechTransactions, 'kfintech_mfsd201.csv');
    expect(out.layout.id).toBe('kfintech_mfsd201');
    expect(out.rows.map((r) => [r.typeCodes, r.date, r.units, r.amount, r.price, r.external_ref])).toEqual([
      [['P'], '2026-12-02', '542.299', '10000', '18.44', 'KFIN/5550001234/880001'],
      [['R'], '2026-12-04', '100', '1850', '18.5', 'KFIN/5550001234/880002'],
      [['SI', 'P'], '2026-12-04', '50', '925', '18.5', 'KFIN/5550001234/880003'],
    ]);
    expect(out.rows[0]).toMatchObject({ product: 'SPIXDG', stamp_duty: '0.5', folio: '5550001234' });
  });
});
