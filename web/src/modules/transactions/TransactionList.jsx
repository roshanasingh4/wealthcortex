import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatMoney, formatQty, humanize } from '../../lib/format.js';
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, CalendarDays, Download, Eye, MoreHorizontal, Pencil, Plus, Rows3, Scale, SearchX } from 'lucide-react';
import { Button, DataTable, DropdownMenu, FilterBar, FilterChip, IconButton, LinkButton, MenuItem, MetricCard, MetricRow, PageHeader, Pagination, SearchInput, useToast } from '../../ui';
import { AccountPicker } from './AccountPicker.jsx';
import { DateRangePanel, rangePreset, rangeText } from './DateRange.jsx';
import { SecurityPicker } from './SecurityPicker.jsx';
import { saveCsv, toCsv } from './lib/csv.js';
import { SOURCES, STATUSES, TYPE_FAMILIES } from './lib/txnTypes.js';
import './transactions.css';

const EXPORT_CAP = 5000;
const EXPORT_PAGE = 500;

const DEFAULTS = { q: '', account_id: '', security_id: '', family: '', type: '', from: '', to: '', status: '', source: '', sort: 'trade_date', dir: 'desc', page: '1', pageSize: '50' };

const CSV_COLUMNS = [
  { key: 'id', label: 'Transaction' }, { key: 'trade_date', label: 'Trade date' }, { key: 'settle_date', label: 'Settle date' },
  { key: 'account_code', label: 'Account code' }, { key: 'account_name', label: 'Account' }, { key: 'type_code', label: 'Type code' }, { key: 'type_name', label: 'Type' },
  { key: 'security_code', label: 'Security code' }, { key: 'security_name', label: 'Security' }, { key: 'quantity', label: 'Quantity' }, { key: 'price', label: 'Price' },
  { key: 'gross_amount', label: 'Gross amount' }, { key: 'brokerage', label: 'Brokerage' }, { key: 'taxes', label: 'Taxes' }, { key: 'other_charges', label: 'Other charges' },
  { key: 'accrued_interest', label: 'Accrued interest' }, { key: 'net_amount', label: 'Net amount' }, { key: 'status', label: 'Status' }, { key: 'source', label: 'Source' },
  { key: 'external_ref', label: 'External reference' }, { key: 'narration', label: 'Narration' },
];

/** Filter state lives in the address bar on the page, and in memory when embedded in another page. */
function useFilters(embedded) {
  const [search, setSearch] = useSearchParams();
  const [local, setLocal] = useState({});
  const read = (key) => (embedded ? local[key] : search.get(key)) ?? DEFAULTS[key];
  const filters = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, read(key)]));
  const update = (patch) => {
    // Any change other than paging starts again from the first page.
    const next = { ...filters, ...('page' in patch ? {} : { page: '1' }), ...patch };
    const kept = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== '' && value !== null && value !== undefined && String(value) !== DEFAULTS[key]).map(([k, v]) => [k, String(v)]));
    if (embedded) setLocal(kept);
    else setSearch(kept, { replace: true });
  };
  return [filters, update];
}

/**
 * Transaction search. On its own page it follows the coverage bar; pass
 * `accountId` to fix it to one account (the account page's Transactions tab).
 */
