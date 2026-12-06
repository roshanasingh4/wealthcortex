// Appraisal reports: what is held and what it is worth.

import { many } from '../../../db.js';
import { D, ZERO } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { valuationAsOf } from '../../valuation/service.js';
import { AS_OF, asOfLine, col, f4, f6, groupBy, options, pctOf, signed, sumBy } from './util.js';

const CASH_CLASS = { asset_class: 'Cash and equivalents', asset_class_code: 'CASH', asset_class_order: 70 };
const OTHER_CLASS = { asset_class: 'Other assets', asset_class_code: 'OTH', asset_class_order: 80 };

/**
 * Every line that makes up the net value of the accounts on a date: priced holdings plus synthetic lines for
 * cash, margin and application money, income accrued outside a holding, and payables (negative).
 * `value` = market value + accrued income, so the values of all lines add up to `net`.
 * @returns { rows, accounts, net (Decimal) }
 */
export async function positionLines(db, accountIds, asOf) {
  const { holdings, accounts } = await valuationAsOf(db, accountIds, asOf);
  const rows = holdings.map((h) => ({ ...h, value: f4(D(h.market_value).plus(D(h.accrued_income))) }));
  const synthetic = (a, code, name, cls, amount) => rows.push({
    account_id: a.account_id, account_code: a.account_code, account_name: a.account_name, security_id: null, security_code: code,
    security_name: name, isin: null, sector: null, security_type: cls.asset_class, security_family: 'cash', ...cls,
    quantity: null, avg_cost: null, price: null, price_date: null, cost: f4(amount), market_value: f4(amount), unrealized_gain: f4(0),
    accrued_income: f4(0), value: f4(amount), synthetic: true,
  });
  const byAccount = groupBy(holdings, (h) => h.account_id); // one pass, not a scan of every holding per account
  for (const a of accounts) {
    const held = byAccount.get(a.account_id) ?? [];
    const otherAccrued = D(a.accrued).minus(sumBy(held, 'accrued_income'));
    if (!D(a.cash).isZero()) synthetic(a, 'CASH', 'Cash', CASH_CLASS, D(a.cash));
    if (!D(a.other_assets).isZero()) synthetic(a, 'OTHER_ASSETS', 'Margin and application money', OTHER_CLASS, D(a.other_assets));
    if (!otherAccrued.isZero()) synthetic(a, 'ACCRUED', 'Other accrued income', OTHER_CLASS, otherAccrued);
    if (!D(a.payables).isZero()) synthetic(a, 'PAYABLES', 'Payables', OTHER_CLASS, D(a.payables).neg());
  }
  return { rows, accounts, net: sumBy(accounts, 'net_value') };
}

/** Merge the same security held in several accounts into one line. */
export function mergeBySecurity(rows) {
  const merged = [];
  for (const list of groupBy(rows, (r) => r.security_id ?? r.security_code).values()) {
    const first = list[0];
    const quantity = first.synthetic ? null : sumBy(list, 'quantity');
    const cost = sumBy(list, 'cost');
    merged.push({
      ...first, accounts: list.length,
      quantity: quantity === null ? null : f6(quantity),
      cost: f4(cost),
      avg_cost: quantity === null || quantity.isZero() ? null : cost.div(quantity).div(D(first.multiplier || 1)).toFixed(6),
      market_value: f4(sumBy(list, 'market_value')), unrealized_gain: f4(sumBy(list, 'unrealized_gain')),
      accrued_income: f4(sumBy(list, 'accrued_income')), value: f4(sumBy(list, 'value')),
    });
  }
  return merged;
}

const GROUPINGS = {
  asset_class: { label: 'Asset class', keyOf: (r) => r.asset_class, orderOf: (r) => r.asset_class_order ?? 99 },
  security_type: { label: 'Security type', keyOf: (r) => r.security_type ?? 'Unclassified', orderOf: (r) => r.asset_class_order ?? 99 },
  sector: { label: 'Sector', keyOf: (r) => (r.synthetic ? r.asset_class : r.sector || 'No sector'), orderOf: (r) => (r.synthetic ? 1 : 0) },
};

