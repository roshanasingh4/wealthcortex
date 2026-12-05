// Books and statements, read from what the posting service wrote: txn, ledger_entry, tax_lot, lot_closure, capital_flow.
// Every function takes a list of account ids (resolve coverage first) and returns { columns, rows, totals, ... }
// with decimals as strings, ready to render as a table.

import { many } from '../../db.js';
import { addDays, daysBetween } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { isLongTerm } from '../transactions/engine.js';
import { termThresholds } from '../transactions/service.js';
import { holdingsAsOf, valuePosition } from '../valuation/service.js';

const f4 = (v) => D(v).toFixed(4);
const f6 = (v) => D(v).toFixed(6);
const sumOf = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);
const col = (key, label, type) => (type ? { key, label, type } : { key, label });

const ACCOUNT_COLS = 'a.code as account_code, a.name as account_name';
const SECURITY_COLS = 's.code as security_code, s.name as security_name';

/**
 * Bank book: every cash movement with a running balance per account.
 * @returns { columns, rows, groups, totals }
 *   rows   { txn_id, account_id, account_code, account_name, date, settle_date, type_code, type_name, security_code,
 *            security_name, external_ref, narration, receipt, payment, balance }
 *   groups one per account: { account_id, account_code, account_name, opening, receipts, payments, closing }
 *   totals { opening, receipts, payments, closing }
 */
export async function bankBook(db, accountIds, from, to) {
  const accounts = await many(db, `
    select a.id as account_id, ${ACCOUNT_COLS},
      coalesce((select sum(t.net_amount) from txn t where t.account_id = a.id and t.status = 'posted' and t.trade_date < $2), 0) as opening
    from account a where a.id = any($1) order by a.id`, [accountIds, from]);
  const moves = await many(db, `
    select t.id as txn_id, t.account_id, ${ACCOUNT_COLS}, t.trade_date as date, t.settle_date, tt.code as type_code, tt.name as type_name,
      ${SECURITY_COLS}, t.external_ref, t.narration, t.net_amount
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id left join security s on s.id = t.security_id
    where t.account_id = any($1) and t.status = 'posted' and t.net_amount <> 0 and t.trade_date between $2 and $3
    order by t.account_id, t.trade_date, t.id`, [accountIds, from, to]);
  const groups = new Map(accounts.map((a) => [a.account_id, { ...a, opening: D(a.opening), receipts: ZERO, payments: ZERO, closing: D(a.opening) }]));
  const rows = moves.map(({ net_amount: net, ...m }) => {
    const g = groups.get(m.account_id);
    const amount = D(net);
    if (amount.gt(0)) g.receipts = g.receipts.plus(amount);
    else g.payments = g.payments.plus(amount.neg());
    g.closing = g.closing.plus(amount);
    return { ...m, receipt: f4(amount.gt(0) ? amount : 0), payment: f4(amount.lt(0) ? amount.neg() : 0), balance: f4(g.closing) };
  });
  const list = [...groups.values()].map((g) => ({ ...g, opening: f4(g.opening), receipts: f4(g.receipts), payments: f4(g.payments), closing: f4(g.closing) }));
  return {
    columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'),
      col('external_ref', 'Reference'), col('narration', 'Narration'), col('receipt', 'Receipt', 'money'), col('payment', 'Payment', 'money'), col('balance', 'Balance', 'money')],
    rows,
    groups: list,
    totals: { opening: f4(sumOf(list, 'opening')), receipts: f4(sumOf(list, 'receipts')), payments: f4(sumOf(list, 'payments')), closing: f4(sumOf(list, 'closing')) },
  };
}

/**
 * Security ledger: quantity and cost movements with running balances per account + security.
 * @param securityId one security, or null for every security held
 * @returns { columns, rows, groups, totals }
 *   rows   { txn_id, account_id, account_code, security_id, security_code, security_name, date, type_code, type_name,
 *            quantity_in, quantity_out, price, amount, cost_change, realized_gain, quantity_balance, cost_balance }
 *   groups one per account + security: { ..., opening_quantity, opening_cost, closing_quantity, closing_cost }
 *   totals { quantity_in, quantity_out, cost_in, cost_out, realized_gain }
 */
