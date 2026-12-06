// Reference implementation of the return and risk calculations, for differential testing only.
//
// Written to be slow and obviously correct, and on purpose NOT like the production code in
// src/modules/performance/returns.js:
//   - simple, Dietz, modified Dietz, linking and daily TWR use exact rational arithmetic on native
//     BigInt (class Q), so there is no rounding at all; the day weights of modified Dietz are counted
//     day by day; daily TWR is one big fraction (product of closing values over product of opening
//     capital), not a chain of rounded daily returns;
//   - XIRR is a brute-force search: the net present value is evaluated on a fine grid of rates and
//     every sign change is bisected, so all real roots in the range are found (except two roots closer
//     together than one grid step), not just one;
//   - annualisation and the risk measures use plain JavaScript doubles and textbook two-pass formulas.
// Dates are turned into day numbers by a civil-calendar formula of its own (no shared date helper).
//
// Conventions (the ones production documents; the reference follows them so that only arithmetic
// is compared, and each is listed in the review as a convention needing domain confirmation):
//   - a period runs from the close of `from` to the close of `to`; N = to - from days;
//   - external flows arrive at the START of their day;
//   - XIRR is Actual/365 from the first cash-flow date; annualisation uses a 365-day year always.
//
// Sources
//   - Simple return, chain-linking (1+r1)(1+r2)...-1, sample standard deviation, covariance/variance
//     beta, Sharpe (mean excess / standard deviation), Sortino (mean excess / downside deviation),
//     tracking error and information ratio: standard textbook formulae.
//   - Original Dietz (flows at mid-period) and Modified Dietz
//       R = (EMV - BMV - CF) / (BMV + sum(W_i x CF_i)),  W_i = (CD - D_i) / CD
//     and geometric linking of sub-period returns into a time-weighted return: CFA Institute, GIPS
//     Guidance Statement on Calculation Methodology. The guidance gives W_i = (CD - D_i) / CD for
//     end-of-day flows and (CD - D_i + 1) / CD for start-of-day flows; production uses the latter.
//   - XIRR: Microsoft Excel XIRR function documentation: sum(P_i / (1 + rate)^((d_i - d_1) / 365)) = 0.

// ---- exact rationals on BigInt ----

const gcd = (a, b) => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) [x, y] = [y, x % y];
  return x;
};

export class Q {
  constructor(n, d = 1n) {
    if (d === 0n) throw new Error('Q: division by zero');
    const s = d < 0n ? -1n : 1n;
    const g = gcd(n, d) || 1n;
    this.n = (s * n) / g;
    this.d = (s * d) / g;
  }

  /** From a Q, a bigint, an integer/decimal number, or a decimal string ('-12.50', '1e-7'). null and '' are 0. */
  static of(v) {
    if (v instanceof Q) return v;
    if (typeof v === 'bigint') return new Q(v);
    if (v === null || v === undefined || v === '') return new Q(0n);
    const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(v).trim());
    if (!m || (!m[2] && !m[3])) throw new Error(`Q: not a decimal number: ${v}`);
    const frac = m[3] ?? '';
    let n = BigInt(`${m[2] || '0'}${frac}`);
    let d = 10n ** BigInt(frac.length);
    const e = Number(m[4] ?? 0);
    if (e > 0) n *= 10n ** BigInt(e);
    if (e < 0) d *= 10n ** BigInt(-e);
    return new Q(m[1] === '-' ? -n : n, d);
  }

  add(o) { const b = Q.of(o); return new Q(this.n * b.d + b.n * this.d, this.d * b.d); }
  sub(o) { const b = Q.of(o); return new Q(this.n * b.d - b.n * this.d, this.d * b.d); }
  mul(o) { const b = Q.of(o); return new Q(this.n * b.n, this.d * b.d); }
  div(o) { const b = Q.of(o); return new Q(this.n * b.d, this.d * b.n); }
  neg() { return new Q(-this.n, this.d); }
  cmp(o) { const b = Q.of(o); const x = this.n * b.d - b.n * this.d; return x < 0n ? -1 : x > 0n ? 1 : 0; }
  sign() { return this.n < 0n ? -1 : this.n > 0n ? 1 : 0; }
  isZero() { return this.n === 0n; }
  gt(o) { return this.cmp(o) > 0; }
  gte(o) { return this.cmp(o) >= 0; }
  lt(o) { return this.cmp(o) < 0; }
  lte(o) { return this.cmp(o) <= 0; }
  eq(o) { return this.cmp(o) === 0; }
  static max(a, b) { return Q.of(a).gte(b) ? Q.of(a) : Q.of(b); }
  static min(a, b) { return Q.of(a).lte(b) ? Q.of(a) : Q.of(b); }
  static sum(list) { return list.reduce((s, x) => s.add(x), new Q(0n)); }

  /** The value x 10^dp as an integer: 'half_up' rounds halves away from zero, 'down' truncates toward zero. */
  scaled(dp, mode = 'half_up') {
    const num = this.n * 10n ** BigInt(dp);
    const abs = num < 0n ? -num : num;
    let q = abs / this.d;
    if (mode === 'half_up' && 2n * (abs % this.d) >= this.d) q += 1n;
    return num < 0n ? -q : q;
  }

  /** Rounded to `dp` decimals, as a Q. */
  round(dp, mode = 'half_up') { return new Q(this.scaled(dp, mode), 10n ** BigInt(dp)); }

  /** Rounded to `dp` decimals, as a plain decimal string ('-0.00' never appears: zero has no sign). */
  toFixed(dp, mode = 'half_up') {
    const i = this.scaled(dp, mode);
    const abs = (i < 0n ? -i : i).toString().padStart(dp + 1, '0');
    const body = dp ? `${abs.slice(0, abs.length - dp)}.${abs.slice(abs.length - dp)}` : abs;
    return `${i < 0n ? '-' : ''}${body}`;
  }

  /** Nearest double (through a 30-digit decimal string). */
  toNumber() { return Number(this.toFixed(30)); }
}

