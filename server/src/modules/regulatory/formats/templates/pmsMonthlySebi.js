// Portfolio manager monthly report to SEBI. Headings follow Annexure 5A of the master circular.
const investors = (keyLabel = 'Particulars') => [
  { key: 'label', label: keyLabel, type: 'text' },
  { key: 'pf_epfo', label: 'PF/EPFO', group: 'Domestic Clients' }, { key: 'corporate', label: 'Corporates', group: 'Domestic Clients' }, { key: 'non_corporate', label: 'Non-Corporates', group: 'Domestic Clients' },
  { key: 'non_resident', label: 'Non Residents', group: 'Foreign Clients' }, { key: 'fpi', label: 'FPI', group: 'Foreign Clients' }, { key: 'foreign_other', label: 'Others', group: 'Foreign Clients' },
  { key: 'total', label: 'Total' },
];
const clientRows = (valueLabel) => [
  { key: 'clients', label: 'No. of unique Clients as on last day of the month', type: 'count' },
  { key: 'aum', label: valueLabel, type: 'amount' },
];
const assets = [
  { key: 'equity_listed', label: 'Listed', group: 'Equity' }, { key: 'equity_unlisted', label: 'Unlisted', group: 'Equity' },
  { key: 'plain_debt_listed', label: 'Listed', group: 'Plain Debt' }, { key: 'plain_debt_unlisted', label: 'Unlisted', group: 'Plain Debt' },
  { key: 'structured_debt_listed', label: 'Listed', group: 'Structured Debt' }, { key: 'structured_debt_unlisted', label: 'Unlisted', group: 'Structured Debt' },
  { key: 'derivatives_equity', label: 'Equity', group: 'Derivatives' }, { key: 'derivatives_commodity', label: 'Commodity', group: 'Derivatives' }, { key: 'derivatives_others', label: 'Others', group: 'Derivatives' },
  { key: 'mutual_funds', label: 'Mutual Funds' }, { key: 'others', label: 'Others' }, { key: 'total', label: 'Total' },
].map((c) => ({ ...c, type: 'amount' }));
const flows = [
  { key: 'inflow_month', label: 'Inflow during the month (in INR crores)', group: 'During the Month' }, { key: 'outflow_month', label: 'Outflow during the month (in INR crores)', group: 'During the Month' },
  { key: 'net_month', label: 'Net Inflow (+ve)/ Outflow (-ve) during the month (in INR crores)', group: 'During the Month' },
  { key: 'inflow_fy', label: 'Inflow during the FY since April 01 to {period_to} (in INR crores)', group: 'During the FY' }, { key: 'outflow_fy', label: 'Outflow during the FY since April 01 to {period_to} (in INR crores)', group: 'During the FY' },
  { key: 'net_fy', label: 'Net Inflow (+ve)/ Outflow (-ve) during the FY since April 01 to {period_to} (in INR crores)', group: 'During the FY' },
].map((c) => ({ ...c, type: 'amount' }));
const transactions = {
  columns: [{ key: 'sl', label: 'Sl. No.', type: 'serial' }, { key: 'label', label: 'Particulars', type: 'text' }, { key: 'value', label: 'Figures' }],
  rows: [
    { key: 'sales', label: 'Sales in the month (in INR crores)', type: 'amount' }, { key: 'purchases', label: 'Purchases in the month (in INR crores)', type: 'amount' },
    { key: 'turnover', label: 'Portfolio Turnover Ratio = (Higher of Purchases or Sales in the month /Average AUM)', type: 'ratio' },
  ],
  notes: ['Note: Average AUM to be computed based on daily average'],
};
const approach = { key: 'approach', label: 'Investment Approach', type: 'text' };
const PERIODS = [['1m', '1 Month'], ['3m', '3 Months'], ['6m', '6 months'], ['1y', '1 Year'], ['2y', '2 Year'], ['3y', '3 Year'], ['4y', '4 Year'], ['5y', '5 Year'], ['si', 'Since Inception']];

