// Pure matching logic for reconciliations. No database access.
//
// "Ours" is what the books say, "theirs" is what the custodian or bank statement says.
// difference = ours - theirs throughout.
import { D, ZERO } from '../../lib/money.js';

const f6 = (v) => D(v).toFixed(6);

/**
 * True when ours and theirs differ by no more than the tolerance.
 *
 *   tolerance: an absolute figure ('0.5'), or { abs, pct }: the difference may be up to `abs`, or up to `pct`
 *              percent of the statement's figure (theirs), whichever allows more.
 *
 * A percentage never matches a figure against nothing: with theirs at zero only `abs` counts.
 */
export function withinTolerance(ours, theirs, tolerance = 0) {
  const t = tolerance !== null && typeof tolerance === 'object' ? tolerance : { abs: tolerance };
  const gap = D(ours).minus(D(theirs)).abs();
  if (gap.lte(D(t.abs))) return true;
  const pct = D(t.pct);
  return pct.gt(0) && gap.lte(D(theirs).abs().times(pct).div(100));
}

/**
 * The tolerance for a security type from a set of rules { default: { abs, pct }, by_type: { [security_type_id]: { abs, pct } } }.
 * A type without its own rule takes the default; no rules at all means an exact match.
 */
export function toleranceOf(rules, securityTypeId = null) {
  const own = securityTypeId !== null && securityTypeId !== undefined && rules?.by_type && Object.prototype.hasOwnProperty.call(rules.by_type, String(securityTypeId))
    ? rules.by_type[String(securityTypeId)] : null;
  const t = own || rules?.default || {};
  return { abs: D(t.abs).toFixed(), pct: D(t.pct).toFixed() };
}

const AGE_BUCKETS = [
  { key: 'd0_1', label: '0 to 1 days', from: 0, to: 1 },
  { key: 'd2_3', label: '2 to 3 days', from: 2, to: 3 },
  { key: 'd4_7', label: '4 to 7 days', from: 4, to: 7 },
  { key: 'd8_30', label: '8 to 30 days', from: 8, to: 30 },
  { key: 'd31', label: 'Over 30 days', from: 31, to: null },
];
/** The age buckets of a break, youngest first: [{ key, label, from, to }] in whole days since it was first seen. */
export const ageBuckets = () => AGE_BUCKETS.map((b) => ({ ...b }));
/** The key of the bucket a break of this age (whole days; a negative age counts as zero) falls in. */
export function ageBucket(days) {
  const n = Math.max(0, Math.trunc(Number(days) || 0));
  return AGE_BUCKETS.find((b) => n >= b.from && (b.to === null || n <= b.to)).key;
}

/**
 * Compare balances by key (holdings by account + security, cash by account).
 *
 *   ours, theirs: [{ key, value, ...anything }]   (several entries with one key are added up)
 *   tolerance:    a difference up to this is still a match: a figure, { abs, pct } (see withinTolerance), or a
 *                 function (item) => either of those, called with the entry of the key (ours when there is one)
 *   type:         break type for a difference: 'quantity' or 'amount'
 *
 * Returns { lines, matched, breaks }. Every key appears once in `lines` as
 * { key, ours, theirs, difference, status, ours_item, theirs_item } where status is 'matched',
 * `type`, 'missing_ours' (on the statement, not in the books) or 'missing_theirs' (in the books,
 * not on the statement). A side that is absent counts as zero, so a zero line on one side with
 * nothing on the other is a match.
 */
export function compareBalances(ours, theirs, { tolerance = 0, type = 'quantity' } = {}) {
  const collect = (items) => {
    const map = new Map();
    for (const item of items) {
      const had = map.get(item.key);
      if (had) had.value = had.value.plus(D(item.value));
      else map.set(item.key, { item, value: D(item.value) });
    }
    return map;
  };
  const a = collect(ours);
  const b = collect(theirs);
  const lines = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const mine = a.get(key);
    const other = b.get(key);
    const o = mine ? mine.value : ZERO;
    const t = other ? other.value : ZERO;
    let status = 'matched';
    const allowed = typeof tolerance === 'function' ? tolerance(mine?.item ?? other?.item) : tolerance;
    if (!withinTolerance(o, t, allowed)) status = !mine ? 'missing_ours' : !other ? 'missing_theirs' : type;
    lines.push({
      key, ours: mine ? f6(o) : null, theirs: other ? f6(t) : null, difference: f6(o.minus(t)), status,
      ours_item: mine?.item ?? null, theirs_item: other?.item ?? null,
    });
  }
  lines.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const matched = lines.filter((l) => l.status === 'matched').length;
  return { lines, matched, breaks: lines.length - matched };
}