export function TransactionList({ accountId }) {
  const embedded = accountId !== undefined && accountId !== null;
  const coverage = useCoverage();
  const navigate = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const firm = useFirmContext();
  const [filters, update] = useFilters(embedded);
  const [exporting, setExporting] = useState(false);

  const types = useQuery({ queryKey: ['txn-types'], queryFn: () => api.get('/txn-types'), staleTime: 5 * 60 * 1000 });
  const scope = embedded ? { scope_kind: 'account', scope_id: accountId } : { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const { page, pageSize, ...criteria } = filters;
  const params = { ...scope, ...criteria };
  const list = useQuery({
    queryKey: ['transactions', params, page, pageSize],
    queryFn: () => api.get('/transactions', { ...params, page, pageSize }),
    placeholderData: keepPreviousData,
  });

  const typeOptions = (types.data || []).filter((t) => !filters.family || t.family === filters.family).map((t) => ({ value: t.code, label: t.name }));
  const filtered = Object.keys(DEFAULTS).some((key) => !['sort', 'dir', 'page', 'pageSize'].includes(key) && filters[key] !== '');

  const exportCsv = async () => {
    setExporting(true);
    try {
      const rows = [];
      let total = Infinity;
      for (let p = 1; rows.length < Math.min(total, EXPORT_CAP); p += 1) {
        const data = await api.get('/transactions', { ...params, page: p, pageSize: EXPORT_PAGE });
        total = data.total;
        if (!data.rows.length) break;
        rows.push(...data.rows);
      }
      const kept = rows.slice(0, EXPORT_CAP);
      saveCsv('transactions.csv', toCsv(CSV_COLUMNS, kept));
      if (total > EXPORT_CAP) toast.info(`Exported the first ${formatQty(EXPORT_CAP)} of ${formatQty(total)} transactions. Narrow the filters to export the rest.`);
      else toast.success(`Exported ${formatQty(kept.length)} transactions`);
    } catch (error) {
      toast.error(`The export failed. ${errorMessage(error)}`);
    } finally {
      setExporting(false);
    }
  };

  // The chips name the chosen account and security; an id that came from the address bar is looked up once.
  const [picked, setPicked] = useState({});
  const accountFilter = filters.account_id ? Number(filters.account_id) : null;
  const securityFilter = filters.security_id ? Number(filters.security_id) : null;
  const accountName = useQuery({
    queryKey: ['account', accountFilter],
    queryFn: () => api.get(`/accounts/${accountFilter}`),
    enabled: Boolean(accountFilter) && picked.account?.id !== accountFilter,
    staleTime: 5 * 60 * 1000,
  });
  const securityName = useQuery({
    queryKey: ['security-full', securityFilter],
    queryFn: () => api.get(`/securities/${securityFilter}/full`),
    enabled: Boolean(securityFilter) && picked.security?.id !== securityFilter,
    staleTime: 5 * 60 * 1000,
  });
  const accountChip = !accountFilter ? null : picked.account?.id === accountFilter ? picked.account.code : accountName.data?.code || `#${accountFilter}`;
  const securityChip = !securityFilter ? null : picked.security?.id === securityFilter ? picked.security.code : securityName.data?.code || `#${securityFilter}`;

  const canWrite = hasRole(user, 'admin', 'operations');
  const newLink = embedded ? `/transactions/new?account_id=${accountId}` : '/transactions/new';
  const newButton = canWrite ? (
    <LinkButton to={newLink} variant={embedded ? undefined : 'primary'} icon={Plus}>
      New transaction
    </LinkButton>
  ) : null;
  const range = { from: filters.from, to: filters.to };
  const today = coverage.as_of || undefined;
  const dated = Boolean(filters.from || filters.to);
  const datePreset = rangePreset(range, today, true);
  const totals = list.data?.totals;
  const total = list.data?.total;
  const loadingFirst = list.isPending;
  const currency = firm.base_currency || undefined;
  const money = (v) => formatMoney(v, { currency, decimals: 0 });

  return (
    <div className="transactions-list">
      {!embedded ? (
        <PageHeader
          title="Transactions"
          description={`Every posting for ${coverage.scope_label}.`}
          actions={
            canWrite ? (
              <>
                <LinkButton to="/transactions/batch" icon={Rows3}>
                  Quick batch entry
                </LinkButton>
                {newButton}
              </>
            ) : null
          }
        />
      ) : null}
      {loadingFirst || (totals && total) ? (
        <MetricRow columns={4} className="transactions-metrics">
          <MetricCard label={filtered ? 'Matching transactions' : 'Transactions'} icon={ArrowLeftRight} loading={loadingFirst} value={formatQty(total)} hint={filtered ? 'With these filters' : embedded ? 'In this account' : 'In this coverage'} />
          <MetricCard label="Cash in" icon={ArrowDownLeft} loading={loadingFirst} value={<span title={formatMoney(totals?.cash_in)}>{money(totals?.cash_in)}</span>} hint="Reversed entries left out" />
          <MetricCard label="Cash out" icon={ArrowUpRight} loading={loadingFirst} value={<span title={formatMoney(totals?.cash_out)}>{money(totals?.cash_out)}</span>} hint="Reversed entries left out" />
          <MetricCard label="Net cash" icon={Scale} loading={loadingFirst} value={<span title={formatMoney(totals?.net, { sign: true })}>{formatMoney(totals?.net, { sign: true, currency, decimals: 0 })}</span>} signValue={totals?.net} hint="All matching, not only this page" />
        </MetricRow>
      ) : null}
      <FilterBar
        className="transactions-list__filters"
        aria-label="Transaction filters"
        onClear={filtered ? () => update(Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, DEFAULTS[k]]))) : undefined}
        actions={
          <>
            <Button icon={Download} onClick={exportCsv} busy={exporting} disabled={!total}>
              Export CSV
            </Button>
            {embedded ? newButton : null}
          </>
        }
      >
        <SearchInput className="transactions-list__search" aria-label="Search reference or narration" placeholder="Search reference or narration" value={filters.q} onChange={(q) => update({ q })} />
        {!embedded ? (
          <FilterChip label="Account" valueLabel={accountChip} onClear={() => update({ account_id: '' })} width={320}>
            {({ close }) => (
              <AccountPicker
                inline
                aria-label="Filter by account"
                placeholder="Account code or name"
                autoFocus
                value={accountFilter}
                onChange={(id, account) => {
                  setPicked((p) => ({ ...p, account }));
                  update({ account_id: id ?? '' });
                  if (id) close();
                }}
              />
            )}
          </FilterChip>
        ) : null}
        <FilterChip label="Security" valueLabel={securityChip} onClear={() => update({ security_id: '' })} width={340}>
          {({ close }) => (
            <SecurityPicker
              inline
              aria-label="Filter by security"
              autoFocus
              value={securityFilter}
              onChange={(id, security) => {
                setPicked((p) => ({ ...p, security }));
                update({ security_id: id ?? '' });
                if (id) close();
              }}
            />
          )}
        </FilterChip>
        <FilterChip label="Family" value={filters.family} onChange={(family) => update({ family, type: '' })} options={TYPE_FAMILIES} />
        <FilterChip label="Type" value={filters.type} onChange={(type) => update({ type })} options={typeOptions} />
        <FilterChip label="Trade date" icon={CalendarDays} valueLabel={dated ? (datePreset.id === 'custom' ? rangeText(range) : datePreset.label) : null} onClear={() => update({ from: '', to: '' })} width={288}>
          {({ close }) => <DateRangePanel inset label="Trade date" allowAll value={range} today={today} onChange={({ from, to }) => update({ from, to })} onDone={close} />}
        </FilterChip>
        <FilterChip label="Status" value={filters.status} onChange={(status) => update({ status })} options={STATUSES.map((s) => ({ value: s, label: humanize(s) }))} />
        <FilterChip label="Source" value={filters.source} onChange={(source) => update({ source })} options={SOURCES.map((s) => ({ value: s, label: humanize(s) }))} />
      </FilterBar>
      <DataTable
        caption="Transactions"
        columns={[
          { key: 'trade_date', label: 'Trade date', format: 'date', sortable: true, width: 116 },
          ...(embedded ? [] : [{ key: 'account_code', label: 'Account', mono: true, width: 110, render: (row) => <span title={row.account_name}>{row.account_code}</span> }]),
          { key: 'type_name', label: 'Type' },
          {
            key: 'security_name',
            label: 'Security',
            render: (row) =>
              row.security_name ? (
                <span className="transactions-list__security">
                  <span className="truncate">{row.security_name}</span>
                  {row.security_code ? <span className="transactions-list__code">{row.security_code}</span> : null}
                </span>
              ) : (
                <span className="subtle">{row.narration || ''}</span>
              ),
          },
          { key: 'quantity', label: 'Quantity', align: 'right', sortable: true, format: (v, row) => (row.qty_effect === 0 ? '' : formatQty(v)) },
          { key: 'price', label: 'Price', align: 'right', format: (v, row) => (row.qty_effect === 0 ? '' : formatQty(v, { minDecimals: 2 })) },
          { key: 'net_amount', label: 'Net amount', format: 'money', signed: true, sortable: true },
          { key: 'status', label: 'Status', format: 'status', width: 116 },
        ]}
        rows={list.data?.rows}
        loading={list.isFetching}
        error={list.error}
        onRetry={list.refetch}
        sort={{ key: filters.sort, dir: filters.dir }}
        onSort={(sort, dir) => update({ sort, dir })}
        onRowClick={(row) => navigate(`/transactions/${row.id}`)}
        rowActions={(row) => (
          <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for transaction ${row.id}`} size="sm" tooltip={false} />}>
            <MenuItem icon={Eye} to={`/transactions/${row.id}`}>
              Open transaction
            </MenuItem>
            {canWrite && row.status === 'posted' && !row.reverses_txn_id ? (
              <MenuItem icon={Pencil} to={`/transactions/${row.id}/amend`}>
                Amend
              </MenuItem>
            ) : null}
          </DropdownMenu>
        )}
        empty={
          filtered
            ? { icon: SearchX, title: 'No transactions match these filters', description: 'Widen the dates, clear a filter, or change the coverage in the bar at the top.' }
            : { icon: ArrowLeftRight, title: 'No transactions yet', description: 'Enter the first one, or load a file from the imports screen.', action: newButton }
        }
        footer={<Pagination page={Number(filters.page)} pageSize={Number(filters.pageSize)} total={total} onPageChange={(p) => update({ page: String(p) })} onPageSizeChange={(size) => update({ pageSize: String(size), page: '1' })} />}
      />
    </div>
  );
}
