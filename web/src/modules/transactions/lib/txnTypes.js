// How the entry screens read the transaction types from GET /api/txn-types.
// The server's flags (needs_security, qty_effect, cash_effect, capital_treatment,
// lot_action, income_kind) decide which fields a type needs; this file only groups
// the types into the tabs of the entry screen and names the fields.

/**
 * Entry families, in the order of the segmented control.
 *   codes       types offered under the family (a type may appear under several:
 *               a buy is entered the same way for a share, a fund unit or a bond)
 *   families    txn_type.family values that fall here when a type is not listed by code
 *   securities  security families the security search is limited to (empty = any)
 */
export const ENTRY_FAMILIES = [
  { id: 'cash', label: 'Cash', codes: ['DEPOSIT', 'WITHDRAWAL', 'EXPENSE', 'OTHER_INCOME', 'MGMT_FEE', 'PERF_FEE', 'CUSTODY_FEE'], families: ['cash', 'fee', 'other'], securities: [] },
  { id: 'equity', label: 'Equity', codes: ['BUY', 'SELL', 'SEC_IN', 'SEC_OUT', 'BUYBACK'], families: ['equity'], securities: ['equity', 'other'] },
  { id: 'fund', label: 'Mutual fund', codes: ['BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIV_REINVEST', 'REDEMPTION', 'SEC_IN', 'SEC_OUT'], families: ['fund'], securities: ['fund'] },
  { id: 'debt', label: 'Fixed income and deposits', codes: ['BUY', 'SELL', 'REDEMPTION', 'DEPOSIT_PLACE', 'DEPOSIT_MATURE', 'SEC_IN', 'SEC_OUT'], families: ['debt', 'deposit'], securities: ['debt', 'discounted', 'deposit'] },
  { id: 'derivative', label: 'Derivatives', codes: [], families: ['derivative'], securities: ['future', 'option'] },
  { id: 'income', label: 'Income', codes: ['DIVIDEND', 'INTEREST', 'BANK_INTEREST', 'TDS'], families: ['income'], securities: [] },
  { id: 'ipo', label: 'IPO and rights', codes: [], families: ['ipo'], securities: ['equity', 'fund', 'debt', 'other'] },
];

const LISTED_ELSEWHERE = new Set(ENTRY_FAMILIES.flatMap((f) => f.codes));

/** The types a user may enter by hand under one entry family, in the server's order. */
export function typesForFamily(types, familyId) {
  const family = ENTRY_FAMILIES.find((f) => f.id === familyId);
  if (!family) return [];
  return (types || []).filter((t) => {
    if (!t.manual_entry) return false;
    if (family.codes.includes(t.code)) return true;
    return family.families.includes(t.family) && !LISTED_ELSEWHERE.has(t.code);
  });
}

/** The entry family a type opens under when the screen is prefilled (amend, "Buy more"). */
export function familyForType(type, securityFamily) {
  if (!type) return 'cash';
  const candidates = ENTRY_FAMILIES.filter((f) => f.codes.includes(type.code) || (f.families.includes(type.family) && !LISTED_ELSEWHERE.has(type.code)));
  if (securityFamily) {
    const bySecurity = candidates.find((f) => f.securities.includes(securityFamily) && f.id !== 'ipo');
    if (bySecurity) return bySecurity.id;
  }
  return candidates.length ? candidates[0].id : 'cash';
}

const DEBT_LIKE = ['debt', 'deposit', 'discounted'];

/**
 * Which fields a type needs. `familyId` is the entry family on screen and
 * `securityFamily` the chosen security's family, when one is chosen.
 * Returns booleans keyed by field name; anything false is not shown and not sent.
 */
export function fieldsFor(type, { familyId, securityFamily } = {}) {
  if (!type) return {};
  const movesQty = type.qty_effect !== 0;
  const movesCash = type.cash_effect !== 0;
  const trade = movesQty && movesCash;
  const debtContext = securityFamily ? DEBT_LIKE.includes(securityFamily) : familyId === 'debt';
  return {
    security: type.needs_security || type.family === 'derivative',
    securityRequired: !!type.needs_security,
    quantity: movesQty,
    price: movesQty,
    gross: movesCash,
    // Without a quantity the amount is typed, not worked out.
    grossIsAmount: movesCash && !movesQty,
    brokerage: trade,
    taxes: movesCash,
    // Transaction tax, stamp duty and GST exist only on purchases and sales.
    tax_parts: trade,
    other_charges: movesCash,
    accrued_interest: trade && ['BUY', 'SELL'].includes(type.code) && debtContext,
    broker: trade || type.family === 'derivative',
    capital_treatment: movesCash && type.capital_treatment === 'cash',
    cost_override: ['SEC_IN', 'IPO_ALLOT'].includes(type.code),
    acquired_date: type.code === 'SEC_IN',
  };
}

/** Field labels that change with the type (an income entry's "taxes" is tax deducted at source). */
export function labelsFor(type) {
  const income = !!(type && type.income_kind);
  return {
    gross: type && type.qty_effect === 0 ? 'Amount' : 'Gross amount',
    taxes: income ? 'Tax deducted at source' : type && type.family === 'fee' ? 'Tax on the fee' : 'Taxes',
    other_charges: type && type.qty_effect === 0 ? 'Charges' : 'Other charges',
  };
}

export const SOURCES = ['manual', 'import', 'corporate_action', 'order', 'fee', 'system'];
export const STATUSES = ['posted', 'reversed'];

/** txn_type.family values with the names shown in filters. */
export const TYPE_FAMILIES = [
  { value: 'cash', label: 'Cash' },
  { value: 'equity', label: 'Equity' },
  { value: 'fund', label: 'Mutual fund' },
  { value: 'debt', label: 'Fixed income' },
  { value: 'deposit', label: 'Deposits' },
  { value: 'derivative', label: 'Derivatives' },
  { value: 'income', label: 'Income' },
  { value: 'ipo', label: 'IPO and rights' },
  { value: 'corporate_action', label: 'Corporate actions' },
  { value: 'fee', label: 'Fees' },
];
