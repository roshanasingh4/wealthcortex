// Test factories for corporate actions and processing (used only by *.test.js files).

import { insert, query } from '../../db.js';

const db = { query };

/** An approved corporate action, ready to apply. Pass status: 'draft' / approval_status: 'pending' for an unapproved one. */
export const makeCorporateAction = (o = {}) => insert(db, 'corporate_action', { status: 'approved', approval_status: 'approved', ...o });

/** Open lots of an account in a security, oldest first: quantity, cost, cost per unit and both dates as stored. */
export async function openLotsOf(accountId, securityId) {
  const { rows } = await query(`
    select quantity_remaining as quantity, cost_remaining as cost, cost_per_unit, acquired_date, open_date
    from tax_lot where account_id = $1 and security_id = $2 and quantity_remaining > 0
    order by acquired_date, open_date, open_txn_id, id`, [accountId, securityId]);
  return rows;
}

/** Cash balance of an account from posted transactions. */
export async function cashOf(accountId) {
  const { rows } = await query("select coalesce(sum(net_amount), 0)::numeric(20,4)::text as cash from txn where account_id = $1 and status = 'posted'", [accountId]);
  return rows[0].cash;
}

/** Net ledger balance per account code (debit positive), zero balances left out. */
export async function ledgerBalances(accountId) {
  const { rows } = await query(`
    select la.code, sum(le.debit - le.credit)::numeric(20,4)::text as net
    from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
    where le.account_id = $1 group by la.code having sum(le.debit - le.credit) <> 0`, [accountId]);
  return Object.fromEntries(rows.map((r) => [r.code, r.net]));
}
