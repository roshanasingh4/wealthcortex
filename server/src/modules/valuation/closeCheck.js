// Refuses to close an account that still has something in it. Registered in the clients module's `closeChecks`
// by this module's register(); runs inside the closing transaction, before anything is written.

import { many, one } from '../../db.js';
import { rule } from '../../http.js';
import { D, formatInr } from '../../lib/money.js';

const plural = (n, one_, many_ = `${one_}s`) => `${n} ${n === 1 ? one_ : many_}`;
const tableExists = async (db, table) => Boolean((await one(db, 'select to_regclass($1) as t', [`public.${table}`]))?.t);

/**
 * What is left in an account, as phrases for a message: open positions, a cash balance that is not zero, orders
 * that are still open and fee invoices not yet posted. The orders and fees tables are read only when those modules
 * are installed. Positions and cash are current (everything posted, whatever its date).
 * @returns string[] (empty when the account can be closed)
 */
export async function accountLeftovers(db, accountId) {
  const left = [];
  const held = await many(db, `
    select s.code, s.name from tax_lot l join security s on s.id = l.security_id
    where l.account_id = $1 and l.quantity_remaining > 0 group by s.id, s.code, s.name order by s.code`, [accountId]);
  if (held.length) {
    const names = held.slice(0, 3).map((h) => h.code).join(', ');
    left.push(`${plural(held.length, 'holding')} (${names}${held.length > 3 ? ` and ${held.length - 3} more` : ''})`);
  }
  const cash = D((await one(db, "select coalesce(sum(net_amount), 0) as balance from txn where account_id = $1 and status = 'posted'", [accountId])).balance);
  if (!cash.toDecimalPlaces(2).isZero()) left.push(`a cash balance of ${formatInr(cash)}`);
  if (await tableExists(db, 'trade_order')) {
    const { n } = await one(db, "select count(*)::int as n from trade_order where account_id = $1 and status in ('draft', 'verified', 'blocked', 'sent', 'part_filled')", [accountId]);
    if (n) left.push(plural(n, 'open order'));
  }
  if (await tableExists(db, 'invoice')) {
    const { n } = await one(db, "select count(*)::int as n from invoice where account_id = $1 and status in ('draft', 'approved')", [accountId]);
    if (n) left.push(`${plural(n, 'fee invoice')} not yet posted`);
  }
  return left;
}

/** The close check itself: a 422 naming what is left. */
export async function closeCheck(db, account) {
  const left = await accountLeftovers(db, account.id);
  if (!left.length) return;
  const list = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left[left.length - 1]}` : left[0];
  throw rule(`Account ${account.code} cannot be closed: it still has ${list}. Sell or transfer out the holdings, withdraw the cash, cancel the orders and post or cancel the invoices first`);
}
