// Pure accounting rules: amounts, lot matching and ledger mapping. No database access here,
// so every rule can be unit tested with hand-checked numbers and replayed deterministically.

import { badRequest, rule } from '../../http.js';
import { addDays, addMonths, daysBetween } from '../../lib/dates.js';
import { formatInr, D, Decimal, ZERO } from '../../lib/money.js';

const r4 = (v) => D(v).toDecimalPlaces(4);
const r6 = (v) => D(v).toDecimalPlaces(6);
const plain = (v) => D(v).toDecimalPlaces(6).toString();

/** Security families (security_type.family) each transaction type may be used with. */
const FAMILY_RULES = {
  byCode: {
    BUYBACK: ['equity', 'other'],
    DIVIDEND: ['equity', 'fund', 'other'],
    INTEREST: ['debt', 'deposit', 'discounted', 'fund', 'other'],
    REDEMPTION: ['debt', 'discounted', 'fund', 'other'],
  },
  byFamily: {
    equity: ['equity', 'fund', 'debt', 'discounted', 'other'],
    fund: ['fund'],
    debt: ['debt', 'discounted', 'fund', 'other'],
    deposit: ['deposit'],
    derivative: ['future', 'option'],
    income: ['equity', 'fund', 'debt', 'deposit', 'discounted', 'other'],
    ipo: ['equity', 'fund', 'debt', 'other'],
    corporate_action: ['equity', 'fund', 'debt', 'deposit', 'discounted', 'future', 'option', 'other'],
  },
};

/** Security families allowed for a txn type, or null when any family is fine. */
export function allowedSecurityFamilies(type) {
  return FAMILY_RULES.byCode[type.code] ?? FAMILY_RULES.byFamily[type.family] ?? null;
}

export const COST_OVERRIDE_TYPES = ['SEC_IN', 'CA_IN', 'IPO_ALLOT'];
export const ACQUIRED_DATE_TYPES = ['SEC_IN', 'CA_IN'];
/** Statutory levies that can be broken out of `taxes` on a trade. */
export const TAX_PARTS = ['stt', 'stamp_duty', 'gst'];
/** True for a purchase or sale that moves both quantity and cash: the only transactions that carry trade levies. */
export const isCashTrade = (type) => type.lot_action !== 'none' && type.cash_effect !== 0;
const ACCRUED_FAMILIES = ['debt', 'deposit', 'discounted'];
const DERIVATIVE_FAMILIES = ['future', 'option'];

/** True when the type's own treatment is 'cash' and it moves cash, so it can be switched to 'capital'. */
export const canOverrideTreatment = (type) => type.capital_treatment === 'cash' && type.cash_effect !== 0;

/** Contract multiplier used in gross = quantity x price x multiplier (1 unless a derivative). */
export function multiplierOf(security) {
  if (!security || !DERIVATIVE_FAMILIES.includes(security.family)) return new Decimal(1);
  const m = D(security.multiplier);
  return m.gt(0) ? m : new Decimal(1);
}

/**
 * Work out the stored amounts of a transaction from what the caller supplied.
 *
 * @param type      txn_type row
 * @param input     { quantity, price, gross_amount, brokerage, taxes, other_charges, accrued_interest, net_amount, cost_override }
 *                  (strings or undefined)
 * @param security  { family, multiplier } or null
 * @returns Decimals: { quantity, price, gross, brokerage, taxes, other_charges, accrued_interest, charges, consideration }
 *          `consideration` is the signed cash value of the trade (+ in, - out), before any capital-treatment override.
 */
