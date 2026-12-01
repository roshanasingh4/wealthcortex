// Sample server responses for the reports screens' tests. All names and figures are invented.

export const catalogue = {
  categories: [
    {
      category: 'Appraisal',
      reports: [
        {
          code: 'portfolio-appraisal', name: 'Portfolio appraisal', category: 'Appraisal', description: 'Holdings grouped by asset class, security type or sector.',
          coverage: true, splittable: true, roles: [],
          params: [
            { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' },
            { name: 'group_by', label: 'Group by', type: 'select', required: true, default: 'asset_class', options: [{ value: 'asset_class', label: 'Asset class' }, { value: 'sector', label: 'Sector' }] },
            { name: 'top_n', label: 'Number of holdings', type: 'integer', required: false, default: null },
            { name: 'detail', label: 'Show lots', type: 'boolean', required: false, default: null },
          ],
        },
        { code: 'holdings', name: 'Holdings statement', category: 'Appraisal', description: 'Every holding with quantity, cost and market value.', coverage: true, splittable: true, roles: [], params: [{ name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' }] },
      ],
    },
    {
      category: 'Income and gains',
      reports: [
        {
          code: 'capital-gains', name: 'Capital gains statement', category: 'Income and gains', description: 'Realized gains split into short term and long term.',
          coverage: true, splittable: true, roles: [],
          params: [{ name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' }, { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' }],
        },
      ],
    },
    {
      category: 'Operations',
      reports: [{ code: 'missing-prices', name: 'Missing prices', category: 'Operations', description: 'Held securities with no recent price.', coverage: true, splittable: false, roles: [], params: [] }],
    },
  ],
  defaults: { processing_date: '2025-03-31', month_start: '2025-03-01', fy_start: '2024-04-01', year_ago: '2024-03-31' },
  consolidate_levels: ['account', 'owner', 'family_group', 'strategy', 'firm'],
  formats: ['csv', 'xlsx', 'pdf'],
};

const columns = [
  { key: 'security_name', label: 'Security', type: 'text' },
  { key: 'quantity', label: 'Quantity', type: 'quantity' },
  { key: 'price', label: 'Price', type: 'price' },
  { key: 'market_value', label: 'Market value', type: 'money' },
  { key: 'unrealized_gain', label: 'Unrealized gain', type: 'money', signed: true },
  { key: 'weight_pct', label: 'Weight', type: 'percent' },
];

export const appraisalResult = {
  code: 'portfolio-appraisal', title: 'Portfolio appraisal by asset class', subtitle: 'As of 31 Mar 2025', coverage_label: 'All clients', generated_at: '2025-04-01T06:30:00.000Z',
  params: { as_of: '2025-03-31', group_by: 'asset_class' }, row_count: 6,
  sections: [
    {
      title: '', columns,
      rows: [
        { _style: 'heading', security_name: 'Equity' },
        { security_name: 'Alpha Industries', quantity: '360.000000', price: '200.000000', market_value: '7200000.0000', unrealized_gain: '3120000.0000', weight_pct: '71.6696' },
        { security_name: 'Beta Mills', quantity: '12.500000', price: '10.123400', market_value: '126.5425', unrealized_gain: '-40.5000', weight_pct: '0.0013' },
        { _style: 'subtotal', security_name: 'Total equity', market_value: '7200126.5425', unrealized_gain: '3119959.5000', weight_pct: '71.6709' },
        { _style: 'heading', security_name: 'Cash and equivalents' },
        { security_name: 'Cash', market_value: '2846000.0000', unrealized_gain: '0.0000', weight_pct: '28.3291' },
      ],
      totals: { security_name: 'Net value', market_value: '10046126.5425', unrealized_gain: '3119959.5000', weight_pct: '100.0000' },
    },
  ],
  notes: ['The same security held in several accounts is shown once.', 'Weight is the share of net value.'],
};

export const gainsResult = {
  code: 'capital-gains', title: 'Capital gains statement', subtitle: '1 Apr 2024 to 31 Mar 2025', coverage_label: 'All clients', generated_at: '2025-04-01T06:30:00.000Z',
  params: { from: '2024-04-01', to: '2025-03-31' }, row_count: 2, consolidate_by: 'account',
  sections: [
    {
      title: 'Short term', group: 'AC01 - Account A',
      columns: [{ key: 'security_name', label: 'Security', type: 'text' }, { key: 'sell_date', label: 'Sold', type: 'date' }, { key: 'gain', label: 'Gain', type: 'money', signed: true }, { key: 'holding_days', label: 'Days held', type: 'integer' }],
      rows: [{ security_name: 'Alpha Industries', sell_date: '2024-12-02', gain: '55720.0000', holding_days: 1236 }],
      totals: { gain: '55720.0000' },
    },
    {
      title: 'Long term', group: 'AC01 - Account A',
      columns: [{ key: 'security_name', label: 'Security', type: 'text' }, { key: 'gain', label: 'Gain', type: 'money', signed: true }],
      rows: [], totals: { gain: '0.0000' },
    },
    {
      title: 'Short term', group: 'AC02 - Account B',
      columns: [{ key: 'security_name', label: 'Security', type: 'text' }, { key: 'gain', label: 'Gain', type: 'money', signed: true }],
      rows: [{ security_name: 'Gamma Foods', gain: '-3200.0000' }],
      totals: { security_name: 'Total short term', gain: '-3200.0000' },
    },
  ],
  notes: [],
};
