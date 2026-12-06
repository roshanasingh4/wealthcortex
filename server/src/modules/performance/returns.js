// Pure return and risk calculations. No database access; everything is decimal.js.
//
// Conventions used throughout
// - Returns are fractions (0.05 = 5%) and come back as Decimal (or null when not defined).
// - A period runs from the close of `from` to the close of `to`. The beginning value is the
//   value at the close of `from`; flows dated after `from` up to and including `to` belong to it.
// - Flows are external capital: positive = money or securities put in, negative = taken out.
// - Flows are treated as arriving at the START of their day: money deposited on a day is
//   invested for the whole of that day. This is the same in twrDaily and modifiedDietz.

import { Decimal, D, ZERO } from '../../lib/money.js';
import { daysBetween } from '../../lib/dates.js';

const ONE = new Decimal(1);
const isNil = (v) => v === null || v === undefined;

/** Simple return: gain over the beginning value, flows taken out of the gain. null when begin <= 0. */
export function simpleReturn(beginValue, endValue, netFlow = 0) {
  const b = D(beginValue);
  if (b.lte(0)) return null;
  return D(endValue).minus(b).minus(D(netFlow)).div(b);
}

/** Original Dietz: flows assumed to arrive mid-period. gain / (begin + flow / 2). null when the base is <= 0. */
export function dietz(beginValue, endValue, netFlow = 0) {
  const b = D(beginValue);
  const f = D(netFlow);
  const base = b.plus(f.div(2));
  if (base.lte(0)) return null;
  return D(endValue).minus(b).minus(f).div(base);
}

/**
 * Day weight of a flow under the start-of-day convention: the share of the period the money was
 * invested = (to - date + 1) / (to - from). A flow on the first day (from + 1) weighs 1, a flow
 * on the last day weighs 1/N. Dates outside (from, to] are clamped to 0..1.
 */
export function flowWeight(date, from, to) {
  const n = daysBetween(from, to);
  if (n <= 0) return ZERO;
  const w = new Decimal(daysBetween(date, to) + 1).div(n);
  return Decimal.max(ZERO, Decimal.min(ONE, w));
}

/**
 * Modified Dietz: gain / (begin + sum(weight x flow)), weights by flowWeight.
 * @param flows [{ date, amount }] dated after `from` and on or before `to`
 * @returns Decimal, or null when the average capital is <= 0
 */
export function modifiedDietz(beginValue, endValue, flows, from, to) {
  const b = D(beginValue);
  let total = ZERO;
  let weighted = ZERO;
  for (const f of flows || []) {
    const a = D(f.amount);
    total = total.plus(a);
    weighted = weighted.plus(a.times(flowWeight(f.date, from, to)));
  }
  const base = b.plus(weighted);
  if (base.lte(0)) return null;
  return D(endValue).minus(b).minus(total).div(base);
}

/** Chain-link sub-period returns: (1 + r1)(1 + r2)... - 1. Null entries are skipped. Empty list gives 0. */
export function linkReturns(returns) {
  let acc = ONE;
  for (const r of returns || []) if (!isNil(r)) acc = acc.times(ONE.plus(D(r)));
  return acc.minus(ONE);
}

/**
 * Time-weighted return from daily valuations.
 *
 * days[0] is the opening valuation (close of the day before the period); its flow is ignored.
 * For every later day:  r = (value + addBack) / (previous value + flow) - 1
 * i.e. the day's flow is added to the opening value (start of day), so a deposit earns the
 * day's return and creates no return by itself. `addBack` (optional, default 0) is an amount
 * charged during the day that should not count against the return (expenses, for a
 * before-expenses return).
 *
 * A day whose opening value + flow is <= 0 has no defined return: it contributes 0 and is
 * flagged. `empty` marks the harmless case where the closing value is zero too (before the
 * first deposit, or after everything was withdrawn).
 *
 * The day an account is emptied (opening value > 0, a net withdrawal, closing value exactly 0)
 * is the one exception to start-of-day flows: the withdrawal is taken at the END of that day,
 *   r = (addBack - flow) / previous value - 1
 * so the last day's result is measured on the capital that was there, and a charge taken with
 * the final payout shows as its true cost instead of as a loss of everything that was left.
 *
 * @param days [{ date, value, flow, addBack? }] in date order
 * @param opts { base = 100, series = true (false: only the return and the flags, no index or per-day rows) }
 * @returns { return: Decimal, index: Decimal (base 100; null without series), days: [{ date, open, flow, close, return, index, flagged, empty }],
 *   flagged: [date], flaggedLive: number of flagged days that were not empty }
 */
