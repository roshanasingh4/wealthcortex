// Exchange daily price files ("bhavcopy"): NSE and BSE cash market, NSE futures and options.
//
// Current layout: the common UDiFF bhavcopy both exchanges moved to on 8 July 2024 (34 columns, ISO dates).
// Earlier layouts are read too, because archives of them are still what many firms hold.
import { FeedFormatError, headerIndex, records } from '../text.js';
import { FieldError, date, decimal, isin, rowReader, text } from '../fields.js';

const UDIFF_REQUIRED = ['TradDt', 'Sgmt', 'Src', 'FinInstrmTp', 'FinInstrmId', 'ISIN', 'TckrSymb', 'SctySrs', 'FinInstrmNm', 'ClsPric', 'SttlmPric'];
const UDIFF_OPTIONAL = ['BizDt', 'XpryDt', 'FininstrmActlXpryDt', 'StrkPric', 'OptnTp', 'OpnPric', 'HghPric', 'LwPric', 'LastPric', 'PrvsClsgPric', 'UndrlygPric',
  'OpnIntrst', 'ChngInOpnIntrst', 'TtlTradgVol', 'TtlTrfVal', 'TtlNbOfTxsExctd', 'SsnId', 'NewBrdLotQty', 'Rmks', 'Rsvd1', 'Rsvd2', 'Rsvd3', 'Rsvd4'];

const UDIFF = { id: 'udiff', label: 'UDiFF common bhavcopy', version: 'UDiFF, in use since 8 July 2024' };

const noLayout = (name, expected) => new FeedFormatError(
  `This file is not ${name}: its first line does not carry the headings of any layout this feed reads. ${expected}`,
  [{ path: 'file', message: 'Headings not recognised' }],
);

const unknownNote = (h) => (h.unknown.length ? [`The file has ${h.unknown.length === 1 ? 'a column' : 'columns'} this layout does not define (${h.unknown.slice(0, 5).join(', ')}); ${h.unknown.length === 1 ? 'it was' : 'they were'} not read.`] : []);

/** Series whose instruments cannot be added to the master from a price file: the file lacks what a debt record needs. */
const DEBT_SERIES = /^(GS|TB|SG|N[0-9A-Z]|Y[0-9A-Z]|Z[0-9A-Z]|D[0-9A-Z]|IV|RR)$/;

/** What the security master would need to add an equity-style instrument seen in a price file. */
function draftFromCash({ exchange, code, name, isinCode, series }) {
  if (!isinCode) return { refused: 'The file gives no ISIN for it. Add it in Securities.' };
  if (exchange === 'NSE' && series === 'GB') return { code, name, isin: isinCode, security_subtype: 'GOLD_SGB', exchange };
  if (exchange === 'NSE' && DEBT_SERIES.test(series || '')) return { refused: `Series ${series} is a debt instrument; a price file does not carry its coupon and maturity. Add it in Securities.` };
  return { code, name, isin: isinCode, security_subtype: 'EQ_LISTED', exchange };
}

// When one ISIN is listed under several series on a day, the price of the main board is the one to keep.
const SERIES_RANK = ['EQ', 'BE', 'BZ', 'SM', 'ST'];
const rankOf = (series) => {
  const i = SERIES_RANK.indexOf(series);
  return i < 0 ? SERIES_RANK.length : i;
};