export async function securityLedger(db, accountIds, securityId, from, to) {
  const moves = await many(db, `
    select t.id as txn_id, t.account_id, ${ACCOUNT_COLS}, t.security_id, ${SECURITY_COLS}, t.trade_date as date,
      tt.code as type_code, tt.name as type_name, tt.qty_effect, t.quantity, t.price, t.gross_amount as amount, t.external_ref, t.narration,
      coalesce(lo.cost, 0) - coalesce(lc.cost, 0) as cost_change, coalesce(lc.gain, 0) as realized_gain
    from txn t
    join txn_type tt on tt.id = t.txn_type_id
    join account a on a.id = t.account_id
    join security s on s.id = t.security_id
    left join lateral (
      select sum(case when l.side = 'short' then -l.cost_total else l.cost_total end) as cost from tax_lot l where l.open_txn_id = t.id) lo on true
    left join lateral (
      select sum(case when l.side = 'short' then -c.proceeds else c.cost end) as cost, sum(c.gain) as gain
      from lot_closure c join tax_lot l on l.id = c.tax_lot_id where c.close_txn_id = t.id) lc on true
    where t.account_id = any($1) and t.status = 'posted' and tt.qty_effect <> 0
      and ($2::bigint is null or t.security_id = $2) and t.trade_date between $3 and $4
    order by t.account_id, s.name, t.security_id, t.trade_date, t.id`, [accountIds, securityId ?? null, from, to]);
  const opening = (await holdingsAsOf(db, accountIds, addDays(from, -1))).filter((h) => !securityId || h.security_id === Number(securityId));
  const groups = new Map();
  const groupOf = (r) => {
    const key = `${r.account_id}:${r.security_id}`;
    if (!groups.has(key)) {
      groups.set(key, {
        account_id: r.account_id, account_code: r.account_code, account_name: r.account_name,
        security_id: r.security_id, security_code: r.security_code, security_name: r.security_name,
        opening_quantity: ZERO, opening_cost: ZERO, closing_quantity: ZERO, closing_cost: ZERO,
      });
    }
    return groups.get(key);
  };
  for (const h of opening) {
    const g = groupOf(h);
    g.opening_quantity = g.closing_quantity = D(h.quantity);
    g.opening_cost = g.closing_cost = D(h.cost);
  }
  const totals = { quantity_in: ZERO, quantity_out: ZERO, cost_in: ZERO, cost_out: ZERO, realized_gain: ZERO };
  const rows = moves.map(({ qty_effect: effect, quantity, cost_change: change, ...m }) => {
    const g = groupOf(m);
    const q = D(quantity);
    const cost = D(change);
    g.closing_quantity = g.closing_quantity.plus(q.times(effect));
    g.closing_cost = g.closing_cost.plus(cost);
    if (effect > 0) totals.quantity_in = totals.quantity_in.plus(q); else totals.quantity_out = totals.quantity_out.plus(q);
    if (cost.gt(0)) totals.cost_in = totals.cost_in.plus(cost); else totals.cost_out = totals.cost_out.plus(cost.neg());
    totals.realized_gain = totals.realized_gain.plus(D(m.realized_gain));
    return {
      ...m, quantity_in: f6(effect > 0 ? q : 0), quantity_out: f6(effect < 0 ? q : 0), cost_change: f4(cost), realized_gain: f4(m.realized_gain),
      quantity_balance: f6(g.closing_quantity), cost_balance: f4(g.closing_cost),
    };
  });
  return {
    columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('security_name', 'Security'), col('type_name', 'Type'),
      col('quantity_in', 'Quantity in', 'quantity'), col('quantity_out', 'Quantity out', 'quantity'), col('price', 'Price', 'price'),
      col('amount', 'Amount', 'money'), col('cost_change', 'Cost change', 'money'), col('realized_gain', 'Realized gain', 'money'),
      col('quantity_balance', 'Quantity balance', 'quantity'), col('cost_balance', 'Cost balance', 'money')],
    rows,
    groups: [...groups.values()].map((g) => ({
      ...g, opening_quantity: f6(g.opening_quantity), opening_cost: f4(g.opening_cost), closing_quantity: f6(g.closing_quantity), closing_cost: f4(g.closing_cost),
    })),
    totals: { quantity_in: f6(totals.quantity_in), quantity_out: f6(totals.quantity_out), cost_in: f4(totals.cost_in), cost_out: f4(totals.cost_out), realized_gain: f4(totals.realized_gain) },
  };
}

