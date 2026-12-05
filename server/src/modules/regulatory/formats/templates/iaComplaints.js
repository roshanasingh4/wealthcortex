import { annualTrend, monthTable, monthlyTrend } from './complaintTables.js';

const month = monthTable();
export default {
  code: 'ia-complaints-website', name: 'Investment adviser complaint data for the website', regulator: 'SEBI', audience: 'Investment advisers',
  version: '2026.02', effective_from: '2026-02-06',
  source: { reference: 'HO/38/12/11(2)2026-MIRSD-POD/I/4300/2026, paragraph 7.5 and Annexure C', date: '2026-02-06', title: 'Master Circular for Investment Advisers: Complaint data to be displayed by IAs' },
  verification: 'verified', verification_note: 'Headings, rows and footnotes checked against Annexure C of the master circular.',
  known_gaps: ['Only complaints marked as being about the investment adviser activity are counted; a complaint is not assigned to it automatically.', 'The annexure does not say how many years the annual table covers; the last three financial years and the current one are shown.'],
  frequency: 'Monthly, on the website or app by the 7th of the following month', period: 'month', subject: 'firm', unit: 'rupee', decimals: 0,
  title: 'Complaint data to be displayed by IAs', builder: 'complaints', options: { activity: 'ia', annualYears: 4 },
  sheets: [{ name: 'Complaints', tables: [
    { ...month, notes: ['Number of complaints received during month against the IA due to impersonation by some other entity: {impersonation}', '* Inclusive of complaints of previous months resolved in the current month.', '# Inclusive of complaints pending as on the last day of the month.', ...month.notes] },
    monthlyTrend(), annualTrend({ notes: ['*Inclusive of complaints of previous years resolved in the current year.', '#Inclusive of complaints pending as on the last day of the year.'] }),
  ] }],
};