export function twrDaily(days, { base = 100, series = true } = {}) {
  const out = [];
  const flagged = [];
  let index = D(base);
  let linked = ONE;
  let flaggedLive = 0; // flagged days that were not empty
  for (let i = 1; i < (days?.length ?? 0); i += 1) {
    const d = dayReturn(days[i - 1].value, days[i].flow, days[i].value, days[i].addBack);
    if (d.flagged) { flagged.push(days[i].date); if (!d.empty) flaggedLive += 1; }
    const growth = ONE.plus(d.return);
    linked = linked.times(growth);
    // `series: false` (only the period's return is wanted): no index and no per-day rows, half the multiplications.
    if (series) {
      index = index.times(growth);
      out.push({ date: days[i].date, open: d.open, flow: d.flow, close: d.close, return: d.return, index, flagged: d.flagged, empty: d.empty });
    }
  }
  return { return: linked.minus(ONE), index: series ? index : null, days: out, flagged, flaggedLive };
}

/**
 * The return of one day by the rules of twrDaily (start-of-day flows; a withdrawal that empties the
 * account at the end of the day; no capital = zero and flagged).
 * @returns { open, flow, close, return: Decimal, flagged, empty }
 */
export function dayReturn(openValue, dayFlow, closeValue, addBack = 0) {
  const open = D(openValue);
  const flow = D(dayFlow);
  const close = D(closeValue);
  const denom = open.plus(flow);
  if (open.gt(0) && flow.lt(0) && close.isZero()) return { open, flow, close, return: D(addBack).minus(flow).div(open).minus(ONE), flagged: false, empty: false };
  if (denom.lte(0)) return { open, flow, close, return: ZERO, flagged: true, empty: denom.isZero() && close.isZero() };
  return { open, flow, close, return: close.plus(D(addBack)).div(denom).minus(ONE), flagged: false, empty: false };
}

/**
 * The part of a period in which there was anything to measure. A day is dead when the previous
 * close, the day's flow, its closing value and its add-back are all zero (before the first
 * deposit, after the account was emptied). Leading and trailing dead days are left out.
 * @param days [{ date, value, flow, addBack? }] as for twrDaily (days[0] = opening valuation)
 * @returns { start, end } indexes into `days` (days[start] is the opening valuation of the active
 *   part, days[end] its last day), or null when every day is dead or there are fewer than two rows
 */
export function activeSpan(days) {
  const n = days?.length ?? 0;
  if (n < 2) return null;
  const dead = (i) => D(days[i - 1].value).isZero() && D(days[i].flow).isZero() && D(days[i].value).isZero() && D(days[i].addBack).isZero();
  let start = 0;
  while (start + 1 < n && dead(start + 1)) start += 1;
  if (start === n - 1) return null;
  let end = n - 1;
  while (end > start && dead(end)) end -= 1;
  return { start, end };
}

/** Net present value of dated cash flows at an annual rate, Actual/365 from the first date. */
function npv(rate, flows, t0) {
  const base = ONE.plus(rate);
  let v = ZERO;
  for (const f of flows) v = v.plus(f.amount.div(base.pow(new Decimal(daysBetween(t0, f.date)).div(365))));
  return v;
}

/**
 * Money-weighted annual rate (XIRR, Actual/365). Amounts are from the investor's side:
 * money put in is negative, money received (and the closing value) is positive, or the
 * reverse; only the sign change matters.
 * Newton's method from `guess`, falling back to bisection on a bracketed root.
 * @returns Decimal annual rate, or null when there is no sign change, fewer than two dates, or no root is found
 */
