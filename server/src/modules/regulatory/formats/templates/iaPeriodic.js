// Investment adviser half-yearly periodic report: the complaints and client parts.
import { IA_CLIENT_CATEGORIES } from '../classify.js';

const clientColumns = [{ key: 'label', label: 'Particulars', type: 'text' }, ...IA_CLIENT_CATEGORIES.map((c) => ({ key: c.value, label: c.label, group: c.group })), { key: 'total', label: 'Total (A+B+C+D+E+F)' }];
const row = (key, label, type) => ({ key, label, type });

export default {
  code: 'ia-periodic-half-yearly', name: 'Investment adviser half-yearly periodic report (complaints and clients)', regulator: 'SEBI', audience: 'Investment advisers',
  version: '2024.05', effective_from: '2024-05-07',
  source: { reference: 'SEBI/HO/MIRSD/MIRSD-PoD-2/P/CIR/2024/38, Annexure I; master circular HO/38/12/11(2)2026-MIRSD-POD/I/4300/2026, paragraph 30', date: '2024-05-07', title: 'Periodic reporting format for Investment Advisers' },
  verification: 'regulation_text',
  verification_note: 'Row and column headings follow Annexure I of the 2024 circular. The master circular now says the format is the one specified by the supervisory body, whose current form is behind a login and was not seen, so this layout may be out of date.',
  known_gaps: [
    'Part 1 (general details of the adviser) is not produced: it is about the firm, its people and its certificates.',
    'The break-up of complaints by type and the split of fees by fee mode and for accredited investors are not held; those rows are left empty.',
    'Clients are advisory accounts; an agreement is taken to start on the account\'s opening date and to end on its closing date.',
    'Assets under advice are shown for every advisory account, not only for clients on the asset-based fee mode.',
    'Not presented as the current official form: check it against the supervisory body\'s portal before use.',
  ],
  frequency: 'Half-yearly (periods ending 30 September and 31 March), within 30 days', period: 'half_year', subject: 'firm', unit: 'rupee', decimals: 0,
  title: 'Periodic report for the half year ended on {period_to}', builder: 'iaPeriodic',
  sheets: [
    { name: 'Part 2 Complaints', tables: [{
      key: 'complaints', title: 'Details of the complaints against Investment Adviser (IA) for the half year ended on {period_to}',
      columns: [{ key: 'label', label: 'Particulars', type: 'text' }, { key: 'scores', label: 'Complaints received through SCORES' }, { key: 'other', label: 'Complaints from other sources' }, { key: 'total', label: 'Total' }],
      rows: [row('opening', 'Number of complaints pending at the end of previous half yearly period (a)', 'count'), row('received', 'Number of complaints received during the period (b)', 'count'),
        row('resolved', 'Total number of complaints resolved during the period (c)', 'count'), row('closing', 'Total number of complaints pending at the end of the period (a+b-c) = (d)', 'count'),
        row('up_to_21', 'Ageing of pending complaints: up to 21 days', 'count'), row('d22_90', 'Ageing of pending complaints: 22-90 Days', 'count'), row('over_90', 'Ageing of pending complaints: more than 90 Days', 'count'),
        row('average_days', 'Average Complaint resolution time', 'days')],
    }] },
    { name: 'Part 3 Clients', tables: [{
      key: 'clients', title: 'Details of Clients, Assets under Advice (AUA) and Fees for the half year ended on {period_to}', columns: clientColumns,
      rows: [row('opening', 'Number of clients at the end of the previous half yearly period (i)', 'count'), row('entered', 'Number of client agreements entered into during the period (ii)', 'count'),
        row('ended', 'Number of client agreements expired/terminated during the period (iii)', 'count'), row('closing', 'Number of clients at the end of the period (iv = i + ii - iii)', 'count'),
        row('max_day', 'Maximum number of client agreements in force on a single day during the period', 'count'),
        row('fees_fixed', 'Total Fees under fixed fee mode (a) (in Rs.)', 'amount'), row('fees_aua', 'Total Fees under AUA based fee mode (b) (in Rs.)', 'amount'), row('fees_accredited', 'Total Fees collected for Accredited Investors (c) (in Rs.)', 'amount'),
        row('fees_total', 'Total Fees (a + b + c = d) (in Rs.)', 'amount'),
        row('aua_equity', 'Net Assets under Advice as at the end of the period (in Rs.): Equity', 'amount'), row('aua_debt', 'Net Assets under Advice: Debt', 'amount'), row('aua_derivatives', 'Net Assets under Advice: Equity Derivatives', 'amount'),
        row('aua_mutual_funds', 'Net Assets under Advice: Mutual funds', 'amount'), row('aua_other', 'Net Assets under Advice: Other SEBI regulated products and other investment products', 'amount'), row('aua_total', 'Net Assets under Advice: Total', 'amount')],
    }] },
  ],
};
