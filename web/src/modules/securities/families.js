// Which fields of a security apply to which family of security type. The server
// enforces the same rules (see server/src/modules/securities/README.md); this file
// only decides what the form and the detail page show.

export const FAMILIES = [
  { value: 'equity', label: 'Equity' },
  { value: 'fund', label: 'Fund' },
  { value: 'debt', label: 'Debt' },
  { value: 'deposit', label: 'Deposit' },
  { value: 'discounted', label: 'Discounted paper' },
  { value: 'future', label: 'Future' },
  { value: 'option', label: 'Option' },
  { value: 'cash', label: 'Cash' },
  { value: 'other', label: 'Other' },
];

export const familyLabel = (family) => FAMILIES.find((f) => f.value === family)?.label || family || '';

/** Fields every security has, in form order. */
export const COMMON_FIELDS = ['code', 'name', 'isin', 'issuer_id', 'registrar_id', 'exchange_id', 'currency', 'face_value', 'lot_size', 'sector', 'market_cap_bucket', 'active', 'listing_status', 'listing_status_date', 'settlement_days'];

/** Term groups: shown only for the families listed. `required` is checked before sending. */
export const TERM_GROUPS = [
  {
    key: 'debt',
    title: 'Debt terms',
    families: ['debt', 'deposit'],
    fields: ['coupon_rate', 'coupon_frequency', 'day_count', 'issue_date', 'maturity_date', 'redemption_value'],
    required: ['coupon_rate', 'coupon_frequency', 'maturity_date'],
  },
  {
    key: 'discounted',
    title: 'Discounted paper terms',
    families: ['discounted'],
    fields: ['issue_date', 'maturity_date', 'redemption_value'],
    required: ['maturity_date'],
  },
  {
    key: 'future',
    title: 'Derivative terms',
    families: ['future'],
    fields: ['underlying_id', 'derivative_kind', 'expiry_date', 'multiplier'],
    required: ['underlying_id', 'derivative_kind', 'expiry_date'],
  },
  {
    key: 'option',
    title: 'Derivative terms',
    families: ['option'],
    fields: ['underlying_id', 'derivative_kind', 'expiry_date', 'strike', 'multiplier'],
    required: ['underlying_id', 'derivative_kind', 'expiry_date', 'strike'],
  },
  {
    key: 'fund',
    title: 'Fund terms',
    families: ['fund'],
    fields: ['fund_plan', 'fund_option'],
    required: ['fund_option'],
  },
];

/** Every field name that belongs to some term group. */
export const ALL_TERM_FIELDS = [...new Set(TERM_GROUPS.flatMap((group) => group.fields))];

export function termGroupsFor(family) {
  return TERM_GROUPS.filter((group) => group.families.includes(family));
}

/** Derivative kinds a family may use: a future is a future, an option is a call or a put. */
export function derivativeKinds(family, options = []) {
  if (family === 'future') return options.filter((o) => o.value === 'future');
  if (family === 'option') return options.filter((o) => o.value === 'call' || o.value === 'put');
  return options;
}

export const hasSchedule = (family) => family === 'debt' || family === 'deposit';
