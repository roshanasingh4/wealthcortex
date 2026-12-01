// Operations reports: things somebody needs to fix.

import { many } from '../../../db.js';
import { D } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { findStalePrices, STALE_AFTER_DAYS } from '../../securities/prices.js';
import { cashBalance, holdingsAsOf } from '../../valuation/service.js';
import { AS_OF, asOfLine, col, f4, FROM_MONTH, groupBy, periodLine, signed, sumBy, TO } from './util.js';

registerReport({
  code: 'missing-prices',
  name: 'Missing prices',
  category: 'Operations',
  description: 'Held securities with no price, or a price more than a few days old.',
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const held = groupBy(await holdingsAsOf(db, accountIds, params.as_of), (h) => h.security_id);
    const stale = await findStalePrices(db, params.as_of, [...held.keys()]);
    const rows = stale.map((s) => {
      const list = held.get(s.id) ?? [];
      return { ...s, family: s.family, accounts: list.length, quantity: sumBy(list, 'quantity').toFixed(6), market_value: f4(sumBy(list, 'market_value')) };
    }).sort((a, b) => D(b.market_value).cmp(D(a.market_value)) || a.name.localeCompare(b.name));
    return {
      title: 'Missing prices',
      subtitle: asOfLine(params.as_of),
      columns: [col('code', 'Code'), col('name', 'Security'), col('isin', 'ISIN'), col('family', 'Family'), col('last_price_date', 'Last price date', 'date'),
        col('last_close', 'Last price', 'price'), col('days_stale', 'Days old', 'integer'), col('accounts', 'Accounts holding', 'integer'), col('quantity', 'Quantity held', 'quantity'),
        col('market_value', 'Value carried', 'money')],
      rows,
      totals: { name: `${rows.length} securit${rows.length === 1 ? 'y' : 'ies'}`, market_value: f4(sumBy(rows, 'market_value')) },
      notes: [`A price is stale when it is more than ${STALE_AFTER_DAYS} days old. Value carried is at the last price, or at cost when there is none.`],
    };
  },
});

registerReport({
  code: 'negative-cash',
  name: 'Accounts with negative cash',
  category: 'Operations',
  description: 'Accounts whose bank balance is below zero on the date.',
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const negative = (await cashBalance(db, accountIds, params.as_of)).filter((c) => D(c.balance).lt(0));
    const info = new Map((await many(db, `
      select a.id, a.code as account_code, a.name as account_name, a.status, o.name as owner_name, s.name as strategy,
        (select max(t.trade_date) from txn t where t.account_id = a.id and t.status = 'posted' and t.net_amount <> 0 and t.trade_date <= $2) as last_movement
      from account a join owner o on o.id = a.owner_id left join strategy s on s.id = a.strategy_id where a.id = any($1)`,
    [negative.map((c) => c.account_id), params.as_of])).map((a) => [a.id, a]));
    const rows = negative.map((c) => ({ ...info.get(c.account_id), balance: f4(c.balance) })).sort((a, b) => D(a.balance).cmp(D(b.balance)));
    return {
      title: 'Accounts with negative cash',
      subtitle: asOfLine(params.as_of),
      columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('owner_name', 'Owner'), col('strategy', 'Strategy'), col('last_movement', 'Last cash movement', 'date'),
        signed('balance', 'Cash balance')],
      rows,
      totals: { account_name: `${rows.length} account${rows.length === 1 ? '' : 's'}`, balance: f4(sumBy(rows, 'balance')) },
    };
  },
});

registerReport({
  code: 'reversed-transactions',
  name: 'Audit of reversed transactions',
  category: 'Operations',
  description: 'Transactions that were reversed or amended: what, when, by whom and why.',
  roles: ['operations', 'checker', 'compliance'],
  params: [FROM_MONTH, TO],
  async run(db, { accountIds, params }) {
    const rows = await many(db, `
      select t.id as txn_id, t.trade_date as date, a.code as account_code, tt.name as type_name, s.name as security_name, t.quantity, t.gross_amount, t.net_amount,
        t.reversed_by_txn_id, al.at::date as reversed_on, coalesce(u.name, 'System') as reversed_by,
        case when al.action = 'amend' then 'Amended' else 'Reversed' end as action, al.after ->> 'reason' as reason
      from txn t
      join txn_type tt on tt.id = t.txn_type_id
      join account a on a.id = t.account_id
      left join security s on s.id = t.security_id
      left join lateral (
        select l.* from audit_log l where l.entity = 'txn' and l.entity_id = t.id and l.action in ('reverse', 'amend') order by l.id desc limit 1) al on true
      left join app_user u on u.id = al.user_id
      where t.account_id = any($1) and t.status = 'reversed' and t.reverses_txn_id is null and t.trade_date between $2 and $3
      order by t.trade_date, t.id`, [accountIds, params.from, params.to]);
    return {
      title: 'Audit of reversed transactions',
      subtitle: `Trade dates ${periodLine(params.from, params.to)}`,
      columns: [col('date', 'Trade date', 'date'), col('txn_id', 'Transaction', 'text'), col('account_code', 'Account'), col('type_name', 'Type'), col('security_name', 'Security'),
        col('quantity', 'Quantity', 'quantity'), col('gross_amount', 'Gross amount', 'money'), signed('net_amount', 'Net cash'), col('action', 'Action'),
        col('reversed_on', 'Reversed on', 'date'), col('reversed_by', 'By'), col('reason', 'Reason')],
      rows: rows.map((r) => ({ ...r, txn_id: String(r.txn_id), quantity: D(r.quantity).isZero() ? null : r.quantity })),
      totals: { type_name: `${rows.length} transaction${rows.length === 1 ? '' : 's'}`, gross_amount: f4(sumBy(rows, 'gross_amount')) },
      notes: ['Lists the original transaction; each has a mirror entry on the same trade date that cancels it.'],
    };
  },
});
