// The account simulation: deposits, portfolio build-up, turnover, income and the scripted special cases.
// It keeps cash and quantities in memory so that nothing is ever sold that is not held, and posts every
// transaction through postTransaction, one database transaction per account and stretch of days.

import { withTx } from '../db.js';
import { addDays, daysBetween } from '../lib/dates.js';
import { postTransaction } from '../modules/transactions/service.js';
import { lastCouponBefore, ROLES } from './masters.js';
import { num2, r2 } from './util.js';

const EQUITY_LIKE = new Set(['equity', 'etf', 'gold']);
const round3 = (x) => Math.round(x * 1000) / 1000;

// ---- portfolio arithmetic kept in memory ----

function unitValue(sec, pos, d) {
  const p = sec.prices?.[d];
  if (Number.isFinite(p)) return p * (sec.mult ?? 1);
  return pos.qty ? pos.cost / pos.qty : 0;
}
export function accountValue(S, a, d) {
  let v = a.cash + (a.margin ?? 0) + (a.application ?? 0);
  for (const [id, pos] of a.pos) v += pos.qty * unitValue(S.sec.byId.get(id), pos, d);
  return v;
}
const tradable = (sec, d) => d >= sec.startIdx && d <= sec.endIdx && Number.isFinite(sec.prices?.[d]);

function emit(S, a, d, out, input) {
  out.push({ account_id: a.id, trade_date: S.days[d], account_bank_id: a.bankId, account_custody_id: a.custodyId, ...input });
}
const settle = (S, d) => S.days[d + 1] ?? addDays(S.days[d], 1);

function addPosition(a, sec, qty, cost, d) {
  const pos = a.pos.get(sec.id) ?? { qty: 0, cost: 0, firstIdx: d };
  pos.qty = sec.kind === 'fund' ? round3(pos.qty + qty) : pos.qty + qty;
  pos.cost += cost;
  a.pos.set(sec.id, pos);
}

function deposit(S, a, d, out, amount, narration) {
  emit(S, a, d, out, { type: 'DEPOSIT', gross_amount: r2(amount), narration, external_ref: `UTR-Z${a.code}-${d}` });
  a.cash += amount;
}

/** Buy about `amount` of a security. Returns false when nothing was bought. */
function buy(S, a, sec, d, out, amount, { force = false, narration = null } = {}) {
  if (!force) {
    const room = a.cash - 0.03 * accountValue(S, a, d);
    if (room < amount) { if (room < amount * 0.3) return false; amount = room * 0.98; }
  }
  if (amount <= 0) return false;
  const date = S.days[d];
  if (sec.kind === 'deposit') {
    const principal = Math.floor(amount / 10000) * 10000;
    if (principal <= 0) return false;
    emit(S, a, d, out, { type: 'DEPOSIT_PLACE', security_id: sec.id, quantity: String(principal), price: '1', counterparty_id: S.org.counterparties[1].id, narration: narration ?? 'Deposit placed' });
    addPosition(a, sec, principal, principal, d);
    a.cash -= principal;
    return true;
  }
  if (!tradable(sec, d)) return false;
  const p = sec.prices[d];
  if (sec.kind === 'fund') {
    const units = Math.floor(amount / p * 1000) / 1000;
    if (units <= 0) return false;
    const gross = units * p;
    emit(S, a, d, out, { type: 'BUY', security_id: sec.id, quantity: units.toFixed(3), price: p.toFixed(4), settle_date: settle(S, d), narration: narration ?? 'Subscription' });
    addPosition(a, sec, units, gross, d);
    a.cash -= gross;
    return true;
  }
  const qty = Math.floor(amount / p);
  if (qty < 1) return false;
  const gross = qty * p;
  if (sec.kind === 'bond') {
    const brokerage = num2(gross * 0.0002);
    const accrued = num2(qty * sec.face * sec.coupon / 100 * daysBetween(lastCouponBefore(sec, date), date) / 365);
    emit(S, a, d, out, {
      type: 'BUY', security_id: sec.id, quantity: String(qty), price: p.toFixed(2), brokerage: r2(brokerage), accrued_interest: r2(accrued),
      settle_date: settle(S, d), counterparty_id: S.org.counterparties[0].id, exchange_id: S.org.exchanges[0].id, narration: narration ?? 'Secondary market purchase',
    });
    addPosition(a, sec, qty, gross + brokerage, d);
    a.cash -= gross + brokerage + accrued;
    return true;
  }
  if (sec.kind === 'tbill') {
    emit(S, a, d, out, { type: 'BUY', security_id: sec.id, quantity: String(qty), price: p.toFixed(4), settle_date: settle(S, d), counterparty_id: S.org.counterparties[1].id, narration: narration ?? 'Treasury bill purchase' });
    addPosition(a, sec, qty, gross, d);
    a.cash -= gross;
    return true;
  }
  const brokerage = num2(gross * 0.001);
  const taxes = num2(gross * 0.0012);
  emit(S, a, d, out, {
    type: 'BUY', security_id: sec.id, quantity: String(qty), price: p.toFixed(2), brokerage: r2(brokerage), taxes: r2(taxes),
    broker_id: a.brokerId, exchange_id: S.org.exchanges[0].id, settle_date: settle(S, d), narration,
  });
  addPosition(a, sec, qty, gross + brokerage + taxes, d);
  a.cash -= gross + brokerage + taxes;
  return true;
}