export function computeAmounts(type, input, security = null) {
  const given = (k) => input[k] !== undefined && input[k] !== null && input[k] !== '';
  const quantity = r6(input.quantity);
  let price = r6(input.price);
  const brokerage = r4(input.brokerage);
  // Levies broken out of `taxes`. When `taxes` itself is not given it is their sum; when it is, it is the total
  // and must cover them (what is left over is other levies).
  const parts = Object.fromEntries(TAX_PARTS.map((k) => [k, r4(input[k])]));
  const partsTotal = TAX_PARTS.reduce((s, k) => s.plus(parts[k]), ZERO);
  for (const k of TAX_PARTS) {
    if (parts[k].lt(0)) throw rule(`${k.replace('_', ' ')} cannot be negative`, [{ path: k, message: 'Cannot be negative' }]);
  }
  if (!partsTotal.isZero() && !isCashTrade(type)) {
    throw rule(`Transaction tax, stamp duty and GST apply only to purchases and sales, not to ${type.name}`, [{ path: TAX_PARTS.find((k) => !parts[k].isZero()), message: 'Not applicable' }]);
  }
  if (given('taxes') && partsTotal.gt(r4(input.taxes))) {
    throw rule(`Taxes of ${formatInr(r4(input.taxes))} are less than the transaction tax, stamp duty and GST given (${formatInr(partsTotal)})`, [{ path: 'taxes', message: `At least ${formatInr(partsTotal)}` }]);
  }
  const taxes = given('taxes') ? r4(input.taxes) : partsTotal;
  const other = r4(input.other_charges);
  const accrued = r4(input.accrued_interest);
  const charges = brokerage.plus(taxes).plus(other);
  const mult = multiplierOf(security);

  for (const [k, v] of Object.entries({ quantity, price, brokerage, taxes, other_charges: other, accrued_interest: accrued })) {
    if (v.lt(0)) throw rule(`${k.replace('_', ' ')} cannot be negative`, [{ path: k, message: 'Cannot be negative' }]);
  }
  if (given('gross_amount') && D(input.gross_amount).lt(0)) throw rule('Gross amount cannot be negative', [{ path: 'gross_amount', message: 'Cannot be negative' }]);
  if (type.qty_effect !== 0 && !quantity.gt(0)) throw rule('Quantity must be greater than zero', [{ path: 'quantity', message: 'Must be greater than zero' }]);

  if (type.cash_effect === 0 && (!charges.isZero() || !accrued.isZero())) {
    throw rule(`${type.name} does not move cash, so it cannot carry charges or accrued interest`);
  }
  if (!accrued.isZero()) {
    const lotTrade = ['open', 'close'].includes(type.lot_action) && type.cash_effect !== 0;
    if (!lotTrade || !security || !ACCRUED_FAMILIES.includes(security.family)) {
      throw rule('Accrued interest applies only to purchases and sales of interest-bearing securities', [{ path: 'accrued_interest', message: 'Not applicable' }]);
    }
  }

  let gross;
  const netGiven = given('net_amount') ? r4(input.net_amount).abs() : null;
  if (given('gross_amount')) gross = r4(input.gross_amount);
  else if (quantity.gt(0) && given('price')) gross = r4(quantity.times(price).times(mult));
  else if (netGiven && type.cash_effect !== 0) {
    gross = type.cash_effect < 0 ? netGiven.minus(charges).minus(accrued) : netGiven.plus(charges).minus(accrued);
    if (gross.lt(0)) throw rule('Net amount is smaller than the charges', [{ path: 'net_amount', message: 'Too small' }]);
  } else gross = ZERO;

  const hasValue = given('gross_amount') || given('price') || netGiven !== null;
  if (type.cash_effect !== 0) {
    if (type.qty_effect === 0 && !gross.gt(0)) throw rule('Amount must be greater than zero', [{ path: 'gross_amount', message: 'Must be greater than zero' }]);
    if (type.qty_effect !== 0 && !hasValue) throw rule('Give a price, a gross amount or a net amount', [{ path: 'price', message: 'Required' }]);
  }
  if (!given('price') && quantity.gt(0) && gross.gt(0)) price = r6(gross.div(quantity.times(mult)));

  let consideration = ZERO;
  if (type.cash_effect < 0) consideration = gross.plus(charges).plus(accrued).neg();
  else if (type.cash_effect > 0) consideration = gross.minus(charges).plus(accrued);
  if (type.cash_effect > 0 && consideration.lt(0)) throw rule('Charges are larger than the amount received');

  if (netGiven !== null && consideration.abs().minus(netGiven).abs().gt('0.01')) {
    throw rule(`Net amount ${formatInr(netGiven)} does not match the computed ${formatInr(consideration.abs())} (gross, charges and accrued interest)`,
      [{ path: 'net_amount', message: `Expected ${formatInr(consideration.abs())}` }]);
  }
  if (given('cost_override')) {
    if (!COST_OVERRIDE_TYPES.includes(type.code)) throw rule(`A cost override is not allowed for ${type.name}`, [{ path: 'cost_override', message: 'Not allowed for this type' }]);
    if (D(input.cost_override).lt(0)) throw rule('Cost override cannot be negative', [{ path: 'cost_override', message: 'Cannot be negative' }]);
  }
  return { quantity, price, gross, brokerage, taxes, ...parts, other_charges: other, accrued_interest: accrued, charges, consideration };
}

