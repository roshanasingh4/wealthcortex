// Alert conditions: what each type needs, and the pure evaluators that decide whether it fires.
// Nothing here touches the database. evaluate.js gathers the figures and calls evaluateCondition().
//
// evaluateCondition(condition, subject, { date }) -> [{ security_id, value, threshold, message }]
// An empty array means the condition does not hold for the subject.
//
// Subjects
//   portfolio: { account_id | null, label, net_value, cash, cost, unrealized_gain,
//                holdings: [{ security_id, security_name, market_value, accrued_income, cost, unrealized_gain, priced }],
//                value_then (net value `days` ago, or null), flow_since (net capital flow over those days) }
//   market:    { security_id, security_name, price, price_date, price_then, price_then_date }
//   account:   { account_id, label, status, inception_date, kyc_status, last_activity_date,
//                maturities: [{ security_id, security_name, maturity_date }],
//                lots: [{ security_id, security_name, acquired_date, quantity, long_term_on }] }

import { badRequest } from '../../http.js';
import { addDays, addYears, daysBetween, toDate } from '../../lib/dates.js';
import { longTermFrom } from '../transactions/engine.js';
import { D, ZERO } from '../../lib/money.js';

// ---- wording ----

/** 1234567.5 -> '12,34,567.50' (Indian grouping, two decimals). */
export function inr(value) {
  const d = D(value);
  const [int, frac] = d.abs().toFixed(2).split('.');
  const head = int.length > 3 ? `${int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${int.slice(-3)}` : int;
  return `${d.isNegative() && !d.isZero() ? '-' : ''}${head}.${frac}`;
}

