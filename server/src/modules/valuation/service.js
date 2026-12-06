// Holdings and daily values, derived from tax lots, closures, posted transactions and prices.
// Nothing here is a source of truth: position_daily, cash_daily and account_value_daily can be rebuilt at any time.

import { createHash } from 'node:crypto';
import { many } from '../../db.js';
import { eachDay } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';

const DERIVATIVE_FAMILIES = ['future', 'option'];
const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);

/** Contract multiplier for market value (1 unless a derivative with a multiplier). */
function multiplierOf(family, multiplier) {
  if (!DERIVATIVE_FAMILIES.includes(family)) return new Decimal(1);
  const m = D(multiplier);
  return m.gt(0) ? m : new Decimal(1);
}

/**
 * Value one position. Without a price it is carried at cost (deposits and other unpriced assets).
 * @returns { market_value: Decimal, unrealized_gain: Decimal }
 */
export function valuePosition(quantity, cost, price, multiplier = 1) {
  if (price === null || price === undefined) return { market_value: D(cost), unrealized_gain: ZERO };
  const mv = D(quantity).times(D(price)).times(D(multiplier)).toDecimalPlaces(4);
  return { market_value: mv, unrealized_gain: mv.minus(D(cost)) };
}

/** Run queries one after another (a transaction client handles one statement at a time). */
async function inOrder(tasks) {
  const out = [];
  for (const t of tasks) out.push(await t());
  return out;
}

const pct = (part, whole) => (D(whole).gt(0) ? D(part).times(100).div(D(whole)).toFixed(4) : null);

/**
 * Cash balance per account: the sum of signed net_amount of posted transactions with trade_date <= asOf.
 * @returns [{ account_id, balance }] - one row per requested account, '0.0000' when it has no cash activity
 */
export async function cashBalance(db, accountIds, asOf) {
  const rows = await many(db, `
    select account_id, sum(net_amount) as balance from txn
    where account_id = any($1) and status = 'posted' and trade_date <= $2 group by account_id`, [accountIds, asOf]);
  const by = new Map(rows.map((r) => [r.account_id, r.balance]));
  return accountIds.map((id) => ({ account_id: id, balance: f4(by.get(id) ?? 0) }));
}

/** Margin deposits and application money per account as of a date (ledger balances). Map account_id -> Decimal. */
async function otherAssets(db, accountIds, asOf) {
  const rows = await many(db, `
    select le.account_id, sum(le.debit - le.credit) as balance
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
    where le.account_id = any($1) and le.date <= $2 and la.code in ('MARGIN', 'APPLICATION') group by le.account_id`, [accountIds, asOf]);
  return new Map(rows.map((r) => [r.account_id, D(r.balance)]));
}

/** Accruals not yet settled as of the date: [{ account_id, security_id, kind, amount }]. */
export function openAccruals(db, accountIds, asOf) {
  return many(db, `
    select ia.account_id, ia.security_id, ia.kind, sum(ia.amount) as amount
    from income_accrual ia left join txn st on st.id = ia.settled_txn_id
    where ia.account_id = any($1) and ia.date <= $2 and (ia.settled_txn_id is null or st.trade_date > $2)
    group by ia.account_id, ia.security_id, ia.kind`, [accountIds, asOf]);
}

/**
 * Accrued interest paid on purchase and not yet recovered through a coupon or a sale, per account + security:
 * the RECEIVABLE ledger balance. The daily accruals only start on the purchase date, so this is the part of a
 * bond's accrued interest that was earned by the seller and bought with the bond. Without it a bond bought
 * between coupons would be worth less than was paid for it until the coupon arrives.
 */
function purchasedAccrued(db, accountIds, asOf) {
  return many(db, `
    select le.account_id, t.security_id, sum(le.debit - le.credit) as amount
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id join txn t on t.id = le.txn_id
    where le.account_id = any($1) and le.date <= $2 and la.code = 'RECEIVABLE' and t.security_id is not null
    group by le.account_id, t.security_id having sum(le.debit - le.credit) <> 0`, [accountIds, asOf]);
}