/**
 * Capital register: capital brought in and taken out, with running contributed capital per account.
 * Securities transferred in or out count at the value on the transaction (quantity x price).
 * @returns { columns, rows, groups, totals }
 *   rows   { txn_id, account_id, account_code, account_name, date, type_code, type_name, security_code, security_name,
 *            quantity, external_ref, narration, capital_in, capital_out, balance }
 *   totals { opening, capital_in, capital_out, closing }
 */
export async function capitalRegister(db, accountIds, from, to) {
  const accounts = await many(db, `
    select a.id as account_id, ${ACCOUNT_COLS},
      coalesce((select sum(cf.amount) from capital_flow cf where cf.account_id = a.id and cf.date < $2), 0) as opening
    from account a where a.id = any($1) order by a.id`, [accountIds, from]);
  const flows = await many(db, `
    select t.id as txn_id, cf.account_id, ${ACCOUNT_COLS}, cf.date, tt.code as type_code, tt.name as type_name, ${SECURITY_COLS},
      t.quantity, t.external_ref, t.narration, cf.amount
    from capital_flow cf
    join account a on a.id = cf.account_id
    left join txn t on t.id = cf.txn_id
    left join txn_type tt on tt.id = t.txn_type_id
    left join security s on s.id = t.security_id
    where cf.account_id = any($1) and cf.date between $2 and $3 and (t.id is null or t.status = 'posted')
    order by cf.account_id, cf.date, cf.id`, [accountIds, from, to]);
  const groups = new Map(accounts.map((a) => [a.account_id, { ...a, opening: D(a.opening), capital_in: ZERO, capital_out: ZERO, closing: D(a.opening) }]));
  const rows = flows.map(({ amount: raw, ...r }) => {
    const g = groups.get(r.account_id);
    const amount = D(raw);
    if (amount.gt(0)) g.capital_in = g.capital_in.plus(amount);
    else g.capital_out = g.capital_out.plus(amount.neg());
    g.closing = g.closing.plus(amount);
    return { ...r, capital_in: f4(amount.gt(0) ? amount : 0), capital_out: f4(amount.lt(0) ? amount.neg() : 0), balance: f4(g.closing) };
  });
  const list = [...groups.values()].map((g) => ({ ...g, opening: f4(g.opening), capital_in: f4(g.capital_in), capital_out: f4(g.capital_out), closing: f4(g.closing) }));
  return {
    columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'),
      col('narration', 'Narration'), col('capital_in', 'Capital in', 'money'), col('capital_out', 'Capital out', 'money'), col('balance', 'Contributed capital', 'money')],
    rows,
    groups: list,
    totals: { opening: f4(sumOf(list, 'opening')), capital_in: f4(sumOf(list, 'capital_in')), capital_out: f4(sumOf(list, 'capital_out')), closing: f4(sumOf(list, 'closing')) },
  };
}

/**
 * Open tax lots as of a date, each valued at the latest price on or before it.
 * @returns { columns, rows, totals }
 *   rows   { lot_id, account_id, account_code, account_name, security_id, security_code, security_name, side, open_txn_id,
 *            open_date, acquired_date, quantity_open, quantity, cost, cost_per_unit, price, price_date, market_value,
 *            unrealized_gain, holding_days, term } - quantity and cost are negative for short lots
 *   totals { cost, market_value, unrealized_gain, short_term_gain, long_term_gain }
 */