/** Signed cash value (+ in, - out) of a stored txn row, ignoring any capital-treatment override. */
export function considerationOf(txn) {
  const gross = D(txn.gross_amount);
  const charges = D(txn.brokerage).plus(D(txn.taxes)).plus(D(txn.other_charges));
  const accrued = D(txn.accrued_interest);
  if (txn.cash_effect < 0) return gross.plus(charges).plus(accrued).neg();
  if (txn.cash_effect > 0) return gross.minus(charges).plus(accrued);
  return ZERO;
}

// ---- holding period ----

/**
 * First sale date on which a lot acquired on `acquiredDate` is long term.
 * A threshold that is a whole number of years (365, 730, 1095) means "held for more than 12, 24 or 36 months",
 * counted in calendar months as the Income-tax Act does: bought 15 Jan 2024, the lot has been held for exactly
 * 12 months at the close of 14 Jan 2025, so it is long term from 16 Jan 2025 - whether or not a 29 February
 * falls in between. Any other threshold is a plain day count: long term when holding days exceed it.
 */
export function longTermFrom(acquiredDate, thresholdDays = 365) {
  const days = Number(thresholdDays);
  if (days > 0 && days % 365 === 0) return addDays(addMonths(acquiredDate, (days / 365) * 12), 1);
  return addDays(acquiredDate, days + 1);
}

/** Whether a lot acquired on `acquiredDate` and sold (or valued) on `date` is long term. See longTermFrom. */
export const isLongTerm = (acquiredDate, date, thresholdDays = 365) => date >= longTermFrom(acquiredDate, thresholdDays);

/**
 * How a kind of security is classed for the holding period (security_subtype.holding_period_class):
 *   equity          equity shares and equity-oriented fund units                  -> thresholds.equity
 *   by_listing      long term after thresholds.listed when listed, else thresholds.other
 *   debt            bonds and debentures: thresholds.listed when listed; unlisted ones are always short term
 *                   (when thresholds.unlistedDebtAlwaysShort), else thresholds.other
 *   specified_fund  debt-oriented fund units: always short term when acquired on or after
 *                   thresholds.specifiedFundFrom; older units as by_listing
 *   always_short    never long term (market linked debentures)
 *   other           thresholds.other
 * A subtype without a class is `equity` when it is flagged equity oriented, else `other`.
 */
export const HOLDING_CLASSES = ['equity', 'by_listing', 'debt', 'specified_fund', 'always_short', 'other'];

/**
 * The holding-period rule of one security.
 * @param security   { holding_period_class, equity_oriented, listed }
 * @param thresholds { equity, listed, other (days), specifiedFundFrom (date or null), unlistedDebtAlwaysShort }
 * @returns { days, shortIfAcquiredFrom }: long term once held for more than `days` (see longTermFrom);
 *          days null = never long term; a lot acquired on or after shortIfAcquiredFrom is never long term.
 */
export function holdingRule(security = {}, thresholds = {}) {
  const equity = thresholds.equity ?? 365;
  const other = thresholds.other ?? 730;
  const listed = thresholds.listed ?? equity;
  const byListing = security.listed ? listed : other;
  const cls = HOLDING_CLASSES.includes(security.holding_period_class) ? security.holding_period_class : (security.equity_oriented ? 'equity' : 'other');
  switch (cls) {
    case 'equity': return { days: equity, shortIfAcquiredFrom: null };
    case 'by_listing': return { days: byListing, shortIfAcquiredFrom: null };
    case 'debt': return { days: security.listed ? listed : ((thresholds.unlistedDebtAlwaysShort ?? true) ? null : other), shortIfAcquiredFrom: null };
    case 'specified_fund': return { days: byListing, shortIfAcquiredFrom: thresholds.specifiedFundFrom ?? null };
    case 'always_short': return { days: null, shortIfAcquiredFrom: null };
    default: return { days: other, shortIfAcquiredFrom: null };
  }
}

/** First date on which a lot acquired on `acquiredDate` is long term under a holdingRule, or null when it never is. */
export function longTermOn(acquiredDate, rule) {
  if (!rule || rule.days === null || rule.days === undefined) return null;
  if (rule.shortIfAcquiredFrom && acquiredDate >= rule.shortIfAcquiredFrom) return null;
  return longTermFrom(acquiredDate, rule.days);
}

/** 'long' or 'short' for a lot acquired on `acquiredDate` and sold (or valued) on `date` under a holdingRule. */
export function termOf(acquiredDate, date, rule) {
  const from = longTermOn(acquiredDate, rule);
  return from !== null && date >= from ? 'long' : 'short';
}