function udiffCash(recs, h, { src, scheme, sourceName }) {
  const rows = [];
  const errors = [];
  const skipped = [];
  for (const { line, cells } of recs.slice(1)) {
    const get = (name) => h.get(cells, name);
    const r = rowReader(line, errors);
    if (get('Src') !== src || get('Sgmt') !== 'CM') {
      r.fail('Src', `expected a ${src} cash market row (Sgmt CM, Src ${src}), found Sgmt "${get('Sgmt')}", Src "${get('Src')}"`);
      continue;
    }
    const day = r.read('TradDt', () => date(get('TradDt'), ['YYYY-MM-DD']));
    const symbol = r.read('TckrSymb', () => text(get('TckrSymb'), { what: 'a symbol', max: 60 }));
    const isinCode = r.read('ISIN', () => isin(get('ISIN'), { blank: true }));
    const close = r.read('ClsPric', () => decimal(get('ClsPric'), { what: 'a closing price', min: 0 }));
    if (!r.ok) continue;
    const series = get('SctySrs');
    const name = get('FinInstrmNm') || symbol;
    const label = `${symbol}${series ? ` (${series})` : ''} ${name}`.trim();
    if (Number(close) === 0) {
      skipped.push({ line, label, message: 'The file has no closing price for it (0).' });
      continue;
    }
    const id = get('FinInstrmId');
    const refs = src === 'NSE' ? { nse_symbol: symbol } : { bse_code: id, bse_symbol: symbol };
    rows.push({
      line, date: day, close, isins: isinCode ? [isinCode] : [], refs, code: src === 'NSE' ? symbol : null, label, rank: src === 'NSE' ? rankOf(series) : 0,
      key: isinCode ? `isin:${isinCode}` : `${scheme}:${src === 'NSE' ? symbol : id}`,
      draft: draftFromCash({ exchange: src, code: symbol, name, isinCode, series }),
    });
  }
  return { layout: UDIFF, source: sourceName, notes: unknownNote(h), rows, errors, skipped, total: recs.length - 1 };
}

function wrongExchange(recs, h, expected, feedName) {
  const first = recs[1]?.cells;
  if (!first) return;
  const src = h.get(first, 'Src');
  const sgmt = h.get(first, 'Sgmt');
  if (src === expected.src && sgmt === expected.sgmt) return;
  const what = `${src || 'unknown exchange'} ${sgmt === 'CM' ? 'cash market' : sgmt === 'FO' ? 'futures and options' : sgmt || ''}`.trim();
  throw new FeedFormatError(`This is a ${what} file, not ${feedName}. Choose the feed that matches the file.`, [{ path: 'file', message: `Src ${src}, Sgmt ${sgmt}` }]);
}

const read = (textContent) => {
  const recs = records(textContent);
  if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
  return recs;
};

// ---------------------------------------------------------------- NSE cash market

const NSE_LEGACY = { id: 'nse_cm_legacy', label: 'NSE cmDDMMMYYYYbhav.csv', version: 'Pre-UDiFF layout, published until 5 July 2024' };
const NSE_FULL = { id: 'nse_sec_bhavdata_full', label: 'NSE sec_bhavdata_full (with delivery data)', version: 'Layout as published in December 2026' };

function nseLegacy(recs, h) {
  const rows = [];
  const errors = [];
  const skipped = [];
  for (const { line, cells } of recs.slice(1)) {
    const get = (name) => h.get(cells, name);
    const r = rowReader(line, errors);
    const day = r.read('TIMESTAMP', () => date(get('TIMESTAMP'), ['DD-MMM-YYYY']));
    const symbol = r.read('SYMBOL', () => text(get('SYMBOL'), { what: 'a symbol', max: 60 }));
    const isinCode = r.read('ISIN', () => isin(get('ISIN'), { blank: true }));
    const close = r.read('CLOSE', () => decimal(get('CLOSE'), { what: 'a closing price', positive: true }));
    if (!r.ok) continue;
    const series = get('SERIES');
    rows.push({
      line, date: day, close, isins: isinCode ? [isinCode] : [], refs: { nse_symbol: symbol }, code: symbol, label: `${symbol}${series ? ` (${series})` : ''}`, rank: rankOf(series),
      key: isinCode ? `isin:${isinCode}` : `nse_symbol:${symbol}`,
      draft: draftFromCash({ exchange: 'NSE', code: symbol, name: symbol, isinCode, series }),
    });
  }
  return { layout: NSE_LEGACY, source: 'nse', notes: [], rows, errors, skipped, total: recs.length - 1 };
}