export async function openLots(db, accountIds, asOf, { securityId = null } = {}) {
  const lots = await many(db, `
    with lot as (
      select l.id as lot_id, l.account_id, l.security_id, l.side, l.open_txn_id, l.open_date, l.acquired_date, l.quantity_open, l.cost_per_unit,
        (case when l.side = 'short' then -1 else 1 end) * (l.quantity_open - coalesce(c.quantity, 0)) as quantity,
        (case when l.side = 'short' then -1 else 1 end) * (l.cost_total - coalesce(c.amount, 0)) as cost
      from tax_lot l
      left join lateral (
        select sum(c.quantity) as quantity, sum(case when l.side = 'short' then c.proceeds else c.cost end) as amount
        from lot_closure c where c.tax_lot_id = l.id and c.close_date <= $2) c on true
      where l.account_id = any($1) and l.open_date <= $2 and l.quantity_open - coalesce(c.quantity, 0) > 0
        and ($3::bigint is null or l.security_id = $3)
    ), px as (
      select distinct on (p.security_id) p.security_id, p.close, p.date from price p
      where p.date <= $2 and p.security_id in (select security_id from lot) order by p.security_id, p.date desc, p.id desc
    )
    select lot.*, ${ACCOUNT_COLS}, ${SECURITY_COLS}, s.multiplier, st.family, coalesce(ss.equity_oriented, false) as equity_oriented,
      px.close as price, px.date as price_date
    from lot
    join account a on a.id = lot.account_id
    join security s on s.id = lot.security_id
    join security_type st on st.id = s.security_type_id
    left join security_subtype ss on ss.id = s.security_subtype_id
    left join px on px.security_id = lot.security_id
    order by lot.account_id, s.name, lot.security_id, lot.acquired_date, lot.open_date, lot.lot_id`, [accountIds, asOf, securityId]);
  const thresholds = await termThresholds(db);
  const totals = { cost: ZERO, market_value: ZERO, unrealized_gain: ZERO, short_term_gain: ZERO, long_term_gain: ZERO };
  const rows = lots.map(({ multiplier, family, equity_oriented: equity, ...l }) => {
    const mult = ['future', 'option'].includes(family) && D(multiplier).gt(0) ? D(multiplier) : 1;
    const { market_value: mv, unrealized_gain: ug } = valuePosition(l.quantity, l.cost, l.price, mult);
    const holdingDays = daysBetween(l.acquired_date, asOf);
    const term = isLongTerm(l.acquired_date, asOf, equity ? thresholds.equity : thresholds.other) ? 'long' : 'short';
    totals.cost = totals.cost.plus(D(l.cost));
    totals.market_value = totals.market_value.plus(mv);
    totals.unrealized_gain = totals.unrealized_gain.plus(ug);
    totals[`${term}_term_gain`] = totals[`${term}_term_gain`].plus(ug);
    return { ...l, quantity: f6(l.quantity), cost: f4(l.cost), market_value: f4(mv), unrealized_gain: f4(ug), holding_days: holdingDays, term };
  });
  return {
    columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('acquired_date', 'Acquired', 'date'), col('open_date', 'Opened', 'date'),
      col('quantity', 'Quantity', 'quantity'), col('cost_per_unit', 'Cost per unit', 'price'), col('cost', 'Cost', 'money'), col('price', 'Price', 'price'),
      col('market_value', 'Market value', 'money'), col('unrealized_gain', 'Unrealized gain', 'money'), col('holding_days', 'Days held', 'integer'), col('term', 'Term')],
    rows,
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, f4(v)])),
  };
}

/**
 * Realized gains: one row per lot closure in the period.
 * @returns { columns, rows, totals }
 *   rows   { closure_id, close_txn_id, type_code, account_id, account_code, account_name, security_id, security_code,
 *            security_name, side, buy_date (acquisition date), open_date, sell_date, quantity, cost, proceeds, gain, holding_days, term }
 *   totals { cost, proceeds, gain, short_term_gain, long_term_gain }
 */
export async function realizedGains(db, accountIds, from, to, { securityId = null } = {}) {
  const rows = await many(db, `
    select c.id as closure_id, c.close_txn_id, tt.code as type_code, c.account_id, ${ACCOUNT_COLS}, c.security_id, ${SECURITY_COLS}, l.side,
      l.acquired_date as buy_date, l.open_date, c.close_date as sell_date, c.quantity, c.cost, c.proceeds, c.gain, c.holding_days, c.term
    from lot_closure c
    join tax_lot l on l.id = c.tax_lot_id
    join txn t on t.id = c.close_txn_id
    join txn_type tt on tt.id = t.txn_type_id
    join account a on a.id = c.account_id
    join security s on s.id = c.security_id
    where c.account_id = any($1) and c.close_date between $2 and $3 and ($4::bigint is null or c.security_id = $4)
    order by c.account_id, s.name, c.security_id, c.close_date, c.close_txn_id, l.acquired_date, c.id`, [accountIds, from, to, securityId]);
  const of = (term) => rows.filter((r) => r.term === term);
  return {
    columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('buy_date', 'Bought', 'date'), col('sell_date', 'Sold', 'date'),
      col('quantity', 'Quantity', 'quantity'), col('cost', 'Cost', 'money'), col('proceeds', 'Proceeds', 'money'), col('gain', 'Gain', 'money'),
      col('holding_days', 'Days held', 'integer'), col('term', 'Term')],
    rows,
    totals: {
      cost: f4(sumOf(rows, 'cost')), proceeds: f4(sumOf(rows, 'proceeds')), gain: f4(sumOf(rows, 'gain')),
      short_term_gain: f4(sumOf(of('short'), 'gain')), long_term_gain: f4(sumOf(of('long'), 'gain')),
    },
  };
}