/** Totals of value by a grouping, largest first within the grouping's own order. */
function weightsBy(rows, net, grouping) {
  const g = GROUPINGS[grouping];
  return [...groupBy(rows, g.keyOf).entries()]
    .map(([name, list]) => ({
      name, order: Math.min(...list.map(g.orderOf)), holdings: list.filter((r) => !r.synthetic).length, cost: f4(sumBy(list, 'cost')),
      value: f4(sumBy(list, 'value')), unrealized_gain: f4(sumBy(list, 'unrealized_gain')), weight_pct: pctOf(sumBy(list, 'value'), net),
    }))
    .sort((a, b) => a.order - b.order || D(b.value).cmp(D(a.value)) || a.name.localeCompare(b.name));
}

registerReport({
  code: 'holdings',
  name: 'Holdings statement',
  category: 'Appraisal',
  description: 'Every holding with quantity, cost, price, market value, unrealized gain and weight, plus cash.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const { rows, net } = await positionLines(db, accountIds, params.as_of);
    const out = rows.map((r) => ({ ...r, weight_pct: pctOf(r.value, net) }));
    const unpriced = rows.filter((r) => r.priced === false).length;
    return {
      title: 'Holdings statement',
      subtitle: asOfLine(params.as_of),
      columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('isin', 'ISIN'), col('asset_class', 'Asset class'),
        col('quantity', 'Quantity', 'quantity'), col('avg_cost', 'Average cost', 'price'), col('cost', 'Cost', 'money'), col('price', 'Price', 'price'),
        col('price_date', 'Price date', 'date'), col('market_value', 'Market value', 'money'), col('accrued_income', 'Accrued income', 'money'),
        signed('unrealized_gain', 'Unrealized gain'), col('weight_pct', 'Weight', 'percent')],
      rows: out,
      totals: {
        cost: f4(sumBy(rows, 'cost')), market_value: f4(sumBy(rows, 'market_value')), accrued_income: f4(sumBy(rows, 'accrued_income')),
        unrealized_gain: f4(sumBy(rows, 'unrealized_gain')), weight_pct: net.isZero() ? null : '100.0000',
      },
      notes: [
        'Weight is market value plus accrued income as a share of net value (holdings, cash and other assets less payables).',
        ...(unpriced ? [`${unpriced} holding${unpriced === 1 ? ' has' : 's have'} no price on or before this date and ${unpriced === 1 ? 'is' : 'are'} carried at cost.`] : []),
      ],
    };
  },
});

registerReport({
  code: 'portfolio-appraisal',
  name: 'Portfolio appraisal',
  category: 'Appraisal',
  description: 'Holdings grouped by asset class, security type or sector, with weights, unrealized gain and a subtotal per group.',
  splittable: true,
  params: [AS_OF, {
    name: 'group_by', label: 'Group by', type: 'select', required: true, default: 'asset_class',
    options: options(['asset_class', 'Asset class'], ['security_type', 'Security type'], ['sector', 'Sector']),
  }],
  async run(db, { accountIds, params }) {
    const { rows: lines, net } = await positionLines(db, accountIds, params.as_of);
    const g = GROUPINGS[params.group_by];
    const merged = mergeBySecurity(lines);
    const groups = [...groupBy(merged, g.keyOf).entries()]
      .map(([name, list]) => ({ name, list, order: Math.min(...list.map(g.orderOf)), value: sumBy(list, 'value') }))
      .sort((a, b) => a.order - b.order || b.value.cmp(a.value) || a.name.localeCompare(b.name));
    const gainPct = (gain, cost) => (D(cost).gt(0) ? pctOf(gain, cost) : null);
    const rows = [];
    for (const group of groups) {
      rows.push({ _style: 'heading', security_name: group.name });
      const items = [...group.list].sort((a, b) => D(b.value).cmp(D(a.value)) || a.security_name.localeCompare(b.security_name));
      for (const r of items) {
        rows.push({ ...r, group: group.name, gain_pct: r.synthetic ? null : gainPct(r.unrealized_gain, r.cost), weight_pct: pctOf(r.value, net) });
      }
      const cost = sumBy(items, 'cost');
      const gain = sumBy(items, 'unrealized_gain');
      rows.push({
        _style: 'subtotal', group: group.name, security_name: `Total ${group.name.toLowerCase()}`, cost: f4(cost), market_value: f4(sumBy(items, 'market_value')),
        accrued_income: f4(sumBy(items, 'accrued_income')), unrealized_gain: f4(gain), gain_pct: gainPct(gain, cost), weight_pct: pctOf(group.value, net),
      });
    }
    const cost = sumBy(merged, 'cost');
    const gain = sumBy(merged, 'unrealized_gain');
    return {
      title: `Portfolio appraisal by ${g.label.toLowerCase()}`,
      subtitle: asOfLine(params.as_of),
      columns: [col('security_name', 'Security'), col('quantity', 'Quantity', 'quantity'), col('avg_cost', 'Average cost', 'price'), col('cost', 'Cost', 'money'),
        col('price', 'Price', 'price'), col('market_value', 'Market value', 'money'), col('accrued_income', 'Accrued income', 'money'),
        signed('unrealized_gain', 'Unrealized gain'), signed('gain_pct', 'Gain', 'percent'), col('weight_pct', 'Weight', 'percent')],
      rows,
      totals: {
        security_name: 'Net value', cost: f4(cost), market_value: f4(sumBy(merged, 'market_value')), accrued_income: f4(sumBy(merged, 'accrued_income')),
        unrealized_gain: f4(gain), gain_pct: gainPct(gain, cost), weight_pct: net.isZero() ? null : '100.0000',
      },
      notes: ['The same security held in several accounts is shown once. Weight is the share of net value.'],
    };
  },
});