export const q = (v) => Q.of(v);

// ---- dates ----

/** Day number of 'YYYY-MM-DD' (days since 1970-01-01), by the civil-calendar formula. */
export function dayNo(s) {
  const y0 = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * ((m + 9) % 12) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** 'YYYY-MM-DD' of a day number. */
export function dateOf(n) {
  const z = n + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export const shiftDate = (s, n) => dateOf(dayNo(s) + n);
export const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

// ---- exact returns ----

/** (end - begin - flow) / begin; null when begin <= 0. */
export function refSimple(begin, end, flow = 0) {
  if (q(begin).lte(0)) return null;
  return q(end).sub(begin).sub(flow).div(begin);
}

/** Original Dietz: gain over begin + half the net flow; null when that is <= 0. */
export function refDietz(begin, end, flow = 0) {
  const base = q(begin).add(q(flow).div(2));
  if (base.lte(0)) return null;
  return q(end).sub(begin).sub(flow).div(base);
}

/**
 * Start-of-day weight of a flow, by counting: the days of the period are from+1 .. to (N of them);
 * a flow on day d is invested on every one of those days that is >= d.
 */
export function refFlowWeight(date, from, to) {
  let n = 0;
  let invested = 0;
  for (let day = dayNo(from) + 1; day <= dayNo(to); day += 1) {
    n += 1;
    if (day >= dayNo(date)) invested += 1;
  }
  return n === 0 ? q(0) : new Q(BigInt(invested), BigInt(n));
}

/** Modified Dietz with counted day weights; null when the average capital is <= 0. */
export function refModifiedDietz(begin, end, flows, from, to) {
  let total = q(0);
  let weighted = q(0);
  for (const f of flows) {
    total = total.add(f.amount);
    weighted = weighted.add(q(f.amount).mul(refFlowWeight(f.date, from, to)));
  }
  const capital = q(begin).add(weighted);
  if (capital.lte(0)) return null;
  return q(end).sub(begin).sub(total).div(capital);
}

/** Geometric linking; null entries are skipped. */
export function refLink(returns) {
  let growth = q(1);
  for (const r of returns) if (r !== null && r !== undefined) growth = growth.mul(q(1).add(r));
  return growth.sub(1);
}

/**
 * Daily time-weighted return as ONE fraction: product of (close + add-back) over product of
 * (previous close + flow), taken over the days that have capital at the start of the day.
 * A day with previous close + flow <= 0 is left out of both products and reported as flagged.
 * One exception, taken first: the day an account is emptied (previous close > 0, a net withdrawal,
 * closing value exactly 0) the withdrawal counts at the END of the day, so that day multiplies the top
 * by (add-back + amount withdrawn) and the bottom by the previous close, and is never flagged.
 * @param days [{ date, value, flow, addBack? }], days[0] is the opening valuation
 * @returns { ret: Q, flagged: [date], empty: [date] } (empty = flagged days whose capital and close are both zero)
 */
export function refTwr(days) {
  let top = q(1);
  let bottom = q(1);
  const flagged = [];
  const empty = [];
  for (let i = 1; i < days.length; i += 1) {
    const capital = q(days[i - 1].value).add(days[i].flow);
    if (q(days[i - 1].value).gt(0) && q(days[i].flow).lt(0) && q(days[i].value).isZero()) {
      top = top.mul(q(days[i].addBack ?? 0).sub(days[i].flow));
      bottom = bottom.mul(days[i - 1].value);
    } else if (capital.lte(0)) {
      flagged.push(days[i].date);
      if (capital.isZero() && q(days[i].value).isZero()) empty.push(days[i].date);
    } else {
      top = top.mul(q(days[i].value).add(days[i].addBack ?? 0));
      bottom = bottom.mul(capital);
    }
  }
  return { ret: top.div(bottom).sub(1), flagged, empty };
}

/**
 * The dates between which there was something to measure, found by listing every day that is NOT dead
 * (a day is dead when the previous close, the flow, the close and the add-back are all zero).
 * @returns { from, to } dates (from = the opening valuation date of the active part), or null when every day is dead
 */
export function refActiveDates(days) {
  const alive = [];
  for (let i = 1; i < days.length; i += 1) {
    const amounts = [days[i - 1].value, days[i].flow, days[i].value, days[i].addBack ?? 0];
    if (amounts.some((v) => !q(v).isZero())) alive.push(i);
  }
  if (!alive.length) return null;
  return { from: days[alive[0] - 1].date, to: days[alive[alive.length - 1]].date };
}

// ---- XIRR by brute force ----

/** Net present value in doubles at an annual rate, Actual/365 from the earliest date. */
export function refNpv(rate, cashflows) {
  const flows = cashflows.map((c) => ({ t: dayNo(c.date), a: typeof c.amount === 'number' ? c.amount : q(c.amount.toString()).toNumber() }));
  const t0 = Math.min(...flows.map((f) => f.t));
  let v = 0;
  for (const f of flows) v += f.a * Math.exp(-((f.t - t0) / 365) * Math.log1p(rate));
  return v;
}

/**
 * Every real root of the XIRR equation with minRate < rate < maxRate, in ascending order.
 * With x = ln(1 + rate) the NPV is sum(a_i x exp(-t_i x)). It is sampled on a grid of x and each sign
 * change is bisected 200 times. The grid is fine (0.0005, about 0.05% of 1 + rate) up to a rate of
 * 10,000 (1,000,000%) and coarser (0.02) beyond, where only short-period monsters live. Two roots
 * closer together than one grid step, or a root where the NPV only touches zero, are not found.
 */
export function refXirrRoots(cashflows, { minRate = -0.999999, maxRate = 1e150, fineTo = 1e4, fineStep = 0.0005, coarseStep = 0.02 } = {}) {
  const flows = cashflows
    .map((c) => ({ t: dayNo(c.date), a: typeof c.amount === 'number' ? c.amount : q(c.amount.toString()).toNumber() }))
    .filter((c) => c.a !== 0);
  if (flows.length < 2) return [];
  const t0 = Math.min(...flows.map((c) => c.t));
  const years = flows.map((c) => (c.t - t0) / 365);
  const f = (x) => {
    let v = 0;
    for (let i = 0; i < flows.length; i += 1) v += flows[i].a * Math.exp(-years[i] * x);
    return v;
  };
  const lo = Math.log1p(minRate);
  const hi = Math.log1p(maxRate);
  const knee = Math.min(hi, Math.log1p(fineTo));
  const roots = [];
  let x0 = lo;
  let f0 = f(x0);
  while (x0 < hi) {
    const x1 = Math.min(hi, x0 + (x0 < knee ? fineStep : coarseStep));
    const f1 = f(x1);
    if (f0 === 0) roots.push(Math.expm1(x0));
    else if (f0 * f1 < 0) {
      let a = x0;
      let b = x1;
      let fa = f0;
      for (let k = 0; k < 200; k += 1) {
        const mid = (a + b) / 2;
        const fm = f(mid);
        if (fm === 0) { a = mid; b = mid; break; }
        if (fa * fm < 0) b = mid;
        else { a = mid; fa = fm; }
      }
      roots.push(Math.expm1((a + b) / 2));
    }
    x0 = x1;
    f0 = f1;
  }
  return roots;
}

/**
 * The cash flows the service feeds to XIRR for a period, from daily rows (see service.js calcPeriod):
 * investor's side, the opening value paid in on `from`, each flow of day d dated d - 1 (start-of-day
 * flows sit at the previous close), the closing value received on `to`. Zero amounts are dropped.
 * With `beforeExpenses` the day's expenses count as money taken out on that day.
 * @param days [{ date, value, flow, expenses? }], days[0] is the opening valuation
 */
export function refPeriodCashflows(days, { beforeExpenses = false } = {}) {
  const out = [{ date: days[0].date, amount: q(days[0].value).neg() }];
  for (let i = 1; i < days.length; i += 1) {
    const net = q(days[i].flow).sub(beforeExpenses ? days[i].expenses ?? 0 : 0);
    out.push({ date: shiftDate(days[i].date, -1), amount: net.neg() });
  }
  out.push({ date: days[days.length - 1].date, amount: q(days[days.length - 1].value) });
  return out.filter((c) => !c.amount.isZero()).map((c) => ({ date: c.date, amount: c.amount.toFixed(10) }));
}

// ---- annualisation and risk, in doubles ----

const num = (v) => (typeof v === 'number' ? v : Number(v.toString()));

/** Annualise only when days > threshold. compound: (1+r)^(365/days) - 1; simple: r x 365 / days. 365 always. */
export function refAnnualize(ret, days, { method = 'compound', threshold = 365 } = {}) {
  if (ret === null || ret === undefined) return null;
  const r = num(ret);
  if (days <= 0 || days <= threshold) return r;
  if (method === 'simple') return (r * 365) / days;
  if (1 + r === 0) return -1;
  if (1 + r < 0) return null;
  return Math.exp((365 / days) * Math.log1p(r)) - 1;
}

const avg = (xs) => {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
};

/** Standard deviation, two passes: sample (n - 1) by default, population (n) on request. */
export function refStdev(returns, { population = false } = {}) {
  const xs = returns.map(num);
  if (xs.length < 2) return null;
  const m = avg(xs);
  let ss = 0;
  for (const x of xs) ss += (x - m) * (x - m);
  return Math.sqrt(ss / (population ? xs.length : xs.length - 1));
}

/**
 * Weighted standard deviation by repetition: with whole-number weights, every value is written out
 * `weight` times and the plain population standard deviation of that long list is taken.
 */
export function refWeightedStdev(values, wholeWeights) {
  const long = [];
  values.map(num).forEach((x, i) => { for (let k = 0; k < wholeWeights[i]; k += 1) long.push(x); });
  if (values.length < 2 || !long.length) return null;
  const m = avg(long);
  let ss = 0;
  for (const x of long) ss += (x - m) * (x - m);
  return Math.sqrt(ss / long.length);
}

/** Downside deviation per period over ALL observations: sqrt(sum of squared shortfalls below the target / n). */
export function refDownsideDeviation(returns, target = 0) {
  const xs = returns.map(num);
  if (!xs.length) return null;
  let ss = 0;
  for (const x of xs) if (x < num(target)) ss += (num(target) - x) ** 2;
  return Math.sqrt(ss / xs.length);
}

/** Capture ratio through logarithms: exp(mean of log(1 + r)) - 1 for both sides over the benchmark's up (or down) periods. */
export function refCapture(returns, benchmark, side = 'up') {
  const p = returns.map(num);
  const b = benchmark.map(num);
  const picked = b.map((x, i) => i).filter((i) => (side === 'down' ? b[i] < 0 : b[i] > 0));
  if (!picked.length) return null;
  if (picked.some((i) => 1 + p[i] <= 0 || 1 + b[i] <= 0)) return null;
  const geo = (xs) => Math.expm1(picked.reduce((acc, i) => acc + Math.log1p(xs[i]), 0) / picked.length);
  return geo(b) === 0 ? null : geo(p) / geo(b);
}

/** Jensen's alpha as the intercept of the least-squares line of portfolio excess on benchmark excess, x periods a year. */
export function refJensenAlpha(returns, benchmark, rf = 0, periodsPerYear = 252) {
  const rfp = num(rf) / periodsPerYear;
  const y = returns.map((r) => num(r) - rfp);
  const x = benchmark.map((r) => num(r) - rfp);
  if (y.length < 2) return null;
  const mx = avg(x);
  const my = avg(y);
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < x.length; i += 1) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) * (x[i] - mx);
  }
  if (sxx === 0) return null;
  return (my - (sxy / sxx) * mx) * periodsPerYear;
}

