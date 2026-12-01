import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Button, PageHeader, Select, Tabs, Toolbar, ToolbarSpacer } from '../../ui';
import { DateRange } from '../transactions/DateRange.jsx';
import { LedgerTable, ledgerCsv } from '../transactions/LedgerTable.jsx';
import { SecurityPicker } from '../transactions/SecurityPicker.jsx';
import { saveCsv } from '../transactions/lib/csv.js';
import { presetRange } from '../transactions/lib/dates.js';
import { BOOKS, balanceLine } from './books.js';
import './accounting.css';

const KINDS = [
  { value: 'dividend', label: 'Dividends' },
  { value: 'interest', label: 'Interest' },
  { value: 'other', label: 'Other income' },
];

/** One book: its filters, the table and the CSV download. */
function Book({ book, range, onRange, base }) {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const [securityId, setSecurityId] = useState(null);
  const [kind, setKind] = useState('');

  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const ranged = book.period === 'range';
  const ready = !ranged || Boolean(range.from && range.to);
  const params = {
    ...scope,
    ...(ranged ? range : { as_of: coverage.as_of || undefined }),
    ...(book.security ? { security_id: securityId ?? undefined } : {}),
    ...(book.kind ? { kind: kind || undefined } : {}),
  };
  const query = useQuery({
    queryKey: ['accounting', book.id, params],
    queryFn: () => api.get(book.path, params),
    enabled: ready,
    placeholderData: keepPreviousData,
  });

  const data = query.data;
  const balance = book.balance && data ? balanceLine(data.totals) : null;
  const filename = `${book.id}-${ranged ? `${range.from}-to-${range.to}` : data?.as_of || 'latest'}.csv`;
  const hasRows = Boolean(data?.rows?.length || data?.groups?.length);

  return (
    <div role="tabpanel" aria-label={book.label}>
      <Toolbar aria-label={`${book.label} filters`}>
        {ranged ? <DateRange label="Period" value={range} today={base} onChange={onRange} /> : <span className="accounting-asof">As of {data?.as_of ? formatDate(data.as_of) : 'the latest processed date'}. Change the date in the bar at the top.</span>}
        {book.security ? <SecurityPicker aria-label="Security" placeholder="Security: all held" value={securityId} onChange={(id) => setSecurityId(id)} /> : null}
        {book.kind ? <Select aria-label="Kind of income" placeholder="Kind: any" value={kind} onChange={setKind} options={KINDS} /> : null}
        <ToolbarSpacer />
        <Button disabled={!hasRows} onClick={() => saveCsv(filename, ledgerCsv(data, { ...book.options, hide: [] }))}>
          Download CSV
        </Button>
      </Toolbar>
      <p className="muted accounting-desc">{book.description}</p>
      <LedgerTable
        caption={book.label}
        data={ready ? data : { columns: [], rows: [] }}
        options={book.options}
        loading={ready && query.isFetching}
        error={query.error}
        onRetry={query.refetch}
        onRowClick={(row) => row.txn_id && navigate(`/transactions/${row.txn_id}`)}
        empty={ready ? { title: `Nothing in the ${book.label.toLowerCase()} for ${coverage.scope_label}`, description: ranged ? 'Widen the period, or change the coverage in the bar at the top.' : 'Pick a later as-of date or a wider coverage in the bar at the top.' } : { title: 'Choose a period', description: 'Give both a from and a to date.' }}
      />
      {balance ? (
        <p className={`accounting-balance ${balance.ok ? 'is-ok' : 'is-out'}`} role="status">
          {balance.text}
        </p>
      ) : null}
    </div>
  );
}

/** The books of account for the coverage, one tab per book. */
export function Books() {
  const coverage = useCoverage();
  const [search, setSearch] = useSearchParams();
  const base = coverage.as_of || today();
  // One period shared by every ranged book, so switching tabs keeps the dates.
  const [range, setRange] = useState(() => presetRange('fytd', base));
  const current = BOOKS.find((b) => b.id === search.get('book')) || BOOKS[0];

  return (
    <>
      <PageHeader title="Books" description={`Books of account for ${coverage.scope_label}, read from the ledger behind every transaction.`} />
      <Tabs label="Books" value={current.id} onChange={(id) => setSearch(id === BOOKS[0].id ? {} : { book: id }, { replace: true })} tabs={BOOKS.map((b) => ({ id: b.id, label: b.label }))} />
      <Book key={current.id} book={current} range={range} onRange={setRange} base={base} />
    </>
  );
}