/**
 * Everything needed to value a set of accounts on one date, in a handful of queries.
 * @returns { holdings: [...], accounts: [...] } - see holdingsAsOf and accountValue
 */
export async function valuationAsOf(db, accountIds, asOf) {
  if (!accountIds.length) return { holdings: [], accounts: [] };
  const positions = await many(db, `
    with pos as (
      select l.account_id, l.security_id,
        sum((case when l.side = 'short' then -1 else 1 end) * (l.quantity_open - coalesce(c.quantity, 0))) as quantity,
        sum((case when l.side = 'short' then -1 else 1 end) * (l.cost_total - coalesce(case when l.side = 'short' then c.proceeds else c.cost end, 0))) as cost
      from tax_lot l
      -- Closures summed per lot in one pass (a hash join for many accounts) rather than one probe per lot.
      left join (
        select c.tax_lot_id, sum(c.quantity) as quantity, sum(c.cost) as cost, sum(c.proceeds) as proceeds
        from lot_closure c where c.account_id = any($1) and c.close_date <= $2 group by c.tax_lot_id
      ) c on c.tax_lot_id = l.id
      where l.account_id = any($1) and l.open_date <= $2
      group by l.account_id, l.security_id
      having sum(l.quantity_open - coalesce(c.quantity, 0)) <> 0
    ), px as (
      -- Latest price per security held: one index probe each (price_lookup_idx), not a pass over the price table.
      select h.security_id, p.close, p.date
      from (select distinct security_id from pos) h
      cross join lateral (
        select p.close, p.date from price p where p.security_id = h.security_id and p.date <= $2
        order by p.date desc, p.id desc limit 1
      ) p
    )
    select pos.account_id, a.code as account_code, a.name as account_name,
      pos.security_id, s.code as security_code, s.name as security_name, s.isin, s.sector, s.multiplier,
      st.family as security_family, st.code as security_type_code, st.name as security_type,
      ss.code as security_subtype_code, ss.name as security_subtype,
      ac.id as asset_class_id, ac.code as asset_class_code, ac.name as asset_class, ac.sort_order as asset_class_order,
      pos.quantity, pos.cost, px.close as price, px.date as price_date
    from pos
    join account a on a.id = pos.account_id
    join security s on s.id = pos.security_id
    join security_type st on st.id = s.security_type_id
    left join security_subtype ss on ss.id = s.security_subtype_id
    join asset_class ac on ac.id = st.asset_class_id
    left join px on px.security_id = pos.security_id
    order by pos.account_id, ac.sort_order, s.name, s.id`, [accountIds, asOf]);

  const [cash, other, accruals, purchased, accountRows] = await inOrder([
    () => cashBalance(db, accountIds, asOf),
    () => otherAssets(db, accountIds, asOf),
    () => openAccruals(db, accountIds, asOf),
    () => purchasedAccrued(db, accountIds, asOf),
    () => many(db, 'select id, code, name from account where id = any($1) order by id', [accountIds]),
  ]);

  const accounts = new Map(accountRows.map((a) => [a.id, {
    account_id: a.id, account_code: a.code, account_name: a.name,
    market_value: ZERO, cost: ZERO, cash: ZERO, accrued: ZERO, other_assets: other.get(a.id) ?? ZERO, payables: ZERO, net_value: ZERO,
  }]));
  for (const c of cash) if (accounts.has(c.account_id)) accounts.get(c.account_id).cash = D(c.balance);
  const accruedBySecurity = new Map();
  for (const r of accruals) {
    const acc = accounts.get(r.account_id);
    if (!acc) continue;
    if (r.kind === 'expense') acc.payables = acc.payables.plus(D(r.amount));
    else {
      acc.accrued = acc.accrued.plus(D(r.amount));
      if (r.security_id) {
        const key = `${r.account_id}:${r.security_id}`;
        accruedBySecurity.set(key, (accruedBySecurity.get(key) ?? ZERO).plus(D(r.amount)));
      }
    }
  }

  // Accrued interest bought with a holding counts for as long as the holding is there.
  const held = new Set(positions.map((p) => `${p.account_id}:${p.security_id}`));
  for (const r of purchased) {
    const key = `${r.account_id}:${r.security_id}`;
    const acc = accounts.get(r.account_id);
    if (!acc || !held.has(key)) continue;
    acc.accrued = acc.accrued.plus(D(r.amount));
    accruedBySecurity.set(key, (accruedBySecurity.get(key) ?? ZERO).plus(D(r.amount)));
  }

  const holdings = positions.map((p) => {
    const { market_value: mv, unrealized_gain: ug } = valuePosition(p.quantity, p.cost, p.price, multiplierOf(p.security_family, p.multiplier));
    const acc = accounts.get(p.account_id);
    acc.market_value = acc.market_value.plus(mv);
    acc.cost = acc.cost.plus(D(p.cost));
    const quantity = D(p.quantity);
    const mult = multiplierOf(p.security_family, p.multiplier);
    return {
      ...p,
      multiplier: mult.toString(),
      quantity: f6(quantity),
      cost: f4(p.cost),
      avg_cost: quantity.isZero() ? null : D(p.cost).div(quantity).div(mult).toFixed(6),
      price: p.price === null ? null : f6(p.price),
      priced: p.price !== null,
      market_value: f4(mv),
      unrealized_gain: f4(ug),
      accrued_income: f4(accruedBySecurity.get(`${p.account_id}:${p.security_id}`) ?? 0),
    };
  });
  for (const acc of accounts.values()) {
    acc.net_value = acc.market_value.plus(acc.cash).plus(acc.accrued).plus(acc.other_assets).minus(acc.payables);
  }
  for (const h of holdings) h.weight_pct = pct(D(h.market_value).plus(D(h.accrued_income)), accounts.get(h.account_id).net_value);

  const money = ['market_value', 'cost', 'cash', 'accrued', 'other_assets', 'payables', 'net_value'];
  return {
    holdings,
    accounts: [...accounts.values()].map((a) => ({ ...a, ...Object.fromEntries(money.map((k) => [k, f4(a[k])])) })),
  };
}

