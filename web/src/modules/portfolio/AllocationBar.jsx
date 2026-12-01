import { formatMoney, formatPct, signOf } from '../../lib/format.js';
import { Card, StackedBar, Swatch, seriesColor } from '../../ui';
import './portfolio.css';

/**
 * Asset class weights as one horizontal stacked bar with a legend table, in a card.
 * `rows` are the rows of GET /api/valuation/summary: { key, label, market_value, weight_pct }.
 */
export function AllocationBar({ rows }) {
  const list = (rows || []).filter((row) => row.weight_pct !== null && row.weight_pct !== undefined);
  if (!list.length) return null;
  return (
    <Card title="Allocation" description="Share of net value by asset class" className="portfolio-allocation">
      <figure className="portfolio-allocation__figure" aria-label="Allocation by asset class">
        {/* Widths are layout only; the exact weights are in the table beside the bar. */}
        <StackedBar
          label="Allocation"
          height={10}
          segments={list.map((row) => ({ key: row.key, label: row.label, value: signOf(row.weight_pct) > 0 ? row.weight_pct : 0, display: formatPct(row.weight_pct) }))}
        />
        {/* A table for assistive technology, laid out as two columns of rows: the roles are spelled out because the grid layout drops the implied ones. */}
        <table className="portfolio-allocation__legend" role="table">
          <thead className="visually-hidden" role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">Asset class</th>
              <th scope="col" role="columnheader">Market value</th>
              <th scope="col" role="columnheader">Weight</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {list.map((row, index) => (
              <tr key={row.key} role="row">
                <th scope="row" role="rowheader">
                  <Swatch color={seriesColor(index)} className="portfolio-allocation__swatch" />
                  {row.label}
                </th>
                <td className="num" role="cell">{formatMoney(row.market_value)}</td>
                <td className="num" role="cell">{formatPct(row.weight_pct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>
    </Card>
  );
}
