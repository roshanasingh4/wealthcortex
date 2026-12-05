import { SOURCE_ROWS } from './complaintTables.js';

const count = (key, label) => ({ key, label, type: 'count' });
export default {
  code: 'aif-complaints', name: 'Alternative fund investor complaints data', regulator: 'SEBI', audience: 'Alternative investment funds',
  version: '2026.06', effective_from: '2026-06-03',
  source: { reference: 'HO/19/34/11(6)2025-AFD-POD1/I/12928/2026, paragraphs 2.3.3 and 2.3.4 and Annexure 5', date: '2026-06-03', title: 'Master Circular for Alternative Investment Funds: Complaints Data to be displayed by AIFs for each scheme' },
  verification: 'verified', verification_note: 'Headings and rows checked against Annexure 5 of the master circular.',
  known_gaps: ['The annexure is per scheme. Complaints are recorded against investor accounts, not schemes, so one table is produced for all schemes of the fund together.', 'The average resolution time is shown to one decimal; the annexure states no precision.'],
  frequency: 'Quarterly, compiled within 7 days of the quarter end', period: 'quarter', subject: 'firm', unit: 'rupee', decimals: 0,
  title: 'Complaints Data to be displayed by AIFs for each scheme', builder: 'complaints', options: { activity: 'aif', annualYears: 3, completedYearsOnly: true },
  sheets: [{ name: 'Complaints', tables: [
    {
      key: 'period', title: 'Investor complaints data for the quarter ending {period_to}',
      columns: [{ key: 'sl', label: 'S. No.', type: 'serial' }, { key: 'label', label: 'Investor Complaints received from', type: 'text' }, count('opening', 'Pending as at the end of the last quarter'), count('received', 'Received'), count('resolved', 'Resolved'),
        count('closing', 'Total Pending at the end of the quarter'), count('over_3_months', 'Pending complaints > 3 months'), { key: 'average_days', label: 'Average Resolution time ^ (in days)', type: 'days' }],
      rows: SOURCE_ROWS('Total'),
      notes: ['^ Average Resolution time is the sum total of time taken to resolve each complaint in days, in the current quarter divided by total number of complaints resolved in the current quarter.'],
    },
    {
      key: 'annual', title: 'Investor complaints data for last three Financial Years (FY)', dynamic: true, totalLabel: 'Total',
      columns: [{ key: 'sl', label: 'S. No.', type: 'serial' }, { key: 'label', label: 'FY', type: 'text' }, count('opening', 'Carried forward from previous FY'), count('received', 'Received'), count('resolved', 'Resolved'), count('closing', 'Pending at the end of FY')],
    },
  ] }],
};
