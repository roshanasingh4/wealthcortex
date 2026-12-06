import { formatDate, formatDatesInText, formatDateTime, formatMoney, formatPct, formatQty, EMPTY } from '../../lib/format.js';
import { Rows3 } from 'lucide-react';
import { DataTable, cx } from '../../ui';
import { CoverageChip } from './CoverageOverride.jsx';

const NUMERIC = new Set(['money', 'quantity', 'price', 'percent', 'integer']);
const blank = (v) => v === null || v === undefined || v === '';

/** A report value as text, by column type. Text that sits in a numeric column (a "Total" label) is shown as it is. */
export function formatValue(value, type) {
  if (blank(value)) return '';
  let out;
  switch (type) {
    case 'money': out = formatMoney(value); break;
    case 'quantity': out = formatQty(value); break;
    case 'price': out = formatQty(value, { maxDecimals: 4, minDecimals: 2 }); break;
    case 'percent': out = formatPct(value); break;
    case 'integer': out = formatQty(value, { maxDecimals: 0 }); break;
    case 'date': out = formatDate(value); break;
    default: return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  }
  return out === EMPTY ? String(value) : out;
}

/** Report columns as DataTable columns: right-aligned numerals, sign colouring on gain and flow columns. */
export function tableColumns(columns) {
  return columns.map((c) => ({
    key: c.key,
    label: c.label,
    align: NUMERIC.has(c.type) ? 'right' : 'left',
    signed: Boolean(c.signed),
    format: (value, row) => {
      const text = formatValue(value, c.type);
      if (row._style === 'heading' || row._style === 'subtotal') return <span className={`reports-cell reports-cell--${row._style}`}>{text}</span>;
      return text;
    },
  }));
}

/** Totals keyed by column, with the word "Total" in the first column unless a text column already carries a label. */
export function labelledTotals(section) {
  if (!section.totals) return undefined;
  const first = section.columns[0];
  const hasLabel = section.columns.some((c) => !NUMERIC.has(c.type) && c.type !== 'date' && !blank(section.totals[c.key]));
  return !first || hasLabel || !blank(section.totals[first.key]) ? section.totals : { ...section.totals, [first.key]: 'Total' };
}

function Section({ section, showGroup, single }) {
  const title = section.title;
  return (
    <section className="reports-section">
      {showGroup ? <h2 className="reports-section__group">{section.group}</h2> : null}
      {title ? <h3 className="reports-section__title">{formatDatesInText(title)}</h3> : null}
      <DataTable
        className="reports-table"
        caption={[section.group, title].filter(Boolean).join(', ') || 'Report rows'}
        columns={tableColumns(section.columns)}
        rows={section.rows}
        rowKey="__row"
        totals={section.rows.length ? labelledTotals(section) : undefined}
        maxHeight={single || section.rows.length > 25 ? undefined : 'none'}
        empty={{ icon: Rows3, title: 'No rows for this selection', description: 'Change the dates, the coverage or the filters and run the report again.' }}
      />
    </section>
  );
}

/**
 * A report result on screen, laid out like the printed document: a title block, one framed table per section
 * (group headings and subtotals in the body, totals in the foot), then footnotes. `stale` dims it while a newer
 * run is on its way.
 */
export function ReportResult({ result, stale = false }) {
  if (!result) return null;
  const sections = result.sections || [];
  const rows = result.row_count ?? sections.reduce((n, s) => n + s.rows.length, 0);
  return (
    <article className={cx('reports-doc', stale && 'is-stale')} aria-label={result.title} aria-busy={stale || undefined}>
      <header className="reports-doc__head">
        <h2 className="reports-doc__title">{result.title}</h2>
        {result.subtitle ? <p className="reports-doc__subtitle">{formatDatesInText(result.subtitle)}</p> : null}
        <div className="reports-doc__meta">
          {result.coverage_label ? <CoverageChip label={result.coverage_label} /> : null}
          <span>{`${formatQty(rows, { maxDecimals: 0 })} ${rows === 1 ? 'row' : 'rows'}`}</span>
          <span>{`Generated ${formatDateTime(result.generated_at)}`}</span>
        </div>
      </header>
      <div className="reports-doc__body">
        {sections.map((section, index) => (
          <Section
            key={`${section.group || ''}/${section.title || ''}/${index}`}
            section={section}
            single={sections.length === 1}
            showGroup={Boolean(section.group) && (index === 0 || sections[index - 1].group !== section.group)}
          />
        ))}
        {result.notes?.length ? (
          <ol className="reports-notes">
            {result.notes.map((note) => <li key={note}>{note}</li>)}
          </ol>
        ) : null}
      </div>
    </article>
  );
}
