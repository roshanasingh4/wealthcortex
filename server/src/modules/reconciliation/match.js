// Pure matching logic for reconciliations. No database access.
//
// "Ours" is what the books say, "theirs" is what the custodian or bank statement says.
// difference = ours - theirs throughout.
import { D, ZERO } from '../../lib/money.js';

const within = (a, b, tolerance) => D(a).minus(D(b)).abs().lte(D(tolerance));
const f6 = (v) => D(v).toFixed(6);

/**
 * Compare balances by key (holdings by account + security, cash by account).
 *
 *   ours, theirs: [{ key, value, ...anything }]   (several entries with one key are added up)
 *   tolerance:    an absolute difference up to this is still a match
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
    if (!within(o, t, tolerance)) status = !mine ? 'missing_ours' : !other ? 'missing_theirs' : type;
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
const sameQty = (a, b) => within(D(a).abs(), D(b).abs(), '0.000001');
const amountGap = (a, b) => D(a).abs().minus(D(b).abs()).abs();

/**
 * Match transactions one to one.
 *
 *   ours:   [{ id, account_id, security_id, date, quantity, amount, reference }]
 *   theirs: [{ id, account_id, security_id, date, quantity, amount, reference }]   (amount may be null)
 *   tolerance: allowed absolute difference between the two amounts
 *
 * Pass 1 pairs rows of the same account that carry the same reference. A pair whose quantities
 * differ is a 'quantity' break, one whose amounts differ by more than the tolerance an 'amount'
 * break. Pass 2 pairs what is left on account, security, date, quantity and amount within
 * tolerance; when several of ours fit, the one with the closest amount (then the lowest id) is
 * taken, and each row is used once. Quantities and amounts are compared without their sign.
 * What remains is 'missing_ours' (theirs without ours) or 'missing_theirs' (ours without theirs).
 *
 * Returns { pairs: [{ ours, theirs, by, status }], unmatched_ours, unmatched_theirs, matched }.
 */
export function matchTransactions(ours, theirs, { tolerance = 0 } = {}) {
  const usedOurs = new Set();
  const usedTheirs = new Set();
  const pairs = [];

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
    else if (t.amount !== null && t.amount !== undefined && amountGap(candidate.amount, t.amount).gt(D(tolerance))) status = 'amount';
    pairs.push({ ours: candidate, theirs: t, by: 'reference', status });
  }

  const byAttrs = new Map();
  for (const o of ours) {
    if (usedOurs.has(o)) continue;
    const k = `${o.account_id}|${o.security_id}|${o.date}`;
    if (!byAttrs.has(k)) byAttrs.set(k, []);
    byAttrs.get(k).push(o);
  }
  for (const t of theirs) {
    if (usedTheirs.has(t)) continue;
    const hasAmount = t.amount !== null && t.amount !== undefined;
    let best = null;
    let bestGap = null;
    for (const o of byAttrs.get(`${t.account_id}|${t.security_id}|${t.date}`) || []) {
      if (usedOurs.has(o) || !sameQty(o.quantity, t.quantity)) continue;
      const gap = hasAmount ? amountGap(o.amount, t.amount) : ZERO;
      if (gap.gt(D(tolerance))) continue;
      if (best === null || gap.lt(bestGap) || (gap.eq(bestGap) && o.id < best.id)) {
        best = o;
        bestGap = gap;
      }
    }
    if (!best) continue;
    usedOurs.add(best);
    usedTheirs.add(t);
    pairs.push({ ours: best, theirs: t, by: 'attributes', status: 'matched' });
  }

  return {
    pairs,
    unmatched_ours: ours.filter((o) => !usedOurs.has(o)),
    unmatched_theirs: theirs.filter((t) => !usedTheirs.has(t)),
    matched: pairs.filter((p) => p.status === 'matched').length,
  };
}