registerReport({
  code: 'diversification',
  name: 'Portfolio diversification',
  category: 'Appraisal',
  description: 'How the portfolio is spread across asset classes and sectors.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const { rows, net } = await positionLines(db, accountIds, params.as_of);
    const section = (title, grouping, label) => {
      const list = weightsBy(rows, net, grouping);
      return {
        title,
        columns: [col('name', label), col('holdings', 'Holdings', 'integer'), col('value', 'Value', 'money'), col('weight_pct', 'Weight', 'percent')],
        rows: list,
        totals: { name: 'Net value', holdings: list.reduce((n, r) => n + r.holdings, 0), value: f4(net), weight_pct: net.isZero() ? null : '100.0000' },
      };
    };
    return {
      title: 'Portfolio diversification',
      subtitle: asOfLine(params.as_of),
      sections: [section('By asset class', 'asset_class', 'Asset class'), section('By sector', 'sector', 'Sector')],
      notes: ['Value is market value plus accrued income. Cash and other assets are shown under their own heading in the sector table.'],
    };
  },
});

registerReport({
  code: 'portfolio-summary',
  name: 'Current portfolio summary',
  category: 'Appraisal',
  description: 'One line per account: investments, cash, accrued income and net value.',
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const { accounts } = await valuationAsOf(db, accountIds, params.as_of);
    const net = sumBy(accounts, 'net_value');
    const rows = accounts.map((a) => ({ ...a, unrealized_gain: f4(D(a.market_value).minus(D(a.cost))), weight_pct: pctOf(a.net_value, net) }));
    const total = (k) => f4(sumBy(rows, k));
    return {
      title: 'Current portfolio summary',
      subtitle: asOfLine(params.as_of),
      columns: [col('account_code', 'Account'), col('account_name', 'Name'), col('cost', 'Cost', 'money'), col('market_value', 'Market value', 'money'),
        signed('unrealized_gain', 'Unrealized gain'), col('cash', 'Cash', 'money'), col('accrued', 'Accrued income', 'money'),
        col('other_assets', 'Other assets', 'money'), col('payables', 'Payables', 'money'), col('net_value', 'Net value', 'money'), col('weight_pct', 'Share', 'percent')],
      rows,
      totals: {
        cost: total('cost'), market_value: total('market_value'), unrealized_gain: total('unrealized_gain'), cash: total('cash'), accrued: total('accrued'),
        other_assets: total('other_assets'), payables: total('payables'), net_value: f4(net), weight_pct: net.isZero() ? null : '100.0000',
      },
    };
  },
});