/** Treynor: annualised mean excess return over beta. */
export function refTreynor(returns, benchmark, rf = 0, periodsPerYear = 252) {
  const bt = refBeta(returns, benchmark);
  if (bt === null || bt === 0) return null;
  return ((avg(returns.map(num)) - num(rf) / periodsPerYear) * periodsPerYear) / bt;
}

export function refVolatility(returns, periodsPerYear = 252, opts = {}) {
  const sd = refStdev(returns, opts);
  return sd === null ? null : sd * Math.sqrt(periodsPerYear);
}

/** Largest fall between any earlier level and any later level of the linked index (start level 1), by trying every pair. */
export function refMaxDrawdown(returns) {
  const levels = [1];
  for (const r of returns.map(num)) levels.push(levels[levels.length - 1] * (1 + r));
  let worst = 0;
  for (let i = 0; i < levels.length; i += 1) {
    for (let j = i + 1; j < levels.length; j += 1) {
      const dd = levels[j] / levels[i] - 1;
      if (dd < worst) worst = dd;
    }
  }
  return worst;
}

/** (mean - rf/P) x P / (sd x sqrt(P)); null when the standard deviation is 0 or not defined. */
export function refSharpe(returns, rf = 0, periodsPerYear = 252) {
  const sd = refStdev(returns);
  if (sd === null || sd === 0) return null;
  return ((avg(returns.map(num)) - num(rf) / periodsPerYear) * periodsPerYear) / (sd * Math.sqrt(periodsPerYear));
}

