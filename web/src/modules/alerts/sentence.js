// Alert conditions as the editor knows them: which belong to each kind of rule, the inputs each
// one needs, and the sentence that reads a condition back in plain language.
import { formatMoney, formatQty } from '../../lib/format.js';

export const KINDS = [
  { value: 'portfolio', label: 'Portfolio', help: 'Value, cash, gains, concentration and capital flows of the accounts covered.' },
  { value: 'market', label: 'Market', help: 'Price moves of one security, or of anything the accounts covered hold.' },
  { value: 'account', label: 'Account', help: 'Dates and attributes of the accounts covered.' },
];

export const FREQUENCIES = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Weekly, on the first business day of the week' },
  { value: 'monthly', label: 'Monthly, on the first business day of the month' },
];

const DIRECTION = [{ value: 'down', label: 'Falls' }, { value: 'up', label: 'Rises' }, { value: 'either', label: 'Moves either way' }];
const FLOW = [{ value: 'in', label: 'Added' }, { value: 'out', label: 'Withdrawn' }, { value: 'either', label: 'Added or withdrawn' }];
const LEVEL = [{ value: 'account', label: 'Each account on its own' }, { value: 'coverage', label: 'The coverage as one portfolio' }];
const KYC = [{ value: 'pending', label: 'Pending' }, { value: 'verified', label: 'Verified' }, { value: 'expired', label: 'Expired' }];

const amount = { name: 'amount', label: 'Amount', input: 'decimal' };
const pct = { name: 'pct', label: 'Percent', input: 'decimal' };
const signedPct = { name: 'pct', label: 'Percent of cost', input: 'decimal', negative: true, help: 'May be negative, for a loss.' };
const days = { name: 'days', label: 'Days', input: 'integer' };
const level = { name: 'level', label: 'Measured on', input: 'select', options: LEVEL, default: 'account' };
const anySecurity = { name: 'security_id', label: 'Security', input: 'security', optional: true };
const oneSecurity = { name: 'security_id', label: 'Security', input: 'security' };

/** Every condition: `{ type, kind, label, fields }`, in the order the dropdown shows them. */
export const CONDITIONS = [
  { type: 'value_below', kind: 'portfolio', label: 'Value is below an amount', fields: [amount, level] },
  { type: 'value_above', kind: 'portfolio', label: 'Value is above an amount', fields: [amount, level] },
  { type: 'cash_pct_above', kind: 'portfolio', label: 'Cash is more than a share of the portfolio', fields: [pct, level] },
  { type: 'cash_pct_below', kind: 'portfolio', label: 'Cash is less than a share of the portfolio', fields: [pct, level] },
  { type: 'cash_negative', kind: 'portfolio', label: 'Cash balance is negative', fields: [level] },
  { type: 'unrealized_gain_pct_below', kind: 'portfolio', label: 'Unrealized gain is below a percentage', fields: [signedPct, { ...anySecurity, help: 'Leave empty for the whole portfolio.' }, level] },
  { type: 'unrealized_gain_pct_above', kind: 'portfolio', label: 'Unrealized gain is above a percentage', fields: [signedPct, { ...anySecurity, help: 'Leave empty for the whole portfolio.' }, level] },
  { type: 'position_weight_above', kind: 'portfolio', label: 'A holding is more than a share of the portfolio', fields: [pct, level] },
  { type: 'value_change_pct', kind: 'portfolio', label: 'Value changes by a percentage over a period', fields: [{ name: 'direction', label: 'Direction', input: 'select', options: DIRECTION, default: 'down' }, pct, days, level] },
  { type: 'net_flow_above', kind: 'portfolio', label: 'Capital added or withdrawn over a period', fields: [{ name: 'direction', label: 'Direction', input: 'select', options: FLOW, default: 'either' }, amount, days, level] },
  { type: 'price_change_pct', kind: 'market', label: 'Price changes by a percentage over a period', fields: [{ ...anySecurity, help: 'Leave empty for any security the coverage holds.' }, { name: 'direction', label: 'Direction', input: 'select', options: DIRECTION, default: 'either' }, pct, days] },
  { type: 'price_above', kind: 'market', label: 'Price is above a level', fields: [oneSecurity, { name: 'price', label: 'Price', input: 'decimal' }] },
  { type: 'price_below', kind: 'market', label: 'Price is below a level', fields: [oneSecurity, { name: 'price', label: 'Price', input: 'decimal' }] },
  { type: 'maturity_within_days', kind: 'account', label: 'A debt or deposit holding is about to mature', fields: [days] },
  { type: 'inception_anniversary_within_days', kind: 'account', label: 'An inception anniversary is coming up', fields: [days] },
  { type: 'kyc_status_is', kind: 'account', label: 'KYC status is a given value', fields: [{ name: 'status', label: 'KYC status', input: 'select', options: KYC }] },
  { type: 'no_activity_days', kind: 'account', label: 'No transactions for a number of days', fields: [days] },
  { type: 'lots_turning_long_term_within_days', kind: 'account', label: 'Tax lots are about to turn long term', fields: [days] },
];