const ref = (v) => (v === null || v === undefined ? '' : String(v).trim().toUpperCase());
const sameQty = (a, b) => withinTolerance(D(a).abs(), D(b).abs(), '0.000001');
const amountGap = (a, b) => D(a).abs().minus(D(b).abs()).abs();

const hasValue = (v) => v !== null && v !== undefined;
const dayGap = (a, b) => Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000));
const sameType = (a, b) => !a || !b || String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
/** At most this many candidates are searched for a combination; with more, only "all of them together" is tried. */
export const MAX_GROUP_CANDIDATES = 12;

/**
 * The first combination of two or more candidates whose quantities add up to the target quantity and, when every
 * one of them carries an amount, whose amounts add up to the target amount within tolerance. All of them together
 * is tried first, then smaller combinations in the order given. Null when there is none.
 */
function findGroup(target, candidates, amountOk) {
  const goal = D(target.quantity).abs();
  const fits = (set) => {
    if (set.length < 2) return false;
    const qty = set.reduce((s, c) => s.plus(D(c.quantity).abs()), ZERO);
    if (!sameQty(qty, goal)) return false;
    if (!hasValue(target.amount) || !set.every((c) => hasValue(c.amount))) return true;
    return amountOk(set.reduce((s, c) => s.plus(D(c.amount).abs()), ZERO));
  };
  if (candidates.length < 2) return null;
  if (fits(candidates)) return candidates;
  if (candidates.length > MAX_GROUP_CANDIDATES) return null;
  const slack = D('0.000001');
  const search = (start, picked, sum) => {
    for (let i = start; i < candidates.length; i += 1) {
      const next = sum.plus(D(candidates[i].quantity).abs());
      if (next.gt(goal.plus(slack))) continue;
      const set = [...picked, candidates[i]];
      if (fits(set)) return set;
      const deeper = search(i + 1, set, next);
      if (deeper) return deeper;
    }
    return null;
  };
  return search(0, [], ZERO);
}

/**
 * Match transactions: one to one first, then several lines on one side against one on the other.
 *
 *   ours:   [{ id, account_id, security_id, date, quantity, amount, reference, type?, security_type_id? }]
 *   theirs: [{ id, account_id, security_id, date, quantity, amount, reference, type? }]   (amount may be null)
 *   options:
 *     tolerance   allowed difference between the two amounts: a figure or { abs, pct } (see withinTolerance)
 *     toleranceFor(row)  the tolerance for one of our rows (by security type); wins over `tolerance`
 *     dateWindow  days the two dates may be apart in pass 2 (0: the same date). Same-date pairs are made first.
 *     groups      also match several lines on one side with one on the other (pass 3)
 *
 * Pass 1 pairs rows of the same account that carry the same reference. A pair whose quantities
 * differ is a 'quantity' break, one whose amounts differ by more than the tolerance an 'amount'
 * break. Pass 2 pairs what is left on account, security, date, quantity and amount within
 * tolerance; when several of ours fit, the one with the closest amount (then the lowest id) is
 * taken, and each row is used once. Pass 3 (with `groups`) takes what is still left, by account,
 * security and date: one of ours against two or more statement lines whose quantities add up to
 * it (and whose amounts add up within tolerance), then one statement line against two or more of
 * ours of one type. Quantities and amounts are compared without their sign.
 * What remains is 'missing_ours' (theirs without ours) or 'missing_theirs' (ours without theirs).
 *
 * Returns { pairs: [{ ours, theirs, by, status }], groups: [{ one: 'ours' | 'theirs', ours: [...], theirs: [...] }],
 *           unmatched_ours, unmatched_theirs, matched }. `matched` counts matched pairs and groups.
 */
