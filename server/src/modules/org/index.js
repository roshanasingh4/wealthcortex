// Firm structure and counterparties. Plain masters, so they are declared as CRUD resources.

const text = (name, label, extra = {}) => ({ name, label, type: 'text', ...extra });
const active = { name: 'active', label: 'Active', type: 'boolean', default: true };

const STAFF_ROLES = [
  { value: 'fund_manager', label: 'Fund manager' },
  { value: 'relationship_manager', label: 'Relationship manager' },
  { value: 'advisor', label: 'Advisor' },
  { value: 'dealer', label: 'Dealer' },
  { value: 'operations', label: 'Operations' },
  { value: 'compliance', label: 'Compliance' },
];

export const resources = [
  {
    name: 'firms', table: 'firm', label: 'Firm', group: 'Administration', searchFields: ['name'], noDelete: true, writeRoles: ['admin'],
    fields: [
      text('name', 'Name', { required: true }), text('short_name', 'Short name'), text('registration_no', 'Registration number'),
      text('tax_id', 'Tax ID'), { name: 'address', label: 'Address', type: 'textarea', list: false },
      text('base_currency', 'Base currency', { default: 'INR' }),
      { name: 'processing_date', label: 'Processed up to', type: 'date', help: 'The last business day that has been fully processed' },
    ],
  },
  {
    name: 'branches', table: 'branch', label: 'Branch', labelPlural: 'Branches', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      text('city', 'City'), text('state', 'State'), { name: 'address', label: 'Address', type: 'textarea', list: false }, active,
    ],
  },
  {
    name: 'staff', table: 'staff', label: 'Staff member', labelPlural: 'Staff', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'role', label: 'Role', type: 'select', options: STAFF_ROLES, required: true, default: 'operations' },
      { name: 'branch_id', label: 'Branch', type: 'ref', resource: 'branches' },
      text('email', 'Email'), text('phone', 'Phone', { list: false }),
      { name: 'start_date', label: 'Start date', type: 'date', list: false }, { name: 'end_date', label: 'End date', type: 'date', list: false }, active,
    ],
  },
  {
    name: 'distributors', table: 'distributor', label: 'Distributor', group: 'Reference', searchFields: ['code', 'name'], approval: true,
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      text('registration_code', 'Registration code'), text('tax_id', 'Tax ID', { list: false }),
      text('contact_person', 'Contact person', { list: false }), text('email', 'Email'), text('phone', 'Phone', { list: false }),
      { name: 'address', label: 'Address', type: 'textarea', list: false },
      { name: 'default_share_pct', label: 'Default share of fees (%)', type: 'decimal', default: '0' }, active,
    ],
  },
  {
    name: 'strategies', table: 'strategy', label: 'Strategy', labelPlural: 'Strategies', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'kind', label: 'Kind', type: 'select', default: 'pms', options: [
        { value: 'pms', label: 'Portfolio management' }, { value: 'aif', label: 'Alternative fund' },
        { value: 'advisory', label: 'Advisory' }, { value: 'held_away', label: 'Held away' }] },
      { name: 'fund_manager_id', label: 'Fund manager', type: 'ref', resource: 'staff' },
      { name: 'benchmark_id', label: 'Benchmark', type: 'ref', resource: 'benchmarks' },
      text('approach', 'Investment approach', { list: false }),
      { name: 'start_date', label: 'Start date', type: 'date' }, { name: 'close_date', label: 'Close date', type: 'date', list: false },
      { name: 'min_investment', label: 'Minimum investment', type: 'decimal', list: false },
      { name: 'min_additional', label: 'Minimum top-up', type: 'decimal', list: false },
      { name: 'min_redemption', label: 'Minimum redemption', type: 'decimal', list: false },
      { name: 'notes', label: 'Notes', type: 'textarea', list: false }, active,
    ],
  },
  {
    name: 'pools', table: 'pool', label: 'Pool', group: 'Reference', searchFields: ['code', 'name'],
    fields: [text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies' }, active],
  },
  {
    name: 'exchanges', table: 'exchange', label: 'Exchange', group: 'Reference', searchFields: ['code', 'name'],
    fields: [text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true })],
  },
  {
    name: 'brokers', table: 'broker', label: 'Broker', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      text('registration_no', 'Registration number'), text('tax_id', 'Tax ID', { list: false }),
      { name: 'default_brokerage_pct', label: 'Default brokerage (%)', type: 'decimal', default: '0' }, active,
    ],
  },
  {
    name: 'broker-exchanges', table: 'broker_exchange', label: 'Broker exchange membership', group: 'Reference', labelField: 'registration_no', hidden: true,
    fields: [
      { name: 'broker_id', label: 'Broker', type: 'ref', resource: 'brokers', required: true },
      { name: 'exchange_id', label: 'Exchange', type: 'ref', resource: 'exchanges', required: true },
      text('registration_no', 'Registration number'), text('clearing_id', 'Clearing ID'),
    ],
  },
  {
    name: 'custodians', table: 'custodian', label: 'Custodian', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      { name: 'depository', label: 'Depository', type: 'select', options: [{ value: 'NSDL', label: 'NSDL' }, { value: 'CDSL', label: 'CDSL' }] },
      text('participant_id', 'Participant ID'), text('contact_person', 'Contact person', { list: false }),
      text('email', 'Email', { list: false }), text('phone', 'Phone', { list: false }), active,
    ],
  },
  {
    name: 'banks', table: 'bank', label: 'Bank', group: 'Reference', searchFields: ['code', 'name'],
    fields: [text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }),
      text('branch_name', 'Branch'), text('ifsc', 'IFSC'), active],
  },
  {
    name: 'counterparties', table: 'counterparty', label: 'Counterparty', labelPlural: 'Counterparties', group: 'Reference', searchFields: ['code', 'name'],
    fields: [text('code', 'Code', { required: true, unique: true }), text('name', 'Name', { required: true }), active],
  },
  {
    name: 'holidays', table: 'holiday', label: 'Holiday', group: 'Reference', labelField: 'description', searchFields: ['description'], defaultSort: 'date',
    fields: [
      { name: 'date', label: 'Date', type: 'date', required: true }, text('description', 'Description', { required: true }),
      { name: 'exchange_id', label: 'Exchange', type: 'ref', resource: 'exchanges', help: 'Leave empty for a holiday on every exchange' },
    ],
  },
  {
    name: 'settlement-calendar', table: 'settlement_calendar', label: 'Settlement date', group: 'Reference', labelField: 'trade_date', defaultSort: 'trade_date',
    fields: [
      { name: 'exchange_id', label: 'Exchange', type: 'ref', resource: 'exchanges', required: true },
      { name: 'trade_date', label: 'Trade date', type: 'date', required: true },
      { name: 'settlement_date', label: 'Settlement date', type: 'date', required: true },
    ],
  },
];

export default { name: 'org', resources };
