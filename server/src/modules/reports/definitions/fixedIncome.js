// Fixed income reports: debt, deposits and discounted paper held in the coverage.

import { many } from '../../../db.js';
import { addMonths, daysBetween } from '../../../lib/dates.js';
import { D, ZERO } from '../../../lib/money.js';
import { registerReport } from '../../../lib/reports.js';
import { holdingsAsOf } from '../../valuation/service.js';
import { projectCashFlows, yieldToMaturity } from '../bond.js';
import { AS_OF, asOfLine, col, f4, groupBy, pctOf, signed, sumBy } from './util.js';

const FAMILIES = ['debt', 'deposit', 'discounted'];

/** Fixed income holdings joined to their coupon terms. Principal per unit falls back to cost per unit when there is no face value. */
export async function fixedIncomeHoldings(db, accountIds, asOf) {
  const holdings = (await holdingsAsOf(db, accountIds, asOf)).filter((h) => FAMILIES.includes(h.security_family) && D(h.quantity).gt(0));
  const ids = [...new Set(holdings.map((h) => h.security_id))];
  const terms = new Map((await many(db, `
    select id, face_value, coupon_rate, coupon_frequency, day_count, issue_date, maturity_date, redemption_value from security where id = any($1)`, [ids])).map((s) => [s.id, s]));
  return holdings.map((h) => {
    const t = terms.get(h.security_id) ?? {};
    const unit = t.face_value ?? h.avg_cost;
    const { id: _id, ...rest } = t;
    return { ...h, ...rest, terms: t, unit_principal: unit, face_total: unit === null ? null : f4(D(unit).times(D(h.quantity))) };
  });
}

registerReport({
  code: 'fixed-income-portfolio',
  name: 'Fixed income portfolio',
  category: 'Fixed income',
  description: 'Bonds, deposits and discounted paper with coupon, maturity, days to maturity and yield to maturity.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const holdings = await fixedIncomeHoldings(db, accountIds, params.as_of);
    const total = sumBy(holdings, 'market_value');
    const rows = holdings.map((h) => {
      const price = h.priced ? h.price : h.avg_cost;
      const days = h.maturity_date ? daysBetween(params.as_of, h.maturity_date) : null;
      return {
        ...h, face_value: h.face_total, days_to_maturity: days,
        ytm_pct: h.maturity_date && h.unit_principal ? yieldToMaturity({
          price, face: h.unit_principal, couponRate: h.coupon_rate, frequency: h.coupon_frequency, settle: params.as_of, maturity: h.maturity_date,
          redemption: h.redemption_value, issue: h.issue_date,
        }) : null,
        weight_pct: pctOf(h.market_value, total),
      };
    }).sort((a, b) => (a.maturity_date ?? '9999').localeCompare(b.maturity_date ?? '9999') || a.security_name.localeCompare(b.security_name));
    const weighted = rows.filter((r) => r.ytm_pct !== null).reduce((acc, r) => ({ sum: acc.sum.plus(D(r.ytm_pct).times(D(r.market_value))), base: acc.base.plus(D(r.market_value)) }), { sum: ZERO, base: ZERO });
    return {
      title: 'Fixed income portfolio',
      subtitle: asOfLine(params.as_of),
      columns: [col('account_code', 'Account'), col('security_name', 'Security'), col('security_type', 'Type'), col('quantity', 'Quantity', 'quantity'),
        col('face_value', 'Face value', 'money'), col('coupon_rate', 'Coupon', 'percent'), col('maturity_date', 'Maturity', 'date'),
        col('days_to_maturity', 'Days to maturity', 'integer'), col('cost', 'Cost', 'money'), col('price', 'Price', 'price'), col('market_value', 'Market value', 'money'),
        col('accrued_income', 'Accrued income', 'money'), signed('unrealized_gain', 'Unrealized gain'), col('ytm_pct', 'Yield to maturity', 'percent'), col('weight_pct', 'Weight', 'percent')],
      rows,
      totals: {
        security_name: 'Total', face_value: f4(sumBy(rows, 'face_value')), cost: f4(sumBy(rows, 'cost')), market_value: f4(total), accrued_income: f4(sumBy(rows, 'accrued_income')),
        unrealized_gain: f4(sumBy(rows, 'unrealized_gain')), ytm_pct: weighted.base.gt(0) ? weighted.sum.div(weighted.base).toFixed(4) : null, weight_pct: total.isZero() ? null : '100.0000',
      },
      notes: [
        'Yield to maturity assumes a plain fixed-coupon instrument bought at the price shown (taken as a clean price; cost per unit when there is no price) and held to maturity. It ignores call and put options and floating rates.',
        'The total yield is the average weighted by market value. Weight is the share of the fixed income holdings shown.',
      ],
    };
  },
});