function nseFull(recs, h) {
  const rows = [];
  const errors = [];
  for (const { line, cells } of recs.slice(1)) {
    const get = (name) => h.get(cells, name);
    const r = rowReader(line, errors);
    const day = r.read('DATE1', () => date(get('DATE1'), ['DD-MMM-YYYY']));
    const symbol = r.read('SYMBOL', () => text(get('SYMBOL'), { what: 'a symbol', max: 60 }));
    const close = r.read('CLOSE_PRICE', () => decimal(get('CLOSE_PRICE'), { what: 'a closing price', positive: true }));
    if (!r.ok) continue;
    const series = get('SERIES');
    rows.push({
      line, date: day, close, isins: [], refs: { nse_symbol: symbol }, code: symbol, label: `${symbol}${series ? ` (${series})` : ''}`, rank: rankOf(series), key: `nse_symbol:${symbol}`,
      draft: { refused: 'This layout has no ISIN column. Add the security in Securities, or load the UDiFF bhavcopy instead.' },
    });
  }
  return {
    layout: NSE_FULL, source: 'nse', rows, errors, skipped: [], total: recs.length - 1,
    notes: ['This layout has no ISIN column: rows are matched on the NSE symbol (a security whose code or saved NSE symbol equals it).'],
  };
}

export const nseCash = {
  code: 'nse_cm_bhavcopy',
  name: 'NSE equity bhavcopy',
  group: 'Prices',
  kind: 'price',
  template: 'prices',
  priceSource: 'nse',
  accept: '.csv,.zip',
  description: 'Closing prices of everything traded on the NSE cash market for a day.',
  fileHint: 'BhavCopy_NSE_CM_0_0_0_YYYYMMDD_F_0000.csv.zip (or the CSV inside it)',
  layouts: [
    { ...UDIFF, verified: 'Checked against the file NSE published for 4 December 2026.' },
    { ...NSE_LEGACY, verified: 'Checked against the archived file for 5 July 2024.' },
    { ...NSE_FULL, verified: 'Checked against the file NSE published for 4 December 2026.' },
  ],
  parse(textContent) {
    const recs = read(textContent);
    const head = recs[0].cells;
    let h = headerIndex(head, UDIFF_REQUIRED, UDIFF_OPTIONAL);
    if (h.ok) {
      wrongExchange(recs, h, { src: 'NSE', sgmt: 'CM' }, 'the NSE equity bhavcopy');
      return udiffCash(recs, h, { src: 'NSE', scheme: 'nse_symbol', sourceName: 'nse' });
    }
    h = headerIndex(head, ['SYMBOL', 'SERIES', 'CLOSE', 'TIMESTAMP', 'ISIN'], ['OPEN', 'HIGH', 'LOW', 'LAST', 'PREVCLOSE', 'TOTTRDQTY', 'TOTTRDVAL', 'TOTALTRADES']);
    if (h.ok) return nseLegacy(recs, h);
    h = headerIndex(head, ['SYMBOL', 'SERIES', 'DATE1', 'CLOSE_PRICE'], ['PREV_CLOSE', 'OPEN_PRICE', 'HIGH_PRICE', 'LOW_PRICE', 'LAST_PRICE', 'AVG_PRICE', 'TTL_TRD_QNTY', 'TURNOVER_LACS', 'NO_OF_TRADES', 'DELIV_QTY', 'DELIV_PER']);
    if (h.ok) return nseFull(recs, h);
    throw noLayout('an NSE equity bhavcopy', 'Expected the UDiFF headings (TradDt, BizDt, Sgmt, Src, FinInstrmTp, ...), the older SYMBOL, SERIES, OPEN, ..., TIMESTAMP, ISIN, or sec_bhavdata_full (SYMBOL, SERIES, DATE1, ...).');
  },
};

// ---------------------------------------------------------------- BSE cash market

const BSE_ISIN = { id: 'bse_eq_isincode', label: 'BSE EQ_ISINCODE_DDMMYY.CSV', version: 'Pre-UDiFF layout, published until 5 July 2024' };
const BSE_PLAIN = { id: 'bse_eq_plain', label: 'BSE EQDDMMYY.CSV', version: 'Pre-UDiFF layout without ISIN or date columns, published until 5 July 2024' };

