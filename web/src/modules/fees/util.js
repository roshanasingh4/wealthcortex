import { formatMoney } from '../../lib/format.js';

export const COMPONENTS = [
  { value: 'management', label: 'Management fee' },
  { value: 'performance', label: 'Performance fee' },
  { value: 'entry_load', label: 'Entry load' },
  { value: 'exit_load', label: 'Exit load' },
];
export const componentLabel = (value) => COMPONENTS.find((c) => c.value === value)?.label ?? value;

export const VALUATION_BASES = [
  { value: 'average_daily', label: 'Average daily value' },
  { value: 'average_month_end', label: 'Average of month-end values' },
  { value: 'period_end', label: 'Value at the period end' },
  { value: 'period_start', label: 'Value at the period start' },
];
export const FREQUENCIES = [
  { value: 'monthly', label: 'Monthly' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'half_yearly', label: 'Half-yearly' },
  { value: 'annual', label: 'Annual' },
];
export const labelOf = (options, value) => options.find((o) => o.value === value)?.label ?? value;

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * Billing period presets that ended most recently before `ref` ('YYYY-MM-DD').
 * Quarters and half-years follow the financial year (April to March).
 */
export function periodPresets(ref) {
  const y = Number(ref.slice(0, 4));
  const m = Number(ref.slice(5, 7));
  // last complete month
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  // last complete quarter: the quarter containing month m starts at qs; step back three months
  const qs = m - ((m - 1) % 3);
  const qStartMonth = qs - 3 < 1 ? qs + 9 : qs - 3;
  const qYear = qs - 3 < 1 ? y - 1 : y;
  // last complete half-year: Apr-Sep or Oct-Mar
  let half;
  if (m >= 4 && m <= 9) half = { from: iso(y - 1, 10, 1), to: iso(y, 3, 31) };
  else if (m >= 10) half = { from: iso(y, 4, 1), to: iso(y, 9, 30) };
  else half = { from: iso(y - 1, 4, 1), to: iso(y - 1, 9, 30) };
  const fyStart = m >= 4 ? y - 1 : y - 2;
  return [
    { id: 'month', label: 'Last month', from: iso(py, pm, 1), to: iso(py, pm, lastDay(py, pm)) },
    { id: 'quarter', label: 'Last quarter', from: iso(qYear, qStartMonth, 1), to: iso(qYear, qStartMonth + 2, lastDay(qYear, qStartMonth + 2)) },
    { id: 'half', label: 'Last half-year', ...half },
    { id: 'year', label: 'Last financial year', from: iso(fyStart, 4, 1), to: iso(fyStart + 1, 3, 31) },
  ];
}

export const rupees = (value) => formatMoney(value, { currency: 'INR' });

/** '1.500000' -> '1.5'; keeps whole numbers whole. */
export function trimNumber(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** The performance terms of a template in one paragraph of plain language. */
export function describeTerms(terms, slabs = []) {
  if (!terms) return 'No performance fee.';
  const rates = slabs.filter((s) => s.component === 'performance' && s.rate_pct !== '' && s.rate_pct !== null && s.rate_pct !== undefined);
  const rateText = rates.length === 0 ? 'A share (add a slab to say how much)'
    : rates.length === 1 ? `${trimNumber(rates[0].rate_pct)}%`
      : `Between ${trimNumber(rates.reduce((a, s) => (Number(s.rate_pct) < Number(a) ? s.rate_pct : a), rates[0].rate_pct))}% and ${trimNumber(rates.reduce((a, s) => (Number(s.rate_pct) > Number(a) ? s.rate_pct : a), rates[0].rate_pct))}%, by slab,`;
  const over = terms.hurdle_type === 'fixed' ? `a hurdle of ${trimNumber(terms.hurdle_rate_pct) || '0'}% a year, pro-rated for the period`
    : terms.hurdle_type === 'benchmark' ? `the return of ${terms.benchmark_name || 'the chosen benchmark'} over the period`
      : terms.high_water_mark ? null : 'the value at the start of the period';
  const parts = [];
  let first = `${rateText} of the gain`;
  if (over && terms.high_water_mark) first += ` above ${over}, and only above the high-water mark`;
  else if (over) first += ` above ${over}`;
  else first += ' above the high-water mark';
  parts.push(`${first}.`);
  if (terms.catch_up && terms.hurdle_type !== 'none') parts.push('Once the hurdle is passed the fee is on the whole gain, not only the part above the hurdle.');
  if (terms.high_water_mark) {
    parts.push(terms.hwm_reset === 'never'
      ? 'The high-water mark never moves: each charge is the fee on the whole gain above it, less performance fees already charged.'
      : 'The high-water mark moves up to the value after each charge, so a fall has to be recovered before a fee is charged again.');
  }
  parts.push({ annual: 'Charged at the financial year end (31 March).', quarterly: 'Charged at each quarter end.', on_anniversary: 'Charged on each anniversary of the account.' }[terms.charge_frequency] || '');
  parts.push(terms.before_expenses ? 'Returns are measured before fees and expenses.' : 'Returns are measured after fees and expenses.');
  if (Number(terms.first_charge_after_months) > 0) parts.push(`The first charge is ${terms.first_charge_after_months} months after the account starts.`);
  parts.push(terms.partial_withdrawal === 'none'
    ? 'A partial withdrawal does not trigger a charge.'
    : 'On a partial withdrawal the fee accrued so far is charged on the part withdrawn.');
  return parts.filter(Boolean).join(' ');
}

/** True for '0', '0.00', '', null: a decimal string that is zero, without parsing it as a float. */
export const isZero = (value) => value === null || value === undefined || /^-?0*(\.0*)?$/.test(String(value).trim());
