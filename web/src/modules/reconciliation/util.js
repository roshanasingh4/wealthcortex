// Words and rules shared by the reconciliation screens.
export const KINDS = [
  { value: 'holdings', label: 'Holdings against custodian', template: 'custodian_holdings', unit: 'quantity' },
  { value: 'cash', label: 'Cash against bank', template: 'bank_balances', unit: 'money' },
  { value: 'transactions', label: 'Transactions against custodian', template: 'custodian_transactions', unit: 'quantity' },
];
export const kindOf = (value) => KINDS.find((k) => k.value === value) || null;
export const kindForTemplate = (code) => KINDS.find((k) => k.template === code) || null;

export const BREAK_TYPES = [
  { value: 'missing_ours', label: 'On the statement, not in the books' },
  { value: 'missing_theirs', label: 'In the books, not on the statement' },
  { value: 'quantity', label: 'Quantity differs' },
  { value: 'amount', label: 'Amount differs' },
  { value: 'price', label: 'Price differs' },
];
export const breakLabel = (type) => BREAK_TYPES.find((b) => b.value === type)?.label || type;

export const BREAK_STATUSES = [{ value: 'open', label: 'Open' }, { value: 'explained', label: 'Explained' }, { value: 'resolved', label: 'Resolved' }];
// An open break needs attention (brick); explained and resolved ones are settled.
export const breakTone = (status) => ({ open: 'bad', explained: 'neutral', resolved: 'good' }[status] || 'neutral');
