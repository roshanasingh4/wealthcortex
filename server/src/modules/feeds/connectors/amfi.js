// AMFI files: the daily NAV file (NAVAll.txt) and the scheme master.
import { FeedFormatError, headerIndex, lines, norm, records } from '../text.js';
import { date, decimal, isIsin, rowReader, text } from '../fields.js';

/** The code a scheme gets in the security master when it is added from an AMFI file. */
export const amfiSecurityCode = (schemeCode) => `AMFI${schemeCode}`;

/**
 * Detailed security type for an AMFI scheme category ('Equity Scheme - Large Cap Fund', 'Debt Scheme - Liquid Fund',
 * 'Income', 'Growth', ...). Null when the category does not say whether the fund is equity, debt or hybrid
 * (index funds, funds of funds, solution-oriented schemes): somebody has to choose.
 */
export function subtypeForCategory(category) {
  const c = String(category || '').toLowerCase();
  if (/liquid|overnight|money market/.test(c)) return 'MF_LIQUID';
  if (/hybrid|balanced|arbitrage|multi asset|equity savings/.test(c)) return 'MF_HYB_OPEN';
  if (/debt|income|gilt|bond|duration|fixed term|floater|credit risk|banking and psu/.test(c)) return 'MF_DEBT_OPEN';
  if (/equity|elss|growth|cap fund|sectoral|thematic|dividend yield|value fund|contra|focused/.test(c)) return 'MF_EQ_OPEN';
  return null;
}

/** growth | payout | reinvest from the words of an option or a scheme name; null when it cannot be told. */
export function fundOption(...texts) {
  const s = texts.filter(Boolean).join(' ').toLowerCase();
  if (/re-?invest/.test(s)) return 'reinvest';
  if (/idcw|dividend|payout|income distribution|bonus/.test(s)) return 'payout';
  if (/growth|cumulative/.test(s)) return 'growth';
  return null;
}

export function fundPlan(...texts) {
  const s = texts.filter(Boolean).join(' ').toLowerCase();
  if (/\bdirect\b/.test(s)) return 'Direct';
  if (/\bregular\b/.test(s)) return 'Regular';
  return null;
}

// ---------------------------------------------------------------- daily NAV

const NAV_2026 = { id: 'amfi_nav_8', label: 'NAVAll.txt with Plan and Option columns', version: '8 fields, as published in December 2026' };
const NAV_6 = { id: 'amfi_nav_6', label: 'NAVAll.txt (six fields)', version: '6 fields, the layout published for many years before the Plan and Option columns were added' };

const HEAD_8 = ['Scheme Code', 'ISIN Div Payout/ ISIN Growth', 'ISIN Div Reinvestment', 'Scheme Name', 'Plan', 'Option', 'Net Asset Value', 'Date'];
const HEAD_6 = ['Scheme Code', 'ISIN Div Payout/ ISIN Growth', 'ISIN Div Reinvestment', 'Scheme Name', 'Net Asset Value', 'Date'];
const sameHead = (cells, head) => cells.length === head.length && head.every((h, i) => norm(cells[i]) === norm(h));

const SECTION = /^(Open Ended|Close Ended|Interval Fund)\s+Schemes?\s*\((.*)\)\s*$/i;