/** Ledger balances per ledger account: [{ code, name, kind, debit, credit }] summed over a date window. */
function ledgerSums(db, accountIds, from, to) {
  return many(db, `
    select la.code, la.name, la.kind, coalesce(sum(le.debit), 0) as debit, coalesce(sum(le.credit), 0) as credit
    from ledger_account la
    left join ledger_entry le on le.ledger_account_id = la.id and le.account_id = any($1)
      and ($2::date is null or le.date >= $2) and le.date <= $3
    group by la.id, la.code, la.name, la.kind order by la.id`, [accountIds, from, to]);
}

const DEBIT_KINDS = ['asset', 'expense'];
/** Balance in the account's natural direction (assets and expenses are debit balances). */
const natural = (r) => (DEBIT_KINDS.includes(r.kind) ? D(r.debit).minus(D(r.credit)) : D(r.credit).minus(D(r.debit)));

/**
 * Trial balance as of a date. Total debits always equal total credits.
 * @returns { columns, rows: [{ code, name, kind, debit, credit }], totals: { debit, credit, difference } }
 */
export async function trialBalance(db, accountIds, asOf) {
  const rows = (await ledgerSums(db, accountIds, null, asOf)).map((r) => {
    const net = D(r.debit).minus(D(r.credit));
    return { code: r.code, name: r.name, kind: r.kind, debit: f4(net.gt(0) ? net : 0), credit: f4(net.lt(0) ? net.neg() : 0) };
  }).filter((r) => !D(r.debit).isZero() || !D(r.credit).isZero());
  const debit = sumOf(rows, 'debit');
  const credit = sumOf(rows, 'credit');
  return {
    columns: [col('code', 'Code'), col('name', 'Ledger account'), col('kind', 'Kind'), col('debit', 'Debit', 'money'), col('credit', 'Credit', 'money')],
    rows,
    totals: { debit: f4(debit), credit: f4(credit), difference: f4(debit.minus(credit)) },
  };
}

/**
 * Profit and loss for a period, from the income and expense ledger accounts.
 * @returns { columns, rows: [{ section: 'income' | 'expense', code, name, amount }], totals: { income, expenses, net_profit } }
 */
export async function profitLoss(db, accountIds, from, to) {
  const rows = (await ledgerSums(db, accountIds, from, to))
    .filter((r) => ['income', 'expense'].includes(r.kind))
    .map((r) => ({ section: r.kind, code: r.code, name: r.name, amount: f4(natural(r)) }))
    .filter((r) => !D(r.amount).isZero());
  const income = sumOf(rows.filter((r) => r.section === 'income'), 'amount');
  const expenses = sumOf(rows.filter((r) => r.section === 'expense'), 'amount');
  return {
    columns: [col('section', 'Section'), col('name', 'Ledger account'), col('amount', 'Amount', 'money')],
    rows,
    totals: { income: f4(income), expenses: f4(expenses), net_profit: f4(income.minus(expenses)) },
  };
}

/**
 * Balance sheet as of a date: investments at cost, with their market value as a memo.
 * @returns { columns, rows: [{ section: 'asset' | 'liability' | 'capital', code, name, amount }], memo, totals }
 *   The capital section ends with SURPLUS (income less expenses to date).
 *   totals { assets, liabilities, capital, surplus, liabilities_and_capital, difference }
 *   memo   { investments_at_cost, investments_market_value, unrealized_gain }
 */
export async function balanceSheet(db, accountIds, asOf) {
  const sums = await ledgerSums(db, accountIds, null, asOf);
  const rows = sums.filter((r) => ['asset', 'liability', 'capital'].includes(r.kind))
    .map((r) => ({ section: r.kind, code: r.code, name: r.name, amount: f4(natural(r)) }))
    .filter((r) => !D(r.amount).isZero());
  const surplus = sums.filter((r) => r.kind === 'income').reduce((s, r) => s.plus(natural(r)), ZERO)
    .minus(sums.filter((r) => r.kind === 'expense').reduce((s, r) => s.plus(natural(r)), ZERO));
  rows.push({ section: 'capital', code: 'SURPLUS', name: 'Accumulated surplus', amount: f4(surplus) });
  const section = (name) => sumOf(rows.filter((r) => r.section === name), 'amount');
  const holdings = await holdingsAsOf(db, accountIds, asOf);
  const cost = sumOf(holdings, 'cost');
  const marketValue = sumOf(holdings, 'market_value');
  const assets = section('asset');
  const liabilities = section('liability');
  const capital = section('capital');
  return {
    columns: [col('section', 'Section'), col('name', 'Ledger account'), col('amount', 'Amount', 'money')],
    rows,
    memo: { investments_at_cost: f4(cost), investments_market_value: f4(marketValue), unrealized_gain: f4(marketValue.minus(cost)) },
    totals: {
      assets: f4(assets), liabilities: f4(liabilities), capital: f4(capital.minus(surplus)), surplus: f4(surplus),
      liabilities_and_capital: f4(liabilities.plus(capital)), difference: f4(assets.minus(liabilities).minus(capital)),
    },
  };
}

