import { formatDate, formatMoney, formatQty } from '../../lib/format.js';
import { componentLabel, isZero, trimNumber } from './util.js';

const range = (t, unit = '') => `${formatMoney(t.from_value, { decimals: 0 })}${unit} ${t.to_value === null ? 'and above' : `to ${formatMoney(t.to_value, { decimals: 0 })}${unit}`}`;

/** The steps behind one invoice line, from the detail the server stored with it. */
export function workingOf(line) {
  const d = line.detail || {};
  const out = [];
  if (d.kind === 'slab_fee') {
    const basis = { average_daily: 'Average daily value', period_end: 'Value at the period end', period_start: 'Value at the period start', average_month_end: 'Average month-end value' }[d.valuation_basis] || 'Value';
    out.push(`${basis}: ${formatMoney(line.basis_amount)}`);
    for (const t of d.tranches ?? []) out.push(`${d.slab_mode === 'flat' ? 'Whole value in slab' : 'Slab'} ${range(t)}: ${formatMoney(t.portion)} at ${trimNumber(t.rate_pct)}% = ${formatMoney(t.annual_fee)} a year`);
    out.push(`${formatMoney(d.annual_fee)} a year x ${line.days} days / ${d.day_basis === 'actual' ? 'actual days in the year' : '365'} = ${formatMoney(line.amount)}`);
  } else if (d.kind === 'minimum') {
    out.push(`Minimum ${formatMoney(d.min_annual)} a year for ${line.days} days = ${formatMoney(d.minimum_for_period)}`);
    out.push(`Less the fee from the slabs ${formatMoney(d.slab_fee)} = ${formatMoney(line.amount)}`);
  } else if (d.kind === 'fixed') {
    out.push(`${formatMoney(d.fixed_annual)} a year for ${line.days} days = ${formatMoney(line.amount)}`);
  } else if (d.kind === 'performance') {
    out.push(`Value at the period end ${formatMoney(d.closing_value)}${d.pending_deduction !== '0.00' ? `, less other fees and tax of this invoice ${formatMoney(d.pending_deduction)} = ${formatMoney(d.value_charged_on)}` : ''}`);
    out.push(`Unit value ${formatQty(d.opening_unit_value)} at the start, ${formatQty(d.closing_unit_value)} at the end, on ${formatQty(d.units)} units`);
    if (d.high_water_mark) out.push(`High-water mark ${formatQty(d.high_water_mark)} a unit = ${formatMoney(d.hwm_base)}`);
    if (d.hurdle_per_unit) out.push(`Hurdle${d.hurdle_rate_pct ? ` at ${trimNumber(d.hurdle_rate_pct)}% a year` : d.benchmark_return_pct ? ` at the benchmark return of ${trimNumber(d.benchmark_return_pct)}%` : ''}: ${formatQty(d.hurdle_per_unit)} a unit = ${formatMoney(d.hurdle_base)}`);
    out.push(`Gain above the higher of the two (${formatMoney(d.threshold_value)}): ${formatMoney(d.excess_value)}, a return of ${trimNumber(d.excess_return_pct)}% above it`);
    for (const t of d.tranches ?? []) out.push(`Return ${range(t, '%')}: ${trimNumber(t.rate_pct)}% share = ${formatMoney(t.fee)}`);
    if (d.already_charged_against_mark && d.already_charged_against_mark !== '0.00') out.push(`Less performance fees already charged against this mark ${formatMoney(d.already_charged_against_mark)}`);
  } else if (d.kind === 'crystallized') {
    out.push(`Withdrawal of ${formatMoney(d.withdrawn)} on ${formatDate(d.date)} at a unit value of ${formatQty(d.unit_value)} = ${formatQty(d.units_withdrawn)} units`);
    out.push(`Threshold ${formatQty(d.threshold_per_unit)} a unit; return above it ${trimNumber(d.excess_return_pct)}%`);
    for (const t of d.tranches ?? []) out.push(`Return ${range(t, '%')}: ${trimNumber(t.rate_pct)}% share = ${formatMoney(t.fee)}`);
  } else if (d.kind === 'exit_load') {
    for (const p of d.parts ?? []) out.push(`${formatMoney(p.amount)} ${p.beyond_contributions ? 'beyond the money put in, counted from' : 'put in on'} ${formatDate(p.contributed_on)}, held ${p.days_held} days, at ${trimNumber(p.rate_pct)}% = ${formatMoney(p.load)}`);
  } else if (d.kind === 'entry_load') {
    out.push(`Deposit of ${formatMoney(d.deposit)} on ${formatDate(d.date)} at ${trimNumber(line.rate_pct)}% = ${formatMoney(line.amount)}`);
  }
  if (!isZero(line.distributor_share)) out.push(`Distributor share ${formatMoney(line.distributor_share)}`);
  return out;
}

/** Lines of an invoice with the working under each. */
export function InvoiceLines({ invoice }) {
  return (
    <table className="fees-lines">
      <thead>
        <tr>
          <th scope="col">Charge</th>
          <th scope="col" className="is-right">Basis</th>
          <th scope="col" className="is-right">Rate %</th>
          <th scope="col" className="is-right">Days</th>
          <th scope="col" className="is-right">Amount</th>
        </tr>
      </thead>
      <tbody>
        {invoice.lines.map((line) => (
          <tr key={line.id ?? `${line.component}-${line.sort_order}`}>
            <td>
              <strong>{componentLabel(line.component)}</strong>: {line.description}
              <ul className="fees-working">{workingOf(line).map((step, i) => <li key={i}>{step}</li>)}</ul>
            </td>
            <td className="num">{formatMoney(line.basis_amount)}</td>
            <td className="num">{line.rate_pct === null ? '' : formatQty(line.rate_pct)}</td>
            <td className="num">{line.days ?? ''}</td>
            <td className="num">{formatMoney(line.amount)}</td>
          </tr>
        ))}
        <tr>
          <td colSpan={4}>GST at {trimNumber(invoice.tax_rate_pct)}% on {formatMoney(invoice.subtotal)}</td>
          <td className="num">{formatMoney(invoice.tax)}</td>
        </tr>
        <tr>
          <td colSpan={4}><strong>Total</strong></td>
          <td className="num"><strong>{formatMoney(invoice.total)}</strong></td>
        </tr>
      </tbody>
    </table>
  );
}