export function xirr(cashflows, { guess = 0.1 } = {}) {
  const flows = (cashflows || []).map((c) => ({ date: c.date, amount: D(c.amount) })).filter((c) => !c.amount.isZero())
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (flows.length < 2) return null;
  if (!flows.some((f) => f.amount.gt(0)) || !flows.some((f) => f.amount.lt(0))) return null;
  const t0 = flows[0].date;
  if (flows[flows.length - 1].date === t0) return null;
  const tol = new Decimal('1e-12');
  const f = (r) => npv(r, flows, t0);
  const floor = new Decimal('-0.999999');

  // Newton with a numeric-free derivative: d/dr sum(a (1+r)^-t) = sum(-t a (1+r)^(-t-1))
  let r = new Decimal(guess);
  for (let i = 0; i < 50; i += 1) {
    const base = ONE.plus(r);
    if (base.lte(0)) break;
    let v = ZERO;
    let dv = ZERO;
    for (const c of flows) {
      const t = new Decimal(daysBetween(t0, c.date)).div(365);
      const disc = base.pow(t);
      v = v.plus(c.amount.div(disc));
      dv = dv.minus(t.times(c.amount).div(disc.times(base)));
    }
    if (v.abs().lt(tol)) return r;
    if (dv.isZero()) break;
    const next = r.minus(v.div(dv));
    if (!next.isFinite() || next.lte(floor)) break;
    if (next.minus(r).abs().lt(tol)) return next;
    r = next;
  }

  // Bisection: look for a bracket between -99.9999% and a very large rate.
  let lo = floor;
  let flo = f(lo);
  let hi = null;
  let fhi = null;
  // The candidates go very high because a gain over a few days is an enormous annual rate
  // (10% in one day is about 1.3e15 a year).
  for (const cand of [-0.99, -0.9, -0.5, -0.2, 0, 0.1, 0.25, 0.5, 1, 2, 5, 10, 100, 1000, 1e6, 1e9, 1e12, 1e15, 1e18]) {
    const c = new Decimal(cand);
    const fc = f(c);
    if (fc.isZero()) return c;
    if (flo.isNeg() !== fc.isNeg()) {
      hi = c;
      fhi = fc;
      break;
    }
    lo = c;
    flo = fc;
  }
  if (hi === null) return null;
  for (let i = 0; i < 200; i += 1) {
    const mid = lo.plus(hi).div(2);
    const fm = f(mid);
    if (fm.abs().lt(tol) || hi.minus(lo).abs().lt(tol)) return mid;
    if (fm.isNeg() === flo.isNeg()) {
      lo = mid;
      flo = fm;
    } else {
      hi = mid;
      fhi = fm;
    }
  }
  return fhi === null ? null : lo.plus(hi).div(2);
}

/** Unit-value return: endNav / startNav - 1. null when the starting NAV is <= 0. */
export function navReturn(startNav, endNav) {
  const s = D(startNav);
  if (s.lte(0)) return null;
  return D(endNav).div(s).minus(ONE);
}

/**
 * Annualize a period return, but only when the period is longer than `threshold` days
 * (the `annualize_after_days` parameter); shorter periods are returned unchanged.
 * compound: (1 + r)^(365 / days) - 1;  simple: r x 365 / days.
 * A compound return of -100% stays -100%; below that it is not defined (null).
 */
export function annualize(ret, days, { method = 'compound', threshold = 365 } = {}) {
  if (isNil(ret)) return null;
  const r = D(ret);
  if (!(days > threshold) || days <= 0) return r;
  if (method === 'simple') return r.times(365).div(days);
  const base = ONE.plus(r);
  if (base.isZero()) return ONE.neg();
  if (base.lt(0)) return null;
  return base.pow(new Decimal(365).div(days)).minus(ONE);
}

// ---- risk measures on a series of periodic returns ----
//
// Conventions (also returned by the service with every risk result)
// - Standard deviation is the sample one (divide by n - 1) unless `{ population: true }` is given.
// - Annualisation: standard deviation x sqrt(periodsPerYear), mean x periodsPerYear
//   (252 for daily returns on weekdays, 12 for monthly returns).
// - The annual risk-free rate becomes a per-period rate by simple division: rf / periodsPerYear.
// - Downside deviation: sqrt(sum(min(r - target, 0)^2) / n) over ALL n observations.