/**
 * Income transactions in a period.
 * @param kind 'dividend' | 'interest' | 'other' | null for all
 * @returns { columns, rows, totals }
 *   rows   { txn_id, account_id, account_code, account_name, date, kind, type_code, type_name, security_id, security_code,
 *            security_name, quantity, gross, tds, charges, net, narration }
 *   totals { gross, tds, charges, net, by_kind: { dividend, interest, other } (gross) }
 */
export async function income(db, accountIds, from, to, kind = null) {
  const rows = await many(db, `
    select t.id as txn_id, t.account_id, ${ACCOUNT_COLS}, t.trade_date as date, tt.income_kind as kind, tt.code as type_code, tt.name as type_name,
      t.security_id, ${SECURITY_COLS}, t.quantity, t.gross_amount as gross, t.taxes as tds, t.brokerage + t.other_charges as charges,
      t.gross_amount - t.taxes - t.brokerage - t.other_charges as net, t.narration
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id left join security s on s.id = t.security_id
    where t.account_id = any($1) and t.status = 'posted' and tt.income_kind is not null
      and ($4::text is null or tt.income_kind = $4) and t.trade_date between $2 and $3
    order by t.trade_date, t.id`, [accountIds, from, to, kind || null]);
  const byKind = {};
  for (const k of ['dividend', 'interest', 'other']) byKind[k] = f4(sumOf(rows.filter((r) => r.kind === k), 'gross'));
  return {
    columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'),
      col('gross', 'Gross', 'money'), col('tds', 'Tax deducted', 'money'), col('charges', 'Charges', 'money'), col('net', 'Net', 'money'), col('narration', 'Narration')],
    rows,
    totals: { gross: f4(sumOf(rows, 'gross')), tds: f4(sumOf(rows, 'tds')), charges: f4(sumOf(rows, 'charges')), net: f4(sumOf(rows, 'net')), by_kind: byKind },
  };
}

/**
 * Expense and fee transactions in a period.
 * @returns { columns, rows, totals }
 *   rows   { txn_id, account_id, account_code, account_name, date, kind, type_code, type_name, amount, taxes, total, narration }
 *   totals { amount, taxes, total, by_kind: { management_fee, performance_fee, custody, brokerage, tax, other } (total) }
 */
export async function expenses(db, accountIds, from, to) {
  const rows = await many(db, `
    select t.id as txn_id, t.account_id, ${ACCOUNT_COLS}, t.trade_date as date, tt.expense_kind as kind, tt.code as type_code, tt.name as type_name,
      t.gross_amount as amount, t.taxes, t.gross_amount + t.brokerage + t.taxes + t.other_charges as total, t.external_ref, t.narration
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id
    where t.account_id = any($1) and t.status = 'posted' and tt.expense_kind is not null and t.trade_date between $2 and $3
    order by t.trade_date, t.id`, [accountIds, from, to]);
  const byKind = {};
  for (const k of ['management_fee', 'performance_fee', 'custody', 'brokerage', 'tax', 'other']) byKind[k] = f4(sumOf(rows.filter((r) => r.kind === k), 'total'));
  return {
    columns: [col('date', 'Date', 'date'), col('account_code', 'Account'), col('type_name', 'Type'), col('amount', 'Amount', 'money'),
      col('taxes', 'Taxes', 'money'), col('total', 'Total', 'money'), col('narration', 'Narration')],
    rows,
    totals: { amount: f4(sumOf(rows, 'amount')), taxes: f4(sumOf(rows, 'taxes')), total: f4(sumOf(rows, 'total')), by_kind: byKind },
  };
}