// ---- lot selection ----

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const fifoOrder = (a, b) => cmp(a.acquired_date, b.acquired_date) || cmp(a.open_date, b.open_date) || a.open_txn_id - b.open_txn_id;

/**
 * Choose which open lots a closing quantity consumes.
 * fifo / lifo order by acquisition date; highest_cost by remaining cost per unit;
 * average consumes every open lot in proportion to its remaining quantity.
 * @returns [{ lot, quantity: Decimal }] with quantities summing to `quantity`
 */
export function selectLots(lots, quantity, method = 'fifo') {
  const open = lots.filter((l) => l.quantity_remaining.gt(0)).sort(fifoOrder);
  const picks = [];
  if (method === 'average') {
    const total = open.reduce((s, l) => s.plus(l.quantity_remaining), ZERO);
    if (quantity.gte(total)) return open.map((lot) => ({ lot, quantity: lot.quantity_remaining }));
    let left = quantity;
    const shares = open.map((lot) => {
      const q = quantity.times(lot.quantity_remaining).div(total).toDecimalPlaces(6, Decimal.ROUND_DOWN);
      left = left.minus(q);
      return { lot, quantity: q };
    });
    // Rounding residue (a few millionths of a unit) goes to the oldest lots with room.
    for (const s of shares) {
      if (!left.gt(0)) break;
      const extra = Decimal.min(left, s.lot.quantity_remaining.minus(s.quantity));
      s.quantity = s.quantity.plus(extra);
      left = left.minus(extra);
    }
    return shares.filter((s) => s.quantity.gt(0));
  }
  if (method === 'lifo') open.reverse();
  else if (method === 'highest_cost') {
    const unit = (l) => l.cost_remaining.div(l.quantity_remaining);
    open.sort((a, b) => unit(b).cmp(unit(a)) || fifoOrder(a, b));
  }
  let left = quantity;
  for (const lot of open) {
    if (!left.gt(0)) break;
    const q = Decimal.min(left, lot.quantity_remaining);
    picks.push({ lot, quantity: q });
    left = left.minus(q);
  }
  return picks;
}

// ---- ledger mapping ----

const EXPENSE_ACCOUNT = {
  management_fee: 'MGMT_FEE', performance_fee: 'PERF_FEE', custody: 'CUSTODY_FEE', brokerage: 'BROKERAGE', tax: 'TDS_RECEIVABLE', other: 'OTHER_EXPENSE',
};
const INCOME_ACCOUNT = { dividend: 'DIVIDEND_INCOME', interest: 'INTEREST_INCOME', other: 'OTHER_INCOME' };

/**
 * The ledger account on the other side of the cash (or, for cashless types, of the investment).
 * Takes a txn row joined with its type flags (type_code, type_family, native_treatment, ...).
 */
export function contraAccount(type) {
  if (type.native_treatment === 'capital') return 'CAPITAL';
  if (type.type_family === 'corporate_action' && type.lot_action !== 'none') return 'CA_CLEARING';
  if (type.type_family === 'ipo') return 'APPLICATION';
  if (type.income_kind) return INCOME_ACCOUNT[type.income_kind];
  if (type.expense_kind) return EXPENSE_ACCOUNT[type.expense_kind];
  if (type.type_code === 'MARGIN_PAID' || type.type_code === 'MARGIN_RECEIVED') return 'MARGIN';
  return type.cash_effect > 0 ? 'OTHER_INCOME' : 'OTHER_EXPENSE';
}

class Entries {
  constructor() { this.lines = []; }
  add(code, amount, side) {
    let a = r4(amount);
    if (a.isZero()) return;
    if (a.lt(0)) { a = a.neg(); side = side === 'debit' ? 'credit' : 'debit'; }
    this.lines.push({ code, debit: side === 'debit' ? a : ZERO, credit: side === 'credit' ? a : ZERO });
  }
  dr(code, amount) { this.add(code, amount, 'debit'); }
  cr(code, amount) { this.add(code, amount, 'credit'); }
  /** Every transaction must balance. A failure here is a programming error, never a user error. */
  done(txn) {
    const debit = this.lines.reduce((s, l) => s.plus(l.debit), ZERO);
    const credit = this.lines.reduce((s, l) => s.plus(l.credit), ZERO);
    if (!debit.eq(credit)) throw new Error(`Ledger entries for txn ${txn.id ?? ''} (${txn.type_code}) do not balance: debit ${debit} credit ${credit}`);
    return this.lines;
  }
}