/**
 * Holdings per account + security as of a date (any past date is exact: quantities and cost come from the
 * lots opened and closures made on or before it, never from quantity_remaining).
 *
 * @returns rows { account_id, account_code, account_name, security_id, security_code, security_name, isin, sector,
 *   security_family, security_type_code, security_type, security_subtype_code, security_subtype,
 *   asset_class_id, asset_class_code, asset_class, asset_class_order,
 *   quantity (negative for short positions), cost, avg_cost, price, price_date, priced, market_value,
 *   unrealized_gain, accrued_income, multiplier, weight_pct (of the account's net value; null when that is not positive) }
 */
export async function holdingsAsOf(db, accountIds, asOf) {
  return (await valuationAsOf(db, accountIds, asOf)).holdings;
}

/**
 * Value of each account as of a date.
 * net_value = market_value + cash + accrued + other_assets - payables.
 * @returns rows { account_id, account_code, account_name, market_value, cost, cash, accrued, other_assets, payables, net_value }
 */
export async function accountValue(db, accountIds, asOf) {
  return (await valuationAsOf(db, accountIds, asOf)).accounts;
}

// ---- daily rebuild ----

async function insertColumns(db, table, cols, types, rows) {
  const size = 4000;
  for (let i = 0; i < rows.length; i += size) {
    const chunk = rows.slice(i, i + size);
    const arrays = cols.map((_, c) => chunk.map((r) => r[c]));
    await db.query(
      `insert into ${table} (${cols.join(', ')}) select * from unnest(${types.map((t, n) => `$${n + 1}::${t}[]`).join(', ')})`,
      arrays,
    );
  }
}

