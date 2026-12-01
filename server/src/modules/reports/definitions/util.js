// Small helpers shared by the core report definitions.

import { many } from '../../../db.js';
import { D, ZERO } from '../../../lib/money.js';
import { formatDate } from '../format.js';

export const col = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
/** A gain/loss or flow column: the screen colours it by sign. */
export const signed = (key, label, type = 'money') => ({ key, label, type, signed: true });

export const f2 = (v) => D(v).toFixed(2);
export const f4 = (v) => D(v).toFixed(4);
export const f6 = (v) => D(v).toFixed(6);
export const sumBy = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key])), ZERO);
/** part as a percentage of whole (4 dp), or null when the whole is zero. */
export const pctOf = (part, whole) => (D(whole).isZero() ? null : D(part).div(D(whole)).times(100).toFixed(4));

export const AS_OF = { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' };
export const TO = { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' };
export const FROM_MONTH = { name: 'from', label: 'From', type: 'date', required: true, default: 'month_start' };
export const FROM_FY = { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' };

export const asOfLine = (d) => `As of ${formatDate(d)}`;
export const periodLine = (from, to) => `${formatDate(from)} to ${formatDate(to)}`;
export const options = (...pairs) => pairs.map(([value, label]) => ({ value, label }));
export const humanize = (s) => (s ? String(s).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : '');

/** Group rows by a key function, keeping first-seen order: Map(key -> rows). */
export function groupBy(rows, keyOf) {
  const out = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
}

/** Who each account belongs to and how it is serviced. */
export function accountInfo(db, accountIds) {
  return many(db, `
    select a.id as account_id, a.code as account_code, a.name as account_name, a.service_type, a.status, a.inception_date, a.closed_date,
      a.kyc_status, a.risk_profile, o.id as owner_id, o.code as owner_code, o.name as owner_name,
      g.id as family_group_id, g.code as family_group_code, g.name as family_group,
      s.id as strategy_id, s.name as strategy, rm.id as relationship_manager_id, rm.name as relationship_manager,
      d.id as distributor_id, d.name as distributor
    from account a
    join owner o on o.id = a.owner_id
    join family_group g on g.id = o.family_group_id
    left join strategy s on s.id = a.strategy_id
    left join staff rm on rm.id = g.relationship_manager_id
    left join distributor d on d.id = a.distributor_id
    where a.id = any($1)
    order by g.name, o.name, a.code`, [accountIds]);
}
