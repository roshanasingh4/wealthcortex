// Exposure reports: allocation by any classification, concentration, and what is settled against what is only traded.

import { many } from '../../../db.js';
import { D, ZERO } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { cashBalance, holdingsAsOf } from '../../valuation/service.js';
import { mergeBySecurity, positionLines } from './appraisal.js';
import { AS_OF, asOfLine, col, f4, f6, groupBy, pctOf, signed, sumBy } from './util.js';

// ---- allocation by a classification dimension ----

/** The dimension to group by: the one asked for, else the first one defined. Null when there is none. */
async function pickDimension(db, id) {
  const rows = await many(db, id ? 'select id, code, name from dimension where id = $1' : 'select id, code, name from dimension order by id limit 1', id ? [id] : []);
  return rows[0] ?? null;
}

/** The value of a dimension each security carried on a date (latest valid_from on or before it): Map(security_id -> { code, name }). */
async function dimensionValues(db, dimensionId, securityIds, asOf) {
  if (!securityIds.length) return new Map();
  const rows = await many(db, `
    select distinct on (sdv.security_id) sdv.security_id, dv.code, dv.name
    from security_dimension_value sdv join dimension_value dv on dv.id = sdv.dimension_value_id
    where sdv.dimension_id = $1 and sdv.security_id = any($2) and sdv.valid_from <= $3
    order by sdv.security_id, sdv.valid_from desc, sdv.id desc`, [dimensionId, securityIds, asOf]);
  return new Map(rows.map((r) => [r.security_id, r]));
}

registerReport({
  code: 'allocation-by-classification',
  name: 'Allocation by classification',
  category: 'Appraisal',
  description: 'Holdings grouped by any classification kept on securities (market-cap bucket, rating band, theme, ...), as it stood on the date, with weights and the holdings under each value.',
  splittable: true,
  params: [AS_OF,
    { name: 'dimension_id', label: 'Classification', type: 'ref', resource: 'dimensions', help: 'Left empty, the first classification defined is used' },
    { name: 'detail', label: 'List the holdings', type: 'boolean', default: true }],
  async run(db, { accountIds, params }) {
    const dimension = await pickDimension(db, params.dimension_id);
    const { rows: lines, net } = await positionLines(db, accountIds, params.as_of);
    const merged = mergeBySecurity(lines);
    const values = dimension ? await dimensionValues(db, dimension.id, merged.filter((r) => !r.synthetic).map((r) => r.security_id), params.as_of) : new Map();
    const bucketOf = (r) => (r.synthetic ? 'Cash and other net assets' : values.get(r.security_id)?.name ?? 'Not classified');
    const rank = (name) => (name === 'Cash and other net assets' ? 2 : name === 'Not classified' ? 1 : 0);
    const groups = [...groupBy(merged, bucketOf).entries()]
      .map(([name, list]) => ({ name, list, value: sumBy(list, 'value') }))
      .sort((a, b) => rank(a.name) - rank(b.name) || b.value.cmp(a.value) || a.name.localeCompare(b.name));
    const summary = groups.map((g) => ({
      name: g.name, holdings: g.list.filter((r) => !r.synthetic).length, cost: f4(sumBy(g.list, 'cost')), value: f4(g.value),
      unrealized_gain: f4(sumBy(g.list, 'unrealized_gain')), weight_pct: pctOf(g.value, net),
    }));
    const label = dimension?.name ?? 'Classification';
    const sections = [{
      title: `By ${label.toLowerCase()}`,
      columns: [col('name', label), col('holdings', 'Holdings', 'integer'), col('cost', 'Cost', 'money'), col('value', 'Value', 'money'),
        signed('unrealized_gain', 'Unrealized gain'), col('weight_pct', 'Weight', 'percent')],
      rows: summary,
      totals: { name: 'Net value', holdings: summary.reduce((n, r) => n + r.holdings, 0), cost: f4(sumBy(summary, 'cost')), value: f4(net),
        unrealized_gain: f4(sumBy(summary, 'unrealized_gain')), weight_pct: net.isZero() ? null : '100.0000' },
    }];
    if (params.detail) {
      const rows = [];
      for (const g of groups) {
        rows.push({ _style: 'heading', security_name: g.name });
        const items = [...g.list].sort((a, b) => D(b.value).cmp(D(a.value)) || a.security_name.localeCompare(b.security_name));
        for (const r of items) rows.push({ ...r, weight_pct: pctOf(r.value, net) });
        rows.push({ _style: 'subtotal', security_name: `Total ${g.name.toLowerCase()}`, cost: f4(sumBy(items, 'cost')), value: f4(g.value), unrealized_gain: f4(sumBy(items, 'unrealized_gain')), weight_pct: pctOf(g.value, net) });
      }
      sections.push({
        title: 'Holdings',
        columns: [col('security_name', 'Security'), col('isin', 'ISIN'), col('quantity', 'Quantity', 'quantity'), col('cost', 'Cost', 'money'), col('value', 'Value', 'money'),
          signed('unrealized_gain', 'Unrealized gain'), col('weight_pct', 'Weight', 'percent')],
        rows,
        totals: { security_name: 'Net value', cost: f4(sumBy(merged, 'cost')), value: f4(net), unrealized_gain: f4(sumBy(merged, 'unrealized_gain')), weight_pct: net.isZero() ? null : '100.0000' },
      });
    }
    return {
      title: `Allocation by ${label.toLowerCase()}`,
      subtitle: asOfLine(params.as_of),
      sections,
      notes: [
        dimension
          ? `Each security is shown under the ${label.toLowerCase()} it carried on the date. Value is market value plus accrued income; weight is the share of net value.`
          : 'No classification has been defined yet. Add one under Reference, then give securities a value for it.',
      ],
    };
  },
});