function bseLegacy(recs, h, layout, fileName) {
  const rows = [];
  const errors = [];
  const withIsin = layout === BSE_ISIN;
  let fileDate = null;
  if (!withIsin) {
    // This layout carries its date only in the file name: EQ050724.CSV is 5 July 2024.
    const m = /EQ(\d{2})(\d{2})(\d{2})(?:_CSV)?\.(?:csv|zip)$/i.exec(fileName || '');
    try {
      fileDate = m ? date(`${m[1]}/${m[2]}/20${m[3]}`, ['DD/MM/YYYY']) : null;
    } catch {
      fileDate = null;
    }
    if (!fileDate) {
      throw new FeedFormatError(
        'This older BSE layout has no date column, so the date is read from the file name, which must be EQDDMMYY.CSV (for example EQ050724.CSV). Rename the file to what BSE called it and upload it again.',
        [{ path: 'file', message: 'No date in the file or its name' }],
      );
    }
  }
  for (const { line, cells } of recs.slice(1)) {
    const get = (name) => h.get(cells, name);
    const r = rowReader(line, errors);
    const scrip = r.read('SC_CODE', () => {
      const v = text(get('SC_CODE'), { what: 'a scrip code', max: 12 });
      if (!/^\d{4,7}$/.test(v)) throw new FieldError(`expected a scrip code of digits, found "${v}"`);
      return v;
    });
    const close = r.read('CLOSE', () => decimal(get('CLOSE'), { what: 'a closing price', positive: true }));
    const day = withIsin ? r.read('TRADING_DATE', () => date(get('TRADING_DATE'), ['DD-MMM-YY', 'DD-MMM-YYYY'])) : fileDate;
    const isinCode = withIsin ? r.read('ISIN_CODE', () => isin(get('ISIN_CODE'), { blank: true })) : null;
    if (!r.ok) continue;
    const name = get('SC_NAME');
    rows.push({
      line, date: day, close, isins: isinCode ? [isinCode] : [], refs: { bse_code: scrip }, code: null, label: `${scrip} ${name}`.trim(), rank: 0,
      key: isinCode ? `isin:${isinCode}` : `bse_code:${scrip}`,
      draft: isinCode ? { refused: 'This older layout has no symbol to use as a code. Add the security in Securities.' } : { refused: 'This layout has no ISIN column. Add the security in Securities.' },
    });
  }
  return {
    layout, source: 'bse', rows, errors, skipped: [], total: recs.length - 1,
    notes: withIsin ? [] : [`The date ${fileDate} was read from the file name.`, 'This layout has no ISIN column: rows are matched on the BSE scrip code saved against a security.'],
  };
}

export const bseCash = {
  code: 'bse_cm_bhavcopy',
  name: 'BSE equity bhavcopy',
  group: 'Prices',
  kind: 'price',
  template: 'prices',
  priceSource: 'bse',
  accept: '.csv,.zip',
  description: 'Closing prices of everything traded on the BSE equity segment for a day.',
  fileHint: 'BhavCopy_BSE_CM_0_0_0_YYYYMMDD_F_0000.CSV',
  layouts: [
    { ...UDIFF, verified: 'Checked against the file BSE published for 4 December 2026.' },
    { ...BSE_ISIN, verified: 'Checked against the archived file for 5 July 2024.' },
    { ...BSE_PLAIN, verified: 'Checked against the archived file for 5 July 2024.' },
  ],
  parse(textContent, { fileName } = {}) {
    const recs = read(textContent);
    const head = recs[0].cells;
    let h = headerIndex(head, UDIFF_REQUIRED, UDIFF_OPTIONAL);
    if (h.ok) {
      wrongExchange(recs, h, { src: 'BSE', sgmt: 'CM' }, 'the BSE equity bhavcopy');
      return udiffCash(recs, h, { src: 'BSE', scheme: 'bse_code', sourceName: 'bse' });
    }
    const common = ['SC_GROUP', 'SC_TYPE', 'OPEN', 'HIGH', 'LOW', 'LAST', 'PREVCLOSE', 'NO_TRADES', 'NO_OF_SHRS', 'NET_TURNOV', 'TDCLOINDI', 'FILLER2', 'FILLER3'];
    h = headerIndex(head, ['SC_CODE', 'SC_NAME', 'CLOSE', 'ISIN_CODE', 'TRADING_DATE'], common);
    if (h.ok) return bseLegacy(recs, h, BSE_ISIN, fileName);
    h = headerIndex(head, ['SC_CODE', 'SC_NAME', 'CLOSE'], common);
    if (h.ok) return bseLegacy(recs, h, BSE_PLAIN, fileName);
    throw noLayout('a BSE equity bhavcopy', 'Expected the UDiFF headings (TradDt, BizDt, Sgmt, Src, FinInstrmTp, ...) or the older SC_CODE, SC_NAME, SC_GROUP, ...');
  },
};

