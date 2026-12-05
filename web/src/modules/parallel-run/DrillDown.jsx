import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { formatDate, formatMoney, formatPct, formatQty, humanize } from '../../lib/format.js';
import { Badge, Banner, Button, DataTable, Dialog, ErrorState, KeyValue, SkeletonText } from '../../ui';
import { formatFigure, keys, resultLabel, resultTone } from './util.js';

const compact = { frame: false, density: 'compact', maxHeight: 260 };

const TXN_COLUMNS = [
  { key: 'trade_date', label: 'Trade date', format: 'date', width: 110 },
  { key: 'type_name', label: 'Type' },
  { key: 'security_name', label: 'Security', truncate: 160 },
  { key: 'quantity', label: 'Quantity', format: 'qty' },
  { key: 'price', label: 'Price', format: 'money' },
  { key: 'net_amount', label: 'Net amount', format: 'money' },
  { key: 'narration', label: 'Narration', truncate: 200 },
];
const without = (columns, ...dropped) => columns.filter((c) => !dropped.includes(c.key));

function Part({ title, note, children }) {
  return (
    <section className="parallel-run-part">
      <h4 className="parallel-run-part__title">{title}</h4>
      {note ? <p className="parallel-run-part__note">{note}</p> : null}
      <div className="parallel-run-part__frame">{children}</div>
    </section>
  );
}

/** A scalar the server sent, formatted by what its name says it is. */
function scalar(key, value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (/(^|_)(date|from|to)$/.test(key) && /^\d{4}-\d{2}-\d{2}/.test(String(value))) return formatDate(value);
  if (typeof value === 'number' || /^-?\d+(\.\d+)?$/.test(String(value))) {
    if (/pct|twr|xirr|return|rate/.test(key)) return formatPct(value);
    if (/days|count|periods|_id$|^id$/.test(key)) return String(value);
    if (/quantity|units/.test(key)) return formatQty(value);
    return formatMoney(value);
  }
  return String(value);
}

/** Every plain value of an object as label and value pairs. */
function Facts({ data, omit = [] }) {
  const items = Object.entries(data || {})
    .filter(([key, value]) => !omit.includes(key) && !/_id$/.test(key) && (value === null || typeof value !== 'object'))
    .map(([key, value]) => ({ label: humanize(key), value: scalar(key, value) }));
  if (!items.length) return <p className="parallel-run-cardnote parallel-run-cardnote--in">Nothing to show.</p>;
  return <KeyValue className="parallel-run-facts" columns={2} items={items} />;
}

/** What stands behind the figure WealthCortex computed, by the kind of figure. */
function Computed({ computed }) {
  if (!computed || computed.unavailable) {
    return <Banner tone="warning">{computed?.unavailable || 'The workspace is not available.'}</Banner>;
  }
  if (computed.kind === 'holding') {
    return (
      <>
        <Part title="Open lots" note={computed.lot_totals ? `Cost ${formatMoney(computed.lot_totals.cost)}, market value ${formatMoney(computed.lot_totals.market_value)}, unrealised gain ${formatMoney(computed.lot_totals.unrealized_gain, { sign: true })}.` : undefined}>
          <DataTable
            {...compact}
            caption="Open lots"
            rowKey="lot_id"
            rows={computed.lots || []}
            columns={[
              { key: 'acquired_date', label: 'Acquired', format: 'date', width: 110 },
              { key: 'quantity', label: 'Quantity', format: 'qty' },
              { key: 'cost_per_unit', label: 'Cost per unit', format: 'money' },
              { key: 'cost', label: 'Cost', format: 'money' },
              { key: 'price', label: 'Price', format: 'money' },
              { key: 'market_value', label: 'Market value', format: 'money' },
              { key: 'unrealized_gain', label: 'Unrealised gain', format: 'money', signed: true },
            ]}
            empty={{ title: 'No open lots on this date', description: 'WealthCortex holds none of this security in the account on the comparison date.' }}
          />
        </Part>
        <Part title="Transactions in this security">
          <DataTable {...compact} caption="Transactions in this security" rows={computed.transactions || []} columns={without(TXN_COLUMNS, 'security_name')} empty={{ title: 'No transactions', description: 'None were loaded for this security in this account.' }} />
        </Part>
        <Part title="Latest prices">
          <DataTable
            {...compact}
            caption="Latest prices"
            rowKey="date"
            rows={computed.prices || []}
            columns={[{ key: 'date', label: 'Date', format: 'date' }, { key: 'close', label: 'Closing price', format: 'money' }]}
            empty={{ title: 'No price loaded', description: 'Load a prices file that covers the comparison date.' }}
          />
        </Part>
      </>
    );
  }
  if (computed.kind === 'cash' || computed.kind === 'fees') {
    const title = computed.kind === 'cash' ? 'Cash movements up to the comparison date' : 'Fee transactions in the period';
    return (
      <Part title={title}>
        <DataTable
          {...compact}
          maxHeight={420}
          caption={title}
          rows={computed.transactions || []}
          columns={without(TXN_COLUMNS, 'quantity', 'price')}
          empty={{ title: 'No transactions', description: computed.kind === 'cash' ? 'No cash movements were loaded for this account.' : 'No fee transactions were loaded for this period.' }}
        />
      </Part>
    );
  }
  if (computed.kind === 'realised') {
    const t = computed.totals || {};
    return (
      <Part title="Sales and the lots they closed" note={`Gain ${formatMoney(t.gain, { sign: true })}: short term ${formatMoney(t.short_term_gain, { sign: true })}, long term ${formatMoney(t.long_term_gain, { sign: true })}.`}>
        <DataTable
          {...compact}
          maxHeight={420}
          caption="Sales and the lots they closed"
          rowKey="closure_id"
          rows={computed.closures || []}
          columns={[
            { key: 'security_name', label: 'Security', truncate: 160 },
            { key: 'buy_date', label: 'Bought', format: 'date', width: 110 },
            { key: 'sell_date', label: 'Sold', format: 'date', width: 110 },
            { key: 'quantity', label: 'Quantity', format: 'qty' },
            { key: 'cost', label: 'Cost', format: 'money' },
            { key: 'proceeds', label: 'Proceeds', format: 'money' },
            { key: 'gain', label: 'Gain', format: 'money', signed: true },
            { key: 'term', label: 'Term', render: (r) => (r.term === 'long' ? 'Long term' : r.term === 'short' ? 'Short term' : r.term || '—') },
          ]}
          empty={{ title: 'No sales in the period', description: 'WealthCortex closed no lots for this account in the period.' }}
        />
      </Part>
    );
  }
  if (computed.kind === 'return') {
    return (
      <>
        <Part title="The return as computed" note={computed.period ? `From ${formatDate(computed.period.from)} to ${formatDate(computed.period.to)}.` : undefined}>
          <Facts data={computed.figures} omit={['account_code', 'account_name']} />
        </Part>
        <Part title="Daily values" note="The first and last day, and every day with a flow or an expense.">
          <DataTable
            {...compact}
            caption="Daily values"
            rowKey="date"
            rows={computed.days || []}
            columns={[
              { key: 'date', label: 'Date', format: 'date', width: 110 },
              { key: 'net_value', label: 'Net value', format: 'money' },
              { key: 'net_flow', label: 'Net flow', format: 'money', signed: true },
              { key: 'expenses', label: 'Expenses', format: 'money' },
            ]}
            empty={{ title: 'No daily values', description: 'The workspace holds no values for this period.' }}
          />
        </Part>
      </>
    );
  }
  if (computed.kind === 'net_assets') {
    return (
      <Part title="Net assets on the comparison date">
        <Facts data={computed.value} omit={['account_code', 'account_name']} />
      </Part>
    );
  }
  return <p className="parallel-run-cardnote parallel-run-cardnote--in">WealthCortex has nothing behind this figure: the account or the security is not in the workspace.</p>;
}

