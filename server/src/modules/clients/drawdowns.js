// Committed capital: drawdown notices, the amounts they call from each account, receipts and ageing.
import { insert, many, one } from '../../db.js';
import { badRequest, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { D, formatInr, money, sum } from '../../lib/money.js';

export const AGEING_BUCKETS = ['0-30', '31-60', '61-90', '90+'];

/** Bucket for a number of days past the drawdown date. */
export const ageingBucket = (days) => (days <= 30 ? '0-30' : days <= 60 ? '31-60' : days <= 90 ? '61-90' : '90+');

/** Total committed by an account on or before `asOf` (all commitments when omitted), as a decimal string. */
export async function totalCommitment(db, accountId, asOf = null) {
  const row = await one(db, 'select coalesce(sum(amount), 0) as total from commitment where account_id = $1 and ($2::date is null or date <= $2::date)', [accountId, asOf]);
  return money(row.total);
}

/**
 * Create the drawdown_payment rows of a drawdown: one per covered account that is not closed,
 * for (commitments dated on or before the drawdown date) x pct / 100. Accounts that already
 * have a row, or have nothing committed, are skipped. Call inside a transaction.
 */
export async function generateDrawdownPayments(db, drawdownId, user = null) {
  const drawdown = await one(db, 'select * from drawdown where id = $1 for update', [Number(drawdownId) || 0]);
  if (!drawdown) throw notFound('Drawdown');
  const accounts = await many(
    db,
    `select a.id, a.code,
            (select coalesce(sum(c.amount), 0) from commitment c where c.account_id = a.id and c.date <= $2::date) as committed,
            exists (select 1 from drawdown_payment p where p.drawdown_id = $3 and p.account_id = a.id) as has_row
     from account a
     where a.status <> 'closed' and ${drawdown.scope_kind === 'strategy' ? 'a.strategy_id = $1' : 'a.id = $1'}
     order by a.id`,
    [drawdown.scope_id, drawdown.date, drawdown.id],
  );
  const payments = [];
  let skippedExisting = 0;
  let skippedNoCommitment = 0;
  for (const a of accounts) {
    if (a.has_row) skippedExisting++;
    else if (!D(a.committed).gt(0)) skippedNoCommitment++;
    else {
      payments.push(await insert(db, 'drawdown_payment', {
        drawdown_id: drawdown.id, account_id: a.id, amount_due: money(D(a.committed).times(drawdown.pct).div(100)),
        created_by: user?.id ?? null, updated_by: user?.id ?? null,
      }));
    }
  }
  const summary = { created: payments.length, skipped_existing: skippedExisting, skipped_no_commitment: skippedNoCommitment };
  if (payments.length) await audit(db, user, 'drawdown', drawdown.id, 'generate', null, summary);
  return { ...summary, payments };
}

/** Record money received against a drawdown payment. The total received cannot exceed the amount due. */
export async function receiveDrawdownPayment(db, paymentId, { amount, paid_date }, user = null) {
  const payment = await one(db, 'select * from drawdown_payment where id = $1 for update', [Number(paymentId) || 0]);
  if (!payment) throw notFound('Drawdown payment');
  if (!D(amount).gt(0)) throw badRequest('The amount must be greater than zero', [{ path: 'amount', message: 'Must be greater than zero' }]);
  const paid = D(payment.amount_paid).plus(amount);
  if (paid.gt(payment.amount_due)) {
    throw rule(`Only ${formatInr(D(payment.amount_due).minus(payment.amount_paid))} is still due on this drawdown`);
  }
  const updated = await one(
    db,
    'update drawdown_payment set amount_paid = $2, paid_date = $3, updated_at = now(), updated_by = $4 where id = $1 returning *',
    [payment.id, money(paid), paid_date, user?.id ?? null],
  );
  await audit(db, user, 'drawdown_payment', payment.id, 'receive', payment, updated);
  return updated;
}

/**
 * Unpaid drawdown balances as of a date, by how many days have passed since the drawdown date.
 * Drawdowns dated after `asOf` are not yet due and are left out. `accountIds` (optional) limits
 * the accounts. Balances are today's: receipts are not rolled back to `asOf`.
 */
export async function drawdownAgeing(db, asOf, accountIds = null) {
  const rows = await many(
    db,
    `select p.id as drawdown_payment_id, p.drawdown_id, d.date as drawdown_date, d.purpose, p.account_id,
            a.code as account_code, a.name as account_name, p.amount_due, p.amount_paid,
            (p.amount_due - p.amount_paid) as balance, ($1::date - d.date) as days_past
     from drawdown_payment p
     join drawdown d on d.id = p.drawdown_id
     join account a on a.id = p.account_id
     where p.amount_due > p.amount_paid and d.date <= $1::date
       and ($2::bigint[] is null or p.account_id = any($2::bigint[]))
     order by d.date, a.code, p.id`,
    [asOf, accountIds],
  );
  const totals = Object.fromEntries(AGEING_BUCKETS.map((b) => [b, D(0)]));
  for (const r of rows) {
    r.bucket = ageingBucket(r.days_past);
    totals[r.bucket] = totals[r.bucket].plus(r.balance);
  }
  return {
    as_of: asOf,
    rows,
    totals: { ...Object.fromEntries(AGEING_BUCKETS.map((b) => [b, money(totals[b])])), total: money(sum(rows.map((r) => r.balance))) },
  };
}