// ---------------------------------------------------------------- NSE futures and options

const FO_LEGACY = { id: 'nse_fo_legacy', label: 'NSE foDDMMMYYYYbhav.csv', version: 'Pre-UDiFF layout, published until 5 July 2024' };

const KIND_OF = { CE: 'call', PE: 'put' };

/** One contract of the file: what identifies it and its closing and settlement price. */
function contract({ line, day, symbol, name, isFuture, expiry, strike, option, close, settle, index }) {
  const kind = isFuture ? 'future' : KIND_OF[option];
  const strikeText = isFuture ? '' : strike;
  return {
    line, date: day, close, settle, symbol, name,
    contract: { underlying: symbol, expiry, kind, strike: isFuture ? null : strike },
    // Unknown contracts are reported per underlying and kind of instrument, not one line per strike.
    group: `${symbol}|${isFuture ? 'future' : 'option'}`,
    groupLabel: `${symbol} ${index ? 'index' : 'stock'} ${isFuture ? 'futures' : 'options'}`,
    label: name || `${symbol} ${expiry} ${isFuture ? 'future' : `${strikeText} ${option}`}`,
    refs: name ? { nse_contract: name } : {},
  };
}

function foRows(recs, read1) {
  const rows = [];
  const errors = [];
  const skipped = [];
  for (const { line, cells } of recs.slice(1)) {
    const r = rowReader(line, errors);
    const row = read1(cells, r);
    if (!r.ok || !row) continue;
    // A contract that did not trade has a zero close; its settlement price is still the price of the day.
    const close = Number(row.close) > 0 ? row.close : row.settle;
    if (!(Number(close) > 0)) {
      skipped.push({ line, label: row.name || row.symbol, message: 'The file has neither a closing nor a settlement price for it (0).' });
      continue;
    }
    rows.push(contract({ ...row, line, close, settle: Number(row.settle) > 0 ? row.settle : null }));
  }
  return { rows, errors, skipped, total: recs.length - 1 };
}