/** Sell `qty` (capped at the holding). */
function sell(S, a, sec, d, out, qty, narration = null) {
  const pos = a.pos.get(sec.id);
  if (!pos || !tradable(sec, d)) return 0;
  const all = qty >= pos.qty;
  qty = all ? pos.qty : sec.kind === 'fund' ? round3(qty) : Math.floor(qty);
  if (qty <= 0) return 0;
  const p = sec.prices[d];
  const gross = qty * p;
  const fund = sec.kind === 'fund';
  const brokerage = fund ? 0 : num2(gross * 0.001);
  const taxes = fund ? 0 : num2(gross * 0.0012);
  emit(S, a, d, out, {
    type: 'SELL', security_id: sec.id, quantity: fund ? qty.toFixed(3) : String(qty), price: p.toFixed(sec.decimals ?? 2),
    ...(fund ? {} : { brokerage: r2(brokerage), taxes: r2(taxes), broker_id: a.brokerId, exchange_id: S.org.exchanges[0].id }), settle_date: settle(S, d), narration,
  });
  pos.cost -= pos.cost * (qty / pos.qty);
  pos.qty = fund ? round3(pos.qty - qty) : pos.qty - qty;
  if (pos.qty <= 0) a.pos.delete(sec.id);
  a.cash += gross - brokerage - taxes;
  return gross - brokerage - taxes;
}

const equityPositions = (S, a, d) => [...a.pos.entries()]
  .map(([id, pos]) => ({ sec: S.sec.byId.get(id), pos }))
  .filter(({ sec }) => EQUITY_LIKE.has(sec.kind) && tradable(sec, d))
  .map((x) => ({ ...x, value: x.pos.qty * x.sec.prices[d], gain: x.pos.cost > 0 ? x.pos.qty * x.sec.prices[d] / x.pos.cost - 1 : 0 }));

/** Sell from the largest holdings until `need` is raised. */
function raiseCash(S, a, d, out, need, narration) {
  const list = equityPositions(S, a, d).sort((x, y) => y.value - x.value);
  for (const { sec, pos, value } of list) {
    if (need <= 0) break;
    const take = Math.min(value, need * 1.01 + sec.prices[d]);
    need -= sell(S, a, sec, d, out, value <= take ? pos.qty : Math.ceil(take / sec.prices[d]), narration);
  }
}

// ---- planning one account ----