registerReport({
  code: 'top-holdings',
  name: 'Top holdings',
  category: 'Appraisal',
  description: 'The largest holdings by market value across the coverage.',
  splittable: true,
  params: [AS_OF, { name: 'top_n', label: 'Number of holdings', type: 'integer', required: true, default: 10, min: 1, max: 500 }],
  async run(db, { accountIds, params }) {
    const { rows: lines, net } = await positionLines(db, accountIds, params.as_of);
    const ranked = mergeBySecurity(lines.filter((r) => !r.synthetic)).sort((a, b) => D(b.value).cmp(D(a.value)) || a.security_name.localeCompare(b.security_name));
    let running = ZERO;
    const rows = ranked.slice(0, params.top_n).map((r, i) => {
      running = running.plus(D(r.value));
      return { ...r, rank: i + 1, weight_pct: pctOf(r.value, net), cumulative_pct: pctOf(running, net) };
    });
    return {
      title: `Top ${params.top_n} holdings`,
      subtitle: asOfLine(params.as_of),
      columns: [col('rank', 'Rank', 'integer'), col('security_name', 'Security'), col('asset_class', 'Asset class'), col('accounts', 'Accounts', 'integer'),
        col('quantity', 'Quantity', 'quantity'), col('market_value', 'Market value', 'money'), signed('unrealized_gain', 'Unrealized gain'),
        col('weight_pct', 'Weight', 'percent'), col('cumulative_pct', 'Cumulative', 'percent')],
      rows,
      totals: {
        security_name: `Top ${rows.length} of ${ranked.length}`, market_value: f4(sumBy(rows, 'market_value')), unrealized_gain: f4(sumBy(rows, 'unrealized_gain')),
        weight_pct: pctOf(running, net),
      },
      notes: ['Weight is the share of net value, which also includes cash.'],
    };
  },
});

registerReport({
  code: 'whole-wealth',
  name: 'Whole-wealth overview',
  category: 'Appraisal',
  description: 'Managed holdings together with the assets the owners hold elsewhere.',
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const { rows, net } = await positionLines(db, accountIds, params.as_of);
    const away = await many(db, `
      select h.id, o.name as owner_name, h.description, coalesce(ac.name, 'Other assets') as asset_class, coalesce(ac.sort_order, 80) as asset_class_order,
        h.institution, h.value, h.as_of
      from held_away_asset h join owner o on o.id = h.owner_id left join asset_class ac on ac.id = h.asset_class_id
      where h.owner_id in (select owner_id from account where id = any($1)) and h.as_of <= $2
      order by o.name, coalesce(ac.sort_order, 80), h.description`, [accountIds, params.as_of]);
    const awayTotal = sumBy(away, 'value');
    const whole = net.plus(awayTotal);
    const classes = new Map();
    const add = (name, order, key, amount) => {
      if (!classes.has(name)) classes.set(name, { asset_class: name, order, managed: ZERO, held_away: ZERO });
      classes.get(name)[key] = classes.get(name)[key].plus(D(amount));
    };
    for (const r of rows) add(r.asset_class, r.asset_class_order ?? 99, 'managed', r.value);
    for (const h of away) add(h.asset_class, h.asset_class_order, 'held_away', h.value);
    const combined = [...classes.values()].sort((a, b) => a.order - b.order || a.asset_class.localeCompare(b.asset_class)).map((c) => ({
      asset_class: c.asset_class, managed: f4(c.managed), held_away: f4(c.held_away), total: f4(c.managed.plus(c.held_away)), weight_pct: pctOf(c.managed.plus(c.held_away), whole),
    }));
    const managed = weightsBy(rows, net, 'asset_class');
    return {
      title: 'Whole-wealth overview',
      subtitle: asOfLine(params.as_of),
      sections: [
        {
          title: 'Whole wealth by asset class',
          columns: [col('asset_class', 'Asset class'), col('managed', 'Managed here', 'money'), col('held_away', 'Held away', 'money'), col('total', 'Total', 'money'), col('weight_pct', 'Weight', 'percent')],
          rows: combined,
          totals: { asset_class: 'Whole wealth', managed: f4(net), held_away: f4(awayTotal), total: f4(whole), weight_pct: whole.isZero() ? null : '100.0000' },
        },
        {
          title: 'Managed portfolio',
          columns: [col('name', 'Asset class'), col('holdings', 'Holdings', 'integer'), col('cost', 'Cost', 'money'), col('value', 'Value', 'money'), signed('unrealized_gain', 'Unrealized gain'), col('weight_pct', 'Weight', 'percent')],
          rows: managed,
          totals: { name: 'Net value', cost: f4(sumBy(managed, 'cost')), value: f4(net), unrealized_gain: f4(sumBy(managed, 'unrealized_gain')), weight_pct: net.isZero() ? null : '100.0000' },
        },
        {
          title: 'Held-away assets',
          columns: [col('owner_name', 'Owner'), col('description', 'Asset'), col('asset_class', 'Asset class'), col('institution', 'Held with'), col('as_of', 'Valued on', 'date'), col('value', 'Value', 'money')],
          rows: away,
          totals: { owner_name: 'Total held away', value: f4(awayTotal) },
        },
      ],
      notes: ['Held-away assets are recorded per owner at the value and date supplied by the client; they are not priced by the system.'],
    };
  },
});
