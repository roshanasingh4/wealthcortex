// Portfolio manager quarterly report to a client. Headings follow Annexure 5D of the master circular.
const rs = (key, label) => ({ key, label, type: 'amount' });
const text = (key, label) => ({ key, label, type: 'text' });

export default {
  code: 'pms-client-quarterly', name: 'Portfolio manager quarterly report to client', regulator: 'SEBI', audience: 'Portfolio managers',
  version: '2025.07', effective_from: '2025-07-16',
  source: { reference: 'SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, paragraphs 5.5 and 5.6.2 and Annexure 5D; Regulation 31 of the SEBI (Portfolio Managers) Regulations, 2020', date: '2025-07-16', title: 'Master Circular for Portfolio Managers: Format of Quarterly Reporting to Client' },
  verification: 'verified',
  verification_note: 'Section order, headings and row labels checked against Annexure 5D of the master circular.',
  known_gaps: [
    'Section E items 1 to 5, 6(c), 6(d), 7 and 8 (deviations, delayed coupons, defaults, collateral, receivables over three months, passive breaches, credit ratings, other information, co-investment) are statements the portfolio manager writes; they are listed for completion and left empty.',
    'Paragraph 5.6.2 also asks for the client\'s money-weighted return and the minimum, maximum and median across the investment approach; these are not produced.',
    'The client\'s tax number, the distributor name and the commission paid to the distributor are not printed; add them before sending.',
    'Unrealised gain or loss is the balancing figure of the portfolio summary. Realised gain or loss comes from the accounting records.',
    'The percentage columns of E.6(b) carry a crore label in the circular; they are shown as percentages.',
  ],
  frequency: 'At least once every three months', period: 'quarter', subject: 'account', unit: 'rupee', decimals: 2,
  title: 'Account Statement for Quarter ended {period_to}', builder: 'pmsClientQuarterly',
  sheets: [
    { name: 'A Account overview', heading: 'A. Account Overview', tables: [{
      key: 'overview', title: 'Account Overview', columns: [text('label', 'Particulars'), text('value', 'Details')],
      rows: [['name', 'Name of the Client'], ['pan', 'PAN'], ['address', 'Address'], ['email', 'Email'], ['phone', 'Phone number'], ['client_code', 'Unique Client Code'], ['activation', 'Account Activation date'],
        ['service', 'Type of Portfolio Management Service'], ['approach', 'Investment approach for the account'], ['benchmark', 'Benchmark for the investment approach'],
        ['amount', 'Amount managed under the Investment Approach'], ['share', '% AUM under investment approach']].map(([key, label]) => ({ key, label })),
    }] },
    { name: 'B Portfolio details', heading: 'B. Portfolio Details', tables: [
      {
        key: 'allocation', title: 'Portfolio Allocation',
        columns: [text('label', 'Type of Security'), rs('cost', 'Purchase Value (in Rs)'), rs('value', 'Market Value (as on quarter end) (in Rs)'), { key: 'pct', label: '% of Assets Under Management', type: 'percent' }],
        rows: [['equity', 'Equity'], ['plain_debt', 'Plain Debt'], ['structured_debt', 'Structured Debt'], ['equity_derivatives', 'Equity Derivatives'], ['commodity_derivatives', 'Commodity Derivatives'], ['goods', 'Goods'],
          ['mutual_funds', 'Mutual Funds'], ['cash', 'Cash and equivalent'], ['other', 'Other Assets'], ['total', 'Total']].map(([key, label]) => ({ key, label, total: key === 'total' })),
      },
      {
        key: 'summary', title: 'Portfolio Summary', columns: [text('label', 'Particulars'), rs('value', '(in Rs)')],
        rows: [['opening', 'Portfolio Value at the beginning of quarter'], ['closing', 'Portfolio Value at the end of quarter'], ['inflow', '1. Capital Inflow'], ['outflow', '2. Capital Outflow'], ['interest', '3. Interest Income'],
          ['dividend', '4. Dividend Income'], ['other_income', '5. Other Income'], ['management_fee', '6. Management Fee'], ['performance_fee', '7. Performance Fee'], ['expenses_actual', '8. Expenses at actuals'],
          ['other_expenses', '9. Other expenses'], ['realized', '10. Realized Gain/Loss'], ['unrealized', '11. Unrealized Gain/Loss'], ['commission', 'Commission paid to Distributor'], ['brokerage', 'Brokerage paid']].map(([key, label]) => ({ key, label })),
      },
    ] },
    { name: 'C Performance', heading: 'C. Performance of Portfolio', tables: [{
      key: 'performance', title: 'Performance report for Client Portfolio and Investment Approach',
      columns: [text('label', 'Particulars'), ...[['1y', '1 Year'], ['3y', '3 Years'], ['5y', '5 Years'], ['10y', '10 Years'], ['si', 'Since Inception']].map(([key, label]) => ({ key, label, type: 'percent' }))],
      rows: [{ key: 'client', label: 'Returns of Client Portfolio' }, { key: 'approach', label: 'Aggregate Returns of Investment Approach' }, { key: 'benchmark', label: 'Benchmark Performance' }],
      notes: ['Performance data for Portfolio Manager and Investment Approach provided hereunder is not verified by any regulatory authority.', 'Returns are time-weighted (TWRR). All clients in the investment approach and all investments including cash and cash equivalents are considered.'],
    }] },
    { name: 'D Transactions', heading: 'D. Transaction Details', tables: [
      { key: 'capital', title: '(i) Capital Contribution', dynamic: true, totalLabel: 'Total', columns: [{ key: 'date', label: 'Date', type: 'date' }, rs('inflow', 'Capital Inflow'), rs('outflow', 'Capital Outflow'), rs('total', 'Total')] },
      {
        key: 'investments', title: '(ii) Investments', dynamic: true,
        columns: [text('security', 'Security Name'), { key: 'date', label: 'Transaction Date', type: 'date' }, text('side', 'Buy/Sell'), { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'gross_rate', label: 'Gross Rate', type: 'price' },
          { key: 'net_rate', label: 'Net Rate*', type: 'price' }, rs('net_value', 'Net Transaction Value')],
        notes: ['* Net rate is the net transaction value (gross value plus brokerage, taxes and other charges on a purchase, less them on a sale) divided by the quantity.'],
      },
      {
        key: 'holdings', title: '(iii) Holding Report as of end of quarter', dynamic: true, totalLabel: 'Total',
        columns: [text('security', 'Security Name'), { key: 'quantity', label: 'Quantity', type: 'quantity' }, { key: 'average_cost', label: 'Average Cost', type: 'price' }, { key: 'market_rate', label: 'Market Rate', type: 'price' },
          rs('cost', 'Total Cost'), rs('value', 'Market Value'), { key: 'pct', label: '% to Portfolio', type: 'percent' }],
      },
    ] },
    { name: 'E Other information', heading: 'E. Other Important Information', tables: [
      {
        key: 'statements', title: 'Statements to be completed by the portfolio manager', columns: [text('label', 'Item'), text('value', 'Details')],
        rows: [['1', '1. Deviations from investment approach'], ['2', '2. Delay in coupon payments'], ['3', '3. Defaults'], ['4', '4. Funds/securities held as collateral for derivatives'],
          ['5', '5. Other assets outstanding to be received for more than 3 months'], ['6c', '6(c). Passive breach of investment limits'], ['6d', '6(d). Credit ratings of debt and hybrid investments'], ['7', '7. Any other important information'],
          ['8', '8. Co-investment data on cost basis']].map(([key, label]) => ({ key, label })),
      },
      {
        key: 'related_transactions', title: '6(a). Investments in the securities of associates/related parties: transaction wise', dynamic: true, unit: 'crore',
        columns: [{ key: 'sl', label: 'Sr. No.', type: 'serial' }, text('issuer', 'Issuer name'), text('security_type', 'Type of security'), text('isin', 'ISIN'), { key: 'date', label: 'Transaction date', type: 'date' }, text('side', 'Buy/sell'),
          { key: 'quantity', label: 'Quantity', type: 'quantity' }, rs('gross', 'Gross transaction value (INR in crores)'), rs('net', 'Net transaction value (INR in crores)')],
      },
      {
        key: 'related_holdings', title: '6(b). Investments in the securities of associates/related parties: security wise', dynamic: true, unit: 'crore',
        columns: [{ key: 'sl', label: 'Sr. No.', type: 'serial' }, text('issuer', 'Issuer name'), text('security_type', 'Type of security'), text('isin', 'ISIN'),
          rs('cost', 'Investment amount (cost of investment) as on last day of the previous calendar quarter (INR in crores)'), rs('value', 'Value of investment as on last day of the previous calendar quarter (INR in crores)'),
          { key: 'pct_client', label: 'percentage of client\'s AUM as on last day of the previous calendar quarter', type: 'percent' }, { key: 'pct_firm', label: 'percentage of Portfolio Manager\'s AUM as on last day of the previous calendar quarter', type: 'percent' }],
      },
    ] },
  ],
};