export const nseDerivatives = {
  code: 'nse_fo_bhavcopy',
  name: 'NSE futures and options bhavcopy',
  group: 'Prices',
  kind: 'derivative_price',
  // The prices template has a settlement price column, so these become an import batch like any other price file.
  template: 'prices',
  priceSource: 'nse',
  accept: '.csv,.zip',
  description: 'Closing and settlement prices of NSE futures and options contracts for a day. Only contracts that are in the security master are loaded.',
  fileHint: 'BhavCopy_NSE_FO_0_0_0_YYYYMMDD_F_0000.csv.zip (or the CSV inside it)',
  layouts: [
    { ...UDIFF, verified: 'Checked against the file NSE published for 4 December 2026.' },
    { ...FO_LEGACY, verified: 'Checked against the archived file for 5 July 2024.' },
  ],
  parse(textContent) {
    const recs = read(textContent);
    const head = recs[0].cells;
    let h = headerIndex(head, [...UDIFF_REQUIRED, 'XpryDt', 'StrkPric', 'OptnTp'], UDIFF_OPTIONAL);
    if (h.ok) {
      wrongExchange(recs, h, { src: 'NSE', sgmt: 'FO' }, 'the NSE futures and options bhavcopy');
      const out = foRows(recs, (cells, r) => {
        const get = (name) => h.get(cells, name);
        const type = get('FinInstrmTp');
        if (!['IDF', 'STF', 'IDO', 'STO'].includes(type)) {
          r.fail('FinInstrmTp', `expected IDF, STF, IDO or STO, found "${type}"`);
          return null;
        }
        const isFuture = type.endsWith('F');
        const option = get('OptnTp');
        if (!isFuture && !KIND_OF[option]) r.fail('OptnTp', `expected CE or PE, found "${option}"`);
        return {
          day: r.read('TradDt', () => date(get('TradDt'), ['YYYY-MM-DD'])),
          symbol: r.read('TckrSymb', () => text(get('TckrSymb'), { what: 'an underlying symbol', max: 60 })),
          name: get('FinInstrmNm'),
          isFuture, option, index: type.startsWith('ID'),
          expiry: r.read('XpryDt', () => date(get('XpryDt'), ['YYYY-MM-DD'])),
          strike: isFuture ? null : r.read('StrkPric', () => decimal(get('StrkPric'), { what: 'a strike price', positive: true })),
          close: r.read('ClsPric', () => decimal(get('ClsPric'), { what: 'a closing price', min: 0 })),
          settle: r.read('SttlmPric', () => decimal(get('SttlmPric'), { what: 'a settlement price', min: 0 })),
        };
      });
      return { layout: UDIFF, source: 'nse', notes: unknownNote(h), ...out };
    }
    h = headerIndex(head, ['INSTRUMENT', 'SYMBOL', 'EXPIRY_DT', 'STRIKE_PR', 'OPTION_TYP', 'CLOSE', 'SETTLE_PR', 'TIMESTAMP'], ['OPEN', 'HIGH', 'LOW', 'CONTRACTS', 'VAL_INLAKH', 'OPEN_INT', 'CHG_IN_OI']);
    if (h.ok) {
      const out = foRows(recs, (cells, r) => {
        const get = (name) => h.get(cells, name);
        const type = get('INSTRUMENT');
        if (!/^(FUT|OPT)(IDX|STK|IVX)$/.test(type)) {
          r.fail('INSTRUMENT', `expected FUTIDX, FUTSTK, OPTIDX or OPTSTK, found "${type}"`);
          return null;
        }
        const isFuture = type.startsWith('FUT');
        const option = get('OPTION_TYP');
        if (!isFuture && !KIND_OF[option]) r.fail('OPTION_TYP', `expected CE or PE, found "${option}"`);
        return {
          day: r.read('TIMESTAMP', () => date(get('TIMESTAMP'), ['DD-MMM-YYYY'])),
          symbol: r.read('SYMBOL', () => text(get('SYMBOL'), { what: 'an underlying symbol', max: 60 })),
          name: '',
          isFuture, option, index: !type.endsWith('STK'),
          expiry: r.read('EXPIRY_DT', () => date(get('EXPIRY_DT'), ['DD-MMM-YYYY'])),
          strike: isFuture ? null : r.read('STRIKE_PR', () => decimal(get('STRIKE_PR'), { what: 'a strike price', positive: true })),
          close: r.read('CLOSE', () => decimal(get('CLOSE'), { what: 'a closing price', min: 0 })),
          settle: r.read('SETTLE_PR', () => decimal(get('SETTLE_PR'), { what: 'a settlement price', min: 0 })),
        };
      });
      return { layout: FO_LEGACY, source: 'nse', notes: [], ...out };
    }
    throw noLayout('an NSE futures and options bhavcopy', 'Expected the UDiFF headings (TradDt, BizDt, Sgmt, Src, FinInstrmTp, ...) or the older INSTRUMENT, SYMBOL, EXPIRY_DT, ...');
  },
};
