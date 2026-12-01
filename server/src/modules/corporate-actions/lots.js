// Read-only lot queries shared by the corporate action service and the accrual code.

import { many } from '../../db.js';

/**
 * Open long lots of one security at the close of `asOf`, oldest first, grouped by account.
 * Exact for any past date: closures after the date are ignored.
 * @returns Map(account_id -> [{ lot_id, account_id, quantity, cost, acquired_date, open_date }])
 */
export async function lotsAsOf(db, securityId, asOf, accountIds = null) {
  const rows = await many(db, `
    select l.id as lot_id, l.account_id, l.acquired_date, l.open_date,
           (l.quantity_open - coalesce(c.quantity, 0))::numeric(24,6)::text as quantity,
           (l.cost_total - coalesce(c.cost, 0))::numeric(20,4)::text as cost
    from tax_lot l
    left join lateral (
      select sum(c.quantity) as quantity, sum(c.cost) as cost from lot_closure c where c.tax_lot_id = l.id and c.close_date <= $2
    ) c on true
    where l.security_id = $1 and l.side = 'long' and l.open_date <= $2 and l.quantity_open - coalesce(c.quantity, 0) > 0
      and ($3::bigint[] is null or l.account_id = any($3::bigint[]))
    order by l.account_id, l.acquired_date, l.open_date, l.open_txn_id, l.id`, [securityId, asOf, accountIds]);
  const byAccount = new Map();
  for (const r of rows) {
    if (!byAccount.has(r.account_id)) byAccount.set(r.account_id, []);
    byAccount.get(r.account_id).push(r);
  }
  return byAccount;
}

/** The security fields the corporate action and accrual rules need, or null. */
export async function securityInfo(db, id) {
  if (!id) return null;
  const { rows } = await db.query(`
    select s.id, s.code, s.name, s.isin, s.active, s.approval_status, s.face_value, s.coupon_rate, s.coupon_frequency, s.day_count, s.issue_date,
           s.maturity_date, s.redemption_value, s.fund_option, st.family
    from security s join security_type st on st.id = s.security_type_id where s.id = $1`, [id]);
  return rows[0] ?? null;
}
