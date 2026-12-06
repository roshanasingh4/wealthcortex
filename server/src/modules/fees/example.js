// A worked management-fee example for a template that may not be saved yet.

import { badRequest } from '../../http.js';
import { addDays, eachDay } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { invoiceTotals, managementFee } from './calc.js';

const START = '2025-04-01'; // a 365-day span without a leap day follows this date

/**
 * @param body { basis, days, slab_mode, day_basis, min_annual, max_annual, fixed_annual, tax_rate_pct, slabs: [{ component?, asset_class_id?, from_value, to_value, rate_pct }] }
 * @returns { basis, days, lines, subtotal, tax, total } for a portfolio worth `basis` on every one of `days` days
 */
export function workedExample(body) {
  const num = (v) => v !== null && v !== undefined && /^\d{1,20}(\.\d{1,10})?$/.test(String(v).trim());
  const days = Number(body.days);
  const details = [];
  if (!num(body.basis)) details.push({ path: 'basis', message: 'Must be a number that is not negative' });
  if (!Number.isInteger(days) || days < 1 || days > 365) details.push({ path: 'days', message: 'Must be between 1 and 365' });
  if (Array.isArray(body.slabs) && body.slabs.length > 200) throw badRequest('The example cannot be worked out from these values', [{ path: 'slabs', message: 'At most 200 slabs' }]);
  const slabs = (Array.isArray(body.slabs) ? body.slabs : []).filter((s) => s && typeof s === 'object' && (s.component ?? 'management') === 'management' && !s.asset_class_id);
  slabs.forEach((s, i) => {
    if (!num(s.from_value ?? 0)) details.push({ path: `slabs.${i}.from_value`, message: 'Must be a number' });
    if (!num(s.rate_pct)) details.push({ path: `slabs.${i}.rate_pct`, message: 'Must be a number' });
    if (s.to_value !== null && s.to_value !== undefined && s.to_value !== '' && !num(s.to_value)) details.push({ path: `slabs.${i}.to_value`, message: 'Must be a number' });
  });
  if (details.length) throw badRequest('The example cannot be worked out from these values', details);
  const to = addDays(START, days - 1);
  const template = {
    valuation_basis: 'average_daily', rate_level: 'portfolio', charge_at: 'end', slab_mode: body.slab_mode === 'flat' ? 'flat' : 'stepped',
    min_annual: num(body.min_annual) ? body.min_annual : 0, max_annual: num(body.max_annual) ? body.max_annual : null, fixed_annual: num(body.fixed_annual) ? body.fixed_annual : 0, day_basis: String(body.day_basis) === 'actual' ? 'actual' : '365',
  };
  const res = managementFee({
    template, period_from: START, period_to: to, values: eachDay(START, to).map((date) => ({ date, value: body.basis })),
    slabs: slabs.map((s) => ({ asset_class_id: null, from_value: s.from_value ?? 0, to_value: s.to_value === '' || s.to_value === undefined ? null : s.to_value, rate_pct: s.rate_pct, distributor_share_pct: null })),
  });
  const taxRate = num(body.tax_rate_pct) ? body.tax_rate_pct : 0;
  return {
    basis: D(body.basis).toFixed(2), days, lines: res.lines.map((l) => ({ kind: l.detail.kind, description: l.description, amount: l.amount })),
    ...invoiceTotals(res.lines, taxRate),
  };
}