/** Downside deviation = sqrt(sum(min(r - target, 0)^2) / n) over ALL observations, target rf / P. */
export function refSortino(returns, rf = 0, periodsPerYear = 252) {
  const xs = returns.map(num);
  if (xs.length < 2) return null;
  const target = num(rf) / periodsPerYear;
  let ss = 0;
  for (const x of xs) if (x < target) ss += (x - target) * (x - target);
  const dd = Math.sqrt(ss / xs.length);
  if (dd === 0) return null;
  return ((avg(xs) - target) * periodsPerYear) / (dd * Math.sqrt(periodsPerYear));
}

/** Sample covariance over sample variance of the benchmark. */
export function refBeta(returns, benchmark) {
  const p = returns.map(num);
  const b = benchmark.map(num);
  if (p.length < 2) return null;
  const mp = avg(p);
  const mb = avg(b);
  let cov = 0;
  let varB = 0;
  for (let i = 0; i < p.length; i += 1) {
    cov += ((p[i] - mp) * (b[i] - mb)) / (p.length - 1);
    varB += ((b[i] - mb) * (b[i] - mb)) / (p.length - 1);
  }
  return varB === 0 ? null : cov / varB;
}

export function refTrackingError(returns, benchmark, periodsPerYear = 252) {
  const p = returns.map(num);
  const b = benchmark.map(num);
  return refVolatility(p.map((x, i) => x - b[i]), periodsPerYear);
}

