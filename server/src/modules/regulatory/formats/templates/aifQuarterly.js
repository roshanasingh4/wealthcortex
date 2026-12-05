// Alternative investment fund quarterly activity report. Sheet names, table titles and headings follow the
// template published by the industry association (wording kept as published, including its numbering).
import { AIF_INVESTOR_CATEGORIES, AIF_SECTORS } from '../classify.js';

const scheme = { key: 'scheme', label: 'Name of Scheme* (A)', type: 'text' };
const investorColumns = (type) => [{ key: 'sl', label: 'Sl. No', type: 'serial' }, { key: 'scheme', label: 'Name of the Scheme*', type: 'text' },
  ...AIF_INVESTOR_CATEGORIES.map((c) => ({ key: c.value, label: c.label, group: c.group, type })), { key: 'total', label: 'Total', type }];
const investorNotes = (word) => [
  `Note 1: ${word} for Sponsor or Manager or their directors/partners/employees are to be provided in the above table only if they are investors in that particular scheme.`,
  'Note 3: In case of change in status of other investors, the most recent status as on the date of the report is to be reported.',
];

export default {
  code: 'aif-quarterly-activity', name: 'Alternative fund quarterly activity report', regulator: 'SEBI', audience: 'Alternative investment funds',
  version: '2026.03', effective_from: '2026-03-05',
  source: { reference: 'HO/19/28/(1)2026-AFD-SEC3/I/6176/2026; reporting format published by the industry association on 5 March 2026', date: '2026-03-04', title: 'Regulatory Reporting by AIFs: Reporting Format for AIFs (Quarterly)' },
  verification: 'verified',
  verification_note: 'Sheet names, table titles, headings and dropdown values checked against the published quarterly workbook and its PDF.',
  known_gaps: [
    'How the regulator\'s portal takes the report (file upload or screen entry) is not public; this output is for transcription and review.',
    'Re-investment drawdowns are not recorded separately, so column (D) of Table 2 is zero.',
    'Capital distributions (G) are the capital distributions declared and paid; redemptions of units are not included.',
    'Portfolio investments (E) and divestments (F) are purchases and cost of sales in the fund account, less securities marked as temporary investments.',
    'The annual activity report (29 tables) is not produced: most of what it asks for is not held in this system.',
    'The quarterly report is not filed for the quarter ending March; the annual report covers it.',
  ],
  frequency: 'Quarterly, within 15 calendar days of the quarter end (not for the March quarter)', period: 'quarter', subject: 'firm', unit: 'crore', decimals: 2,
  title: 'Reporting Format for AIFs (Quarterly)', builder: 'aifQuarterly',
  sheets: [
    { name: '1. General Information on AIF', tables: [
      {
        key: 'general', title: 'TABLE 1: GENERAL INFORMATION ABOUT THE AIF',
        columns: [{ key: 'sl', label: 'Sl. No', type: 'serial' }, { key: 'label', label: 'Particulars', type: 'text' }, { key: 'value', label: 'Details', type: 'text' }],
        rows: [{ key: 'name', label: 'Name of the AIF*' }, { key: 'registration_no', label: 'Registration Number*' }, { key: 'category', label: 'Category and Sub-category of the AIF* [Refer Note 1]' }],
      },
      {
        key: 'capital', title: 'Table 2: Details of Capital raised and invested (Rs. Cr)', subtitle: 'Details of Capital Raised', dynamic: true,
        columns: [{ key: 'sl', label: 'S.No', type: 'serial' }, scheme,
          ...[['corpus', 'Total written Commitment signed as at the end of reporting period (Corpus)* (B)'], ['funds_raised', 'Gross Cumulative Funds raised as at the end of reporting period* (C)'],
            ['reinvestment', 'Cumulative Re-investment drawdown made as at the end of reporting period* (D)'], ['investments', 'Cumulative Portfolio Investments made as at the end of reporting period* (E)'],
            ['divestments', 'Cumulative Cost of Divestment made as at the end of reporting period* (F)'], ['distributions', 'Cumulative Principal/ Capital Distributions made to the investors as at the end of reporting period* (G)'],
          ].map(([key, label]) => ({ key, label, type: 'amount' }))],
      },
      {
        key: 'holdings', title: 'Table 3: Details of Holdings as at the end of reporting period acquired', subtitle: 'Details of Investments', dynamic: true,
        columns: [{ key: 'sl', label: 'S.No', type: 'serial' }, scheme, { key: 'investee_type', label: 'Type of Investee Company (B)', type: 'text' }, { key: 'security_type', label: 'Type of Security (C)', type: 'text' },
          { key: 'sector', label: 'Sector (D)', type: 'text' }, { key: 'cost', label: 'Cost of Holding as at the end of period (for all investments including offshore) (Rs. Cr) (E)', type: 'amount' },
          { key: 'value', label: 'Latest value of Holding in Rs. Cr (F)', type: 'amount' }],
      },
    ] },
    { name: '4. Information on Investors', tables: [
      { key: 'investor_numbers', title: 'Table 4.1.: Details of Number of investors in AIF (in Nos.)', columns: investorColumns('count'), dynamic: true, notes: investorNotes('Count') },
      { key: 'investor_commitments', title: 'Table 4.2.: Commitment received from various categories of investors in AIFs (in Rs. Crore)', columns: investorColumns('amount'), dynamic: true, notes: investorNotes('Values') },
      { key: 'investor_funds', title: 'Table 4.3.: Funds raised from various categories of investors in AIFs (in Rs. Crore)', columns: investorColumns('amount'), dynamic: true, notes: investorNotes('Values') },
    ] },
    { name: '5. Sector List', tables: [{
      key: 'sectors', title: 'Sector List', columns: [{ key: 'sl', label: 'S.No', type: 'serial' }, { key: 'label', label: 'Sector Name', type: 'text' }], rows: AIF_SECTORS.map((label, i) => ({ key: `s${i + 1}`, label })),
    }] },
  ],
};