const pc = (value) => `${D(value).toDecimalPlaces(2).toFixed(2)}%`;
const num = (value) => D(value).toDecimalPlaces(4).toString();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dmy = (date) => `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
const daysText = (n) => (n === 0 ? 'today' : n === 1 ? 'in 1 day' : `in ${n} days`);
const ordinal = (n) => {
  const rem = n % 100;
  if (rem >= 11 && rem <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
};

// ---- condition definitions ----

// Figures are bounded so that what a rule stores (alert_event.value / threshold are numeric(28,6)) always fits,
// and only plain text or numbers are read: a list or an object is never turned into a figure.
const AMOUNT = /^\d{1,15}(\.\d{1,6})?$/;
const PCT = /^\d{1,7}(\.\d{1,6})?$/;
const SIGNED_PCT = /^-?\d{1,7}(\.\d{1,6})?$/;
const scalar = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const matching = (re, v, message) => {
  const text = scalar(v);
  return text !== null && re.test(text) ? text : fail(message);
};
const oneOf = (list, v, message) => (typeof v === 'string' && list.includes(v) ? v : fail(message));
const wholeNumber = (v) => {
  const text = scalar(v);
  return text !== null && /^\d{1,9}$/.test(text) ? Number(text) : NaN;
};
const FIELD_CHECKS = {
  amount: (v) => matching(AMOUNT, v, 'Enter an amount of zero or more (at most 15 digits and 6 decimals)'),
  pct: (v) => matching(PCT, v, 'Enter a percentage of zero or more'),
  signed_pct: (v) => matching(SIGNED_PCT, v, 'Enter a percentage (it may be negative)'),
  price: (v) => {
    const text = matching(AMOUNT, v, 'Enter a price above zero');
    return D(text).gt(0) ? text : fail('Enter a price above zero');
  },
  days: (v) => (wholeNumber(v) >= 1 && wholeNumber(v) <= 3660 ? wholeNumber(v) : fail('Enter a whole number of days from 1 to 3660')),
  security: (v) => (wholeNumber(v) > 0 ? wholeNumber(v) : fail('Choose a security')),
  direction: (v) => oneOf(['down', 'up', 'either'], v, 'Choose down, up or either'),
  flow_direction: (v) => oneOf(['in', 'out', 'either'], v, 'Choose in, out or either'),
  level: (v) => oneOf(['account', 'coverage'], v, 'Choose each account or the coverage as a whole'),
  kyc_status: (v) => oneOf(['pending', 'verified', 'expired'], v, 'Choose pending, verified or expired'),
};
function fail(message) {
  throw new Error(message);
}

const req = (check) => ({ check, required: true });
const opt = (check, fallback) => ({ check, required: false, fallback });
const LEVEL = { level: opt('level', 'account') };

/** Every condition type: the rule kind it belongs to and its parameters. */
export const CONDITION_TYPES = {
  value_below: { kind: 'portfolio', fields: { amount: req('amount'), ...LEVEL } },
  value_above: { kind: 'portfolio', fields: { amount: req('amount'), ...LEVEL } },
  cash_pct_above: { kind: 'portfolio', fields: { pct: req('pct'), ...LEVEL } },
  cash_pct_below: { kind: 'portfolio', fields: { pct: req('pct'), ...LEVEL } },
  cash_negative: { kind: 'portfolio', fields: { ...LEVEL } },
  unrealized_gain_pct_below: { kind: 'portfolio', fields: { pct: { check: 'signed_pct', required: true }, security_id: opt('security'), ...LEVEL } },
  unrealized_gain_pct_above: { kind: 'portfolio', fields: { pct: { check: 'signed_pct', required: true }, security_id: opt('security'), ...LEVEL } },
  position_weight_above: { kind: 'portfolio', fields: { pct: req('pct'), ...LEVEL } },
  value_change_pct: { kind: 'portfolio', fields: { days: req('days'), pct: req('pct'), direction: opt('direction', 'down'), ...LEVEL } },
  net_flow_above: { kind: 'portfolio', fields: { days: req('days'), amount: req('amount'), direction: opt('flow_direction', 'either'), ...LEVEL } },
  price_change_pct: { kind: 'market', fields: { days: req('days'), pct: req('pct'), direction: opt('direction', 'either'), security_id: opt('security') } },
  price_above: { kind: 'market', fields: { security_id: req('security'), price: req('price') } },
  price_below: { kind: 'market', fields: { security_id: req('security'), price: req('price') } },
  maturity_within_days: { kind: 'account', fields: { days: req('days') } },
  inception_anniversary_within_days: { kind: 'account', fields: { days: req('days') } },
  kyc_status_is: { kind: 'account', fields: { status: req('kyc_status') } },
  no_activity_days: { kind: 'account', fields: { days: req('days') } },
  lots_turning_long_term_within_days: { kind: 'account', fields: { days: req('days') } },
};

const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

/** The definition of a condition type, or null. Only the names listed in CONDITION_TYPES are types: `constructor`, `__proto__` and the like are not. */
export function conditionType(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(CONDITION_TYPES, type) ? CONDITION_TYPES[type] : null;
}

/**
 * Check a condition against its type and return a clean copy (decimals as strings, days as integers).
 * The copy holds the type and that type's own fields and nothing else: whatever else the input carries, however
 * deeply nested, is dropped, so a stored rule is always a small flat object of text and numbers.
 * Throws a 400 with one detail per bad field, paths prefixed `condition.`.
 */
export function normalizeCondition(kind, raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const type = own(input, 'type');
  const def = conditionType(type);
  if (!def) throw badRequest('Choose what the alert watches for', [{ path: 'condition.type', message: 'Unknown condition' }]);
  if (def.kind !== kind) {
    throw badRequest(`"${type}" is not a ${String(kind).slice(0, 40)} condition`, [{ path: 'condition.type', message: `Belongs to ${def.kind} alerts` }]);
  }
  const out = { type };
  const details = [];
  for (const [name, field] of Object.entries(def.fields)) {
    const value = own(input, name);
    if (value === undefined || value === null || value === '') {
      if (field.required) details.push({ path: `condition.${name}`, message: 'Required' });
      else if (field.fallback !== undefined) out[name] = field.fallback;
      continue;
    }
    try {
      out[name] = FIELD_CHECKS[field.check](value);
    } catch (err) {
      details.push({ path: `condition.${name}`, message: err.message });
    }
  }
  if (details.length) throw badRequest('The alert condition is not complete', details);
  return out;
}

// ---- evaluators ----

const hit = (value, threshold, message, security_id = null) => [{ security_id, value: D(value).toFixed(6), threshold: D(threshold).toFixed(6), message }];
const NONE = [];
const pctOf = (part, whole) => D(part).times(100).div(D(whole));

function gainPct(c, s) {
  if (c.security_id) {
    const h = s.holdings.find((x) => x.security_id === c.security_id);
    if (!h || !h.priced || !D(h.cost).gt(0)) return null;
    return { pct: pctOf(h.unrealized_gain, h.cost), what: h.security_name, security_id: h.security_id };
  }
  const priced = s.holdings.filter((h) => h.priced);
  const cost = priced.reduce((t, h) => t.plus(D(h.cost)), ZERO);
  if (!cost.gt(0)) return null;
  return { pct: pctOf(priced.reduce((t, h) => t.plus(D(h.unrealized_gain)), ZERO), cost), what: 'the portfolio', security_id: null };
}

const direction = (change, limit, dir) => {
  if (dir === 'down') return change.lt(limit.neg());
  if (dir === 'up') return change.gt(limit);
  return change.abs().gt(limit);
};

const EVALUATORS = {
  value_below: (c, s) => (D(s.net_value).lt(D(c.amount))
    ? hit(s.net_value, c.amount, `${s.label}: net value ${inr(s.net_value)} is below ${inr(c.amount)}.`) : NONE),

  value_above: (c, s) => (D(s.net_value).gt(D(c.amount))
    ? hit(s.net_value, c.amount, `${s.label}: net value ${inr(s.net_value)} is above ${inr(c.amount)}.`) : NONE),

  cash_pct_above: (c, s) => {
    if (!D(s.net_value).gt(0)) return NONE;
    const p = pctOf(s.cash, s.net_value);
    return p.gt(D(c.pct)) ? hit(p, c.pct, `${s.label}: cash is ${pc(p)} of net value, above ${pc(c.pct)} (cash ${inr(s.cash)}).`) : NONE;
  },

  cash_pct_below: (c, s) => {
    if (!D(s.net_value).gt(0)) return NONE;
    const p = pctOf(s.cash, s.net_value);
    return p.lt(D(c.pct)) ? hit(p, c.pct, `${s.label}: cash is ${pc(p)} of net value, below ${pc(c.pct)} (cash ${inr(s.cash)}).`) : NONE;
  },

  cash_negative: (c, s) => (D(s.cash).lt(0) ? hit(s.cash, 0, `${s.label}: cash balance is negative at ${inr(s.cash)}.`) : NONE),

  unrealized_gain_pct_below: (c, s) => {
    const g = gainPct(c, s);
    return g && g.pct.lt(D(c.pct))
      ? hit(g.pct, c.pct, `${s.label}: unrealized gain on ${g.what} is ${pc(g.pct)} of cost, below ${pc(c.pct)}.`, g.security_id) : NONE;
  },

  unrealized_gain_pct_above: (c, s) => {
    const g = gainPct(c, s);
    return g && g.pct.gt(D(c.pct))
      ? hit(g.pct, c.pct, `${s.label}: unrealized gain on ${g.what} is ${pc(g.pct)} of cost, above ${pc(c.pct)}.`, g.security_id) : NONE;
  },

  position_weight_above: (c, s) => {
    if (!D(s.net_value).gt(0)) return NONE;
    return s.holdings.flatMap((h) => {
      const w = pctOf(D(h.market_value).plus(D(h.accrued_income)), s.net_value);
      return w.gt(D(c.pct)) ? hit(w, c.pct, `${s.label}: ${h.security_name} is ${pc(w)} of the portfolio, above ${pc(c.pct)}.`, h.security_id) : NONE;
    });
  },

  // Change in value over the period after taking out capital added or withdrawn in it.
  value_change_pct: (c, s) => {
    if (s.value_then === null || s.value_then === undefined || !D(s.value_then).gt(0)) return NONE;
    const change = pctOf(D(s.net_value).minus(D(s.flow_since)).minus(D(s.value_then)), s.value_then);
    if (!direction(change, D(c.pct), c.direction)) return NONE;
    const verb = change.isNegative() ? 'fell' : 'rose';
    return hit(change, c.pct,
      `${s.label}: value ${verb} ${pc(change.abs())} over ${c.days} ${c.days === 1 ? 'day' : 'days'}, more than ${pc(c.pct)} (${inr(s.value_then)} to ${inr(s.net_value)}, net capital flow ${inr(s.flow_since)}).`);
  },

  net_flow_above: (c, s) => {
    const flow = D(s.flow_since);
    const limit = D(c.amount);
    const fires = c.direction === 'in' ? flow.gt(limit) : c.direction === 'out' ? flow.lt(limit.neg()) : flow.abs().gt(limit);
    if (!fires) return NONE;
    const what = flow.isNegative() ? `net capital withdrawn was ${inr(flow.abs())}` : `net capital added was ${inr(flow)}`;
    return hit(flow, c.amount, `${s.label}: ${what} over ${c.days} ${c.days === 1 ? 'day' : 'days'}, more than ${inr(c.amount)}.`);
  },

  price_change_pct: (c, s) => {
    if (s.price === null || s.price_then === null || s.price === undefined || s.price_then === undefined || !D(s.price_then).gt(0)) return NONE;
    const change = pctOf(D(s.price).minus(D(s.price_then)), s.price_then);
    if (!direction(change, D(c.pct), c.direction)) return NONE;
    const verb = change.isNegative() ? 'fell' : 'rose';
    return hit(change, c.pct,
      `${s.security_name}: price ${verb} ${pc(change.abs())} over ${c.days} ${c.days === 1 ? 'day' : 'days'}, more than ${pc(c.pct)} (${num(s.price_then)} to ${num(s.price)}).`,
      s.security_id);
  },

  price_above: (c, s) => (s.price !== null && s.price !== undefined && D(s.price).gt(D(c.price))
    ? hit(s.price, c.price, `${s.security_name}: price ${num(s.price)} is above ${num(c.price)}.`, s.security_id) : NONE),

  price_below: (c, s) => (s.price !== null && s.price !== undefined && D(s.price).lt(D(c.price))
    ? hit(s.price, c.price, `${s.security_name}: price ${num(s.price)} is below ${num(c.price)}.`, s.security_id) : NONE),

  maturity_within_days: (c, s, { date }) => (s.maturities || []).flatMap((m) => {
    if (!m.maturity_date) return NONE;
    const left = daysBetween(date, m.maturity_date);
    return left >= 0 && left <= c.days
      ? hit(left, c.days, `${s.label}: ${m.security_name} matures on ${dmy(m.maturity_date)} (${daysText(left)}).`, m.security_id) : NONE;
  }),

  inception_anniversary_within_days: (c, s, { date }) => {
    const next = nextAnniversary(s.inception_date, date);
    if (!next) return NONE;
    const left = daysBetween(date, next.date);
    return left <= c.days
      ? hit(left, c.days, `${s.label}: ${ordinal(next.years)} anniversary of inception is on ${dmy(next.date)} (${daysText(left)}).`) : NONE;
  },

  kyc_status_is: (c, s) => (s.kyc_status === c.status ? hit(0, 0, `${s.label}: KYC status is ${c.status}.`) : NONE),

  no_activity_days: (c, s, { date }) => {
    if (s.status !== 'active') return NONE;
    const since = s.last_activity_date || s.inception_date;
    if (!since) return NONE;
    const gap = daysBetween(since, date);
    if (gap <= c.days) return NONE;
    const what = s.last_activity_date ? `last transaction was on ${dmy(since)}` : `no transactions since inception on ${dmy(since)}`;
    return hit(gap, c.days, `${s.label}: ${what}, ${gap} days ago (more than ${c.days}).`);
  },

  // long_term_on is the first long-term date of the lot from the shared holding-period rule (transactions/engine.js
  // longTermOn); null for a security that is never long term. long_term_days (a plain threshold) is still accepted.
  lots_turning_long_term_within_days: (c, s, { date }) => {
    const by = new Map();
    for (const lot of s.lots || []) {
      const turns = lot.long_term_on !== undefined ? lot.long_term_on : longTermFrom(lot.acquired_date, lot.long_term_days);
      if (!turns) continue;
      const left = daysBetween(date, turns);
      if (left < 0 || left > c.days) continue;
      const g = by.get(lot.security_id) || { name: lot.security_name, quantity: ZERO, first: turns, last: turns };
      g.quantity = g.quantity.plus(D(lot.quantity));
      if (turns < g.first) g.first = turns;
      if (turns > g.last) g.last = turns;
      by.set(lot.security_id, g);
    }
    return [...by.entries()].flatMap(([securityId, g]) => hit(g.quantity, c.days,
      `${s.label}: ${num(g.quantity)} of ${g.name} ${g.first === g.last ? `turns long term on ${dmy(g.first)}` : `turns long term between ${dmy(g.first)} and ${dmy(g.last)}`}.`,
      securityId));
  },
};

/** The next anniversary of `inception` on or after `date`: { date, years }, or null. 29 February falls back to the 28th. */
export function nextAnniversary(inception, date) {
  if (!inception || inception > date) return null;
  let years = Math.max(1, toDate(date).getUTCFullYear() - toDate(inception).getUTCFullYear());
  let next = addYears(inception, years);
  if (next < date) {
    years += 1;
    next = addYears(inception, years);
  }
  return { date: next, years };
}

/**
 * Does the condition hold for the subject?
 * @returns [{ security_id, value, threshold, message }] - one entry per thing that fires (several for per-holding conditions)
 */
export function evaluateCondition(condition, subject, context = {}) {
  const type = condition && typeof condition === 'object' ? condition.type : undefined;
  // A fixed table of functions written here: a rule only ever names one of them.
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(EVALUATORS, type)) throw new Error(`Unknown alert condition "${String(type).slice(0, 40)}"`);
  return EVALUATORS[type](condition, subject, context);
}