export function refInformationRatio(returns, benchmark, periodsPerYear = 252) {
  const p = returns.map(num);
  const b = benchmark.map(num);
  const te = refTrackingError(p, b, periodsPerYear);
  if (te === null || te === 0) return null;
  return (avg(p.map((x, i) => x - b[i])) * periodsPerYear) / te;
}

/**
 * Benchmark-relative figure of the period table (service.js periodTable): both returns are annualised
 * the same way when the period is longer than the threshold, and the excess is the ARITHMETIC
 * difference of the two figures shown.
 */
export function refExcess(portfolioReturn, benchmarkReturn, days, threshold = 365) {
  const p = refAnnualize(portfolioReturn, days, { threshold });
  const b = refAnnualize(benchmarkReturn, days, { threshold });
  return p === null || b === null ? null : p - b;
}

// ---- comparison helper for the tests ----

/**
 * True when |a - b| <= tol x max(1, |b|), compared exactly. a and b may be a Q, a decimal.js value,
 * a decimal string or a number. Both null counts as equal; one null does not.
 */
export function within(a, b, tol = '1e-30') {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  const x = q(a instanceof Q ? a : a.toString());
  const y = q(b instanceof Q ? b : b.toString());
  const diff = x.sub(y);
  const size = Q.max(1, y.sign() < 0 ? y.neg() : y);
  return (diff.sign() < 0 ? diff.neg() : diff).lte(q(tol).mul(size));
}

/** Short text of a value for assertion messages. */
export const show = (v) => (v === null || v === undefined ? 'null' : v instanceof Q ? v.toFixed(18) : v.toString());
