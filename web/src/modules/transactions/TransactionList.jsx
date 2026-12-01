import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatMoney, formatQty, humanize } from '../../lib/format.js';
import { Button, DataTable, LinkButton, PageHeader, Pagination, Select, Stat, StatRow, TextInput, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { AccountPicker } from './AccountPicker.jsx';
import { DateRange } from './DateRange.jsx';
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

  const newLink = embedded ? `/transactions/new?account_id=${accountId}` : '/transactions/new';
  const actions = hasRole(user, 'admin', 'operations') ? (
    <>
      {!embedded ? <LinkButton to="/transactions/batch">Quick batch entry</LinkButton> : null}
      <LinkButton to={newLink} variant={embedded ? undefined : 'primary'}>
        New transaction
      </LinkButton>
    </>
  ) : null;

  return (
    <>
      {!embedded ? <PageHeader title="Transactions" description={`Every posting for ${coverage.scope_label}. The coverage bar at the top sets which accounts are searched.`} actions={actions} /> : null}
      <Toolbar aria-label="Transaction filters">
        <TextInput type="search" aria-label="Search reference or narration" placeholder="Reference or narration" value={filters.q} onChange={(q) => update({ q })} />
        {!embedded ? <AccountPicker aria-label="Filter by account" placeholder="Account: all in coverage" value={filters.account_id ? Number(filters.account_id) : null} onChange={(id) => update({ account_id: id ?? '' })} /> : null}
        <SecurityPicker aria-label="Filter by security" placeholder="Security: any" value={filters.security_id ? Number(filters.security_id) : null} onChange={(id) => update({ security_id: id ?? '' })} />
        <Select aria-label="Filter by family" placeholder="Family: any" value={filters.family} onChange={(family) => update({ family, type: '' })} options={TYPE_FAMILIES} />
        <Select aria-label="Filter by type" placeholder="Type: any" value={filters.type} onChange={(type) => update({ type })} options={typeOptions} />
      </Toolbar>
      <Toolbar aria-label="More transaction filters">
        <DateRange label="Trade date" allowAll value={{ from: filters.from, to: filters.to }} today={coverage.as_of || undefined} onChange={({ from, to }) => update({ from, to })} />
        <Select aria-label="Filter by status" placeholder="Status: any" value={filters.status} onChange={(status) => update({ status })} options={STATUSES.map((s) => ({ value: s, label: humanize(s) }))} />
        <Select aria-label="Filter by source" placeholder="Source: any" value={filters.source} onChange={(source) => update({ source })} options={SOURCES.map((s) => ({ value: s, label: humanize(s) }))} />
        {filtered ? (
          <Button variant="quiet" size="sm" onClick={() => update(Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, DEFAULTS[k]])))}>
            Clear filters
          </Button>
        ) : null}
        <ToolbarSpacer />
        {embedded ? actions : null}
        <Button onClick={exportCsv} busy={exporting} disabled={!list.data?.total}>
          Export CSV
        </Button>
      </Toolbar>
      <DataTable
        caption="Transactions"
        columns={[
          { key: 'trade_date', label: 'Trade date', format: 'date', sortable: true, width: 112 },
          ...(embedded ? [] : [{ key: 'account_code', label: 'Account', render: (row) => <span title={row.account_name}>{row.account_code}</span> }]),
          { key: 'type_name', label: 'Type' },
          { key: 'security_name', label: 'Security' },
          { key: 'quantity', label: 'Quantity', align: 'right', sortable: true, format: (v, row) => (row.qty_effect === 0 ? '' : formatQty(v)) },
          { key: 'price', label: 'Price', align: 'right', format: (v, row) => (row.qty_effect === 0 ? '' : formatQty(v, { minDecimals: 2 })) },
          { key: 'net_amount', label: 'Net amount', format: 'money', signed: true, sortable: true },
          { key: 'status', label: 'Status', format: 'status', width: 110 },
        ]}
        rows={list.data?.rows}
        loading={list.isFetching}
        error={list.error}
        onRetry={list.refetch}
        sort={{ key: filters.sort, dir: filters.dir }}
        onSort={(sort, dir) => update({ sort, dir })}
        onRowClick={(row) => navigate(`/transactions/${row.id}`)}
        empty={
          filtered
            ? { title: 'No transactions match these filters', description: 'Widen the dates, clear a filter, or change the coverage in the bar at the top.' }
            : { title: 'No transactions yet', description: 'Enter the first one with New transaction, or load a file from the imports screen.' }
        }
      />
      {list.data?.totals && list.data.total ? (
        <StatRow>
          <Stat label="Cash in" value={formatMoney(list.data.totals.cash_in)} hint={`All ${formatQty(list.data.total)} matching, not only this page`} />
          <Stat label="Cash out" value={formatMoney(list.data.totals.cash_out)} hint="Reversed entries are left out" />
          <Stat label="Net cash" value={formatMoney(list.data.totals.net, { sign: true })} signValue={list.data.totals.net} />
        </StatRow>
      ) : null}
      <Pagination page={Number(filters.page)} pageSize={Number(filters.pageSize)} total={list.data?.total} onPageChange={(p) => update({ page: String(p) })} onPageSizeChange={(size) => update({ pageSize: String(size), page: '1' })} />
    </>
  );
}