/** The rows of the other system's file the figure was read from, as they were in the file. */
function Reference({ reference, datasetLabel }) {
  const rows = reference?.rows || [];
  if (!rows.length) return <p className="parallel-run-cardnote parallel-run-cardnote--in">The other system's files have no row for this figure.</p>;
  const headings = [...new Set(rows.flatMap((r) => Object.keys(r.raw || {})))];
  return (
    <Part title={datasetLabel || 'File rows'} note="Exactly as written in the file, before any conversion.">
      <DataTable
        {...compact}
        maxHeight={420}
        caption="Rows of the other system's file"
        rowKey="row_no"
        rows={rows}
        columns={[
          { key: 'row_no', label: 'Row', width: 64, align: 'right', render: (r) => <span className="num">{r.row_no}</span> },
          ...headings.map((h) => ({ key: `raw:${h}`, label: h, render: (r) => (r.raw?.[h] === undefined || r.raw[h] === '' ? '—' : String(r.raw[h])) })),
        ]}
      />
    </Part>
  );
}

/** Both sides of one compared figure: why it is thought to differ, the file rows, and what WealthCortex computed it from. */
export function DrillDown({ runId, row, onClose, datasets }) {
  const detail = useQuery({ queryKey: keys.result(runId, row.id), queryFn: () => api.get(`/parallel-runs/${runId}/results/${row.id}`) });
  const result = detail.data?.result || row;
  const subject = [result.account, result.security].filter(Boolean).join(' · ');
  const datasetLabel = (datasets || []).find((d) => d.code === detail.data?.reference?.dataset)?.label;

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title={`${result.metric_label || 'Figure'}: ${subject}`}
      description={[result.period_from ? `From ${formatDate(result.period_from)}` : null, result.as_of ? `${result.period_from ? 'to' : 'As of'} ${formatDate(result.as_of)}` : null].filter(Boolean).join(' ') || undefined}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div className="stack">
        <KeyValue
          columns={4}
          items={[
            { label: 'Other system', value: <span className="num">{formatFigure(result.metric, result.reference)}</span> },
            { label: 'WealthCortex', value: <span className="num">{formatFigure(result.metric, result.computed)}</span> },
            { label: 'Difference', value: <span className="num">{formatFigure(result.metric, result.difference, { sign: true })}</span> },
            { label: 'Result', value: <Badge tone={resultTone(result.status)}>{resultLabel(result.status)}</Badge> },
          ]}
        />
        {result.status !== 'match' ? (
          <Banner tone="info" title={`Why: ${result.cause_label || 'Not explained'}`}>
            {result.cause_detail || 'No likely cause was found. Compare the two sides below.'}
          </Banner>
        ) : null}
        {detail.data?.stale ? <Banner tone="warning">Files or settings changed after this comparison. What is shown under WealthCortex may no longer agree with the figure above until the comparison is run again.</Banner> : null}

        {detail.isPending ? <SkeletonText lines={6} /> : null}
        {detail.error ? <ErrorState error={detail.error} onRetry={detail.refetch} compact /> : null}
        {detail.data ? (
          <div className="parallel-run-sides">
            <section aria-label="In the other system's file" className="parallel-run-side">
              <h3 className="parallel-run-side__title">In the other system's file</h3>
              <Reference reference={detail.data.reference} datasetLabel={datasetLabel} />
            </section>
            <section aria-label="In WealthCortex" className="parallel-run-side">
              <h3 className="parallel-run-side__title">In WealthCortex</h3>
              <Computed computed={detail.data.computed} />
            </section>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
