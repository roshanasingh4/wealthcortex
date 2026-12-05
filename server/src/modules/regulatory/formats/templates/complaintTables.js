// The complaint tables shared by the portfolio manager, fund and adviser complaint data formats.
const count = (key, label) => ({ key, label, type: 'count' });
export const SOURCE_ROWS = (totalLabel) => [{ key: 'direct', label: 'Directly from Investors' }, { key: 'scores', label: 'SEBI (SCORES)' }, { key: 'other', label: 'Other Sources (if any)' }, { key: 'total', label: totalLabel, total: true, noSerial: true }];

export const monthTable = (totalLabel = 'Grand Total') => ({
  key: 'period', title: 'Data for the month ending - {period_to}',
  columns: [{ key: 'sl', label: 'Sr. No.', type: 'serial' }, { key: 'label', label: 'Received from', type: 'text' }, count('opening', 'Pending at the end of last month'), count('received', 'Received'), count('resolved', 'Resolved*'),
    count('closing', 'Total Pending#'), count('over_3_months', 'Pending complaints > 3 months'), { key: 'average_days', label: 'Average Resolution time^ (in days)', type: 'days' }],
  rows: SOURCE_ROWS(totalLabel),
  notes: ['^ Average Resolution time is the sum total of time taken to resolve each complaint in days, in the current month divided by total number of complaints resolved in the current month.'],
});
export const monthlyTrend = () => ({
  key: 'monthly', title: 'Trend of monthly disposal of complaints', dynamic: true, totalLabel: 'Grand Total',
  columns: [{ key: 'sl', label: 'Sr. No.', type: 'serial' }, { key: 'label', label: 'Month', type: 'text' }, count('opening', 'Carried forward from previous month'), count('received', 'Received'), count('resolved', 'Resolved*'), count('closing', 'Pending#')],
  notes: ['*Inclusive of complaints of previous months resolved in the current month.', '#Inclusive of complaints pending as on the last day of the month.'],
});
export const annualTrend = ({ serial = 'Sr. No.', resolved = 'Resolved*', pending = 'Pending#', notes }) => ({
  key: 'annual', title: 'Trend of annual disposal of complaints', dynamic: true, totalLabel: 'Grand Total',
  columns: [{ key: 'sl', label: serial, type: 'serial' }, { key: 'label', label: 'Year', type: 'text' }, count('opening', 'Carried forward from previous year'), count('received', 'Received'), count('resolved', resolved), count('closing', pending)],
  notes,
});