const toDecimals = (list) => (list || []).map((v) => D(v));
const mean = (xs) => xs.reduce((s, x) => s.plus(x), ZERO).div(xs.length);

/** Standard deviation: sample (n - 1) by default, population (n) with `{ population: true }`. null with fewer than two observations. */
export function stdev(returns, { population = false } = {}) {
  const xs = toDecimals(returns);
  if (xs.length < 2) return null;
  const m = mean(xs);
  return xs.reduce((s, x) => s.plus(x.minus(m).pow(2)), ZERO).div(population ? xs.length : xs.length - 1).sqrt();
}

/** Annualized volatility: standard deviation x sqrt(periodsPerYear). 252 for daily, 12 for monthly. */
export function volatility(returns, periodsPerYear = 252, opts = {}) {
  const sd = stdev(returns, opts);
  return sd === null ? null : sd.times(new Decimal(periodsPerYear).sqrt());
}

/**
 * Weighted standard deviation of values around their weighted mean: sqrt(sum(w_i (x_i - m)^2)) with
 * the weights scaled to add up to 1 and m = sum(w_i x_i). With equal weights this is the population
 * standard deviation. Used for the asset-weighted dispersion of account returns in a composite.
 * null with fewer than two values, a negative weight, or weights that do not add up to more than zero.
 */
export function weightedStdev(values, weights) {
  const xs = toDecimals(values);
  const ws = toDecimals(weights);
  if (xs.length !== ws.length) throw new Error('Values and weights must have the same length');
  if (xs.length < 2 || ws.some((w) => w.lt(0))) return null;
  const total = ws.reduce((s, w) => s.plus(w), ZERO);
  if (total.lte(0)) return null;
  const m = xs.reduce((s, x, i) => s.plus(x.times(ws[i])), ZERO).div(total);
  return xs.reduce((s, x, i) => s.plus(ws[i].times(x.minus(m).pow(2))), ZERO).div(total).sqrt();
}

/**
 * Largest peak-to-trough fall of the linked index, as a negative fraction (0 when it never falls).
 * @returns { drawdown: Decimal, peak: i, trough: i } indexes into `returns` (peak -1 = the start)
 */
export function maxDrawdown(returns) {
  let level = ONE;
  let peakLevel = ONE;
  let peakAt = -1;
  let worst = { drawdown: ZERO, peak: -1, trough: -1 };
  toDecimals(returns).forEach((r, i) => {
    level = level.times(ONE.plus(r));
    if (level.gt(peakLevel)) {
      peakLevel = level;
      peakAt = i;
    } else {
      const dd = level.div(peakLevel).minus(ONE);
      if (dd.lt(worst.drawdown)) worst = { drawdown: dd, peak: peakAt, trough: i };
    }
  });
  return worst;
}

/**
 * Sharpe ratio: annualized mean excess return over annualized volatility.
 * @param rf annual risk-free rate as a fraction (0.065); the per-period rate is rf / periodsPerYear
 */
export function sharpe(returns, rf = 0, periodsPerYear = 252, opts = {}) {
  const xs = toDecimals(returns);
  const sd = stdev(xs, opts);
  if (sd === null || sd.isZero()) return null;
  const excess = mean(xs).minus(D(rf).div(periodsPerYear));
  return excess.times(periodsPerYear).div(sd.times(new Decimal(periodsPerYear).sqrt()));
}

/**
 * Downside deviation per period: sqrt(sum(min(r - target, 0)^2) / n) over all n observations
 * (returns at or above the target count as zero, they are not dropped). null without observations.
 */
export function downsideDeviation(returns, target = 0) {
  const xs = toDecimals(returns);
  if (!xs.length) return null;
  const t = D(target);
  return xs.reduce((s, x) => s.plus(Decimal.min(x.minus(t), ZERO).pow(2)), ZERO).div(xs.length).sqrt();
}

/**
 * Sortino ratio: annualized mean excess return over annualized downside deviation, where the
 * downside deviation is sqrt(mean(min(r - target, 0)^2)) over all observations and the target
 * is the per-period risk-free rate.
 */