/** Fresh replay state for one account + security. */
export const newState = () => ({ lots: [], receivable: ZERO });

/**
 * Apply one transaction to the lot state of its account + security and work out its ledger entries.
 *
 * @param state  { lots: [...], receivable: Decimal } - mutated
 * @param txn    txn row joined with its type flags: type_code, type_family, qty_effect, cash_effect, lot_action,
 *               income_kind, expense_kind, native_treatment, plus txn.capital_treatment (effective)
 * @param ctx    { lotMethod, holdingRule (see holdingRule; or longTermDays, a plain threshold in days) }
 * @returns { opened: lot | null, closures: [...], entries: [{ code, debit, credit }], flow: Decimal | null }
 * @throws 422 when a close exceeds the open quantity
 */
export function applyTxn(state, txn, ctx = {}) {
  const gross = D(txn.gross_amount);
  const charges = D(txn.brokerage).plus(D(txn.taxes)).plus(D(txn.other_charges));
  const accrued = D(txn.accrued_interest);
  const quantity = D(txn.quantity);
  const consideration = considerationOf(txn);
  const overridden = txn.capital_treatment === 'capital' && txn.native_treatment !== 'capital';
  const CASH = overridden ? 'CAPITAL' : 'BANK';
  // Transaction tax charged to expense: paid like any other charge, but kept out of cost and out of the proceeds a
  // gain is measured on (it is not deductible in computing capital gains).
  const sttExpensed = txn.stt_treatment === 'expense' ? D(txn.stt) : ZERO;
  const contra = contraAccount(txn);
  const e = new Entries();
  let opened = null;
  const closures = [];
  let flow = null;
  const describe = () => `${txn.type_code} of ${plain(quantity)} on ${txn.trade_date}${txn.id ? ` (transaction ${txn.id})` : ''}`;

  const openLot = (side, cost) => {
    const other = side === 'long' ? 'short' : 'long';
    if (state.lots.some((l) => l.side === other && l.quantity_remaining.gt(0))) {
      throw rule(`${describe()} cannot open a ${side} position while a ${other} position is open. Close it first`);
    }
    opened = {
      open_txn_id: txn.id, open_date: txn.trade_date, acquired_date: txn.acquired_date || txn.trade_date, side,
      quantity_open: quantity, quantity_remaining: quantity, cost_total: r4(cost), cost_remaining: r4(cost), isNew: true,
    };
    state.lots.push(opened);
  };

  /** Consume lots; `amount` is the sale proceeds (long) or the cost of buying back (short); null = at carrying value. */
  const closeLots = (side, amount) => {
    const avail = state.lots.filter((l) => l.side === side && l.quantity_remaining.gt(0));
    const held = avail.reduce((s, l) => s.plus(l.quantity_remaining), ZERO);
    if (quantity.gt(held)) {
      const what = side === 'long' ? 'held' : 'open short';
      throw rule(`${describe()} exceeds the quantity ${what} on that date (${plain(held)})`, [{ path: 'quantity', message: `Only ${plain(held)} ${what} on ${txn.trade_date}` }]);
    }
    const picks = selectLots(avail, quantity, ctx.lotMethod);
    let allocated = ZERO;
    let carryingTotal = ZERO;
    picks.forEach((p, i) => {
      const { lot } = p;
      const carrying = p.quantity.eq(lot.quantity_remaining) ? lot.cost_remaining : r4(lot.cost_remaining.times(p.quantity).div(lot.quantity_remaining));
      let share;
      if (amount === null) share = carrying;
      else if (i === picks.length - 1) share = amount.minus(allocated);
      else share = r4(amount.times(p.quantity).div(quantity));
      allocated = allocated.plus(share);
      carryingTotal = carryingTotal.plus(carrying);
      lot.quantity_remaining = lot.quantity_remaining.minus(p.quantity);
      lot.cost_remaining = lot.cost_remaining.minus(carrying);
      lot.touched = true;
      const proceeds = side === 'long' ? share : carrying;
      const cost = side === 'long' ? carrying : share;
      const holdingDays = daysBetween(lot.acquired_date, txn.trade_date);
      closures.push({
        lot, close_txn_id: txn.id, close_date: txn.trade_date, quantity: p.quantity, proceeds, cost, gain: proceeds.minus(cost),
        holding_days: holdingDays, term: termOf(lot.acquired_date, txn.trade_date, ctx.holdingRule ?? { days: ctx.longTermDays ?? 365 }),
      });
    });
    return { held, carrying: carryingTotal, amount: allocated };
  };

  switch (txn.lot_action) {
    case 'open': {
      if (txn.cash_effect < 0) {
        const cost = gross.plus(charges).minus(sttExpensed);
        openLot('long', cost);
        e.dr('INVESTMENTS', cost);
        e.dr('STT', sttExpensed);
        e.dr('RECEIVABLE', accrued);
        e.cr(CASH, gross.plus(charges).plus(accrued));
        state.receivable = state.receivable.plus(accrued);
      } else {
        const cost = txn.cost_override !== null && txn.cost_override !== undefined ? D(txn.cost_override) : gross;
        openLot('long', cost);
        e.dr('INVESTMENTS', cost);
        e.cr(contra, cost);
        if (txn.native_treatment === 'capital') flow = gross.gt(0) ? gross : cost;
      }
      break;
    }
    case 'close': {
      if (txn.cash_effect > 0) {
        const net = gross.minus(charges).plus(sttExpensed);
        const { held, carrying } = closeLots('long', net);
        // Accrued interest received first repays what was paid on purchase (pro rata to the quantity sold); any excess is income.
        const release = Decimal.min(accrued, r4(state.receivable.times(quantity).div(held)));
        state.receivable = state.receivable.minus(release);
        e.dr(CASH, gross.minus(charges).plus(accrued));
        e.dr('STT', sttExpensed);
        e.cr('INVESTMENTS', carrying);
        e.cr('REALIZED_GAIN', net.minus(carrying));
        e.cr('RECEIVABLE', release);
        e.cr('INTEREST_INCOME', accrued.minus(release));
      } else {
        // carry_cost (a transfer to another account of the investor): the lots leave at cost with no gain, while
        // the capital flow is still the value transferred.
        const atCost = txn.carry_cost === true;
        const { carrying, amount } = closeLots('long', gross.gt(0) && !atCost ? gross : null);
        e.dr(contra, amount);
        e.cr('INVESTMENTS', carrying);
        e.cr('REALIZED_GAIN', amount.minus(carrying));
        if (txn.native_treatment === 'capital') flow = (atCost && gross.gt(0) ? gross : amount).neg();
      }
      break;
    }
    case 'open_short': {
      const net = gross.minus(charges).plus(sttExpensed);
      openLot('short', net);
      e.dr(CASH, gross.minus(charges));
      e.dr('STT', sttExpensed);
      e.cr('SHORT_POSITIONS', net);
      break;
    }
    case 'close_short': {
      const cost = gross.plus(charges).minus(sttExpensed);
      const { carrying } = closeLots('short', cost);
      e.dr('SHORT_POSITIONS', carrying);
      e.dr('STT', sttExpensed);
      e.cr(CASH, gross.plus(charges));
      e.cr('REALIZED_GAIN', carrying.minus(cost));
      break;
    }
    default: {
      if (txn.cash_effect > 0) {
        e.dr(CASH, consideration);
        if (txn.income_kind) {
          e.dr('TDS_RECEIVABLE', txn.taxes);
          e.dr('BROKERAGE', D(txn.brokerage).plus(D(txn.other_charges)));
        } else e.dr('BROKERAGE', charges);
        if (txn.income_kind === 'interest' && txn.security_id) {
          const offset = Decimal.min(gross, state.receivable);
          state.receivable = state.receivable.minus(offset);
          e.cr('RECEIVABLE', offset);
          e.cr('INTEREST_INCOME', gross.minus(offset));
        } else e.cr(contra, gross);
      } else if (txn.cash_effect < 0) {
        if (txn.expense_kind) e.dr(contra, gross.plus(charges));
        else {
          e.dr(contra, gross);
          e.dr('BROKERAGE', charges);
        }
        e.cr(CASH, consideration.neg());
      }
      if (txn.native_treatment === 'capital') flow = consideration;
    }
  }
  if (overridden) flow = consideration.neg();
  if (flow !== null && flow.isZero()) flow = null;
  return { opened, closures, entries: e.done(txn), flow };
}

/** Replay a chronological list of txns for one account + security from an empty state. */
export function replay(txns, ctx) {
  const state = newState();
  const steps = txns.map((txn) => ({ txn, ...applyTxn(state, txn, ctx) }));
  return { state, steps };
}

/** Malformed-input guard shared by the service: decimals as strings, dates as YYYY-MM-DD. */
export function invalid(details) {
  return badRequest('Some fields are not valid', details);
}