// ---- concentration ----

/**
 * Concentration measures over a list of values (Decimals or strings), largest first inside.
 *   shares are of the total of the values given
 *   hhi = sum of squared shares (1 = one holding, 1/n = n equal holdings); effective_number = 1 / hhi
 * @returns { count, largest_pct, top5_pct, top10_pct, hhi, effective_number } as strings (4 places), nulls when the total is not positive
 */
export function concentrationMeasures(values) {
  const list = values.map((v) => D(v)).filter((v) => v.gt(0)).sort((a, b) => b.cmp(a));
  const total = list.reduce((s, v) => s.plus(v), ZERO);
  if (!total.gt(0)) return { count: list.length, largest_pct: null, top5_pct: null, top10_pct: null, hhi: null, effective_number: null };
  const top = (n) => list.slice(0, n).reduce((s, v) => s.plus(v), ZERO).div(total).times(100).toFixed(4);
  const hhi = list.reduce((s, v) => s.plus(v.div(total).pow(2)), ZERO);
  return { count: list.length, largest_pct: top(1), top5_pct: top(5), top10_pct: top(10), hhi: hhi.toFixed(4), effective_number: D(1).div(hhi).toFixed(4) };
}

registerReport({
  code: 'concentration',
  name: 'Concentration',
  category: 'Appraisal',
  description: 'How much of the portfolio sits in its largest holdings and issuers: weights with a running total, holdings above a limit, and standard concentration measures.',
  splittable: true,
  params: [AS_OF,
    { name: 'top_n', label: 'Rows', type: 'integer', required: true, default: 20, min: 1, max: 500 },
    { name: 'limit_pct', label: 'Flag weights above (%)', type: 'decimal', required: true, default: '10' }],
  async run(db, { accountIds, params }) {
    const { rows: lines, net } = await positionLines(db, accountIds, params.as_of);
    const held = mergeBySecurity(lines).filter((r) => !r.synthetic && D(r.value).gt(0)).sort((a, b) => D(b.value).cmp(D(a.value)) || a.security_name.localeCompare(b.security_name));
    const invested = sumBy(held, 'value');
    const limit = D(params.limit_pct);
    const over = (pct) => (pct !== null && D(pct).gt(limit) ? 'Above limit' : '');
    let running = ZERO;
    const ranked = held.map((r, i) => {
      running = running.plus(D(r.value));
      const weight = pctOf(r.value, net);
      return { rank: i + 1, security_name: r.security_name, isin: r.isin, asset_class: r.asset_class, value: f4(r.value), weight_pct: weight, cumulative_pct: pctOf(running, net), flag: over(weight) };
    });
    const issuerNames = new Map((held.length ? await many(db, `
      select s.id, i.name from security s join issuer i on i.id = s.issuer_id where s.id = any($1)`, [held.map((r) => r.security_id)]) : []).map((r) => [r.id, r.name]));
    const issuers = [...groupBy(held, (r) => issuerNames.get(r.security_id) ?? r.security_name).entries()]
      .map(([issuer, list]) => ({ issuer, securities: list.length, value: sumBy(list, 'value') }))
      .sort((a, b) => b.value.cmp(a.value) || a.issuer.localeCompare(b.issuer))
      .map((r) => ({ ...r, value: f4(r.value), weight_pct: pctOf(r.value, net), flag: over(pctOf(r.value, net)) }));
    const m = concentrationMeasures(held.map((r) => r.value));
    const flagged = ranked.filter((r) => r.flag).length;
    const measure = (name, value, unit = '') => ({ measure: name, value: value === null ? 'Not available' : `${value}${unit}` });
    return {
      title: 'Concentration',
      subtitle: asOfLine(params.as_of),
      sections: [
        {
          title: 'Measures',
          columns: [col('measure', 'Measure'), col('value', 'Value')],
          rows: [
            measure('Holdings', String(m.count)),
            measure('Largest holding, share of investments', m.largest_pct, '%'),
            measure('Largest five holdings, share of investments', m.top5_pct, '%'),
            measure('Largest ten holdings, share of investments', m.top10_pct, '%'),
            measure('Concentration index (sum of squared shares)', m.hhi),
            measure('Effective number of holdings', m.effective_number),
            measure(`Holdings above ${limit.toFixed(2)}% of net value`, String(flagged)),
            measure('Investments as a share of net value', pctOf(invested, net) === null ? null : D(pctOf(invested, net)).toFixed(4), '%'),
          ],
        },
        {
          title: 'Largest holdings',
          columns: [col('rank', 'Rank', 'integer'), col('security_name', 'Security'), col('isin', 'ISIN'), col('asset_class', 'Asset class'), col('value', 'Value', 'money'),
            col('weight_pct', 'Weight', 'percent'), col('cumulative_pct', 'Running total', 'percent'), col('flag', 'Check')],
          rows: ranked.slice(0, params.top_n),
          totals: { security_name: `${held.length} holding${held.length === 1 ? '' : 's'} in all`, value: f4(invested), weight_pct: pctOf(invested, net) },
        },
        {
          title: 'By issuer',
          columns: [col('issuer', 'Issuer'), col('securities', 'Securities', 'integer'), col('value', 'Value', 'money'), col('weight_pct', 'Weight', 'percent'), col('flag', 'Check')],
          rows: issuers.slice(0, params.top_n),
          totals: { issuer: `${issuers.length} issuer${issuers.length === 1 ? '' : 's'} in all`, value: f4(invested), weight_pct: pctOf(invested, net) },
        },
      ],
      notes: [
        'The same security held in several accounts counts once. Weight and running total are shares of net value (holdings, cash and other assets less payables); the measures are shares of investments only, so cash does not dilute them.',
        'The concentration index is the sum of the squared shares: 1 for a single holding, 1/n for n equal holdings. The effective number of holdings is 1 divided by it.',
        'A security with no issuer recorded stands as its own issuer.',
      ],
    };
  },
});

