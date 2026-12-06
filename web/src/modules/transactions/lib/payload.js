// Turning what is on the entry screen into the body of POST /api/transactions.
import { formatDate } from '../../../lib/format.js';
import { mul } from './decimal.js';
import { fieldsFor } from './txnTypes.js';

const filled = (v) => v !== null && v !== undefined && String(v).trim() !== '';

/** The levies that can be broken out of the taxes on a purchase or sale. */
export const TAX_PARTS = ['stt', 'stamp_duty', 'gst'];

export const EMPTY_VALUES = {
  account_id: null,
  security_id: null,
  trade_date: '',
  settle_date: '',
  quantity: '',
  price: '',
  gross_amount: '',
  brokerage: '',
  taxes: '',
  stt: '',
  stamp_duty: '',
  gst: '',
  other_charges: '',
  accrued_interest: '',
  broker_id: null,
  capital_treatment: null,
  cost_override: '',
  acquired_date: '',
  external_ref: '',
  narration: '',
};

/** quantity x price to 2 places, or '' while either is missing. Derivatives are left to the server (lot multiplier). */
export function autoGross(type, values) {
  if (!type || type.qty_effect === 0 || type.family === 'derivative') return '';
  return mul(values.quantity, values.price, 2);
}

/**
 * The request body for a type and the values on screen. Only fields the type
 * shows are sent, and blanks are left out so the server applies its defaults.
 * `gross_amount` is sent when it is the amount itself (no quantity) or when the
 * user typed over the worked-out figure.
 */
export function buildPayload(type, values, { familyId, securityFamily, grossEdited = false, defaultTreatment = 'cash' } = {}) {
  if (!type) return null;
  const show = fieldsFor(type, { familyId, securityFamily });
  const body = { account_id: values.account_id ?? undefined, type: type.code, trade_date: values.trade_date || undefined };
  const put = (key, value) => {
    if (filled(value)) body[key] = typeof value === 'string' ? value.trim() : value;
  };
  put('settle_date', values.settle_date);
  if (show.security) put('security_id', values.security_id);
  for (const key of ['quantity', 'price', 'brokerage', 'taxes', 'other_charges', 'accrued_interest', 'cost_override', 'acquired_date']) {
    if (show[key]) put(key, values[key]);
  }
  // The parts of taxes on a trade. With them filled in and taxes left blank, the server adds them up.
  if (show.tax_parts) for (const key of TAX_PARTS) put(key, values[key]);
  if (show.gross && (show.grossIsAmount || grossEdited)) put('gross_amount', values.gross_amount);
  if (show.broker) put('broker_id', values.broker_id);
  if (show.capital_treatment) body.capital_treatment = values.capital_treatment || defaultTreatment || 'cash';
  put('external_ref', values.external_ref);
  put('narration', values.narration);
  return body;
}

/** What still has to be filled in before a preview makes sense, as field labels. */
export function missingFields(type, values, { familyId, securityFamily } = {}) {
  if (!type) return ['Transaction type'];
  const show = fieldsFor(type, { familyId, securityFamily });
  const out = [];
  if (!filled(values.account_id)) out.push('Account');
  if (show.securityRequired && !filled(values.security_id)) out.push('Security');
  if (!filled(values.trade_date)) out.push('Trade date');
  if (show.quantity && !filled(values.quantity)) out.push('Quantity');
  if (show.grossIsAmount && !filled(values.gross_amount)) out.push('Amount');
  return out;
}

const FIELD_LABELS = {
  account_id: 'Account', security_id: 'Security', type: 'Transaction type', trade_date: 'Trade date', settle_date: 'Settle date', quantity: 'Quantity',
  price: 'Price', gross_amount: 'Gross amount', brokerage: 'Brokerage', taxes: 'Taxes', stt: 'Transaction tax', stamp_duty: 'Stamp duty', gst: 'GST', stt_treatment: 'Transaction tax treatment', other_charges: 'Other charges', accrued_interest: 'Accrued interest',
  net_amount: 'Net amount', broker_id: 'Broker', capital_treatment: 'Capital treatment', cost_override: 'Total cost', acquired_date: 'Original acquisition date',
  external_ref: 'External reference', narration: 'Narration', reason: 'Reason',
};

export const fieldLabel = (path) => FIELD_LABELS[path] || path;

/**
 * A server error in plain words: { title, lines }. The common case, selling more
 * than is held, is spelled out; everything else lists the server's own messages
 * against the field names.
 */
export function plainError(error) {
  if (!error) return null;
  const details = Array.isArray(error.details) ? error.details : [];
  const short = details.find((d) => d && d.path === 'quantity' && /^Only\s+(\S+)\s+held on\s+(\d{4}-\d{2}-\d{2})/.test(d.message || ''));
  if (short) {
    const [, held, date] = /^Only\s+(\S+)\s+held on\s+(\d{4}-\d{2}-\d{2})/.exec(short.message);
    return { title: 'This is more than the account holds', lines: [`Only ${held} held on ${formatDate(date)}. Reduce the quantity, or check the trade date and the account.`] };
  }
  if (error.status === 403) return { title: 'This account is outside your coverage', lines: ['Pick an account you are allowed to post to, or ask an administrator for access.'] };
  if (error.status === 409) return { title: 'This looks like a duplicate', lines: [error.message] };
  const lines = details.filter((d) => d && d.message).map((d) => (d.path ? `${fieldLabel(String(d.path))}: ${d.message}` : d.message));
  return { title: error.message || 'This transaction cannot be saved', lines };
}