export function sortino(returns, rf = 0, periodsPerYear = 252) {
  const xs = toDecimals(returns);
  if (xs.length < 2) return null;
  const target = D(rf).div(periodsPerYear);
  const downside = downsideDeviation(xs, target);
  if (downside.isZero()) return null;
  return mean(xs).minus(target).times(periodsPerYear).div(downside.times(new Decimal(periodsPerYear).sqrt()));
}

function paired(returns, benchmark) {
  const p = toDecimals(returns);
  const b = toDecimals(benchmark);
  if (p.length !== b.length) throw new Error('Portfolio and benchmark series must have the same length');
  return [p, b];
}

/** Beta: sample covariance(portfolio, benchmark) / sample variance(benchmark). */
export function beta(returns, benchmark) {
  const [p, b] = paired(returns, benchmark);
  if (p.length < 2) return null;
  const mp = mean(p);
  const mb = mean(b);
  let cov = ZERO;
  let varB = ZERO;
  for (let i = 0; i < p.length; i += 1) {
    cov = cov.plus(p[i].minus(mp).times(b[i].minus(mb)));
    varB = varB.plus(b[i].minus(mb).pow(2));
  }
  return varB.isZero() ? null : cov.div(varB);
}

/** Tracking error: annualized standard deviation of (portfolio - benchmark). */
export function trackingError(returns, benchmark, periodsPerYear = 252, opts = {}) {
  const [p, b] = paired(returns, benchmark);
  return volatility(p.map((x, i) => x.minus(b[i])), periodsPerYear, opts);
}

/** Information ratio: annualized mean active return / tracking error. */
export function informationRatio(returns, benchmark, periodsPerYear = 252, opts = {}) {
  const [p, b] = paired(returns, benchmark);
  const te = trackingError(p, b, periodsPerYear, opts);
  if (te === null || te.isZero()) return null;
  return mean(p.map((x, i) => x.minus(b[i]))).times(periodsPerYear).div(te);
}

/**
 * Capture ratio: over the periods in which the benchmark rose (`side` 'up') or fell ('down'), the
 * portfolio's geometric mean return divided by the benchmark's:
 *   (prod(1 + rp))^(1/k) - 1  over  (prod(1 + rb))^(1/k) - 1,   k = number of such periods.
 * 1 means the portfolio moved as much as the benchmark in those periods. null when there is no such
 * period, or a linked value is not positive.
 */
export function captureRatio(returns, benchmark, side = 'up') {
  const [p, b] = paired(returns, benchmark);
  let gp = ONE;
  let gb = ONE;
  let k = 0;
  for (let i = 0; i < p.length; i += 1) {
    if (side === 'down' ? !b[i].lt(0) : !b[i].gt(0)) continue;
    gp = gp.times(ONE.plus(p[i]));
    gb = gb.times(ONE.plus(b[i]));
    k += 1;
  }
  if (!k || gp.lte(0) || gb.lte(0)) return null;
  const root = ONE.div(k);
  const den = gb.pow(root).minus(ONE);
  return den.isZero() ? null : gp.pow(root).minus(ONE).div(den);
}

/**
 * Jensen's alpha, annualized: (mean(rp) - rf_p - beta x (mean(rb) - rf_p)) x periodsPerYear, with
 * rf_p = rf / periodsPerYear. null when beta is not defined.
 */
export function jensenAlpha(returns, benchmark, rf = 0, periodsPerYear = 252) {
  const [p, b] = paired(returns, benchmark);
  const bt = beta(p, b);
  if (bt === null) return null;
  const rfp = D(rf).div(periodsPerYear);
  return mean(p).minus(rfp).minus(bt.times(mean(b).minus(rfp))).times(periodsPerYear);
}

/** Treynor ratio: annualized mean excess return over the risk-free rate, divided by beta. null when beta is zero or not defined. */
export function treynor(returns, benchmark, rf = 0, periodsPerYear = 252) {
  const [p, b] = paired(returns, benchmark);
  const bt = beta(p, b);
  if (bt === null || bt.isZero()) return null;
  return mean(p).minus(D(rf).div(periodsPerYear)).times(periodsPerYear).div(bt);
}
