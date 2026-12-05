import { annualTrend, monthTable, monthlyTrend } from './complaintTables.js';

export default {
  code: 'pms-complaints-website', name: 'Portfolio manager complaint data for the website', regulator: 'SEBI', audience: 'Portfolio managers',
  version: '2025.07', effective_from: '2025-07-16',
  source: { reference: 'SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, paragraph 7.2 and Annexure 7A', date: '2025-07-16', title: 'Master Circular for Portfolio Managers: Format of Complaint data to be displayed by the Portfolio Managers' },
  verification: 'verified', verification_note: 'Headings, rows and footnotes checked against Annexure 7A of the master circular.',
  known_gaps: ['The annexure does not say how many years the annual table covers; the last three financial years and the current one are shown.', 'The average resolution time is shown to one decimal; the annexure states no precision.'],
  frequency: 'Monthly, on the website by the 7th of the following month', period: 'month', subject: 'firm', unit: 'rupee', decimals: 0,
  title: 'Format of Complaint data to be displayed by the Portfolio Managers', builder: 'complaints', options: { activity: 'pms', annualYears: 4 },
  sheets: [{ name: 'Complaints', tables: [monthTable(), monthlyTrend(),
    annualTrend({ serial: 'SN', resolved: 'Resolved**', pending: 'Pending##', notes: ['** Inclusive of complaints of previous years resolved in the current year.', '## Inclusive of complaints pending as on the last day of the year.'] })] }],
};
