// Reference implementation of tax-lot matching, realised gain and the short/long-term split.
// Deliberately written differently from src/modules/transactions/engine.js: every amount is a
// BigInt (quantity in millionths of a unit, money in ten-thousandths of a rupee), comparisons of
// cost per unit are exact cross-multiplications, and each rule is a plain loop.
//
// Rules implemented (and where they come from)
// - Cost of a purchase = consideration + brokerage + taxes + other charges (cost of acquisition
//   includes expenditure incurred wholly and exclusively in connection with it; sale expenses
//   reduce the full value of consideration: Income-tax Act 1961, s.48).
// - Securities transaction tax charged to expense (`stt` on an event, already inside `charges`): it is paid like
//   every other charge but is neither cost of acquisition nor an expense of transfer (s.48, fifth proviso: no
//   deduction for securities transaction tax in computing capital gains). So a purchase costs
//   gross + charges - stt, and a sale's proceeds for gain are gross - charges + stt.
// - FIFO: the earliest acquired units are sold first (the rule for dematerialised holdings,
//   s.45(2A) read with CBDT Circular 768 of 24 June 1998). LIFO, highest cost and average cost
//   are management-reporting methods with no tax standing in India.
// - Average cost: a sale takes from every open lot in proportion to its remaining quantity
//   (weighted average cost, as in Ind AS 2 para 25 for interchangeable items).
// - Proceeds are shared across the lots sold in proportion to quantity; the last lot takes the
//   rounding remainder so the parts add up to the net proceeds.
// - Holding period: a gain is long term when the asset was held for MORE THAN n months
//   (s.2(42A): 12 months for listed securities and equity-oriented fund units, 24 months for
//   other assets after the Finance (No. 2) Act 2024; 36 months before that for most non-equity
//   assets). Months are calendar months: bought 15 Jan 2024, the asset has been held for exactly
//   12 months at the close of 14 Jan 2025, so a sale on 15 Jan 2025 is short term and a sale on
//   16 Jan 2025 is long term. The day of acquisition is counted, the day of transfer is not.

const Q = 1000000n; // quantity scale
const M = 10000n; // money scale

