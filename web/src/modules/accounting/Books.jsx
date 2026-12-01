import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { BookOpen, CalendarClock, CalendarDays, CheckCircle2, ClipboardCopy, Download, FileDown } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Badge, Banner, Button, DropdownMenu, FilterBar, FilterChip, MenuItem, PageHeader, Tabs, Tooltip, useToast } from '../../ui';
import { DateRange } from '../transactions/DateRange.jsx';
import { LedgerTable, ledgerCsv } from '../transactions/LedgerTable.jsx';
import { SecurityPicker } from '../transactions/SecurityPicker.jsx';
import { saveCsv } from '../transactions/lib/csv.js';
import { presetRange } from '../transactions/lib/dates.js';
import { BOOKS, balanceLine, csvToTsv } from './books.js';
import './accounting.css';

const KINDS = [
  { value: 'dividend', label: 'Dividends' },
  { value: 'interest', label: 'Interest' },
  { value: 'other', label: 'Other income' },
];

/** One book: its filters, the table and the export menu. */
function Book({ book, range, onRange, base }) {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const toast = useToast();
  const [securityId, setSecurityId] = useState(null);
  const [security, setSecurity] = useState(null);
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
  const csv = () => ledgerCsv(data, { ...book.options, hide: [] });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(csvToTsv(csv()));
      toast.success(`${book.label} copied`, { description: 'Paste it into a spreadsheet.' });
    } catch {
      toast.error('The book could not be copied. Download the CSV instead.');
    }
  };

  return (
    <div role="tabpanel" aria-label={book.label} className="accounting-book">
      <FilterBar
        aria-label={`${book.label} filters`}
        actions={
          <DropdownMenu
            align="end"
            label={`Export ${book.label.toLowerCase()}`}
            trigger={
              <Button icon={Download} disabled={!hasRows}>
                Export
              </Button>
            }
          >
            <MenuItem icon={FileDown} onSelect={() => saveCsv(filename, csv())}>
              Download CSV
            </MenuItem>
            <MenuItem icon={ClipboardCopy} onSelect={copy}>
              Copy for a spreadsheet
            </MenuItem>
          </DropdownMenu>
        }
      >
        {ranged ? (
          <DateRange label="Period" value={range} today={base} onChange={onRange} />
        ) : (
          <Tooltip content="Change the date in the bar at the top">
            <Badge icon={CalendarDays} className="accounting-asof">
              As of {data?.as_of ? formatDate(data.as_of) : 'the latest processed date'}
            </Badge>
          </Tooltip>
        )}
        {book.security ? (
          <FilterChip
            label="Security"
            valueLabel={securityId ? security?.code || `#${securityId}` : null}
            onClear={() => {
              setSecurityId(null);
              setSecurity(null);
            }}
            width={340}
          >
            {({ close }) => (
              <SecurityPicker
                inline
                aria-label="Security"
                autoFocus
                value={securityId}
                selected={security || undefined}
                onChange={(id, option) => {
                  setSecurityId(id);
                  setSecurity(option);
                  if (id) close();
                }}
              />
            )}
          </FilterChip>
        ) : null}
        {book.kind ? <FilterChip label="Kind" aria-label="Kind of income" value={kind} onChange={setKind} options={KINDS} /> : null}
        {balance?.ok ? (
          <span className="accounting-balance" role="status">
            <Badge tone="positive" icon={CheckCircle2}>
              {balance.title}
            </Badge>
            <span className="accounting-balance__detail">{balance.detail}</span>
          </span>
        ) : null}
      </FilterBar>
      {balance && !balance.ok ? (
        <Banner tone="error" title={balance.title}>
          {balance.detail}
        </Banner>
      ) : null}
      <LedgerTable
        caption={book.label}
        data={ready ? data : { columns: [], rows: [] }}
        options={book.options}
        loading={ready && query.isFetching}
        error={query.error}
        onRetry={query.refetch}
        onRowClick={(row) => row.txn_id && navigate(`/transactions/${row.txn_id}`)}
        empty={
          ready
            ? { icon: BookOpen, title: `Nothing in the ${book.label.toLowerCase()} for ${coverage.scope_label}`, description: ranged ? 'Widen the period, or change the coverage in the bar at the top.' : 'Pick a later as-of date or a wider coverage in the bar at the top.' }
            : { icon: CalendarClock, title: 'Choose a period', description: 'Give both a from and a to date.' }
        }
      />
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
      <PageHeader title="Books of account" description={`${current.description} Read from the ledger behind every transaction of ${coverage.scope_label}.`}>
        <Tabs label="Books" value={current.id} onChange={(id) => setSearch(id === BOOKS[0].id ? {} : { book: id }, { replace: true })} tabs={BOOKS.map((b) => ({ id: b.id, label: b.label }))} />
      </PageHeader>
      <Book key={current.id} book={current} range={range} onRange={setRange} base={base} />
    </>
  );
}
