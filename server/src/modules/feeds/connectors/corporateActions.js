// The NSE corporate action announcement file. Each announcement the file states precisely enough (a cash
// dividend, a bonus, a split or consolidation, a rights ratio) becomes a draft corporate action; everything
// else is listed with the reason it was left for a person.
import { Decimal } from '../../../lib/money.js';
import { FeedFormatError, headerIndex, records } from '../text.js';
import { date, ratio, rowReader, text } from '../fields.js';

const NSE_CA = { id: 'nse_corporate_actions', label: 'NSE corporate actions download (CF-CA-equities)', version: '9 columns, as served in December 2026' };

const AMOUNT = '(?:rs|re|inr)?\\.?\\s*(\\d+(?:\\.\\d+)?)';
const DIVIDEND_PART = new RegExp(`^(?:(?:\\d+(?:st|nd|rd|th)\\s+)?(?:interim|final|special|spl)\\s+)?(?:int\\s*)?dividend\\s*-?\\s*${AMOUNT}\\s*(?:per\\s+(?:share|sh|unit)\\.?)?$`, 'i');
const BONUS = /^bonus\s+(\d+)\s*:\s*(\d+)$/i;
const RIGHTS = /^rights\s+(\d+)\s*:\s*(\d+)\b/i;
const SPLIT = new RegExp(`^(?:face value split\\s*\\(sub-?division\\)|face value split|sub-?division|consolidation)\\s*-?\\s*from\\s+${AMOUNT}\\s*(?:per\\s+share\\s+)?to\\s+${AMOUNT}(?:\\s*per\\s+share)?$`, 'i');

/**
 * What an announcement's "purpose" text says, as far as it can be read without guessing:
 *   { kind: 'dividend', amount }            'Interim Dividend - Rs 2.50 Per Share'; several parts on one line are added up
 *   { kind: 'bonus', ratio_num, ratio_den } 'Bonus 1:2' is one new share for every two held
 *   { kind: 'split', ratio_num, ratio_den } 'Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share' is 5 for 1
 *   { kind: 'rights', ratio_num, ratio_den }
 * or { skip: reason }.
 */
export function readPurpose(purpose) {
  const clean = String(purpose || '').replace(/\/-/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return { skip: 'The announcement has no purpose text.' };

  let m = BONUS.exec(clean);
  if (m) return Number(m[1]) > 0 && Number(m[2]) > 0 ? { kind: 'bonus', ratio_num: m[1], ratio_den: m[2] } : { skip: 'The bonus ratio has a zero in it.' };

  m = SPLIT.exec(clean);
  if (m) {
    if (!(Number(m[1]) > 0) || !(Number(m[2]) > 0) || Number(m[1]) === Number(m[2])) return { skip: 'The face values in the announcement do not describe a split.' };
    const [num, den] = ratio(m[1], m[2]);
    return { kind: 'split', ratio_num: num, ratio_den: den };
  }

  m = RIGHTS.exec(clean);
  if (m) return Number(m[1]) > 0 && Number(m[2]) > 0 ? { kind: 'rights', ratio_num: m[1], ratio_den: m[2] } : { skip: 'The rights ratio has a zero in it.' };

  if (/dividend/i.test(clean) && !/distribution|consist/i.test(clean)) {
    const parts = clean.split(/\s*(?:\/|&|\band\b)\s*/i).filter(Boolean);
    let total = new Decimal(0);
    for (const part of parts) {
      const d = DIVIDEND_PART.exec(part);
      if (!d) return { skip: `The dividend amount could not be read from "${clean.slice(0, 120)}". Enter it in Corporate actions.` };
      total = total.plus(d[1]);
    }
    if (!total.gt(0)) return { skip: 'The dividend amount is zero.' };
    return { kind: 'dividend', amount: total.toFixed(), parts: parts.length };
  }

  return { skip: `"${clean.slice(0, 120)}" is not a cash dividend, bonus, split or rights issue this feed can read. Enter it in Corporate actions if it affects a holding.` };
}

export const nseCorporateActions = {
  code: 'nse_corporate_actions',
  name: 'NSE corporate actions',
  group: 'Corporate actions',
  kind: 'corporate_action',
  template: 'corporate_actions',
  accept: '.csv,.zip',
  description: 'Announced dividends, bonuses, splits and rights issues. Each becomes a draft corporate action for review; nothing is applied to accounts.',
  fileHint: 'CF-CA-equities-….csv from the corporate actions page of the NSE website',
  layouts: [{ ...NSE_CA, verified: 'Checked against the file NSE served on 6 December 2026 (announcements of June to December 2026).' }],
  parse(textContent) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const h = headerIndex(recs[0].cells, ['SYMBOL', 'SERIES', 'PURPOSE', 'EX-DATE'], ['COMPANY NAME', 'FACE VALUE', 'RECORD DATE', 'BOOK CLOSURE START DATE', 'BOOK CLOSURE END DATE']);
    if (!h.ok) {
      throw new FeedFormatError(
        'This file is not the NSE corporate actions download: its first line must have the headings SYMBOL, COMPANY NAME, SERIES, PURPOSE, FACE VALUE, EX-DATE, RECORD DATE, BOOK CLOSURE START DATE, BOOK CLOSURE END DATE.',
        [{ path: 'file', message: `Missing: ${h.missing.join(', ')}` }],
      );
    }
    const rows = [];
    const errors = [];
    const skipped = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const symbol = r.read('SYMBOL', () => text(get('SYMBOL'), { what: 'a symbol', max: 60 }));
      const purpose = r.read('PURPOSE', () => text(get('PURPOSE'), { what: 'a purpose', max: 1000 }));
      const exDate = r.read('EX-DATE', () => date(get('EX-DATE'), ['DD-MMM-YYYY'], { blank: true }));
      const recordDate = r.read('RECORD DATE', () => date(get('RECORD DATE'), ['DD-MMM-YYYY'], { blank: true }));
      if (!r.ok) continue;
      const label = `${symbol} ${get('COMPANY NAME')}`.trim();
      const series = get('SERIES');
      const what = readPurpose(purpose);
      if (what.skip) {
        skipped.push({ line, label, message: what.skip });
        continue;
      }
      if (!exDate) {
        skipped.push({ line, label, message: 'No ex-date has been announced for it yet.' });
        continue;
      }
      rows.push({
        line, isins: [], refs: { nse_symbol: symbol }, code: symbol, key: `nse_symbol:${symbol}`, label, series,
        action: {
          kind: what.kind, ex_date: exDate, record_date: recordDate || '', amount: what.amount || '', ratio_num: what.ratio_num || '', ratio_den: what.ratio_den || '',
          narration: `${purpose}${what.parts > 1 ? ' (amounts added together)' : ''}`.slice(0, 500),
        },
      });
    }
    return {
      layout: NSE_CA, rows, errors, skipped, total: recs.length - 1,
      notes: ['The file has no ISIN column: rows are matched on the NSE symbol (a security whose code or saved NSE symbol equals it).'],
    };
  },
};