export const amfiNav = {
  code: 'amfi_nav',
  name: 'AMFI daily NAV',
  group: 'Prices',
  kind: 'price',
  template: 'prices',
  priceSource: 'amfi',
  accept: '.txt,.csv,.zip',
  description: 'Net asset values of every mutual fund scheme, as AMFI publishes them each evening.',
  fileHint: 'NAVAll.txt',
  layouts: [
    { ...NAV_2026, verified: 'Checked against the file AMFI published on 6 December 2026.' },
    { ...NAV_6, verified: 'Built from the earlier published layout (the same file without the Plan and Option fields); not re-checked against a file, since AMFI no longer serves it.' },
  ],
  parse(textContent) {
    const all = lines(textContent).filter((l) => l.content.trim() !== '');
    if (!all.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const head = all[0].content.split(';').map((c) => c.trim());
    const layout = sameHead(head, HEAD_8) ? NAV_2026 : sameHead(head, HEAD_6) ? NAV_6 : null;
    if (!layout) {
      throw new FeedFormatError(
        `This file is not an AMFI NAV file: its first line must be "${HEAD_8.join(';')}" (or the older six-field heading without Plan and Option).`,
        [{ path: 'file', message: 'Headings not recognised' }],
      );
    }
    const width = layout === NAV_2026 ? 8 : 6;
    const rows = [];
    const errors = [];
    const skipped = [];
    let total = 0;
    let badIsins = 0;
    let section = { structure: '', category: '' };
    let amc = '';
    for (const { line, content } of all.slice(1)) {
      if (!content.includes(';')) {
        const m = SECTION.exec(content.trim());
        if (m) section = { structure: m[1], category: m[2].trim() };
        else amc = content.trim();
        continue;
      }
      total++;
      const cells = content.split(';').map((c) => c.trim());
      const r = rowReader(line, errors);
      if (cells.length !== width) {
        r.fail('', `expected ${width} fields separated by semicolons, found ${cells.length}`);
        continue;
      }
      const [code, isin1, isin2, schemeName] = cells;
      const plan = width === 8 ? cells[4] : '';
      const option = width === 8 ? cells[5] : '';
      const nav = cells[width - 2];
      if (!/^\d{3,9}$/.test(code)) r.fail('Scheme Code', `expected a scheme code of digits, found "${code.slice(0, 40)}"`);
      const name = r.read('Scheme Name', () => text(schemeName, { what: 'a scheme name', max: 300 }));
      const day = r.read('Date', () => date(cells[width - 1], ['DD-MMM-YYYY']));
      const fullName = [name, plan, option].filter(Boolean).join(' - ');
      // AMFI writes "N.A." where a scheme has not declared a NAV.
      const noNav = /^(n\.?a\.?|-|)$/i.test(nav);
      const close = noNav ? null : r.read('Net Asset Value', () => decimal(nav, { what: 'a NAV', min: 0 }));
      if (!r.ok) continue;
      if (noNav || Number(close) === 0) {
        skipped.push({ line, label: `${code} ${fullName}`, message: 'AMFI published no NAV for this scheme.' });
        continue;
      }
      // The ISIN fields hold '-' when there is none, and now and then a stray word: only real ISINs are used.
      const isins = [isin1, isin2].map((v) => v.toUpperCase()).filter(isIsin);
      badIsins += [isin1, isin2].filter((v) => v !== '' && v !== '-' && !isIsin(v.toUpperCase())).length;
      const subtype = subtypeForCategory(section.category);
      const opt = fundOption(option, isins.length > 1 ? 'payout' : '', option ? '' : name);
      rows.push({
        line, date: day, close, isins, refs: { amfi_code: code }, code: amfiSecurityCode(code), label: `${code} ${fullName}`, rank: 0, key: `amfi_code:${code}`,
        draft: {
          code: amfiSecurityCode(code), name: fullName, isin: isins[0] || '', security_subtype: subtype || '', fund_plan: fundPlan(plan, plan ? '' : name) || '', fund_option: opt || '',
          note: [amc, section.category].filter(Boolean).join(', '),
        },
      });
    }
    const notes = [];
    if (badIsins) notes.push(`${badIsins} ISIN ${badIsins === 1 ? 'field holds' : 'fields hold'} something that is not an ISIN; ${badIsins === 1 ? 'that scheme is' : 'those schemes are'} matched on the scheme code only.`);
    const dates = new Set(rows.map((r) => r.date));
    if (dates.size > 1) notes.push(`The file carries NAVs of ${dates.size} different dates (schemes that have stopped declaring keep their last one). Each NAV is saved on its own date.`);
    return { layout, source: 'amfi', notes, rows, errors, skipped, total };
  },
};

// ---------------------------------------------------------------- scheme master

const SCHEME_MASTER = { id: 'amfi_scheme_master', label: 'AMFI scheme data download', version: '10 columns, as served in December 2026' };

export const amfiSchemes = {
  code: 'amfi_scheme_master',
  name: 'AMFI scheme master',
  group: 'Security master',
  kind: 'master',
  template: 'securities',
  accept: '.csv,.zip',
  description: 'Every mutual fund scheme with its AMFI code, ISIN, category and launch date. Choose which schemes to add to the security master.',
  fileHint: 'the "Download scheme data" CSV from the AMFI portal',
  layouts: [{ ...SCHEME_MASTER, verified: 'Checked against the file the AMFI portal served on 6 December 2026.' }],
  parse(textContent) {
    const recs = records(textContent);
    if (!recs.length) throw new FeedFormatError('The file is empty.', [{ path: 'file', message: 'No rows' }]);
    const optional = ['AMC', 'Scheme Name', 'Scheme Type', 'Scheme Minimum Amount', 'Launch Date', 'Closure Date'];
    const ISIN_HEAD = 'ISIN Div Payout/ ISIN GrowthISIN Div Reinvestment';
    const h = headerIndex(recs[0].cells, ['Code', 'Scheme Category', 'Scheme NAV Name', ISIN_HEAD], optional);
    if (!h.ok) {
      throw new FeedFormatError(
        'This file is not the AMFI scheme master: its first line must have the headings AMC, Code, Scheme Name, Scheme Type, Scheme Category, Scheme NAV Name, ... and the combined ISIN column.',
        [{ path: 'file', message: `Missing: ${h.missing.join(', ')}` }],
      );
    }
    const rows = [];
    const errors = [];
    for (const { line, cells } of recs.slice(1)) {
      const get = (name) => h.get(cells, name);
      const r = rowReader(line, errors);
      const code = get('Code');
      if (!/^\d{3,9}$/.test(code)) r.fail('Code', `expected a scheme code of digits, found "${code.slice(0, 40)}"`);
      const name = r.read('Scheme NAV Name', () => text(get('Scheme NAV Name'), { what: 'a scheme name', max: 300 }));
      if (!r.ok) continue;
      // The last column runs the payout/growth ISIN and the reinvestment ISIN together with nothing between them.
      const packed = get(ISIN_HEAD).toUpperCase().replace(/\s+/g, '');
      const isins = [packed.slice(0, 12), packed.slice(12, 24)].filter(isIsin);
      const category = get('Scheme Category');
      rows.push({
        line, isins, refs: { amfi_code: code }, key: `amfi_code:${code}`, label: `${code} ${name}`,
        draft: {
          code: amfiSecurityCode(code), name, isin: isins[0] || '', security_subtype: subtypeForCategory(category) || '', fund_plan: fundPlan(name) || '',
          fund_option: fundOption(isins.length > 1 ? 'payout' : '', name) || '', note: [get('AMC'), category].filter(Boolean).join(', '),
        },
      });
    }
    return {
      layout: SCHEME_MASTER, notes: ['A scheme whose category does not say whether it is an equity, debt or hybrid fund comes through without a detailed type, and one whose name does not say growth or payout without an option: complete those rows in the import batch before submitting it.'],
      rows, errors, skipped: [], total: recs.length - 1,
    };
  },
};