// ---- settled against traded ----

/**
 * Holdings and cash by trade date next to what has actually settled.
 * A trade done on or before the date that settles after it has changed the holding and the cash in the books but
 * not yet at the custodian or the bank: settled = traded - unsettled movement. A trade with no settlement date is
 * taken as settled.
 * @returns { positions: [{ account_id, account_code, security_id, security_name, isin, quantity, to_receive, to_deliver, settled_quantity }],
 *            cash: [{ account_id, account_code, account_name, cash, to_receive, to_pay, settled_cash }], trades }
 */
export async function settledPosition(db, accountIds, asOf) {
  if (!accountIds.length) return { positions: [], cash: [], trades: 0 };
  const pending = await many(db, `
    select t.account_id, a.code as account_code, a.name as account_name, t.security_id, s.name as security_name, s.isin,
      tt.qty_effect, t.quantity, t.net_amount
    from txn t join txn_type tt on tt.id = t.txn_type_id join account a on a.id = t.account_id left join security s on s.id = t.security_id
    where t.account_id = any($1) and t.status = 'posted' and t.trade_date <= $2 and t.settle_date > $2`, [accountIds, asOf]);
  const positions = new Map();
  for (const h of await holdingsAsOf(db, accountIds, asOf)) {
    positions.set(`${h.account_id}:${h.security_id}`, {
      account_id: h.account_id, account_code: h.account_code, security_id: h.security_id, security_name: h.security_name, isin: h.isin,
      quantity: D(h.quantity), to_receive: ZERO, to_deliver: ZERO,
    });
  }
  const accounts = new Map((await many(db, 'select id as account_id, code as account_code, name as account_name from account where id = any($1) order by code', [accountIds]))
    .map((a) => [a.account_id, { ...a, cash: ZERO, to_receive: ZERO, to_pay: ZERO }]));
  for (const c of await cashBalance(db, accountIds, asOf)) if (accounts.has(c.account_id)) accounts.get(c.account_id).cash = D(c.balance);
  for (const t of pending) {
    const cash = accounts.get(t.account_id);
    const amount = D(t.net_amount);
    if (amount.gt(0)) cash.to_receive = cash.to_receive.plus(amount); else cash.to_pay = cash.to_pay.plus(amount.neg());
    if (!t.security_id || !Number(t.qty_effect)) continue;
    const key = `${t.account_id}:${t.security_id}`;
    if (!positions.has(key)) {
      positions.set(key, { account_id: t.account_id, account_code: t.account_code, security_id: t.security_id, security_name: t.security_name, isin: t.isin, quantity: ZERO, to_receive: ZERO, to_deliver: ZERO });
    }
    const p = positions.get(key);
    if (Number(t.qty_effect) > 0) p.to_receive = p.to_receive.plus(D(t.quantity)); else p.to_deliver = p.to_deliver.plus(D(t.quantity));
  }
  return {
    trades: pending.length,
    positions: [...positions.values()]
      .sort((a, b) => a.account_code.localeCompare(b.account_code) || a.security_name.localeCompare(b.security_name))
      .map((p) => ({ ...p, quantity: f6(p.quantity), to_receive: f6(p.to_receive), to_deliver: f6(p.to_deliver), settled_quantity: f6(p.quantity.minus(p.to_receive).plus(p.to_deliver)) })),
    cash: [...accounts.values()].map((c) => ({ ...c, cash: f4(c.cash), to_receive: f4(c.to_receive), to_pay: f4(c.to_pay), settled_cash: f4(c.cash.minus(c.to_receive).plus(c.to_pay)) })),
  };
}