function flavourPool(S, a) {
  const all = S.sec.of('equity');
  const by = (cap) => all.filter((s) => s.cap === cap);
  if (a.flavour === 'large') return [...by('Large'), ...by('Mid').slice(0, 8)];
  if (a.flavour === 'multi') return [...by('Large'), ...S.sec.of('fund').filter((f) => !f.liquid)];
  if (a.flavour === 'credit') return [...S.sec.of('fund').filter((f) => !f.equityFund), ...S.sec.of('tbill').slice(1)];
  return [...by('Mid'), ...by('Small'), ...by('Large').slice(0, 4)];
}

function pickTargets(S, a) {
  const { rng } = a;
  const { byCode } = S.sec;
  const base = S.sec.of('equity').filter((s) => !s.ipo && !s.demerged);
  const forced = [ROLES.bonus, ROLES.split, ROLES.mergerFrom, ROLES.mergerInto, ROLES.demerger].map((c) => byCode.get(c));
  const rest = (cap) => base.filter((s) => s.cap === cap && !forced.includes(s));
  const funds = S.sec.of('fund');
  const picks = [];
  const add = (list, weight = 1) => list.forEach((sec) => { if (sec && !picks.some((p) => p.sec === sec)) picks.push({ sec, w: weight * rng.range(0.6, 1.4) }); });
  if (a.flavour === 'large') {
    add(forced);
    add(rng.sample(rest('Large'), rng.int(6, 8)));
    add(rng.sample(rest('Mid'), rng.int(2, 4)), 0.8);
    if (rng.chance(0.5)) add([funds.find((f) => f.liquid)], 0.5);
    if (rng.chance(0.4)) add([S.sec.of('etf')[0]], 0.9);
    if (rng.chance(0.5)) add([funds.find((f) => f.option === 'payout' && f.equityFund)], 0.7);
  } else if (a.flavour === 'midsmall') {
    add(rng.sample(forced, 2));
    add(rng.sample(rest('Mid'), rng.int(7, 9)));
    add(rng.sample(rest('Small'), rng.int(5, 8)), 0.8);
    add(rng.sample(rest('Large'), 2));
  } else if (a.flavour === 'multi') {
    add(forced.slice(0, 4), 0.9);
    add(rng.sample(rest('Large'), rng.int(3, 4)), 0.9);
    add([funds.find((f) => f.debtFund), funds.find((f) => f.option === 'payout' && f.equityFund), funds.find((f) => f.kind === 'fund' && !f.equityFund && !f.debtFund && !f.liquid)], 1.1);
    const bonds = S.sec.of('bond');
    const early = bonds.filter((b) => b.role === 'matured' || b.role === 'maturing');
    add(a.i < 12 ? [...early, ...rng.sample(bonds.filter((b) => !early.includes(b)), 1)] : rng.sample(bonds.filter((b) => b.role !== 'matured'), 2), 1.2);
    add(rng.sample(S.sec.of('deposit'), 1), 0.9);
    add(S.sec.of('gold'), 0.8);
  } else if (a.flavour === 'credit') {
    // mostly instruments without a coupon date: interest paid to the seller of a bond is not an asset in the
    // valuation until the coupon arrives (a known limit of the accruals), which would dent the NAV of a new fund
    add([funds.find((f) => f.debtFund)], 1.3);
    add([funds.find((f) => f.liquid), ...S.sec.of('tbill').slice(1)], 0.9);
    add(S.sec.of('deposit'), 0.9);
    add(S.sec.of('bond').filter((b) => b.role !== 'matured' && b.role !== 'maturing').slice(0, 1), 0.5);
  } else {
    add(rng.sample(forced, 2), 1.3);
    add(rng.sample(rest('Mid'), 6), 1.3);
    add(rng.sample(rest('Small'), 5));
    add(rng.sample(rest('Large'), 3), 1.2);
  }
  const usable = picks.filter(({ sec }) => {
    if (sec.code === ROLES.mergerFrom && a.incIdx > S.plan.mergerIdx - 8) return false;
    if (sec.role === 'matured' && a.incIdx > S.plan.maturedIdx - (S.profile.name === 'tiny' ? 15 : 60)) return false;
    return true;
  });
  const total = usable.reduce((s, p) => s + p.w, 0);
  // a fund account starts buying once the first subscriptions are in (buildFrom) and keeps more cash back (weightScale)
  return usable.map((p) => ({ sec: p.sec, weight: p.w / total * (a.weightScale ?? 0.93), buyIdx: (a.buildFrom ?? a.incIdx) + 1 + rng.int(0, S.profile.buildDays - 1), done: false }));
}

