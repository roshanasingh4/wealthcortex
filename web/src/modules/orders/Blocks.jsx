import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney, formatQty, today } from '../../lib/format.js';
import { Ban, Blocks as BlocksIcon, Download, FileText, MoreHorizontal, Plus, Receipt, SearchX, Send, Split } from 'lucide-react';
import {
  Banner, Button, Card, CardBody, CardHeader, DataTable, DateInput, Dialog, DropdownMenu, EmptyState, ErrorState, Field, FilterBar, FilterChip, FormGrid, IconButton, KeyValue, LinkButton, MenuItem, MenuSeparator,
  MetricCard, MetricRow, NumberInput, PageHeader, ProgressBar, SkeletonTable, TextInput, Textarea, useToast,
} from '../../ui';
import { ReasonDialog } from './OrderBook.jsx';
import { DEAL_ROLES, SideBadge, TradeStatus, orderSize, sideLabel } from './util.jsx';
import './orders.css';

const blockSize = (b) => (b.basis === 'amount' ? `${formatMoney(b.total_amount)} (amount)` : formatQty(b.total_quantity));
/** Filled and total of a block in the unit it was placed in, as numbers for the bar only. */
const fillOf = (b) => (b.basis === 'amount' ? { value: Number(b.filled_amount) || 0, max: Number(b.total_amount) || 0 } : { value: Number(b.filled_quantity) || 0, max: Number(b.total_quantity) || 0 });
const UNPOSTED = ['entered', 'allocated'];
/** Whether a deal price is on the costly side of its block's limit: above it for a buy, below it for a sell. Exported for tests. */
export function outsideLimit(block, price) {
  if (block.order_type !== 'limit' || block.limit_price === null || block.limit_price === undefined || !/^\d+(\.\d+)?$/.test(String(price ?? ''))) return false;
  const p = Number(price);
  const limit = Number(block.limit_price);
  return block.side === 'buy' ? p > limit : p < limit;
}
const INTEREST_FAMILIES = ['debt', 'discounted'];

const trimZeros = (v) => (v === null || v === undefined ? '' : String(v).includes('.') ? String(v).replace(/0+$/, '').replace(/\.$/, '') : String(v));

/** Blocks sent, or to be sent, to brokers. */
export function Blocks() {
  const navigate = useNavigate();
  const [status, setStatus] = useState('');
  const blocks = useQuery({ queryKey: ['orders', 'blocks', status], queryFn: () => api.get('/orders/blocks', { status, pageSize: 200 }) });
  return (
    <>
      <PageHeader title="Blocks and deals" description="Verified orders in one security, gathered for a broker. Deals are entered against a block, allocated and posted." />
      <FilterBar aria-label="Filters">
        <FilterChip
          label="Status"
          value={status}
          onChange={setStatus}
          options={[{ value: 'open', label: 'Open' }, { value: 'sent,part_filled', label: 'With the broker' }, { value: 'filled', label: 'Filled' }, { value: 'cancelled', label: 'Cancelled' }]}
        />
      </FilterBar>
      <DataTable
        caption="Blocks"
        columns={[
          { key: 'id', label: 'Block', width: 72, mono: true },
          { key: 'security_name', label: 'Security', truncate: 280 },
          { key: 'side', label: 'Side', width: 64, render: (row) => <SideBadge side={row.side} /> },
          { key: 'broker_name', label: 'Broker', hideBelow: 900 },
          { key: 'total_quantity', label: 'Size', align: 'right', width: 160, render: (row) => <span className="num">{blockSize(row)}</span> },
          {
            key: 'filled_quantity', label: 'Filled', width: 190,
            render: (row) => {
              const fill = fillOf(row);
              return (
                <span className="orders-fillcell">
                  <ProgressBar size="sm" tone={fill.max > 0 && fill.value >= fill.max ? 'positive' : 'accent'} value={fill.value} max={fill.max} />
                  <span className="num">{formatQty(row.filled_quantity)}</span>
                </span>
              );
            },
          },
          { key: 'order_count', label: 'Orders', align: 'right', width: 80, hideBelow: 1100 },
          { key: 'status', label: 'Status', width: 150, render: (row) => <TradeStatus status={row.status} /> },
          { key: 'sent_at', label: 'Sent', format: 'datetime', width: 160, hideBelow: 1100 },
        ]}
        rows={blocks.data?.rows}
        loading={blocks.isPending}
        error={blocks.error}
        onRetry={blocks.refetch}
        onRowClick={(row) => navigate(`/orders/blocks/${row.id}`)}
        maxHeight="none"
        empty={status
          ? { icon: SearchX, title: 'No blocks with this status', description: 'Remove the status filter to see every block.' }
          : { icon: BlocksIcon, title: 'No blocks yet', description: 'Select verified orders in the order book and choose "Create block".', action: <LinkButton to="/orders">Open the order book</LinkButton> }}
      />
    </>
  );
}

