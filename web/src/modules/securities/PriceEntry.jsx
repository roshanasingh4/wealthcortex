import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty, today } from '../../lib/format.js';
import { CircleCheck, SearchX } from 'lucide-react';
import { Badge, Banner, Button, DataTable, DateInput, FilterBar, FilterChip, FormActions, NumberInput, PageHeader, Pagination, SearchInput, Tabs, useToast } from '../../ui';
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
/** '+25.00% (100.00 on 2 May 2025)' for a price flagged by the server. */
export const movedText = (w) => `${String(w.change_pct).startsWith('-') ? '' : '+'}${w.change_pct}% (${formatQty(w.previous_close, { minDecimals: 2 })} on ${formatDate(w.previous_date)})`;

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
      // Prices that moved more than the alert percentage are saved, and pointed out so that a slip is caught the same day.
      const moved = (result.warnings || []).map((w) => ({ ...w, code: sent[w.index]?.code || w.security_code }));
      setSummary({ saved, failed: result.failed || 0, date, moved });
      if (result.failed) toast.error(`${result.failed} of ${result.received} prices were not saved. The rows are marked.`);
      else toast.success(saved === 1 ? '1 price saved' : `${saved} prices saved`);
      queryClient.invalidateQueries({ queryKey: ['securities'] });
      queryClient.invalidateQueries({ queryKey: ['resource', 'prices'] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const columns = [
    { key: 'code', label: 'Code', width: 150, mono: true, render: (row) => <Link to={`/securities/${row.id}?tab=prices`}>{row.code}</Link> },
    { key: 'name', label: 'Name' },
    { key: 'family', label: 'Type', width: 140, format: (v) => (v ? <Badge>{familyLabel(v)}</Badge> : '—') },
    { key: 'price', label: 'Last price', align: 'right', width: 120, format: price4 },
    { key: 'price_date', label: 'Last price date', width: 130, format: 'date' },
    ...(tab === 'missing'
      ? [{ key: 'days_stale', label: 'Days old', align: 'right', width: 110, format: (v) => (v === null || v === undefined ? <Badge tone="warning">Never priced</Badge> : formatQty(v, { maxDecimals: 0 })) }]
      : []),
    ...(canWrite
      ? [
          {
            key: 'new_price',
            label: `Price on ${formatDate(date)}`,
            align: 'right',
            width: 190,
            className: 'securities-pricecell',
            render: (row) => {
              const dirty = isChanged(row, drafts[row.id], date);
              return (
                <span className={`securities-price${dirty ? ' is-changed' : ''}${rowErrors[row.id] ? ' is-error' : ''}`}>
                  <NumberInput
                    aria-label={`New price for ${row.code}`}
                    invalid={Boolean(rowErrors[row.id])}
                    className="securities-price__input"
                    placeholder={row.price_date === date && row.price ? price4(row.price) : ''}
                    value={drafts[row.id] ?? ''}
                    onChange={(value) => setDraft(row, value)}
                    allowNegative={false}
                    disabled={save.isPending}
                  />
                  {rowErrors[row.id] ? (
                    <span className="securities-price__error" role="alert">
                      {rowErrors[row.id]}
                    </span>
                  ) : null}
                </span>
              );
            },
          },
        ]
      : []),
  ];

  const missingCount = missing.data?.rows?.length;
  const filtered = Boolean(term || family);
  const discard = () => {
    setDrafts({});
    setRowErrors({});
  };
  return (
    <>
      <PageHeader title="Price entry" description="Type the closing price or NAV for the date. Only the rows you change are saved.">
        <Tabs
          label="Securities to price"
          value={tab}
          onChange={(next) => setSearchParams(next === 'missing' ? { tab: 'missing' } : {}, { replace: true })}
          tabs={[
            { id: 'all', label: 'All securities' },
            { id: 'missing', label: 'Missing prices', count: missingCount },
          ]}
        />
      </PageHeader>
      <FilterBar aria-label="Price date and filters" onClear={family ? () => { setFamily(''); setPage(1); } : undefined}>
        <label className="securities-datepick">
          <span className="securities-datepick__label">Price date</span>
          <DateInput
            className="securities-datepick__input"
            value={date}
            max={today()}
            onChange={(value) => {
              setDate(value);
              setPage(1);
              setRowErrors({});
              setSummary(null);
            }}
          />
        </label>
        <SearchInput className="securities-search" aria-label="Search securities" placeholder="Code, name or ISIN" value={q} onChange={(value) => { setQ(value); setPage(1); }} />
        <FilterChip label="Type" value={family} onChange={(value) => { setFamily(value); setPage(1); }} options={FAMILIES} />
      </FilterBar>
      {summary ? (
        <Banner tone={summary.failed ? 'warning' : 'success'} role="status" className="securities-banner" onDismiss={() => setSummary(null)}>
          {summary.saved} saved for {formatDate(summary.date)}.{summary.failed ? ` ${summary.failed} not saved; correct the marked rows and save again.` : ''}
        </Banner>
      ) : null}
      {summary?.moved?.length ? (
        <Banner tone="warning" role="status" className="securities-banner" title={summary.moved.length === 1 ? 'One price moved a lot. Check it' : `${summary.moved.length} prices moved a lot. Check them`}>
          {summary.moved.slice(0, 8).map((w) => `${w.code} ${movedText(w)}`).join('; ')}
          {summary.moved.length > 8 ? `; and ${summary.moved.length - 8} more` : ''}. They were saved as entered; enter the price again to correct one.
        </Banner>
      ) : null}
      <DataTable
        caption={tab === 'missing' ? 'Securities with a missing price' : 'Securities to price'}
        className="securities-pricegrid"
        columns={columns}
        rows={rows}
        loading={active.isPending}
        error={active.error}
        onRetry={active.refetch}
        maxHeight="none"
        footer={
          tab === 'all' ? (
            <Pagination page={page} pageSize={pageSize} total={search.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />
          ) : missing.data ? (
            <span className="securities-foot">
              Active securities with no price on {formatDate(missing.data.date)} or in the {missing.data.stale_after_days} days before it.
            </span>
          ) : null
        }
        empty={
          tab === 'missing' && !filtered
            ? { icon: CircleCheck, title: 'No prices are missing', description: `Every active security has a price within ${missing.data?.stale_after_days ?? 5} days of this date.` }
            : { icon: SearchX, title: 'No security matches', description: 'Check the spelling, try the ISIN, or clear the type filter.' }
        }
      />
      {canWrite ? (
        <FormActions
          wide
          start={
            changed.length ? (
              <span className="securities-savebar is-dirty">
                <span className="securities-savebar__dot" aria-hidden="true" />
                {changed.length === 1 ? '1 changed price' : `${changed.length} changed prices`} for {formatDate(date)}. They are kept while you search and change pages.
              </span>
            ) : (
              <span className="securities-savebar">No unsaved prices</span>
            )
          }
        >
          <Button variant="ghost" onClick={discard} disabled={!changed.length || save.isPending}>
            Discard changes
          </Button>
          <Button variant="primary" onClick={() => save.mutate(changed)} disabled={!changed.length || !date} busy={save.isPending}>
            {changed.length ? `Save prices (${changed.length})` : 'Save prices'}
          </Button>
        </FormActions>
      ) : null}
    </>
  );
}