function script(a, idx, fn) {
  if (idx === null || idx === undefined || idx < a.incIdx) return;
  if (!a.script.has(idx)) a.script.set(idx, []);
  a.script.get(idx).push(fn);
}

export function planAccount(S, a) {
  const { plan, n, profile } = S;
  const tiny = profile.name === 'tiny';
  a.rng = S.rng.child(`account:${a.code}`);
  const { rng } = a;
  Object.assign(a, { cash: 0, margin: 0, application: 0, pos: new Map(), script: new Map(), posted: 0, lastIdx: a.endIdx ?? n - 1, quiet: false });
  a.targets = pickTargets(S, a);
  a.pool = flavourPool(S, a);
  a.buildEnd = (a.buildFrom ?? a.incIdx) + profile.buildDays;
  a.nextTurn = a.buildEnd + rng.int(...profile.turnover);
  const life = a.lastIdx - a.incIdx;

  // further deposits and an occasional withdrawal
  a.flows = new Map();
  // (a fund account has no flows of its own: its capital comes and goes through unit transactions, see funds.js)
  const deposits = a.fund ? 0 : tiny ? rng.int(1, 2) : Math.min(rng.int(2, 4), Math.floor(life / 45));
  for (let k = 0; k < deposits; k += 1) {
    const idx = a.incIdx + rng.int(tiny ? 8 : 25, Math.max(tiny ? 9 : 26, life - 12));
    if (idx < a.lastIdx - 6) a.flows.set(idx, { kind: 'deposit', amount: Math.max(100000, Math.round(a.opening * rng.range(0.08, 0.3) / 100000) * 100000) });
  }
  if (a.state === 'active' && !a.fund && (tiny ? a.i === 0 : life > 150 && rng.chance(0.45))) {
    const idx = a.incIdx + rng.int(Math.floor(life * 0.4), Math.floor(life * 0.9));
    if (!a.flows.has(idx)) a.flows.set(idx, { kind: 'withdrawal', fraction: rng.range(0.04, 0.08) });
  }

  // a position transferred in from another manager, at an old cost and acquisition date
  if (a.state === 'active' && (tiny ? a.i === 0 : [0, 4, 7, 12, 17].includes(a.i))) {
    script(a, a.incIdx + 1, (d, out) => {
      const sec = rng.pick(a.pool.filter((s) => tradable(s, d) && !a.targets.some((t) => t.sec === s)).slice(0, 12)) ?? a.pool.find((s) => tradable(s, d));
      if (!sec) return;
      const p = sec.prices[d];
      const qty = Math.max(1, Math.floor(a.opening * 0.06 / p));
      const cost = num2(qty * p * rng.range(0.45, 0.7));
      emit(S, a, d, out, {
        type: 'SEC_IN', security_id: sec.id, quantity: String(qty), price: p.toFixed(2), cost_override: r2(cost), acquired_date: addDays(S.days[d], -rng.int(500, 1100)),
        narration: 'Transferred in from previous portfolio manager',
      });
      addPosition(a, sec, qty, cost, d);
    });
  }
  // unlisted shares bought by a fund account in private placements: one is never priced and carried at cost, the
  // other is carried at the manager's own valuation
  for (const u of a.unlistedBuys ?? []) {
    script(a, u.idx, (d, out) => {
      const sec = S.sec.of('unlisted')[u.which];
      if (!sec) return;
      const value = accountValue(S, a, d);
      const price = Number.isFinite(sec.prices?.[d]) ? sec.prices[d] : 240;
      const qty = Math.floor(Math.min(u.share * value, a.cash - 0.05 * value) / price / 100) * 100;
      if (qty <= 0) return;
      emit(S, a, d, out, { type: 'BUY', security_id: sec.id, quantity: String(qty), price: price.toFixed(2), counterparty_id: S.org.counterparties[2].id, narration: 'Unlisted shares bought in a private placement' });
      addPosition(a, sec, qty, qty * price, d);
      a.cash -= qty * price;
    });
  }
  // IPO: application, part allotment, refund
  const ipo = S.sec.all.find((s) => s.ipo);
  if (a.state === 'active' && a.flavour !== 'multi' && a.incIdx < plan.ipoListIdx - 12 && (tiny ? a.i === 0 : a.i < 9)) {
    const applied = { qty: 0, allotted: 0 };
    script(a, plan.ipoListIdx - 7, (d, out) => {
      const budget = Math.min(a.opening * 0.04, a.cash - 0.035 * accountValue(S, a, d));
      applied.qty = Math.floor(budget / ipo.issuePrice / 10) * 10;
      if (applied.qty <= 0) return;
      const amount = applied.qty * ipo.issuePrice;
      emit(S, a, d, out, { type: 'IPO_APPLY', security_id: ipo.id, quantity: String(applied.qty), price: ipo.issuePrice.toFixed(2), gross_amount: r2(amount), narration: `IPO application for ${applied.qty} shares` });
      a.cash -= amount;
      a.application += amount;
    });
    script(a, plan.ipoListIdx - 2, (d, out) => {
      if (applied.qty <= 0) return;
      applied.allotted = Math.max(10, Math.floor(applied.qty * 0.35 / 10) * 10);
      const cost = applied.allotted * ipo.issuePrice;
      const refund = (applied.qty - applied.allotted) * ipo.issuePrice;
      emit(S, a, d, out, { type: 'IPO_ALLOT', security_id: ipo.id, quantity: String(applied.allotted), price: ipo.issuePrice.toFixed(2), narration: `IPO allotment, ${applied.allotted} of ${applied.qty} applied` });
      if (refund > 0) emit(S, a, d, out, { type: 'IPO_REFUND', security_id: ipo.id, gross_amount: r2(refund), narration: 'IPO refund for shares not allotted' });
      addPosition(a, ipo, applied.allotted, cost, d);
      a.application = 0;
      a.cash += refund;
    });
  }
  // derivatives in the first account: margin, a futures round trip, and an option left open
  if (a.i === 0) {
    const fut = S.sec.of('future')[0];
    const opt = S.sec.of('option')[0];
    const contracts = 2;
    script(a, plan.futureOpenIdx - 2, (d, out) => deposit(S, a, d, out, 2500000, 'Top-up for the index futures overlay'));
    script(a, plan.futureOpenIdx, (d, out) => {
      const p = fut.prices[d];
      const gross = contracts * p * fut.mult;
      const brokerage = num2(gross * 0.0002);
      emit(S, a, d, out, { type: 'MARGIN_PAID', security_id: fut.id, gross_amount: '250000.00', broker_id: a.brokerId, narration: 'Initial margin, index futures' });
      emit(S, a, d, out, { type: 'BUY_OPEN', security_id: fut.id, quantity: String(contracts), price: p.toFixed(2), brokerage: r2(brokerage), broker_id: a.brokerId, exchange_id: S.org.exchanges[0].id, narration: 'Index futures overlay opened' });
      a.cash -= 250000 + gross + brokerage;
      a.margin += 250000;
      addPosition(a, fut, contracts, gross + brokerage, d);
    });
    script(a, plan.futureCloseIdx, (d, out) => {
      const p = fut.prices[d];
      const gross = contracts * p * fut.mult;
      const brokerage = num2(gross * 0.0002);
      emit(S, a, d, out, { type: 'SELL_CLOSE', security_id: fut.id, quantity: String(contracts), price: p.toFixed(2), brokerage: r2(brokerage), broker_id: a.brokerId, exchange_id: S.org.exchanges[0].id, narration: 'Index futures overlay closed' });
      emit(S, a, d, out, { type: 'MARGIN_RECEIVED', security_id: fut.id, gross_amount: '250000.00', broker_id: a.brokerId, narration: 'Margin released' });
      a.pos.delete(fut.id);
      a.cash += gross - brokerage + 250000;
      a.margin = 0;
    });
    script(a, plan.optionIdx, (d, out) => {
      const p = opt.prices[d];
      const gross = 2 * p * opt.mult;
      const brokerage = num2(40 + gross * 0.0005);
      emit(S, a, d, out, { type: 'BUY_OPEN', security_id: opt.id, quantity: '2', price: p.toFixed(2), brokerage: r2(brokerage), broker_id: a.brokerId, exchange_id: S.org.exchanges[0].id, narration: 'Covered-call style overlay: long call' });
      a.cash -= gross + brokerage;
      addPosition(a, opt, 2, gross + brokerage, d);
    });
  }
  // treasury bills for the multi-asset accounts
  if (a.flavour === 'multi' && a.state === 'active') {
    for (const tb of S.sec.of('tbill')) {
      const idx = Math.max(a.incIdx + 3, tb.startIdx + 2) + (a.i % 4);
      if (idx <= tb.endIdx - (tiny ? 3 : 10)) script(a, idx, (d, out) => buy(S, a, tb, d, out, a.opening * 0.03));
    }
  }
  // one account ends a little overdrawn
  if (a.negativeCash) {
    script(a, plan.negativeCashIdx, (d, out) => {
      const sec = equityPositions(S, a, d).sort((x, y) => x.value - y.value)[0]?.sec ?? a.pool.find((s) => tradable(s, d));
      const amount = Math.max(a.cash, 0) + Math.max(60000, 0.004 * accountValue(S, a, d));
      buy(S, a, sec, d, out, amount, { force: true, narration: 'Bought ahead of an expected client deposit' });
      a.quiet = true;
    });
  }
  // the closed account sells everything and pays the money out
  if (a.state === 'closed') {
    script(a, a.endIdx - 4, (d, out) => {
      for (const { sec, pos } of equityPositions(S, a, d)) sell(S, a, sec, d, out, pos.qty, 'Liquidation before closure');
      for (const [id, pos] of [...a.pos]) sell(S, a, S.sec.byId.get(id), d, out, pos.qty, 'Liquidation before closure');
      a.quiet = true;
    });
    a.closingIdx = a.endIdx - 1;
  }
  // accounts paying a performance fee keep extra cash for the year-end invoice
  if (a.performanceFee) {
    for (let d = Math.max(a.buildEnd, 1); d < n - 1; d += 1) {
      if (S.days[d].slice(5, 7) === '03' && S.days[d + 1].slice(5, 7) === '04') script(a, d - 2, (day, out) => {
        const need = 0.09 * accountValue(S, a, day) - a.cash;
        if (need > 0) raiseCash(S, a, day, out, need, 'Cash raised for year-end fees');
        a.holdCashUntil = day + 4;
      });
    }
  }
}