registerReport({
  code: 'settled-holdings',
  name: 'Settled and unsettled holdings',
  category: 'Appraisal',
  description: 'Each holding and cash balance by trade date next to what has settled: quantities still to be received or delivered and money still to come in or go out.',
  splittable: true,
  params: [AS_OF, { name: 'unsettled_only', label: 'Only holdings with unsettled trades', type: 'boolean', default: false }],
  async run(db, { accountIds, params }) {
    const res = await settledPosition(db, accountIds, params.as_of);
    const positions = params.unsettled_only ? res.positions.filter((p) => !D(p.to_receive).isZero() || !D(p.to_deliver).isZero()) : res.positions;
    const total = (rows, k) => f4(sumBy(rows, k));
    return {
      title: 'Settled and unsettled holdings',
      subtitle: asOfLine(params.as_of),
      sections: [
        {
          title: 'Holdings',
          columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('isin', 'ISIN'), col('quantity', 'By trade date', 'quantity'),
            col('to_receive', 'Still to be received', 'quantity'), col('to_deliver', 'Still to be delivered', 'quantity'), col('settled_quantity', 'Settled', 'quantity')],
          rows: positions,
        },
        {
          title: 'Cash',
          columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('cash', 'By trade date', 'money'), col('to_receive', 'Still to come in', 'money'),
            col('to_pay', 'Still to go out', 'money'), col('settled_cash', 'Settled', 'money')],
          rows: res.cash,
          totals: { account_name: 'Total', cash: total(res.cash, 'cash'), to_receive: total(res.cash, 'to_receive'), to_pay: total(res.cash, 'to_pay'), settled_cash: total(res.cash, 'settled_cash') },
        },
      ],
      notes: [
        `${res.trades} trade${res.trades === 1 ? '' : 's'} done on or before the date settle${res.trades === 1 ? 's' : ''} after it.`,
        'Settled is what the custodian and the bank should show: the trade-date figure less purchases not yet received, plus sales not yet delivered; for cash, less money still to come in, plus money still to go out. A trade with no settlement date counts as settled.',
      ],
    };
  },
});
