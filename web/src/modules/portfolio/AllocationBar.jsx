import { formatMoney, formatPct, signOf } from '../../lib/format.js';

// Six tones from the palette, darkest first, repeated if there are more classes.
const TONES = ['var(--wc-green)', 'var(--wc-ink)', 'var(--wc-muted)', 'var(--wc-rule-strong)', 'var(--wc-green-strong)', 'var(--wc-green-tint)'];

/**
 * Asset class weights as one horizontal stacked bar with a legend table.
 * `rows` are the rows of GET /api/valuation/summary: { key, label, market_value, weight_pct }.
 */
export function AllocationBar({ rows }) {
  const list = (rows || []).filter((row) => row.weight_pct !== null && row.weight_pct !== undefined);
  if (!list.length) return null;
  const drawn = list.filter((row) => signOf(row.weight_pct) > 0);
  return (
    <figure className="portfolio-allocation" aria-label="Allocation by asset class">
      <div className="portfolio-allocation__bar" aria-hidden="true">
        {drawn.map((row) => (
          // Widths are layout only; the exact weights are in the table below.
          <span key={row.key} style={{ flexGrow: Number(row.weight_pct), background: TONES[list.indexOf(row) % TONES.length] }} title={`${row.label} ${formatPct(row.weight_pct)}`} />
        ))}
      </div>
      <table className="portfolio-allocation__legend">
        <thead>
          <tr>
            <th scope="col">Asset class</th>
            <th scope="col" className="num">Market value</th>
            <th scope="col" className="num">Weight</th>
          </tr>
        </thead>
        <tbody>
          {list.map((row, index) => (
            <tr key={row.key}>
              <th scope="row">
                <span className="portfolio-allocation__swatch" style={{ background: TONES[index % TONES.length] }} aria-hidden="true" />
                {row.label}
              </th>
              <td className="num">{formatMoney(row.market_value)}</td>
              <td className="num">{formatPct(row.weight_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