const byAccount = (rows) => {
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.account_id)) m.set(r.account_id, []);
    m.get(r.account_id).push(r);
  }
  return m;
};

/** Delete the given 'account|date' days of a daily table (all of the range when every stored day is being replaced). */
async function replaceDays(db, table, range, days, storedDays) {
  if (!days.length) return;
  if (days.length === storedDays) {
    await db.query(`delete from ${table} where account_id = any($1) and date between $2 and $3`, range);
    return;
  }
  const size = 20000;
  for (let i = 0; i < days.length; i += size) {
    const part = days.slice(i, i + size).map((k) => k.split('|'));
    await db.query(`delete from ${table} t using unnest($1::bigint[], $2::date[]) as d(account_id, date) where t.account_id = d.account_id and t.date = d.date`,
      [part.map((d) => d[0]), part.map((d) => d[1])]);
  }
}

const UNSET = Symbol('unset');

async function rebuildChunk(db, accountIds, from, to) {
  const [lotEvents, cashEvents, otherEvents, accrualRows, flowRows, expenseRows, purchasedRows] = await inOrder([
    () => many(db, `
      select account_id, security_id, date, sum(dq) as dq, sum(dc) as dc from (
        select account_id, security_id, open_date as date,
          case when side = 'short' then -quantity_open else quantity_open end as dq,
          case when side = 'short' then -cost_total else cost_total end as dc
        from tax_lot where account_id = any($1) and open_date <= $2
        union all
        select c.account_id, c.security_id, c.close_date,
          case when l.side = 'short' then c.quantity else -c.quantity end,
          case when l.side = 'short' then c.proceeds else -c.cost end
        from lot_closure c join tax_lot l on l.id = c.tax_lot_id where c.account_id = any($1) and c.close_date <= $2
      ) e group by account_id, security_id, date order by date`, [accountIds, to]),
    () => many(db, `
      select account_id, trade_date as date, sum(net_amount) as amount from txn
      where account_id = any($1) and status = 'posted' and trade_date <= $2 group by account_id, trade_date order by trade_date`, [accountIds, to]),
    () => many(db, `
      select le.account_id, le.date, sum(le.debit - le.credit) as amount
      from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
      where le.account_id = any($1) and le.date <= $2 and la.code in ('MARGIN', 'APPLICATION') group by le.account_id, le.date order by le.date`, [accountIds, to]),
    () => many(db, `
      select ia.account_id, ia.security_id, ia.kind, ia.date, ia.amount, st.trade_date as settle_date
      from income_accrual ia left join txn st on st.id = ia.settled_txn_id
      where ia.account_id = any($1) and ia.date <= $2`, [accountIds, to]),
    () => many(db, `
      select account_id, date, sum(amount) as amount from capital_flow
      where account_id = any($1) and date between $2 and $3 group by account_id, date`, [accountIds, from, to]),
    () => many(db, `
      select t.account_id, t.trade_date as date, sum(t.gross_amount + t.brokerage + t.taxes + t.other_charges) as amount
      from txn t join txn_type tt on tt.id = t.txn_type_id
      where t.account_id = any($1) and t.status = 'posted' and tt.expense_kind is not null and t.trade_date between $2 and $3
      group by t.account_id, t.trade_date`, [accountIds, from, to]),
    () => many(db, `
      select le.account_id, t.security_id, le.date, sum(le.debit - le.credit) as amount
      from ledger_entry le join ledger_account la on la.id = le.ledger_account_id join txn t on t.id = le.txn_id
      where le.account_id = any($1) and le.date <= $2 and la.code = 'RECEIVABLE' and t.security_id is not null
      group by le.account_id, t.security_id, le.date order by le.date`, [accountIds, to]),
  ]);

  const securityIds = [...new Set(lotEvents.map((e) => e.security_id))];
  const [secRows, openingPrices, rangePrices] = securityIds.length ? await inOrder([
    () => many(db, 'select s.id, s.multiplier, st.family from security s join security_type st on st.id = s.security_type_id where s.id = any($1)', [securityIds]),
    // Latest price on or before `from` per security: one index probe each instead of reading their whole history.
    () => many(db, `
      select h.security_id, p.date, p.close
      from unnest($1::bigint[]) as h(security_id)
      cross join lateral (
        select p.date, p.close from price p where p.security_id = h.security_id and p.date <= $2
        order by p.date desc, p.id desc limit 1
      ) p`, [securityIds, from]),
    () => many(db, `
      select security_id, date, close from price
      where security_id = any($1) and date > $2 and date <= $3 order by security_id, date, id`, [securityIds, from, to]),
  ]) : [[], [], []];
  const multiplier = new Map(secRows.map((s) => [s.id, multiplierOf(s.family, s.multiplier)]));
  // price changes per date: Map date -> [[security_id, close]]; a later row for the same day wins.
  // Each price is read into a Decimal once for the chunk and shared by every account that holds the security.
  const priceOn = new Map();
  for (const p of rangePrices) {
    if (!priceOn.has(p.date)) priceOn.set(p.date, []);
    priceOn.get(p.date).push([p.security_id, { close: p.close, date: p.date, d: D(p.close) }]);
  }
  const opening = openingPrices.map((p) => [p.security_id, { close: p.close, date: p.date, d: D(p.close) }]);

  const lots = byAccount(lotEvents);
  const cash = byAccount(cashEvents);
  const other = byAccount(otherEvents);
  const accruals = byAccount(accrualRows);
  const flows = byAccount(flowRows);
  const expenses = byAccount(expenseRows);
  const purchasedAccruals = byAccount(purchasedRows);
  const days = eachDay(from, to);
  const positionRows = [];
  const cashRows = [];
  const valueRows = [];
  const pushEvent = (map, date, fn) => {
    if (!map.has(date)) map.set(date, []);
    map.get(date).push(fn);
  };

  for (const accountId of accountIds) {
    const pos = new Map(); // security_id -> { q, c, accrued }
    const at = (sid) => {
      if (!pos.has(sid)) pos.set(sid, { q: ZERO, c: ZERO, accrued: ZERO, bought: ZERO });
      return pos.get(sid);
    };
    const s = { cash: ZERO, other: ZERO, accrued: ZERO, payables: ZERO };
    const events = new Map(); // date -> [fn]; anything dated before `from` is folded into the opening state
    const schedule = (date, fn) => (date < from ? fn() : pushEvent(events, date, fn));

    for (const e of lots.get(accountId) ?? []) schedule(e.date, () => { const p = at(e.security_id); p.q = p.q.plus(D(e.dq)); p.c = p.c.plus(D(e.dc)); });
    // Accrued interest paid on purchase (see purchasedAccrued): counted while the holding is there.
    for (const e of purchasedAccruals.get(accountId) ?? []) schedule(e.date, () => { const p = at(e.security_id); p.bought = p.bought.plus(D(e.amount)); });
    for (const e of cash.get(accountId) ?? []) schedule(e.date, () => { s.cash = s.cash.plus(D(e.amount)); });
    for (const e of other.get(accountId) ?? []) schedule(e.date, () => { s.other = s.other.plus(D(e.amount)); });
    for (const a of accruals.get(accountId) ?? []) {
      const move = (sign) => () => {
        const amount = D(a.amount).times(sign);
        if (a.kind === 'expense') s.payables = s.payables.plus(amount);
        else {
          s.accrued = s.accrued.plus(amount);
          if (a.security_id) at(a.security_id).accrued = at(a.security_id).accrued.plus(amount);
        }
      };
      // An accrual counts from its date until the day its settling transaction is dated.
      if (a.settle_date && a.settle_date <= a.date) continue;
      if (a.settle_date && a.settle_date <= from) continue;
      schedule(a.date, move(1));
      if (a.settle_date && a.settle_date <= to) schedule(a.settle_date, move(-1));
    }
    const flowOn = new Map((flows.get(accountId) ?? []).map((r) => [r.date, r.amount]));
    const expenseOn = new Map((expenses.get(accountId) ?? []).map((r) => [r.date, r.amount]));
    const price = new Map(); // security_id -> { close, date }
    for (const [sid, px] of opening) price.set(sid, px);

    for (const day of days) {
      for (const fn of events.get(day) ?? []) fn();
      for (const [sid, px] of priceOn.get(day) ?? []) price.set(sid, px);
      let marketValue = ZERO;
      let bought = ZERO;
      for (const [sid, p] of pos) {
        if (p.q.isZero()) continue;
        const px = price.get(sid);
        // Most days repeat yesterday's quantity and cost, and a weekend or holiday its price too: the value and the
        // text of a position are worked out again only when one of them has changed (Decimals are immutable, so a
        // change is a new object). The rows are the same as valuing every position every day.
        let k = p.k;
        if (!k || k.q !== p.q || k.c !== p.c) k = p.k = { q: p.q, c: p.c, qs: f6(p.q), cs: f4(p.c), px: UNSET, a: UNSET, b: UNSET };
        if (k.px !== px) {
          const { market_value: mv, unrealized_gain: ug } = valuePosition(p.q, p.c, px ? px.d : null, multiplier.get(sid) ?? 1);
          Object.assign(k, { px, mv, mvs: f4(mv), ugs: f4(ug) });
        }
        if (k.a !== p.accrued || k.b !== p.bought) Object.assign(k, { a: p.accrued, b: p.bought, as: f4(p.accrued.plus(p.bought)) });
        marketValue = marketValue.plus(k.mv);
        bought = bought.plus(p.bought);
        positionRows.push([accountId, sid, day, k.qs, k.qs, k.cs, px ? px.close : null, px ? px.date : null, k.mvs, k.as, k.ugs]);
      }
      const accrued = s.accrued.plus(bought);
      const net = marketValue.plus(s.cash).plus(accrued).plus(s.other).minus(s.payables);
      cashRows.push([accountId, day, f4(s.cash)]);
      valueRows.push([accountId, day, f4(marketValue), f4(s.cash), f4(accrued), f4(s.payables), f4(s.other), f4(net), f4(flowOn.get(day) ?? 0), f4(expenseOn.get(day) ?? 0)]);
    }
  }

  // Write only what differs from what is stored. Most rebuilds repeat days that are already right (a fee run
  // refreshing its period, the nightly performance step after the valuation step), and rewriting them cost more
  // than everything else here put together. The tables end up exactly as a delete and insert of the whole range
  // would leave them: a day is compared as text, column by column, and replaced when anything differs.
  const range = [accountIds, from, to];
  const key = (r, dateAt) => `${r[0]}|${r[dateAt]}`;

  // position_daily: one fingerprint per account and day over its rows in security order.
  const POSITION_COLS = ['account_id', 'security_id', 'date', 'quantity', 'saleable_quantity', 'cost', 'price', 'price_date', 'market_value', 'accrued_income', 'unrealized_gain'];
  const POSITION_TYPES = ['bigint', 'bigint', 'date', 'numeric', 'numeric', 'numeric', 'numeric', 'date', 'numeric', 'numeric', 'numeric'];
  const stored = new Map((await many(db, `
    select account_id, date, md5(string_agg(concat_ws('|', security_id, quantity, saleable_quantity, cost, coalesce(price::text, ''), coalesce(price_date::text, ''),
      market_value, accrued_income, unrealized_gain), ';' order by security_id)) as mark
    from position_daily where account_id = any($1) and date between $2 and $3 group by account_id, date`, range)).map((r) => [`${r.account_id}|${r.date}`, r.mark]));
  const byDay = new Map(); // 'account|date' -> its rows
  for (const r of positionRows) {
    const k = key(r, 2);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(r);
  }
  const mark = (rows) => createHash('md5').update([...rows].sort((a, b) => a[1] - b[1])
    .map((r) => [r[1], r[3], r[4], r[5], r[6] ?? '', r[7] ?? '', r[8], r[9], r[10]].join('|')).join(';')).digest('hex');
  const stale = []; // days stored that are now different or empty
  const fresh = []; // rows to insert
  for (const [k, rows] of byDay) {
    if (!stored.has(k)) fresh.push(...rows);
    else if (stored.get(k) !== mark(rows)) { stale.push(k); fresh.push(...rows); }
  }
  for (const k of stored.keys()) if (!byDay.has(k)) stale.push(k);
  await replaceDays(db, 'position_daily', range, stale, stored.size);
  await insertColumns(db, 'position_daily', POSITION_COLS, POSITION_TYPES, fresh);

  // cash_daily and account_value_daily: one row per account and day, compared whole.
  const single = async (table, cols, types, rows) => {
    const had = new Map((await many(db, `
      select account_id, date, concat_ws('|', ${cols.slice(2).join(', ')}) as v from ${table} where account_id = any($1) and date between $2 and $3`, range))
      .map((r) => [`${r.account_id}|${r.date}`, r.v]));
    const changed = [];
    const add = [];
    for (const r of rows) {
      const k = key(r, 1);
      if (!had.has(k)) add.push(r);
      else if (had.get(k) !== r.slice(2).join('|')) { changed.push(k); add.push(r); }
    }
    await replaceDays(db, table, range, changed, had.size);
    await insertColumns(db, table, cols, types, add);
  };
  await single('cash_daily', ['account_id', 'date', 'balance'], ['bigint', 'date', 'numeric'], cashRows);
  await single('account_value_daily',
    ['account_id', 'date', 'market_value', 'cash', 'accrued', 'payables', 'other_assets', 'net_value', 'net_flow', 'expenses'],
    ['bigint', 'date', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric', 'numeric'], valueRows);
  return { positions: positionRows.length, days: days.length };
}

/**
 * Fill position_daily, cash_daily and account_value_daily for every calendar date from..to (inclusive).
 * Existing rows in the range are replaced, so running it twice gives the same result. Each batch of accounts
 * loads its lot events, cash movements and prices once and rolls forward in memory.
 * Run it inside a transaction (withTx) so readers never see a half-filled range.
 *
 * @returns { accounts, days, positions } counts
 */
export async function rebuildDaily(db, accountIds, from, to) {
  if (from > to) throw new Error('rebuildDaily: from is after to');
  let positions = 0;
  const size = 50;
  for (let i = 0; i < accountIds.length; i += size) {
    positions += (await rebuildChunk(db, accountIds.slice(i, i + size), from, to)).positions;
  }
  return { accounts: accountIds.length, days: accountIds.length ? eachDay(from, to).length : 0, positions };
}

/**
 * Daily value series summed over accounts, read from account_value_daily (run rebuildDaily first).
 * @returns rows { date, market_value, cash, accrued, other_assets, payables, net_value, net_flow, expenses }
 */
export function valueSeries(db, accountIds, from, to) {
  return many(db, `
    select date, sum(market_value) as market_value, sum(cash) as cash, sum(accrued) as accrued, sum(other_assets) as other_assets,
      sum(payables) as payables, sum(net_value) as net_value, sum(net_flow) as net_flow, sum(expenses) as expenses
    from account_value_daily where account_id = any($1) and date between $2 and $3 group by date order by date`, [accountIds, from, to]);
}