// ---- one day of one account ----

function simDay(S, a, d, out) {
  const { rng } = a;
  if (d === a.incIdx && !a.fund) deposit(S, a, d, out, a.opening, 'Initial capital');

  // coupons on bonds held
  for (const [id, pos] of a.pos) {
    const sec = S.sec.byId.get(id);
    if (sec.kind !== 'bond' || !sec.couponIdx.has(d) || pos.firstIdx >= d) continue;
    const gross = num2(pos.qty * sec.face * sec.coupon / 100 / sec.freq);
    const tds = num2(gross * sec.tds);
    emit(S, a, d, out, { type: 'INTEREST', security_id: sec.id, gross_amount: r2(gross), taxes: r2(tds), narration: `Coupon ${sec.coupon}% due ${sec.couponIdx.get(d)}` });
    a.cash += gross - tds;
  }

  for (const fn of a.script.get(d) ?? []) fn(d, out);
  if (a.closingIdx === d) {
    // the allotment refund or a late dividend may still arrive; pay out what is there now
    if (a.cash > 1) { emit(S, a, d, out, { type: 'WITHDRAWAL', gross_amount: r2(Math.floor(a.cash * 100) / 100), narration: 'Closing payout' }); a.cash = 0; }
    return;
  }
  if (a.quiet) return;

  // money that is about to leave (a redemption, a distribution) is kept in cash until it has been paid
  if (a.reserve) {
    if (d > a.reserve.untilIdx) a.reserve = null;
    else {
      const need = a.reserve.amount + 0.03 * accountValue(S, a, d) - a.cash;
      if (need > 0) raiseCash(S, a, d, out, need, a.reserve.narration);
      a.holdCashUntil = Math.max(a.holdCashUntil ?? 0, a.reserve.untilIdx + 1);
    }
  }

  const flow = a.flows.get(d);
  if (flow?.kind === 'deposit') {
    deposit(S, a, d, out, flow.amount, 'Additional capital');
    a.deployIdx = d + rng.int(1, 3);
  } else if (flow?.kind === 'withdrawal') {
    const value = accountValue(S, a, d);
    const amount = Math.round(value * flow.fraction / 100000) * 100000;
    const need = amount + 0.035 * value - a.cash;
    if (need > 0) raiseCash(S, a, d, out, need, 'Sold to fund a withdrawal');
    const pay = Math.min(amount, a.cash - 0.03 * value);
    if (pay >= 100000) { emit(S, a, d, out, { type: 'WITHDRAWAL', gross_amount: r2(Math.floor(pay / 1000) * 1000), narration: 'Client withdrawal' }); a.cash -= Math.floor(pay / 1000) * 1000; }
  }

  // build the portfolio during the first weeks
  if (d <= a.buildEnd + 5) {
    const capital = a.opening;
    for (const t of a.targets) {
      if (t.done || d < t.buyIdx) continue;
      if (t.sec.kind !== 'deposit' && !tradable(t.sec, d)) { if (d > t.buyIdx + 6) t.done = true; continue; }
      buy(S, a, t.sec, d, out, capital * t.weight);
      t.done = true;
    }
    return;
  }

  const value = accountValue(S, a, d);
  // too little cash (after fees, say): sell something
  if (a.cash < 0.015 * value) raiseCash(S, a, d, out, 0.05 * value - a.cash, 'Cash raised for expenses');

  // monthly-ish turnover: take some profit, cut a loser, reinvest
  if (d >= a.nextTurn) {
    a.nextTurn = d + rng.int(...S.profile.turnover);
    const list = equityPositions(S, a, d).filter((x) => x.sec.kind === 'equity').sort((x, y) => y.gain - x.gain);
    // most positions that have outgrown the single-holding limit are trimmed; a few are left to run
    for (const big of list.filter((x) => x.value > 0.105 * value)) {
      if (rng.chance(0.8)) { sell(S, a, big.sec, d, out, big.pos.qty * (1 - 0.07 * value / big.value), 'Trimmed: above the single-holding limit'); big.trimmed = true; }
    }
    if (list.length >= 4) {
      const winner = list.filter((x) => !x.trimmed)[rng.int(0, Math.min(2, list.length - 1))] ?? list[0];
      if (!winner.trimmed) sell(S, a, winner.sec, d, out, rng.chance(0.25) ? winner.pos.qty : winner.pos.qty * rng.range(0.3, 0.6), 'Profit booking');
      const loser = list[list.length - 1];
      if (loser.gain < -0.02 && loser.sec !== winner.sec && rng.chance(0.7)) sell(S, a, loser.sec, d, out, rng.chance(0.5) ? loser.pos.qty : loser.pos.qty * 0.5, 'Exit: thesis not playing out');
    }
    reinvest(S, a, d, out, rng.int(1, 2));
    return;
  }
  // put new money to work
  if ((a.deployIdx === d || (a.cash > 0.11 * value && d % 5 === a.i % 5)) && d >= (a.holdCashUntil ?? 0)) reinvest(S, a, d, out, 3);
}

