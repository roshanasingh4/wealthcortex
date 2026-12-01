import { formatDate, formatMoney, formatPct, formatQty, EMPTY } from '../../lib/format.js';
import { TableProperties } from 'lucide-react';
import { Card, DataTable, EmptyState } from '../../ui';
import './regulatory.css';

const NUMERIC = new Set(['money', 'percent', 'quantity', 'price', 'integer']);
const blank = (v) => v === null || v === undefined || v === '';

/** One value of a report table as text, by the column's type. */
export function formatCell(value, type) {
  if (blank(value)) return '';
  let out;
  switch (type) {
    case 'money': out = formatMoney(value); break;
    case 'percent': out = formatPct(value); break;
    case 'quantity': out = formatQty(value); break;
    case 'price': out = formatQty(value, { minDecimals: 2, maxDecimals: 4 }); break;
    case 'integer': out = formatQty(value, { maxDecimals: 0 }); break;
    case 'date': out = formatDate(value); break;
    default: return String(value);
  }
  return out === EMPTY ? String(value) : out;
}

const columnsOf = (columns) => columns.map((c) => ({
  key: c.key, label: c.label, align: NUMERIC.has(c.type) ? 'right' : 'left', signed: Boolean(c.signed),
  format: (value, row) => {
    const text = formatCell(value, c.type);
    return row._style ? <span className={`regulatory-cell--${row._style}`}>{text}</span> : text;
  },
}));

function totalsOf(table) {
  if (!table.totals || !table.rows.length) return undefined;
  const first = table.columns[0];
  return !first || !blank(table.totals[first.key]) ? table.totals : { ...table.totals, [first.key]: 'Total' };
}

/**
 * The tables of one section of a regulatory working report, each in its own framed card, with the section's
 * footnotes under them. `tables` is [{ title, columns: [{ key, label, type, signed }], rows, totals }].
 */
export function SectionTables({ tables, notes }) {
  return (
    <div className="regulatory-tables">
      {(tables || []).map((table, i) => (
        <Card title={table.title} flush className="regulatory-table" key={`${table.title}/${i}`}>
          <DataTable
            className="regulatory-frame" frame={false} caption={table.title} columns={columnsOf(table.columns)} rows={table.rows} rowKey="__row" totals={totalsOf(table)} maxHeight={table.rows.length > 30 ? undefined : 'none'}
            empty={{ icon: TableProperties, title: 'Nothing to report', description: 'No rows meet this table for the period.' }}
          />
        </Card>
      ))}
      {!tables?.length ? <EmptyState icon={TableProperties} title="This section has no tables" description="Nothing was reported under this section for the period." /> : null}
      {notes?.length ? <ol className="regulatory-notes" aria-label="Notes">{notes.map((note) => <li key={note}>{note}</li>)}</ol> : null}
    </div>
  );
}
