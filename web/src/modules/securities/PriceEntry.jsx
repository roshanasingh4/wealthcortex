import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, NumberInput, PageHeader, Pagination, Select, Tabs, TextInput, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { FAMILIES, familyLabel } from './families.js';
import { price4 } from './SecuritySearch.jsx';
import { sameDecimal, useDebounced, WRITE_ROLES } from './util.js';
import './securities.css';

/**
 * A draft is worth sending when something was typed and it is not simply the price
 * already on file for the chosen date.
 */
export function isChanged(row, draft, date) {
  if (draft === undefined || draft === null || String(draft).trim() === '') return false;
  return !(row.price_date === date && sameDecimal(row.price, draft));
}

/** Enter the day's prices for many securities at once, and see which are missing. */
export function PriceEntry() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'missing' ? 'missing' : 'all';
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canWrite = hasRole(user, WRITE_ROLES);

  const [date, setDate] = useState(today());
  const [q, setQ] = useState('');
  const [family, setFamily] = useState('');
  const term = useDebounced(q.trim());
  // Typed prices and row errors are kept by security id, so they survive searching and switching tabs.
  const [drafts, setDrafts] = useState({});
  const [known, setKnown] = useState({});
  const [rowErrors, setRowErrors] = useState({});
  const [summary, setSummary] = useState(null);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  // Every active security, a page at a time, each with its last price on or before the chosen date.
  const search = useQuery({
    queryKey: ['securities', 'price-grid', date, term, family, page, pageSize],
    queryFn: () => api.get('/securities/price-grid', { date, q: term, family, page, pageSize }),
    placeholderData: keepPreviousData,
    enabled: tab === 'all' && Boolean(date),
  });
  const missing = useQuery({
    queryKey: ['securities', 'prices-missing', date],
    queryFn: () => api.get('/prices/missing', { date }),
    enabled: Boolean(date),
  });

  // Both sources become the same row shape: { id, code, name, family, price, price_date }.
  const missingRows = (missing.data?.rows || [])
    .filter((r) => !family || r.family === family)
    .filter((r) => !term || `${r.code} ${r.name} ${r.isin || ''}`.toLowerCase().includes(term.toLowerCase()))
    .map((r) => ({ ...r, price: r.last_close, price_date: r.last_price_date }));
  const rows = tab === 'missing' ? missingRows : search.data?.rows || [];
  const active = tab === 'missing' ? missing : search;

  const setDraft = (row, value) => {
    setDrafts((current) => ({ ...current, [row.id]: value }));
    setKnown((current) => ({ ...current, [row.id]: row }));
    if (rowErrors[row.id]) setRowErrors((current) => ({ ...current, [row.id]: undefined }));
  };

  const changed = Object.keys(drafts)
    .map((id) => known[id])
    .filter((row) => row && isChanged(row, drafts[row.id], date));

  const save = useMutation({
    mutationFn: (sent) => api.post('/prices/bulk', sent.map((row) => ({ security_id: row.id, date, close: drafts[row.id], source: 'manual' }))),
    onSuccess: (result, sent) => {
      const errors = {};
      for (const failure of result.errors || []) {
        const row = sent[failure.index];
        if (row) errors[row.id] = failure.details?.[0]?.message && failure.details[0].message !== failure.message ? `${failure.message}: ${failure.details[0].message}` : failure.message;
      }
      // Saved rows leave the draft; failed rows keep what was typed so it can be corrected.
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => errors[id])));
      setRowErrors(errors);
      const saved = (result.inserted || 0) + (result.updated || 0);
      setSummary({ saved, failed: result.failed || 0, date });
      if (result.failed) toast.error(`${result.failed} of ${result.received} prices were not saved. The rows are marked.`);
      else toast.success(saved === 1 ? '1 price saved' : `${saved} prices saved`);
      queryClient.invalidateQueries({ queryKey: ['securities'] });
      queryClient.invalidateQueries({ queryKey: ['resource', 'prices'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const columns = [
    { key: 'code', label: 'Code', width: 140, render: (row) => <Link to={`/securities/${row.id}?tab=prices`}>{row.code}</Link> },
    { key: 'name', label: 'Name' },
    { key: 'family', label: 'Type', width: 130, format: familyLabel },
    { key: 'price', label: 'Last price', align: 'right', width: 120, format: price4 },
    { key: 'price_date', label: 'Last price date', width: 130, format: 'date' },
    ...(tab === 'missing' ? [{ key: 'days_stale', label: 'Days old', align: 'right', width: 90, format: (v) => (v === null || v === undefined ? 'Never priced' : formatQty(v, { maxDecimals: 0 })) }] : []),
    ...(canWrite
      ? [
          {
            key: 'new_price',
            label: `Price on ${formatDate(date)}`,
            align: 'right',
            width: 200,
            render: (row) => (
              <span className="securities-pricecell">
                <NumberInput
                  aria-label={`New price for ${row.code}`}
                  invalid={Boolean(rowErrors[row.id])}
                  className="securities-pricecell__input"
                  value={drafts[row.id] ?? ''}
                  onChange={(value) => setDraft(row, value)}
                  allowNegative={false}
                  disabled={save.isPending}
                />
                {rowErrors[row.id] ? (
                  <span className="securities-pricecell__error" role="alert">
                    {rowErrors[row.id]}
                  </span>
                ) : null}
              </span>
            ),
          },
        ]
      : []),
  ];

  const missingCount = missing.data?.rows?.length;
  return (
    <>
      <PageHeader
        title="Price entry"
        description="Type the closing price or NAV for the date. Only the rows you change are saved."
        actions={
          canWrite ? (
            <Button variant="primary" onClick={() => save.mutate(changed)} disabled={!changed.length || !date} busy={save.isPending}>
              {changed.length ? `Save prices (${changed.length})` : 'Save prices'}
            </Button>
          ) : null
        }
      />
      <Toolbar>
        <Field label="Price date" className="securities-datefield">
          <DateInput
            value={date}
            max={today()}
            onChange={(value) => {
              setDate(value);
              setPage(1);
              setRowErrors({});
              setSummary(null);
            }}
          />
        </Field>
        <TextInput type="search" className="securities-search" aria-label="Search securities" placeholder="Code, name or ISIN" value={q} onChange={(value) => { setQ(value); setPage(1); }} />
        <Select aria-label="Filter by family" placeholder="Family: any" value={family} onChange={(value) => { setFamily(value); setPage(1); }} options={FAMILIES} />
        <ToolbarSpacer />
        {changed.length ? (
          <Button
            variant="quiet"
            size="sm"
            onClick={() => {
              setDrafts({});
              setRowErrors({});
            }}
          >
            Clear typed prices
          </Button>
        ) : null}
      </Toolbar>
      <Tabs
        label="Securities to price"
        value={tab}
        onChange={(next) => setSearchParams(next === 'missing' ? { tab: 'missing' } : {}, { replace: true })}
        tabs={[
          { id: 'all', label: 'All securities' },
          { id: 'missing', label: 'Missing prices', count: missingCount },
        ]}
      />
      {summary ? (
        <p className="securities-note" role="status">
          {summary.saved} saved for {formatDate(summary.date)}.{summary.failed ? ` ${summary.failed} not saved; correct the marked rows and save again.` : ''}
        </p>
      ) : null}
      {tab === 'missing' && missing.data ? (
        <p className="muted securities-foot">
          Active securities with no price on {formatDate(missing.data.date)} or in the {missing.data.stale_after_days} days before it.
        </p>
      ) : null}
      <DataTable
        columns={columns}
        rows={rows}
        loading={active.isPending}
        error={active.error}
        onRetry={active.refetch}
        maxHeight="none"
        empty={
          tab === 'missing'
            ? { title: 'No prices are missing', description: `Every active security has a price within ${missing.data?.stale_after_days ?? 5} days of this date.` }
            : { title: 'No security matches', description: 'Check the spelling, try the ISIN, or clear the family filter.' }
        }
      />
      {tab === 'all' ? (
        <>
          <Pagination page={page} pageSize={pageSize} total={search.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />
          {changed.length ? <p className="muted securities-foot">The prices you have typed are kept while you search and change pages.</p> : null}
        </>
      ) : null}
    </>
  );
}