export default {
  code: 'pms-monthly-sebi', name: 'Portfolio manager monthly report to SEBI', regulator: 'SEBI', audience: 'Portfolio managers',
  version: '2025.07', effective_from: '2025-07-16',
  source: { reference: 'SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, paragraph 5.1 and Annexure 5A', date: '2025-07-16', title: 'Master Circular for Portfolio Managers: Format for Monthly Report to SEBI' },
  verification: 'verified',
  verification_note: 'Headings checked against Annexure 5A of the master circular. The performance table of section E is an image in the circular and was read from a page render.',
  known_gaps: [
    'The entry screens of the SEBI intermediaries portal and the association\'s upload file were not seen (both need a login); this output is for transcription and review, not for direct upload.',
    'Co-investment section L asks for foreign corporates, which the investor category does not separate: that column is left empty.',
    'The circular gives no formula for the one-year turnover ratio of section J; the monthly formula is applied to twelve months.',
    'No rounding rule and no annualisation rule are stated in the circular; amounts are shown to two decimals of a crore and returns over one year are annualised.',
    'New portfolio manager regulations take effect on 1 April 2027 and the regulator has said the formats will be revised; no revised format had been published when this template was written.',
  ],
  frequency: 'Monthly, within 7 working days of the month end', period: 'month', subject: 'firm', unit: 'crore', decimals: 2,
  title: 'Report for the month of {month} FY {fy}',
  builder: 'pmsMonthly',
  sheets: [
    { name: 'Services', tables: [{
      key: 'services', title: 'Type of Services Offered',
      columns: [{ key: 'sl', label: 'Sl. No.', type: 'serial' }, { key: 'label', label: 'Type of Service Offered', type: 'text' }, { key: 'offered', label: 'Whether the service is offered', type: 'text' }],
      rows: [{ key: 'discretionary', label: 'Discretionary Service' }, { key: 'non_discretionary', label: 'Non-Discretionary Service' }, { key: 'advisory', label: 'Advisory Service' }, { key: 'co_investment', label: 'Co-investment Service' }],
    }] },
    { name: 'I Discretionary', heading: 'I. Data for Discretionary Services', tables: [
      { key: 'd_clients', title: 'A. Break-up of clients of the Portfolio Manager', columns: investors(), rows: clientRows('Assets under Management (AUM) as on last day of the month') },
      { key: 'd_assets', title: 'B. Break-up of assets under management of the Portfolio Manager', subtitle: 'Assets Under Management as on last day of the month (in INR crores)', columns: [approach, ...assets], dynamic: true, totalLabel: 'Total' },
      { key: 'd_flows', title: 'C. Funds Inflow/ Outflow', columns: [approach, ...flows], dynamic: true, totalLabel: 'Total' },
      { key: 'd_transactions', title: 'D. Transaction Data', ...transactions },
      {
        key: 'd_performance', title: 'E. Performance Data', subtitle: 'Table 1',
        columns: [{ key: 'strategy', label: 'Strategy', type: 'text' }, approach, { key: 'aum', label: 'AUM (INR Cr.)', type: 'amount' }, ...PERIODS.map(([key, label]) => ({ key, label, group: 'TWRR Returns (%)', type: 'percent' }))],
        dynamic: true,
      },
    ] },
    { name: 'II Non-discretionary', heading: 'II. Data for Non- Discretionary Services', tables: [
      { key: 'n_clients', title: 'F. Break-up of clients of the Portfolio Manager', columns: investors(), rows: clientRows('Assets under Management (AUM) as on last day of the month') },
      { key: 'n_assets', title: 'G. Break-up of assets under management of the Portfolio Manager', subtitle: 'Assets Under Management as on last day of the month (in INR crores)', columns: assets, dynamic: true },
      { key: 'n_flows', title: 'H. Funds Inflow/ Outflow', columns: flows.map((c) => ({ ...c, group: c.group === 'During the Month' ? 'Funds Inflow/Outflow During the Month' : 'Funds Inflow/Outflow During the FY' })), dynamic: true },
      { key: 'n_transactions', title: 'I. Transaction Data', ...transactions },
      {
        key: 'n_performance', title: 'J. Performance Data', dynamic: true,
        columns: [{ key: 'aum', label: 'AUM (in INR Cr)', type: 'amount' }, { key: 'return_1m', label: '1 month', group: 'Returns (%)', type: 'percent' }, { key: 'return_1y', label: '1 year', group: 'Returns (%)', type: 'percent' },
          { key: 'turnover_1m', label: '1 month', group: 'Portfolio Turnover Ratio', type: 'ratio' }, { key: 'turnover_1y', label: '1 year', group: 'Portfolio Turnover Ratio', type: 'ratio' }],
      },
    ] },
    { name: 'III Advisory', heading: 'III. Data for Advisory Services', tables: [
      { key: 'a_clients', title: 'K. Break-up of client base of the Portfolio Manager', columns: investors('Type of Client'), rows: clientRows('Value of the Assets for which Advisory Services are being given (Amount in INR crores)') },
    ] },
    { name: 'IV Co-investment', heading: 'IV. Data for Co-investment Services', tables: [
      {
        key: 'c_clients', title: 'L. Break-up of clients of the Portfolio Manager',
        columns: [{ key: 'label', label: 'Type of Client', type: 'text' }, { key: 'corporate', label: 'Corporates', group: 'Domestic Clients' }, { key: 'non_corporate', label: 'Non-Corporates', group: 'Domestic Clients' },
          { key: 'foreign_corporate', label: 'Corporates', group: 'Foreign Clients' }, { key: 'non_resident', label: 'Non Residents', group: 'Foreign Clients' }, { key: 'foreign_other', label: 'Others', group: 'Foreign Clients' }, { key: 'total', label: 'Total Clients' }],
        rows: clientRows('Value of the Assets for which Co-investment Services are being given (Amount in INR crores)'),
      },
      {
        key: 'c_assets', title: 'M. Break-up of assets under management of the Portfolio Manager', dynamic: true,
        columns: [{ key: 'inflow', label: 'Funds In-flow in the month', type: 'amount' }, { key: 'outflow', label: 'Funds Out-flow in the month', type: 'amount' },
          ...[['equity', 'Equity'], ['plain_debt', 'Plain Debt'], ['structured_debt', 'Structured Debt'], ['others', 'Others'], ['total', 'Total']].map(([key, label]) => ({ key, label, group: 'Assets Under Management as on last day of the month (in INR crores)', type: 'amount' }))],
      },
    ] },
    { name: 'V Complaints', heading: 'V. Data on Complaints', tables: [{
      key: 'complaints', title: 'Data on Complaints',
      columns: [{ key: 'label', label: 'Type of Client', type: 'text' }, ...[['opening', 'Pending at the beginning of the month'], ['received', 'Received during the month'], ['resolved', 'Resolved during the month'], ['closing', 'Pending at the end of the month']]
        .map(([key, label]) => ({ key, label, group: 'Total No. of complaints', type: 'count' }))],
      rows: [{ key: 'pf_epfo', label: 'Domestic - PF/EPFO' }, { key: 'corporate', label: 'Domestic Corporates' }, { key: 'non_corporate', label: 'Domestic Non-Corporates' }, { key: 'non_resident', label: 'Foreign – NR' },
        { key: 'fpi', label: 'Foreign – FPI' }, { key: 'foreign_other', label: 'Foreign - Others' }, { key: 'total', label: 'Total', total: true }],
    }] },
  ],
};
