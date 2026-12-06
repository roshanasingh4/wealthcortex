import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Ban, Boxes, CircleCheck, Plus, RefreshCw, SearchX, ShieldCheck, ShoppingCart } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatMoney } from '../../lib/format.js';
import { Button, DataTable, Dialog, Field, FilterBar, FilterChip, PageHeader, Pagination, RefPicker, SearchInput, Tabs, Textarea, useToast } from '../../ui';
import { NewOrderDialog } from './NewOrderDialog.jsx';
import { CheckResult, DEAL_ROLES, ORDER_ROLES, SideBadge, TradeStatus, VERIFY_ROLES, orderSize, useDebounced } from './util.jsx';
import './orders.css';

const VIEWS = [
  { id: 'all', label: 'All', statuses: '' },
  { id: 'draft', label: 'Draft', statuses: 'draft' },
  { id: 'verified', label: 'Verified', statuses: 'verified' },
  { id: 'working', label: 'With the dealer', statuses: 'blocked,sent,part_filled' },
  { id: 'filled', label: 'Filled', statuses: 'filled' },
  { id: 'cancelled', label: 'Cancelled', statuses: 'cancelled,rejected' },
];
const countOf = (counts, view) => (view.statuses ? view.statuses.split(',').reduce((n, s) => n + (counts?.[s] || 0), 0) : Object.values(counts || {}).reduce((n, c) => n + c, 0));

function ReasonDialog({ title, help, confirmLabel, destructive, busy, onConfirm, onClose, children }) {
  const [reason, setReason] = useState('');
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      size={children ? 'md' : 'sm'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Keep as it is</Button>
          <Button variant={destructive ? 'danger' : 'primary'} disabled={!reason.trim()} busy={busy} onClick={() => onConfirm(reason.trim())}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="stack">
        {children}
        <Field label="Reason" required help={help}>
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </div>
    </Dialog>
  );
}
export { ReasonDialog };

function BlockDialog({ count, busy, onConfirm, onClose }) {
  const [brokerId, setBrokerId] = useState(null);
  const [exchangeId, setExchangeId] = useState(null);
  return (
    <Dialog
      open
      onClose={onClose}
      title="Create block"
      description={`${count} verified ${count === 1 ? 'order is' : 'orders are'} grouped by security, side, order type and limit price. Each group becomes one block for the broker.`}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => onConfirm({ broker_id: brokerId, exchange_id: exchangeId })}>
            Create block
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="Broker">
          <RefPicker resource="brokers" value={brokerId} onChange={(id) => setBrokerId(id)} />
        </Field>
        <Field label="Exchange">
          <RefPicker resource="exchanges" value={exchangeId} onChange={(id) => setExchangeId(id)} />
        </Field>
      </div>
    </Dialog>
  );
}

