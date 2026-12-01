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
//                lots: [{ security_id, security_name, acquired_date, quantity, long_term_days }] }

import { badRequest } from '../../http.js';
import { addDays, addYears, daysBetween, toDate } from '../../lib/dates.js';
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

const DECIMAL = /^\d+(\.\d+)?$/;
const FIELD_CHECKS = {
  amount: (v) => (DECIMAL.test(String(v)) ? String(v) : fail('Enter an amount of zero or more')),
  pct: (v) => (DECIMAL.test(String(v)) ? String(v) : fail('Enter a percentage of zero or more')),
  price: (v) => (DECIMAL.test(String(v)) && D(v).gt(0) ? String(v) : fail('Enter a price above zero')),
  days: (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 3660 ? Number(v) : fail('Enter a whole number of days from 1 to 3660')),
  security: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fail('Choose a security')),
  direction: (v) => (['down', 'up', 'either'].includes(v) ? v : fail('Choose down, up or either')),
  flow_direction: (v) => (['in', 'out', 'either'].includes(v) ? v : fail('Choose in, out or either')),
  level: (v) => (['account', 'coverage'].includes(v) ? v : fail('Choose each account or the coverage as a whole')),
  kyc_status: (v) => (['pending', 'verified', 'expired'].includes(v) ? v : fail('Choose pending, verified or expired')),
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
FIELD_CHECKS.signed_pct = (v) => (/^-?\d+(\.\d+)?$/.test(String(v)) ? String(v) : fail('Enter a percentage (it may be negative)'));

/**
 * Check a condition against its type and return a clean copy (decimals as strings, days as integers).
 * Throws a 400 with one detail per bad field, paths prefixed `condition.`.
 */
export function normalizeCondition(kind, raw) {
  const type = raw && typeof raw === 'object' ? raw.type : null;
  const def = CONDITION_TYPES[type];
  if (!def) throw badRequest('Choose what the alert watches for', [{ path: 'condition.type', message: 'Unknown condition' }]);
  if (def.kind !== kind) {
    throw badRequest(`"${type}" is not a ${kind} condition`, [{ path: 'condition.type', message: `Belongs to ${def.kind} alerts` }]);
  }
  const out = { type };
  const details = [];
  for (const [name, field] of Object.entries(def.fields)) {
    const value = raw[name];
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

  // A lot is long term once it has been held for more than its threshold, so it turns on day threshold + 1.
  lots_turning_long_term_within_days: (c, s, { date }) => {
    const by = new Map();
    for (const lot of s.lots || []) {
      const turns = addDays(lot.acquired_date, lot.long_term_days + 1);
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
  const fn = EVALUATORS[condition?.type];
  if (!fn) throw new Error(`Unknown alert condition "${condition?.type}"`);
  return fn(condition, subject, context);
}