registerReport({
  code: 'maturity-ladder',
  name: 'Maturity ladder',
  category: 'Fixed income',
  description: 'Fixed income holdings bucketed by the year they mature.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const holdings = await fixedIncomeHoldings(db, accountIds, params.as_of);
    const total = sumBy(holdings, 'market_value');
    const bucketOf = (h) => (!h.maturity_date ? 'No maturity date' : h.maturity_date <= params.as_of ? 'Matured' : h.maturity_date.slice(0, 4));
    const rank = (b) => (b === 'Matured' ? '0000' : b === 'No maturity date' ? '9999' : b);
    const rows = [...groupBy(holdings, bucketOf).entries()].sort((a, b) => rank(a[0]).localeCompare(rank(b[0]))).map(([bucket, list]) => {
      const mv = sumBy(list, 'market_value');
      const coupon = list.reduce((s, h) => s.plus(D(h.coupon_rate ?? 0).times(D(h.market_value))), ZERO);
      return {
        bucket, holdings: list.length, face_value: f4(sumBy(list, 'face_total')), cost: f4(sumBy(list, 'cost')), market_value: f4(mv),
        avg_coupon: mv.gt(0) ? coupon.div(mv).toFixed(4) : null, weight_pct: pctOf(mv, total),
      };
    });
    return {
      title: 'Maturity ladder',
      subtitle: asOfLine(params.as_of),
      columns: [col('bucket', 'Maturing in'), col('holdings', 'Holdings', 'integer'), col('face_value', 'Face value', 'money'), col('cost', 'Cost', 'money'),
        col('market_value', 'Market value', 'money'), col('avg_coupon', 'Average coupon', 'percent'), col('weight_pct', 'Weight', 'percent')],
      rows,
      totals: {
        bucket: 'Total', holdings: holdings.length, face_value: f4(sumBy(rows, 'face_value')), cost: f4(sumBy(rows, 'cost')), market_value: f4(total),
        weight_pct: total.isZero() ? null : '100.0000',
      },
      notes: ['Average coupon is weighted by market value.'],
    };
  },
});

registerReport({
  code: 'projected-cash-flows',
  name: 'Projected cash flows',
  category: 'Fixed income',
  description: 'Coupons and principal due in the next 12 months on the fixed income held today.',
  splittable: true,
  params: [AS_OF],
  async run(db, { accountIds, params }) {
    const holdings = await fixedIncomeHoldings(db, accountIds, params.as_of);
    const until = addMonths(params.as_of, 12);
    const schedule = groupBy(await many(db, 'select security_id, date, kind, amount, rate from debt_schedule where security_id = any($1) order by date, id',
      [[...new Set(holdings.map((h) => h.security_id))]]), (s) => s.security_id);
    const rows = holdings.flatMap((h) => projectCashFlows({
      security: h.terms, quantity: h.quantity, schedule: schedule.get(h.security_id) ?? [], after: params.as_of, until, unitPrincipal: h.unit_principal,
    }).map((f) => ({
      date: f.date, account_code: h.account_code, security_name: h.security_name, kind: f.kind === 'coupon' ? 'Interest' : 'Principal',
      coupon: f.kind === 'coupon' ? f.amount : null, principal: f.kind === 'principal' ? f.amount : null, amount: f.amount,
    }))).sort((a, b) => a.date.localeCompare(b.date) || a.account_code.localeCompare(b.account_code) || a.security_name.localeCompare(b.security_name));
    const months = [...groupBy(rows, (r) => r.date.slice(0, 7)).entries()].map(([month, list]) => ({
      month: `${month}-01`, coupon: f4(sumBy(list, 'coupon')), principal: f4(sumBy(list, 'principal')), amount: f4(sumBy(list, 'amount')),
    }));
    const totals = { coupon: f4(sumBy(rows, 'coupon')), principal: f4(sumBy(rows, 'principal')), amount: f4(sumBy(rows, 'amount')) };
    return {
      title: 'Projected cash flows',
      subtitle: `${asOfLine(params.as_of)}, next 12 months`,
      sections: [
        {
          title: 'By month',
          columns: [col('month', 'Month starting', 'date'), col('coupon', 'Interest', 'money'), col('principal', 'Principal', 'money'), col('amount', 'Total', 'money')],
          rows: months,
          totals,
        },
        {
          title: 'Each payment',
          columns: [col('date', 'Due', 'date'), col('account_code', 'Account'), col('security_name', 'Security'), col('kind', 'Kind'), col('coupon', 'Interest', 'money'),
            col('principal', 'Principal', 'money'), col('amount', 'Amount', 'money')],
          rows,
          totals: { kind: 'Total', ...totals },
        },
      ],
      notes: [
        'Uses the debt schedule of a security when one is recorded (amounts per unit), otherwise the coupon rate, frequency and maturity date. Assumes today\'s holding is kept and every payment is made in full, before any tax.',
        'Interest paid only at maturity is projected when the security has an issue date.',
      ],
    };
  },
});