function reinvest(S, a, d, out, parts) {
  const { rng } = a;
  const value = accountValue(S, a, d);
  const spare = a.cash - 0.055 * value;
  if (spare < 0.01 * value || d < (a.holdCashUntil ?? 0)) return;
  // no single purchase above 4% of the portfolio: a large deposit is spread over more names
  const cap = 0.04 * value;
  parts = Math.max(parts, Math.min(8, Math.ceil(spare / cap)));
  const held = new Set(a.pos.keys());
  const used = new Set();
  const available = a.pool.filter((s) => tradable(s, d) && !s.stale);
  const fresh = available.filter((s) => !held.has(s.id));
  const topUps = equityPositions(S, a, d).filter((x) => x.sec.kind === 'equity' && !x.sec.stale && x.value < 0.06 * value).sort((x, y) => x.value - y.value).slice(0, 8).map((x) => x.sec);
  for (let k = 0; k < parts; k += 1) {
    const wantNew = a.pos.size < 14 || (a.pos.size < 22 && rng.chance(0.4));
    const from = (wantNew && fresh.length ? fresh : topUps.length ? topUps : fresh).filter((s) => !used.has(s.id));
    if (!from.length) return;
    const sec = rng.pick(from);
    used.add(sec.id);
    buy(S, a, sec, d, out, Math.min(spare / parts, cap));
  }
}