const toScaled = (text, scale, places) => {
  const s = String(text);
  const neg = s.startsWith('-');
  const [whole, frac = ''] = (neg ? s.slice(1) : s).split('.');
  if (frac.length > places && /[1-9]/.test(frac.slice(places))) throw new Error(`Too many decimals in ${text}`);
  const v = BigInt(whole || '0') * scale + BigInt((frac + '0'.repeat(places)).slice(0, places) || '0');
  return neg ? -v : v;
};
export const qty = (text) => toScaled(text, Q, 6);
export const money = (text) => toScaled(text, M, 4);
const show = (v, scale, places) => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? '-' : ''}${a / scale}.${String(a % scale).padStart(places, '0')}`;
};
export const showQty = (v) => show(v, Q, 6);
export const showMoney = (v) => show(v, M, 4);

/** a * b / c rounded half up (away from zero), exact. c > 0. */
export function mulDivHalfUp(a, b, c) {
  const n = a * b;
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const q = (abs * 2n + c) / (c * 2n);
  return neg ? -q : q;
}
const mulDivDown = (a, b, c) => (a * b) / c;

// ---- calendar arithmetic without Date ----
const DAYS_IN = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const dim = (y, m) => (m === 2 && leap(y) ? 29 : DAYS_IN[m - 1]);
const parts = (s) => [Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))];
const iso = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** Day number counted one day at a time from 1 Jan 1900 (slow on purpose). */
export function dayNumber(s) {
  const [y, m, d] = parts(s);
  let n = 0;
  for (let yy = 1900; yy < y; yy += 1) n += leap(yy) ? 366 : 365;
  for (let mm = 1; mm < m; mm += 1) n += dim(y, mm);
  return n + d;
}
export const daysHeld = (acquired, sold) => dayNumber(sold) - dayNumber(acquired);

/** The same day of the month n months later; the last day of that month when it is shorter. */
export function plusMonths(s, n) {
  const [y, m, d] = parts(s);
  const total = (y * 12 + (m - 1)) + n;
  const yy = Math.floor(total / 12);
  const mm = (total % 12) + 1;
  return iso(yy, mm, Math.min(d, dim(yy, mm)));
}

/** Long term when held for more than `months` calendar months (see the header). */
export function isLongTermByMonths(acquired, sold, months) {
  return sold > plusMonths(acquired, months);
}

/**
 * Replay buys and sells of one security.
 * @param events [{ id, kind: 'buy' | 'sell', date, acquired?, quantity, gross, charges, stt? }] in posting order (date, id); decimal strings.
 *               `stt` is the part of `charges` that is transaction tax charged to expense (left out of cost and gain)
 * @param method 'fifo' | 'lifo' | 'highest_cost' | 'average'
 * @param months long-term threshold in months
 * @returns { lots: [{ id, acquired, open, quantity, cost }], closures: [{ sell, lot, quantity, cost, proceeds, gain, days, term }] } (strings)
 */
export function replayReference(events, method = 'fifo', months = 12) {
  const lots = [];
  const closures = [];
  for (const e of events) {
    if (e.kind === 'buy') {
      const cost = money(e.gross) + money(e.charges ?? '0') - money(e.stt ?? '0');
      lots.push({ id: e.id, acquired: e.acquired ?? e.date, open: e.date, q: qty(e.quantity), c: e.cost !== undefined ? money(e.cost) : cost });
      continue;
    }
    const selling = qty(e.quantity);
    const net = money(e.gross) - money(e.charges ?? '0') + money(e.stt ?? '0');
    const open = lots.filter((l) => l.q > 0n);
    // oldest first: acquisition date, then opening date, then the opening transaction
    open.sort((a, b) => (a.acquired < b.acquired ? -1 : a.acquired > b.acquired ? 1 : a.open < b.open ? -1 : a.open > b.open ? 1 : a.id - b.id));
    const held = open.reduce((s, l) => s + l.q, 0n);
    if (selling > held) throw new Error('oversold');
    let takes = [];
    if (method === 'average') {
      if (selling === held) takes = open.map((l) => [l, l.q]);
      else {
        takes = open.map((l) => [l, mulDivDown(selling, l.q, held)]);
        let spare = selling - takes.reduce((s, t) => s + t[1], 0n);
        for (const t of takes) {
          if (spare <= 0n) break;
          const room = t[0].q - t[1];
          const extra = spare < room ? spare : room;
          t[1] += extra;
          spare -= extra;
        }
        takes = takes.filter((t) => t[1] > 0n);
      }
    } else {
      let order = open;
      if (method === 'lifo') order = [...open].reverse();
      if (method === 'highest_cost') {
        // a dearer than b  <=>  a.c / a.q > b.c / b.q  <=>  a.c * b.q > b.c * a.q  (exact); ties keep oldest first
        order = open.map((l, i) => [l, i]).sort((x, y) => {
          const left = x[0].c * y[0].q;
          const right = y[0].c * x[0].q;
          return left > right ? -1 : left < right ? 1 : x[1] - y[1];
        }).map((x) => x[0]);
      }
      let left = selling;
      for (const l of order) {
        if (left <= 0n) break;
        const take = left < l.q ? left : l.q;
        takes.push([l, take]);
        left -= take;
      }
    }
    let given = 0n;
    takes.forEach(([l, take], i) => {
      const cost = take === l.q ? l.c : mulDivHalfUp(l.c, take, l.q);
      const proceeds = i === takes.length - 1 ? net - given : mulDivHalfUp(net, take, selling);
      given += proceeds;
      l.q -= take;
      l.c -= cost;
      closures.push({
        sell: e.id, lot: l.id, quantity: showQty(take), cost: showMoney(cost), proceeds: showMoney(proceeds), gain: showMoney(proceeds - cost),
        days: daysHeld(l.acquired, e.date), term: isLongTermByMonths(l.acquired, e.date, months) ? 'long' : 'short',
      });
    });
  }
  return {
    lots: lots.map((l) => ({ id: l.id, acquired: l.acquired, open: l.open, quantity: showQty(l.q), cost: showMoney(l.c) })),
    closures,
  };
}