function DealDialog({ block, onClose, onDone }) {
  const toast = useToast();
  const [v, setV] = useState({ trade_date: today(), settle_date: '', quantity: block.basis === 'quantity' ? trimZeros(block.open_quantity) : '', price: trimZeros(block.limit_price), brokerage: '', taxes: '', other_charges: '', accrued_interest: '', outside_limit_reason: '', deal_ref: '' });
  const bearsInterest = INTEREST_FAMILIES.includes(block.security_family);
  const outside = outsideLimit(block, v.price);
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((current) => ({ ...current, ...patch }));
  const enter = useMutation({
    mutationFn: () => api.post(`/orders/blocks/${block.id}/deals`, {
      ...v, settle_date: v.settle_date || null, accrued_interest: bearsInterest ? v.accrued_interest : undefined, outside_limit_reason: outside ? v.outside_limit_reason.trim() || undefined : undefined,
    }),
    onSuccess: () => {
      toast.success('Deal entered');
      onDone();
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Enter deal"
      description={`${block.basis === 'amount' ? `${formatMoney(block.open_amount)} of this block is still open.` : `${formatQty(block.open_quantity)} of this block is still open.`} The deal cannot be larger.`}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="orders-deal" busy={enter.isPending}>
            Enter deal
          </Button>
        </>
      }
    >
      <form id="orders-deal" onSubmit={(e) => { e.preventDefault(); setErrors({}); enter.mutate(); }}>
        <FormGrid columns={2}>
          <Field label="Trade date" required error={errors.trade_date}><DateInput value={v.trade_date} onChange={(trade_date) => set({ trade_date })} /></Field>
          <Field label="Settlement date" optional error={errors.settle_date}><DateInput value={v.settle_date} onChange={(settle_date) => set({ settle_date })} /></Field>
          <Field label="Quantity" required error={errors.quantity}><NumberInput value={v.quantity} onChange={(quantity) => set({ quantity })} allowNegative={false} /></Field>
          <Field label="Price" required error={errors.price}><NumberInput value={v.price} onChange={(price) => set({ price })} allowNegative={false} /></Field>
          <Field label="Brokerage" error={errors.brokerage}><NumberInput value={v.brokerage} onChange={(brokerage) => set({ brokerage })} allowNegative={false} /></Field>
          <Field label="Taxes" error={errors.taxes}><NumberInput value={v.taxes} onChange={(taxes) => set({ taxes })} allowNegative={false} /></Field>
          <Field label="Other charges" error={errors.other_charges}><NumberInput value={v.other_charges} onChange={(other_charges) => set({ other_charges })} allowNegative={false} /></Field>
          {bearsInterest ? (
            <Field label="Accrued interest" optional help="Shared over the accounts like a charge." error={errors.accrued_interest}>
              <NumberInput value={v.accrued_interest} onChange={(accrued_interest) => set({ accrued_interest })} allowNegative={false} />
            </Field>
          ) : null}
          <Field label="Broker reference" optional><TextInput value={v.deal_ref} onChange={(deal_ref) => set({ deal_ref })} /></Field>
          {outside || errors.outside_limit_reason ? (
            <Field label="Why the price outside the limit was accepted" required span="full" error={errors.outside_limit_reason}
              help={`The price is ${block.side === 'buy' ? 'above' : 'below'} the block's limit of ${formatMoney(block.limit_price, { decimals: 4 })}.`}>
              <Textarea value={v.outside_limit_reason} onChange={(outside_limit_reason) => set({ outside_limit_reason })} rows={2} />
            </Field>
          ) : null}
        </FormGrid>
      </form>
    </Dialog>
  );
}

function AllocationDialog({ deal, canDeal, onClose, onDone }) {
  const toast = useToast();
  const preview = useQuery({ queryKey: ['orders', 'allocation', deal.id], queryFn: () => api.get(`/orders/deals/${deal.id}/allocation`), gcTime: 0 });
  const post = useMutation({
    mutationFn: () => api.post(`/orders/deals/${deal.id}/post`),
    onSuccess: () => {
      toast.success('Deal posted');
      onDone();
      onClose();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const unposted = UNPOSTED.includes(deal.status);
  return (
    <Dialog
      open
      onClose={onClose}
      title={unposted ? `Allocation preview for deal ${deal.id}` : `Allocation of deal ${deal.id}`}
      description={unposted ? 'The deal is split in proportion to what each order still needs, in whole units, with the remainder to the largest orders. Charges follow quantity. Posting writes one transaction per account.' : undefined}
      size="xl"
      flush
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          {unposted && canDeal ? (
            <Button variant="primary" onClick={() => post.mutate()} busy={post.isPending} disabled={!preview.data?.allocations?.length}>
              Post deal
            </Button>
          ) : null}
        </>
      }
    >
      <AllocationTable query={preview} />
    </Dialog>
  );
}

/** How a deal is (or would be) split between the accounts of its block. */
function AllocationTable({ query }) {
  return (
    <DataTable
      caption="Allocation by account"
      frame={false}
      density="compact"
      columns={[
        { key: 'account_code', label: 'Account', width: 110, mono: true },
        { key: 'account_name', label: 'Name', truncate: 220 },
        { key: 'quantity', label: 'Quantity', format: 'qty' },
        { key: 'gross_amount', label: 'Gross', format: 'money' },
        { key: 'brokerage', label: 'Brokerage', format: 'money', hideBelow: 900 },
        { key: 'taxes', label: 'Taxes', format: 'money', hideBelow: 900 },
        { key: 'other_charges', label: 'Other charges', format: 'money', hideBelow: 1100 },
        { key: 'txn_id', label: 'Transaction', align: 'right', width: 110, mono: true, render: (row) => (row.txn_id ? <Link to={`/transactions/${row.txn_id}`}>{row.txn_id}</Link> : <span className="muted">Not posted</span>) },
      ]}
      rows={query.data?.allocations}
      rowKey="trade_order_id"
      loading={query.isPending}
      skeletonRows={3}
      error={query.error}
      onRetry={query.refetch}
      totals={query.data?.allocations?.length ? { account_name: 'Total', ...query.data.totals } : undefined}
      maxHeight="none"
      empty={{ icon: Split, title: 'Nothing to allocate', description: 'No order in this block is still waiting for a fill.' }}
    />
  );
}

/** One deal as a card: its figures, its actions, and the allocation to the accounts underneath. */
function DealCard({ deal, canDeal, onAllocate, onTicket, onCancel }) {
  const cancelled = deal.status === 'cancelled';
  const unposted = UNPOSTED.includes(deal.status);
  const allocation = useQuery({ queryKey: ['orders', 'allocation', deal.id], queryFn: () => api.get(`/orders/deals/${deal.id}/allocation`), gcTime: 0, enabled: !cancelled });
  return (
    <Card as="article" className={cancelled ? 'orders-deal is-cancelled' : 'orders-deal'} aria-label={`Deal ${deal.id}`}>
      <CardHeader
        divided
        title={<span className="orders-deal__title">Deal {deal.id} <TradeStatus status={deal.status} /></span>}
        description={[formatDate(deal.trade_date), deal.deal_ref ? `Ref ${deal.deal_ref}` : null].filter(Boolean).join(' · ')}
        actions={
          <>
            {unposted && canDeal ? <Button size="sm" variant="primary" icon={Split} onClick={onAllocate}>Allocate and post</Button> : null}
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for deal ${deal.id}`} size="sm" variant="secondary" tooltip={false} />}>
              {!cancelled && !(unposted && canDeal) ? <MenuItem icon={Split} onSelect={onAllocate}>{unposted ? 'Allocation preview' : 'Open allocation'}</MenuItem> : null}
              <MenuItem icon={FileText} onSelect={onTicket}>Download deal ticket</MenuItem>
              {canDeal && !cancelled ? (
                <>
                  <MenuSeparator />
                  <MenuItem icon={Ban} danger onSelect={onCancel}>Cancel deal</MenuItem>
                </>
              ) : null}
            </DropdownMenu>
          </>
        }
      />
      <CardBody>
        <dl className="orders-deal__figures">
          <div><dt>Quantity</dt><dd className="num">{formatQty(deal.quantity)}</dd></div>
          <div><dt>Price</dt><dd className="num">{formatMoney(deal.price)}</dd></div>
          <div><dt>Gross</dt><dd className="num">{formatMoney(deal.gross_amount)}</dd></div>
          <div><dt>Brokerage</dt><dd className="num">{formatMoney(deal.brokerage)}</dd></div>
          <div><dt>Taxes</dt><dd className="num">{formatMoney(deal.taxes)}</dd></div>
          {Number(deal.accrued_interest) > 0 ? <div><dt>Accrued interest</dt><dd className="num">{formatMoney(deal.accrued_interest)}</dd></div> : null}
        </dl>
        {deal.outside_limit_reason ? <p className="orders-note">Outside the limit: {deal.outside_limit_reason}</p> : null}
      </CardBody>
      {cancelled ? null : (
        <div className="orders-deal__allocation">
          <p className="orders-deal__subhead">{unposted ? 'Allocation preview' : 'Allocation'}</p>
          <AllocationTable query={allocation} />
        </div>
      )}
    </Card>
  );
}

/** One block: its orders, sending it to the broker, and its deals from entry to posting. */
export function BlockDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canDeal = hasRole(user, ...DEAL_ROLES);
  const [dialog, setDialog] = useState(null); // 'deal' | 'cancel' | { allocation: deal } | { cancelDeal: deal }
  const block = useQuery({ queryKey: ['orders', 'block', id], queryFn: () => api.get(`/orders/blocks/${id}`) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['orders'] });
  const fail = (error) => toast.error(errorMessage(error));
  const send = useMutation({ mutationFn: () => api.post(`/orders/blocks/${id}/send`), onSuccess: () => { toast.success('Block sent to broker'); refresh(); }, onError: fail });
  const cancelBlock = useMutation({ mutationFn: (reason) => api.post(`/orders/blocks/${id}/cancel`, { reason }), onSuccess: () => { toast.success('Block cancelled'); setDialog(null); refresh(); }, onError: fail });
  const cancelDeal = useMutation({ mutationFn: ({ dealId, reason }) => api.post(`/orders/deals/${dealId}/cancel`, { reason }), onSuccess: () => { toast.success('Deal cancelled'); setDialog(null); refresh(); }, onError: fail });
  const fetchFile = (path, filename) => download(path, undefined, { filename }).catch(fail);

  if (block.isPending) {
    return (
      <>
        <PageHeader title={`Block ${id}`} />
        <MetricRow>
          <MetricCard label="Filled" loading loadingFoot />
          <MetricCard label="Still open" loading />
          <MetricCard label="Orders" loading />
          <MetricCard label="Deals" loading />
        </MetricRow>
        <SkeletonTable rows={4} columns={6} label="Loading block" />
      </>
    );
  }
  if (block.error) return <ErrorState error={block.error} onRetry={block.refetch} />;
  const b = block.data;
  const working = ['sent', 'part_filled'].includes(b.status);
  const unposted = b.deals.some((d) => UNPOSTED.includes(d.status));
  const fill = fillOf(b);
  const liveDeals = b.deals.filter((d) => d.status !== 'cancelled');
  const canCancel = canDeal && !['filled', 'cancelled'].includes(b.status);

  return (
    <>
      <PageHeader
        title={`Block ${b.id}: ${sideLabel(b.side)} ${b.security_name}`}
        description={[b.broker_name, b.exchange_name, b.order_type === 'limit' ? `Limit ${formatMoney(b.limit_price)}` : 'Market order'].filter(Boolean).join(' · ')}
        status={<TradeStatus status={b.status} />}
        actions={
          <>
            {canCancel ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                <MenuItem icon={Ban} danger onSelect={() => setDialog('cancel')}>Cancel block</MenuItem>
              </DropdownMenu>
            ) : null}
            <Button icon={Download} onClick={() => fetchFile(`/orders/blocks/${b.id}/export.csv`, `block-${b.id}.csv`)}>Download broker file</Button>
            {canDeal && b.status === 'open' ? <Button variant="primary" icon={Send} onClick={() => send.mutate()} busy={send.isPending}>Send to broker</Button> : null}
            {canDeal && working ? <Button variant="primary" icon={Plus} onClick={() => setDialog('deal')} disabled={unposted}>Enter deal</Button> : null}
          </>
        }
      />
      {unposted ? <Banner tone="warning" title="A deal on this block is not posted yet">Post or cancel it before entering another.</Banner> : null}
      <MetricRow>
        <MetricCard
          label="Filled"
          value={b.basis === 'amount' ? formatMoney(b.filled_amount) : formatQty(b.filled_quantity)}
          hint={b.basis === 'amount' ? `of ${formatMoney(b.total_amount)} · ${formatQty(b.filled_quantity)} units` : `of ${formatQty(b.total_quantity)}`}
        >
          <ProgressBar tone={fill.max > 0 && fill.value >= fill.max ? 'positive' : 'accent'} value={fill.value} max={fill.max} />
        </MetricCard>
        <MetricCard label="Still open" value={b.basis === 'amount' ? formatMoney(b.open_amount) : formatQty(b.open_quantity)} hint={b.basis === 'amount' ? 'Amount left to deal' : 'Units left to deal'} />
        <MetricCard label="Orders" icon={Receipt} value={String(b.orders.length)} hint={b.orders.length === 1 ? 'One account' : 'Accounts in this block'} />
        <MetricCard label="Deals" icon={Split} value={String(liveDeals.length)} hint={unposted ? 'One waiting to be posted' : liveDeals.length ? 'All posted' : 'None entered yet'} />
      </MetricRow>

      <div className="orders-blockgrid">
        <div className="orders-blockgrid__main">
        <Card title="Orders" description="The accounts whose orders make up this block." flush className="orders-blockgrid__orders">
          <DataTable
            caption="Orders in this block"
            frame={false}
            density="compact"
            columns={[
              { key: 'id', label: 'Order', width: 72, mono: true },
              { key: 'account_code', label: 'Account', width: 110, mono: true, render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code}</Link> },
              { key: 'account_name', label: 'Name', truncate: 220 },
              { key: 'quantity', label: 'Size', align: 'right', width: 150, render: (row) => <span className="num">{orderSize(row)}</span> },
              { key: 'filled_quantity', label: 'Filled', format: 'qty', width: 100 },
              { key: 'avg_price', label: 'Average price', format: 'money', width: 130, hideBelow: 900 },
              { key: 'status', label: 'Status', width: 140, render: (row) => <TradeStatus status={row.status} /> },
            ]}
            rows={b.orders}
            maxHeight="none"
            empty={{ icon: Receipt, title: 'No orders are left in this block', description: 'They were cancelled or returned to the order book.' }}
          />
        </Card>
      <section className="orders-deals" aria-labelledby="orders-deals-title">
        <div className="orders-deals__head">
          <h2 id="orders-deals-title">Deals</h2>
          <p>Each execution the broker reports, split between the accounts of the block.</p>
        </div>
        {b.deals.length ? (
          b.deals.map((deal) => (
            <DealCard
              key={deal.id}
              deal={deal}
              canDeal={canDeal}
              onAllocate={() => setDialog({ allocation: deal })}
              onTicket={() => fetchFile(`/orders/deals/${deal.id}/ticket.pdf`, `deal-${deal.id}.pdf`)}
              onCancel={() => setDialog({ cancelDeal: deal })}
            />
          ))
        ) : (
          <EmptyState
            icon={Split}
            title="No deals yet"
            description={b.status === 'open' ? 'Send the block to the broker, then enter each execution as a deal.' : 'Enter each execution the broker reports as a deal.'}
            action={canDeal && working ? <Button icon={Plus} onClick={() => setDialog('deal')}>Enter deal</Button> : undefined}
          />
        )}
      </section>
        </div>
        <KeyValue
          card
          title="Block details"
          layout="rows"
          className="orders-blockgrid__details"
          items={[
            { label: 'Security', value: <Link to={`/securities/${b.security_id}`}>{b.security_code}</Link> },
            { label: 'Side', value: <SideBadge side={b.side} /> },
            { label: 'Broker', value: b.broker_name },
            { label: 'Exchange', value: b.exchange_name },
            { label: 'Order type', value: b.order_type === 'limit' ? `Limit ${formatMoney(b.limit_price)}` : 'Market' },
            { label: 'Size', value: blockSize(b) },
            { label: 'Sent', value: b.sent_at ? `${formatDateTime(b.sent_at)}${b.sent_by_name ? ` by ${b.sent_by_name}` : ''}` : null },
            { label: 'Note', value: b.note, hidden: !b.note },
          ]}
        />
      </div>

      {dialog === 'deal' ? <DealDialog block={b} onClose={() => setDialog(null)} onDone={refresh} /> : null}
      {dialog?.allocation ? <AllocationDialog deal={dialog.allocation} canDeal={canDeal} onClose={() => setDialog(null)} onDone={refresh} /> : null}
      {dialog === 'cancel' ? (
        <ReasonDialog title="Cancel this block?" confirmLabel="Cancel block" destructive busy={cancelBlock.isPending} onConfirm={(reason) => cancelBlock.mutate(reason)} onClose={() => setDialog(null)}
          help="Unfilled orders go back to the order book as verified. After a partial fill the block is closed at what was filled." />
      ) : null}
      {dialog?.cancelDeal ? (
        <ReasonDialog title={`Cancel deal ${dialog.cancelDeal.id}?`} confirmLabel="Cancel deal" destructive busy={cancelDeal.isPending}
          onConfirm={(reason) => cancelDeal.mutate({ dealId: dialog.cancelDeal.id, reason })} onClose={() => setDialog(null)}
          help={dialog.cancelDeal.status === 'posted' ? 'Every transaction this deal posted is reversed and the fills are taken off the orders.' : 'The deal has not been posted, so nothing is reversed.'} />
      ) : null}
    </>
  );
}