export function matchTransactions(ours, theirs, { tolerance = 0, toleranceFor = null, dateWindow = 0, groups: grouping = false } = {}) {
  const usedOurs = new Set();
  const usedTheirs = new Set();
  const pairs = [];
  const tol = (o) => (toleranceFor ? toleranceFor(o) : tolerance);
  const amountFits = (o, theirAmount) => withinTolerance(D(o.amount).abs(), D(theirAmount).abs(), tol(o));

  const byRef = new Map();
  for (const o of ours) {
    if (!ref(o.reference)) continue;
    const k = `${o.account_id}|${ref(o.reference)}`;
    if (!byRef.has(k)) byRef.set(k, []);
    byRef.get(k).push(o);
  }
  for (const t of theirs) {
    if (!ref(t.reference)) continue;
    const candidate = (byRef.get(`${t.account_id}|${ref(t.reference)}`) || []).find((o) => !usedOurs.has(o));
    if (!candidate) continue;
    usedOurs.add(candidate);
    usedTheirs.add(t);
    let status = 'matched';
    if (!sameQty(candidate.quantity, t.quantity)) status = 'quantity';
    else if (hasValue(t.amount) && !amountFits(candidate, t.amount)) status = 'amount';
    pairs.push({ ours: candidate, theirs: t, by: 'reference', status });
  }

  const bySecurity = new Map();
  for (const o of ours) {
    if (usedOurs.has(o)) continue;
    const k = `${o.account_id}|${o.security_id}`;
    if (!bySecurity.has(k)) bySecurity.set(k, []);
    bySecurity.get(k).push(o);
  }
  const window = Math.max(0, Math.trunc(Number(dateWindow) || 0));
  // Same-date pairs first, so a wider window never takes a row away from its exact counterpart.
  for (const days of window > 0 ? [0, window] : [0]) {
    for (const t of theirs) {
      if (usedTheirs.has(t)) continue;
      const hasAmount = hasValue(t.amount);
      let best = null;
      let bestGap = null;
      let bestDays = null;
      for (const o of bySecurity.get(`${t.account_id}|${t.security_id}`) || []) {
        if (usedOurs.has(o) || !sameQty(o.quantity, t.quantity)) continue;
        const apart = dayGap(o.date, t.date);
        if (apart > days) continue;
        if (hasAmount && !amountFits(o, t.amount)) continue;
        const gap = hasAmount ? amountGap(o.amount, t.amount) : ZERO;
        if (best === null || gap.lt(bestGap) || (gap.eq(bestGap) && (apart < bestDays || (apart === bestDays && o.id < best.id)))) {
          best = o;
          bestGap = gap;
          bestDays = apart;
        }
      }
      if (!best) continue;
      usedOurs.add(best);
      usedTheirs.add(t);
      pairs.push({ ours: best, theirs: t, by: days === 0 ? 'attributes' : 'date_window', status: 'matched' });
    }
  }

  const groups = [];
  if (grouping) {
    const keyOf = (x) => `${x.account_id}|${x.security_id}|${x.date}`;
    const leftTheirs = (k, type) => theirs.filter((t) => !usedTheirs.has(t) && keyOf(t) === k && sameType(t.type, type));
    for (const o of ours) {
      if (usedOurs.has(o)) continue;
      const set = findGroup(o, leftTheirs(keyOf(o), o.type), (sum) => withinTolerance(D(o.amount).abs(), sum, tol(o)));
      if (!set) continue;
      usedOurs.add(o);
      for (const t of set) usedTheirs.add(t);
      groups.push({ one: 'ours', ours: [o], theirs: set });
    }
    for (const t of theirs) {
      if (usedTheirs.has(t)) continue;
      const left = ours.filter((o) => !usedOurs.has(o) && keyOf(o) === keyOf(t) && sameType(o.type, t.type));
      // Our side of a group is of one type: a buy and a sell never add up to one statement line.
      let set = null;
      for (const type of [...new Set(left.map((o) => String(o.type || '').toUpperCase()))]) {
        const same = left.filter((o) => String(o.type || '').toUpperCase() === type);
        set = findGroup(t, same, (sum) => withinTolerance(sum, D(t.amount).abs(), tol(same[0])));
        if (set) break;
      }
      if (!set) continue;
      usedTheirs.add(t);
      for (const o of set) usedOurs.add(o);
      groups.push({ one: 'theirs', ours: set, theirs: [t] });
    }
  }

  return {
    pairs,
    groups,
    unmatched_ours: ours.filter((o) => !usedOurs.has(o)),
    unmatched_theirs: theirs.filter((t) => !usedTheirs.has(t)),
    matched: pairs.filter((p) => p.status === 'matched').length + groups.length,
  };
}
