// Data tables of the portfolio manager's disclosure document (the dynamic part).
export default {
  code: 'pms-disclosure-tables', name: 'Portfolio manager disclosure document data tables', regulator: 'SEBI', audience: 'Portfolio managers',
  version: '2025.09', effective_from: '2025-09-09',
  source: { reference: 'SEBI/HO/IMD/IMD-RAC-3/P/CIR/2025/125; master circular SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, Annexure 4C and paragraph 4.7.2', date: '2025-09-09', title: 'Format of Disclosure Document for Portfolio Managers' },
  verification: 'verified',
  verification_note: 'Table headings checked against the disclosure document circular, Annexure 4C and the table of paragraph 4.7.2. The circular prescribes no year-by-year layout for client representation; one block per financial year end is produced.',
  known_gaps: [
    'Only the data tables are produced: client representation (12(i)), performance (14) and investments in related parties (16). The rest of the document is text, audited financial statements and audit observations.',
    'Related-party transactions under the accounting standards (12(ii)) come from the firm\'s own books, not from this system.',
    'Whether a client is an associate or group company is taken from the account classification; an unclassified account counts under Others.',
  ],
  frequency: 'When the document is updated', period: 'quarter', subject: 'firm', unit: 'crore', decimals: 2,
  title: 'Disclosure Document: data tables as on {period_to}', builder: 'pmsDisclosure',
  sheets: [
    { name: '12 Client representation', tables: [{
      key: 'clients', title: '12(i). Client Representation', dynamic: true,
      columns: [{ key: 'category', label: 'Category of clients', type: 'text' }, { key: 'clients', label: 'No. of clients', type: 'count' }, { key: 'funds', label: 'Funds managed (Rs. Cr.)', type: 'amount' },
        { key: 'service', label: 'Discretionary / Non-Discretionary (if available)', type: 'text' }],
    }] },
    { name: '14 Performance', tables: [{
      key: 'performance', title: '14. Performance of the Portfolio Manager', dynamic: true,
      columns: [{ key: 'approach', label: 'Investment Approach', type: 'text' }, { key: 'label', label: 'Particulars', type: 'text' }, { key: 'current', label: 'Current Year (April 01 – {period_to})', type: 'percent' },
        { key: 'y1', label: 'Year 1 ({fy1})', type: 'percent' }, { key: 'y2', label: 'Year 2 ({fy2})', type: 'percent' }, { key: 'y3', label: 'Year 3 ({fy3})', type: 'percent' }],
      notes: ['Performance is the time-weighted rate of return, net of all fees and charges levied by the portfolio manager. Each column is the return of that period and is not annualised.'],
    }] },
    { name: '16 Related parties', tables: [{
      key: 'related', title: '16. Details of investments in the securities of related parties of the portfolio manager', dynamic: true,
      columns: [{ key: 'sl', label: 'Sr. No.', type: 'serial' }, { key: 'approach', label: 'Investment Approach, if any', type: 'text' }, { key: 'party', label: 'Name of the associate/related party', type: 'text' },
        { key: 'cost', label: 'Investment amount (cost of investment) as on last day of the previous calendar quarter (INR in crores)', type: 'amount' },
        { key: 'value', label: 'Value of investment as on last day of the previous calendar quarter (INR in crores)', type: 'amount' },
        { key: 'pct', label: 'percentage of total AUM as on last day of the previous calendar quarter', type: 'percent' }],
    }] },
  ],
};
