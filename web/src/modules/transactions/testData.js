// Invented fixtures shared by this module's tests.
const type = (code, name, family, qty_effect, cash_effect, extra = {}) => ({
  id: code.length, code, name, family, qty_effect, cash_effect, capital_treatment: 'cash', lot_action: 'none', income_kind: null, expense_kind: null, needs_security: false, manual_entry: true, sort_order: 0, ...extra,
});

export const TYPES = [
  type('DEPOSIT', 'Capital deposit', 'cash', 0, 1, { capital_treatment: 'capital' }),
  type('BUY', 'Buy', 'equity', 1, -1, { lot_action: 'open', needs_security: true }),
  type('SELL', 'Sell', 'equity', -1, 1, { lot_action: 'close', needs_security: true }),
  type('SEC_IN', 'Security transferred in', 'equity', 1, 0, { capital_treatment: 'capital', lot_action: 'open', needs_security: true }),
  type('DIVIDEND', 'Dividend received', 'income', 0, 1, { income_kind: 'dividend', needs_security: true }),
  type('CA_IN', 'Corporate action: securities in', 'corporate_action', 1, 0, { lot_action: 'open', needs_security: true, manual_entry: false }),
];

export const typeOf = (code) => TYPES.find((t) => t.code === code);

export const ACCOUNT = { id: 1, code: 'AC001', name: 'Sample Growth Account', status: 'active', default_capital_treatment: 'cash' };
export const SECURITY = { id: 9, code: 'ALPHA', name: 'Alpha Industries', isin: 'INE000A01011', family: 'equity', latest_price: { date: '2026-11-28', close: '260.000000' } };

export const txn = (over = {}) => ({
  id: 41, account_id: 1, account_code: 'AC001', account_name: 'Sample Growth Account', security_id: 9, security_code: 'ALPHA', security_name: 'Alpha Industries',
  type_code: 'BUY', type_name: 'Buy', type_family: 'equity', qty_effect: 1, cash_effect: -1, lot_action: 'open', native_treatment: 'cash', capital_treatment: 'cash',
  trade_date: '2026-12-01', settle_date: null, quantity: '100.000000', price: '250.500000', gross_amount: '25050.0000', brokerage: '25.0000', taxes: '0.0000',
  other_charges: '0.0000', accrued_interest: '0.0000', net_amount: '-25075.0000', status: 'posted', source: 'manual', reverses_txn_id: null, reversed_by_txn_id: null,
  created_at: '2026-12-01T04:46:10.293Z', updated_at: '2026-12-01T04:46:10.293Z', created_by: 1, updated_by: 1, ...over,
});