/** The order book: every order in the coverage with its pre-trade check, and the bulk actions on drafts and verified orders. */
export function OrderBook() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [view, setView] = useState('all');
  const [q, setQ] = useState('');
  const [side, setSide] = useState('');
  const [source, setSource] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState([]);
  const [dialog, setDialog] = useState(null); // 'new' | 'cancel' | 'block' | { override: order }
  const term = useDebounced(q.trim());

  const params = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, status: VIEWS.find((x) => x.id === view).statuses, q: term, side, source, page, pageSize };
  const orders = useQuery({ queryKey: ['orders', 'list', params], queryFn: () => api.get('/orders', params), placeholderData: keepPreviousData });
  // The counts on the tabs are of the whole book for this coverage. The list's own counts follow
  // the search and the filters (they fall to 0 when nothing matches), so they are asked for
  // separately, without them.
  const countParams = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, page: 1, pageSize: 1 };
  const counts = useQuery({ queryKey: ['orders', 'counts', countParams], queryFn: () => api.get('/orders', countParams), select: (data) => data.counts || {} });
  const rows = orders.data?.rows || [];
  const chosen = rows.filter((r) => selected.map(String).includes(String(r.id)));
  const only = (...statuses) => chosen.length > 0 && chosen.every((r) => statuses.includes(r.status));
  const done = () => {
    setSelected([]);
    setDialog(null);
    queryClient.invalidateQueries({ queryKey: ['orders'] });
  };
  const fail = (error) => toast.error(errorMessage(error));
  const ids = chosen.map((r) => r.id);

  const verify = useMutation({
    mutationFn: () => api.post('/orders/verify', { ids }),
    onSuccess: (r) => {
      if (r.verified.length) toast.success(r.verified.length === 1 ? '1 order verified' : `${r.verified.length} orders verified`);
      if (r.failed.length) toast.error(`${r.failed.length === 1 ? '1 order was' : `${r.failed.length} orders were`} not verified. The errors are shown in the Checks column.`);
      done();
    },
    onError: fail,
  });
  const recheck = useMutation({ mutationFn: () => api.post('/orders/recheck', { ids }), onSuccess: () => { toast.success('Checks run again'); done(); }, onError: fail });
  const cancel = useMutation({ mutationFn: (reason) => api.post('/orders/cancel', { ids, reason }), onSuccess: () => { toast.success(ids.length === 1 ? 'Order cancelled' : `${ids.length} orders cancelled`); done(); }, onError: fail });
  const block = useMutation({
    mutationFn: (body) => api.post('/orders/blocks', { order_ids: ids, ...body }),
    onSuccess: (r) => {
      toast.success(r.blocks.length === 1 ? 'Block created' : `${r.blocks.length} blocks created`);
      done();
      navigate(r.blocks.length === 1 ? `/orders/blocks/${r.blocks[0].id}` : '/orders/blocks');
    },
    onError: fail,
  });
  const override = useMutation({
    mutationFn: ({ id, reason }) => api.post(`/orders/${id}/override`, { reason }),
    onSuccess: () => { toast.success('Constraint errors overridden'); done(); },
    onError: fail,
  });

  const canOrder = hasRole(user, ...ORDER_ROLES);
  const canOverride = hasRole(user, 'admin', 'compliance');
  const overridable = (row) => row.status === 'draft' && row.has_errors && (row.check_result?.errors || []).every((e) => e.overridable);

  const filtered = Boolean(term || side || source || view !== 'all');
  const clearFilters = () => { setSide(''); setSource(''); setPage(1); };

  return (
    <>
      <PageHeader
        title="Order book"
        description={`Orders for ${coverage.scope_label}, each checked for cash, saleable quantity and constraints.`}
        actions={canOrder ? <Button variant="primary" icon={Plus} onClick={() => setDialog('new')}>New order</Button> : null}
      >
        <Tabs
          label="Orders by status"
          value={view}
          onChange={(id) => { setView(id); setPage(1); setSelected([]); }}
          tabs={VIEWS.map((x) => ({ id: x.id, label: x.label, count: counts.data ? countOf(counts.data, x) : undefined }))}
        />
      </PageHeader>
      <FilterBar aria-label="Filters" onClear={side || source ? clearFilters : undefined}>
        <SearchInput className="orders-search" aria-label="Search orders" placeholder="Search account or security" value={q} onChange={(value) => { setQ(value); setPage(1); }} />
        <FilterChip label="Side" value={side} onChange={(value) => { setSide(value); setPage(1); }} options={[{ value: 'buy', label: 'Buy' }, { value: 'sell', label: 'Sell' }]} />
        <FilterChip label="Source" value={source} onChange={(value) => { setSource(value); setPage(1); }} options={[{ value: 'manual', label: 'Entered by hand' }, { value: 'rebalance', label: 'Rebalance' }, { value: 'plan', label: 'Systematic plan' }]} />
      </FilterBar>
      <DataTable
        caption="Orders"
        columns={[
          { key: 'id', label: 'Order', width: 64, mono: true },
          { key: 'order_date', label: 'Date', width: 94, format: 'date', hideBelow: 1100 },
          { key: 'valid_until', label: 'Good until', width: 100, format: 'date', hideBelow: 1300 },
          { key: 'account_code', label: 'Account', width: 92, mono: true, render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code}</Link> },
          { key: 'security_name', label: 'Security', truncate: 170 },
          { key: 'side', label: 'Side', width: 60, render: (row) => <SideBadge side={row.side} /> },
          {
            key: 'quantity', label: 'Size', align: 'right', width: 150,
            render: (row) => (
              <span className="num">
                {orderSize(row)}
                {row.order_type === 'limit' ? <span className="orders-limit" title={`Limit order at ${formatMoney(row.limit_price)}`}> @ {formatMoney(row.limit_price)}</span> : null}
              </span>
            ),
          },
          { key: 'est_value', label: 'Est. value', format: 'money', width: 110 },
          { key: 'filled_quantity', label: 'Filled', format: 'qty', width: 70, hideBelow: 1100 },
          { key: 'status', label: 'Status', width: 124, render: (row) => <TradeStatus status={row.status} /> },
          {
            key: 'check_result', label: 'Checks', width: 140,
            render: (row) => (row.status === 'cancelled'
              ? <span className="orders-cancelreason" title={row.cancel_reason || undefined}>{row.cancel_reason || '–'}</span>
              : <CheckResult result={row.check_result} compact />),
          },
        ]}
        rows={rows}
        loading={orders.isPending}
        error={orders.error}
        onRetry={orders.refetch}
        selectable
        selected={selected}
        onSelectedChange={setSelected}
        bulkActions={() => (
          <>
            {hasRole(user, ...VERIFY_ROLES) ? <Button size="sm" icon={CircleCheck} onClick={() => verify.mutate()} disabled={!only('draft')} busy={verify.isPending}>Verify</Button> : null}
            {canOrder ? <Button size="sm" icon={RefreshCw} onClick={() => recheck.mutate()} disabled={!only('draft', 'verified')} busy={recheck.isPending}>Check again</Button> : null}
            {hasRole(user, ...DEAL_ROLES) ? <Button size="sm" icon={Boxes} onClick={() => setDialog('block')} disabled={!only('verified')}>Create block</Button> : null}
            {canOrder ? <Button size="sm" variant="danger" icon={Ban} onClick={() => setDialog('cancel')} disabled={!only('draft', 'verified', 'blocked')}>Cancel orders</Button> : null}
          </>
        )}
        rowActions={canOverride ? (row) => (overridable(row) ? <Button size="sm" icon={ShieldCheck} onClick={() => setDialog({ override: row })}>Override</Button> : null) : undefined}
        empty={filtered
          ? { icon: SearchX, title: 'No orders match', description: 'Try another status tab, clear the search or remove a filter.' }
          : { icon: ShoppingCart, title: 'No orders yet', description: 'Enter an order, or create orders from a rebalance or a systematic plan.', action: canOrder ? <Button icon={Plus} onClick={() => setDialog('new')}>New order</Button> : undefined }}
        footer={<Pagination page={page} pageSize={pageSize} total={orders.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
      />

      {dialog === 'new' ? <NewOrderDialog onClose={() => setDialog(null)} onCreated={done} /> : null}
      {dialog === 'cancel' ? (
        <ReasonDialog title={ids.length === 1 ? 'Cancel this order?' : `Cancel ${ids.length} orders?`} confirmLabel="Cancel orders" destructive busy={cancel.isPending} onConfirm={(reason) => cancel.mutate(reason)} onClose={() => setDialog(null)} help="Kept on the order for the audit trail." />
      ) : null}
      {dialog === 'block' ? <BlockDialog count={ids.length} busy={block.isPending} onConfirm={(body) => block.mutate(body)} onClose={() => setDialog(null)} /> : null}
      {dialog?.override ? (
        <ReasonDialog
          title={`Override constraint errors on order ${dialog.override.id}`}
          confirmLabel="Override errors"
          busy={override.isPending}
          onConfirm={(reason) => override.mutate({ id: dialog.override.id, reason })}
          onClose={() => setDialog(null)}
          help="Recorded against the rule as an approved exception before the trade."
        >
          <CheckResult result={dialog.override.check_result} />
        </ReasonDialog>
      ) : null}
    </>
  );
}