// ---- posting and state refresh ----

export async function postRange(S, accounts, fromIdx, toIdx) {
  if (toIdx < fromIdx) return;
  const user = S.users.ops;
  for (const a of accounts) {
    const start = Math.max(fromIdx, a.incIdx);
    const end = Math.min(toIdx, a.lastIdx);
    if (end < start) continue;
    const out = [];
    for (let d = start; d <= end; d += 1) simDay(S, a, d, out);
    if (!out.length) continue;
    await withTx(async (tx) => {
      for (const input of out) {
        try {
          await postTransaction(tx, input, user);
        } catch (err) {
          err.message = `${a.code} ${input.type} ${input.trade_date} ${S.sec.byId.get(input.security_id)?.code ?? ''}: ${err.message}${err.details?.length ? ` (${err.details.map((x) => `${x.path}: ${x.message}`).join('; ')})` : ''}`;
          throw err;
        }
      }
    });
    a.posted += out.length;
    S.counts.transactions += out.length;
  }
}

/** Take cash and holdings from the books after something other than the simulation changed them. */
export async function refreshState(S, accounts, d) {
  const ids = accounts.map((a) => a.id);
  const cash = new Map((await S.db.query("select account_id, sum(net_amount)::float8 as cash from txn where status = 'posted' and account_id = any($1) group by 1", [ids])).rows.map((r) => [r.account_id, r.cash]));
  const lots = (await S.db.query(`
    select account_id, security_id, sum(quantity_remaining)::float8 as qty, sum(cost_remaining)::float8 as cost
    from tax_lot where quantity_remaining > 0 and account_id = any($1) group by 1, 2`, [ids])).rows;
  const byAccount = new Map();
  for (const l of lots) {
    if (!byAccount.has(l.account_id)) byAccount.set(l.account_id, new Map());
    byAccount.get(l.account_id).set(l.security_id, l);
  }
  for (const a of accounts) {
    if (d < a.incIdx) continue;
    a.cash = cash.get(a.id) ?? 0;
    const held = byAccount.get(a.id) ?? new Map();
    for (const id of [...a.pos.keys()]) if (!held.has(id)) a.pos.delete(id);
    for (const [id, l] of held) {
      const pos = a.pos.get(id) ?? { qty: 0, cost: 0, firstIdx: d };
      pos.qty = l.qty;
      pos.cost = l.cost;
      a.pos.set(id, pos);
    }
  }
}