export const conditionDef = (type) => CONDITIONS.find((c) => c.type === type) || null;
export const conditionsFor = (kind) => CONDITIONS.filter((c) => c.kind === kind);

/** A fresh condition of a type with its defaults filled in. */
export function blankCondition(type) {
  const def = conditionDef(type);
  const out = { type };
  for (const field of def ? def.fields : []) if (field.default !== undefined) out[field.name] = field.default;
  return out;
}

/** Field names of a condition that still need a value. */
export function missingFields(condition) {
  const def = conditionDef(condition?.type);
  if (!def) return ['type'];
  return def.fields.filter((f) => !f.optional && (condition[f.name] === undefined || condition[f.name] === null || condition[f.name] === '')).map((f) => f.name);
}

const GAP = '…';
const blank = (v) => v === undefined || v === null || v === '';
const money = (v) => (blank(v) ? GAP : formatMoney(v));
const percent = (v) => (blank(v) ? `${GAP}%` : `${String(v).trim()}%`);
const price = (v) => (blank(v) ? GAP : formatQty(v));
const period = (v) => (blank(v) ? `${GAP} days` : Number(v) === 1 ? '1 day' : `${v} days`);
const portfolio = (c) => (c.level === 'coverage' ? 'the coverage as a whole' : 'a portfolio');
const moves = { down: 'falls', up: 'rises', either: 'moves' };

const SENTENCES = {
  value_below: (c) => `the value of ${portfolio(c)} is below ${money(c.amount)}`,
  value_above: (c) => `the value of ${portfolio(c)} is above ${money(c.amount)}`,
  cash_pct_above: (c) => `cash is more than ${percent(c.pct)} of ${portfolio(c)}`,
  cash_pct_below: (c) => `cash is less than ${percent(c.pct)} of ${portfolio(c)}`,
  cash_negative: (c) => `the cash balance of ${portfolio(c)} is negative`,
  unrealized_gain_pct_below: (c, o) => `the unrealized gain on ${blank(c.security_id) ? portfolio(c) : `${o.securityLabel || 'the chosen security'} in ${portfolio(c)}`} is below ${percent(c.pct)} of cost`,
  unrealized_gain_pct_above: (c, o) => `the unrealized gain on ${blank(c.security_id) ? portfolio(c) : `${o.securityLabel || 'the chosen security'} in ${portfolio(c)}`} is above ${percent(c.pct)} of cost`,
  position_weight_above: (c) => `any holding is more than ${percent(c.pct)} of ${portfolio(c)}`,
  value_change_pct: (c) => `the value of ${portfolio(c)} ${moves[c.direction] || moves.down} more than ${percent(c.pct)} in ${period(c.days)}`,
  net_flow_above: (c) => {
    const verb = c.direction === 'in' ? 'added to' : c.direction === 'out' ? 'withdrawn from' : 'added to or withdrawn from';
    return `more than ${money(c.amount)} is ${verb} ${portfolio(c)} in ${period(c.days)}`;
  },
  price_change_pct: (c, o) => `the price of ${blank(c.security_id) ? 'any held security' : o.securityLabel || 'the chosen security'} ${moves[c.direction] || moves.either} more than ${percent(c.pct)} in ${period(c.days)}`,
  price_above: (c, o) => `the price of ${blank(c.security_id) ? GAP : o.securityLabel || 'the chosen security'} is above ${price(c.price)}`,
  price_below: (c, o) => `the price of ${blank(c.security_id) ? GAP : o.securityLabel || 'the chosen security'} is below ${price(c.price)}`,
  maturity_within_days: (c) => `a debt or deposit holding matures within ${period(c.days)}`,
  inception_anniversary_within_days: (c) => `an account's inception anniversary is within ${period(c.days)}`,
  kyc_status_is: (c) => `an account's KYC status is ${blank(c.status) ? GAP : c.status}`,
  no_activity_days: (c) => `an account has had no transactions for more than ${period(c.days)}`,
  lots_turning_long_term_within_days: (c) => `tax lots turn long term within ${period(c.days)}`,
};

/**
 * A condition as a sentence: "Tell me when any holding is more than 10% of a portfolio".
 * Missing values read as "…". `securityLabel` names the chosen security when the caller knows it.
 */
export function describeCondition(condition, { securityLabel } = {}) {
  const fn = SENTENCES[condition?.type];
  if (!fn) return 'Choose what to watch for.';
  return `Tell me when ${fn(condition, { securityLabel })}`;
}

const HOW_OFTEN = { daily: 'Checked every day', weekly: 'Checked once a week', monthly: 'Checked once a month' };

/** The second sentence: how often and over what. "Checked every day across All clients." */
export function describeSchedule(frequency, coverageLabel) {
  return `${HOW_OFTEN[frequency] || HOW_OFTEN.daily} across ${coverageLabel || 'all clients'}.`;
}
