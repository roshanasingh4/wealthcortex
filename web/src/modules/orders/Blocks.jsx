import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDateTime, formatMoney, formatQty, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, ErrorState, Field, FormGrid, KeyValue, NumberInput, PageHeader, Select, Spinner, TextInput, Toolbar, useToast } from '../../ui';
import { ReasonDialog } from './OrderBook.jsx';
import { DEAL_ROLES, TradeStatus, orderSize, sideLabel } from './util.jsx';
import './orders.css';

const blockSize = (b) => (b.basis === 'amount' ? `${formatMoney(b.total_amount)} (amount)` : formatQty(b.total_quantity));
const trimZeros = (v) => (v === null || v === undefined ? '' : String(v).includes('.') ? String(v).replace(/0+$/, '').replace(/\.$/, '') : String(v));

/** Blocks sent, or to be sent, to brokers. */
export function Blocks() {
  const navigate = useNavigate();
  const [status, setStatus] = useState('');
  const blocks = useQuery({ queryKey: ['orders', 'blocks', status], queryFn: () => api.get('/orders/blocks', { status, pageSize: 200 }) });
  return (
    <>
      <PageHeader title="Blocks and deals" description="A block gathers verified orders in one security for a broker. Deals are entered against a block, allocated back to the accounts and posted as transactions." />
      <Toolbar>
        <Select
          aria-label="Filter by status"
          placeholder="Status: any"
          value={status}
          onChange={setStatus}
          options={[{ value: 'open', label: 'Open' }, { value: 'sent,part_filled', label: 'With the broker' }, { value: 'filled', label: 'Filled' }, { value: 'cancelled', label: 'Cancelled' }]}
        />
      </Toolbar>
      <DataTable
        columns={[
          { key: 'id', label: 'Block', width: 70 },
          { key: 'security_name', label: 'Security' },
          { key: 'side', label: 'Side', width: 60, format: sideLabel },
          { key: 'broker_name', label: 'Broker' },
          { key: 'total_quantity', label: 'Size', align: 'right', width: 160, render: (row) => <span className="num">{blockSize(row)}</span> },
          { key: 'filled_quantity', label: 'Filled', format: 'qty', width: 110 },
          { key: 'order_count', label: 'Orders', align: 'right', width: 80 },
          { key: 'status', label: 'Status', width: 150, render: (row) => <TradeStatus status={row.status} /> },
          { key: 'sent_at', label: 'Sent', format: 'datetime', width: 160 },
        ]}
        rows={blocks.data?.rows}
        loading={blocks.isPending}
        error={blocks.error}
        onRetry={blocks.refetch}
        onRowClick={(row) => navigate(`/orders/blocks/${row.id}`)}
        maxHeight="none"
        empty={{ title: 'No blocks yet', description: 'Select verified orders in the order book and choose "Create block".' }}
      />
    </>
  );
}

function DealDialog({ block, onClose, onDone }) {
  const toast = useToast();
  const [v, setV] = useState({ trade_date: today(), settle_date: '', quantity: block.basis === 'quantity' ? trimZeros(block.open_quantity) : '', price: trimZeros(block.limit_price), brokerage: '', taxes: '', other_charges: '', deal_ref: '' });
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((current) => ({ ...current, ...patch }));
  const enter = useMutation({
    mutationFn: () => api.post(`/orders/blocks/${block.id}/deals`, { ...v, settle_date: v.settle_date || null }),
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
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="orders-deal" busy={enter.isPending}>
            Enter deal
          </Button>
        </>
      }
    >
      <p className="orders-note">
        {block.basis === 'amount' ? `${formatMoney(block.open_amount)} of this block is still open.` : `${formatQty(block.open_quantity)} of this block is still open.`} The deal cannot be larger.
      </p>
      <form id="orders-deal" onSubmit={(e) => { e.preventDefault(); setErrors({}); enter.mutate(); }}>
        <FormGrid columns={2}>
          <Field label="Trade date" required error={errors.trade_date}><DateInput value={v.trade_date} onChange={(trade_date) => set({ trade_date })} /></Field>
          <Field label="Settlement date" error={errors.settle_date}><DateInput value={v.settle_date} onChange={(settle_date) => set({ settle_date })} /></Field>
          <Field label="Quantity" required error={errors.quantity}><NumberInput value={v.quantity} onChange={(quantity) => set({ quantity })} allowNegative={false} /></Field>
          <Field label="Price" required error={errors.price}><NumberInput value={v.price} onChange={(price) => set({ price })} allowNegative={false} /></Field>
          <Field label="Brokerage" error={errors.brokerage}><NumberInput value={v.brokerage} onChange={(brokerage) => set({ brokerage })} allowNegative={false} /></Field>
          <Field label="Taxes" error={errors.taxes}><NumberInput value={v.taxes} onChange={(taxes) => set({ taxes })} allowNegative={false} /></Field>
          <Field label="Other charges" error={errors.other_charges}><NumberInput value={v.other_charges} onChange={(other_charges) => set({ other_charges })} allowNegative={false} /></Field>
          <Field label="Broker reference"><TextInput value={v.deal_ref} onChange={(deal_ref) => set({ deal_ref })} /></Field>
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
  const unposted = ['entered', 'allocated'].includes(deal.status);
  return (
    <Dialog
      open
      onClose={onClose}
      title={unposted ? `Allocation preview for deal ${deal.id}` : `Allocation of deal ${deal.id}`}
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {unposted && canDeal ? (
            <Button variant="primary" onClick={() => post.mutate()} busy={post.isPending} disabled={!preview.data?.allocations?.length}>
              Post deal
            </Button>
          ) : null}
        </>
      }
    >
      {unposted ? <p className="orders-note">The deal is split in proportion to what each order still needs, in whole units, with the remainder to the largest orders. Charges follow quantity. Posting writes one transaction per account.</p> : null}
      <DataTable
        columns={[
          { key: 'account_code', label: 'Account', width: 120 },
          { key: 'account_name', label: 'Name' },
          { key: 'quantity', label: 'Quantity', format: 'qty' },
          { key: 'gross_amount', label: 'Gross', format: 'money' },
          { key: 'brokerage', label: 'Brokerage', format: 'money' },
          { key: 'taxes', label: 'Taxes', format: 'money' },
          { key: 'other_charges', label: 'Other charges', format: 'money' },
          { key: 'txn_id', label: 'Transaction', align: 'right', width: 110 },
        ]}
        rows={preview.data?.allocations}
        rowKey="trade_order_id"
        loading={preview.isPending}
        error={preview.error}
        onRetry={preview.refetch}
        totals={preview.data ? { account_name: 'Total', ...preview.data.totals } : undefined}
        maxHeight="none"
        empty={{ title: 'Nothing to allocate', description: 'No order in this block is still waiting for a fill.' }}
      />
    </Dialog>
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

  if (block.isPending) return <Spinner label="Loading block" />;
  if (block.error) return <ErrorState error={block.error} onRetry={block.refetch} />;
  const b = block.data;
  const working = ['sent', 'part_filled'].includes(b.status);
  const unposted = b.deals.some((d) => ['entered', 'allocated'].includes(d.status));

  return (
    <>
      <PageHeader
        title={`Block ${b.id}: ${sideLabel(b.side)} ${b.security_name}`}
        back={{ to: '/orders/blocks', label: 'blocks' }}
        status={<TradeStatus status={b.status} />}
        actions={
          <>
            <Button onClick={() => fetchFile(`/orders/blocks/${b.id}/export.csv`, `block-${b.id}.csv`)}>Download broker file</Button>
            {canDeal && !['filled', 'cancelled'].includes(b.status) ? <Button variant="danger" onClick={() => setDialog('cancel')}>Cancel block</Button> : null}
            {canDeal && b.status === 'open' ? <Button variant="primary" onClick={() => send.mutate()} busy={send.isPending}>Send to broker</Button> : null}
            {canDeal && working ? <Button variant="primary" onClick={() => setDialog('deal')} disabled={unposted}>Enter deal</Button> : null}
          </>
        }
      />
      <KeyValue
        columns={3}
        items={[
          { label: 'Security', value: <Link to={`/securities/${b.security_id}`}>{b.security_code}</Link> },
          { label: 'Broker', value: b.broker_name },
          { label: 'Exchange', value: b.exchange_name },
          { label: 'Order type', value: b.order_type === 'limit' ? `Limit ${formatMoney(b.limit_price)}` : 'Market' },
          { label: 'Size', value: blockSize(b) },
          { label: 'Filled', value: b.basis === 'amount' ? `${formatMoney(b.filled_amount)} (${formatQty(b.filled_quantity)} units)` : formatQty(b.filled_quantity) },
          { label: 'Still open', value: b.basis === 'amount' ? formatMoney(b.open_amount) : formatQty(b.open_quantity) },
          { label: 'Sent', value: b.sent_at ? `${formatDateTime(b.sent_at)}${b.sent_by_name ? ` by ${b.sent_by_name}` : ''}` : null },
          { label: 'Note', value: b.note, hidden: !b.note },
        ]}
      />
      {unposted ? <p className="orders-note">A deal on this block is not posted yet. Post or cancel it before entering another.</p> : null}

      <section className="orders-section">
        <h2>Orders</h2>
        <DataTable
          columns={[
            { key: 'id', label: 'Order', width: 70 },
            { key: 'account_code', label: 'Account', width: 120, render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code}</Link> },
            { key: 'account_name', label: 'Name' },
            { key: 'quantity', label: 'Size', align: 'right', width: 160, render: (row) => <span className="num">{orderSize(row)}</span> },
            { key: 'filled_quantity', label: 'Filled', format: 'qty', width: 110 },
            { key: 'avg_price', label: 'Average price', format: 'money', width: 130 },
            { key: 'status', label: 'Status', width: 150, render: (row) => <TradeStatus status={row.status} /> },
          ]}
          rows={b.orders}
          maxHeight="none"
          empty={{ title: 'No orders are left in this block', description: 'They were cancelled or returned to the order book.' }}
        />
      </section>

      <section className="orders-section">
        <h2>Deals</h2>
        <DataTable
          columns={[
            { key: 'id', label: 'Deal', width: 70 },
            { key: 'trade_date', label: 'Trade date', format: 'date', width: 110 },
            { key: 'deal_ref', label: 'Reference' },
            { key: 'quantity', label: 'Quantity', format: 'qty' },
            { key: 'price', label: 'Price', format: 'money' },
            { key: 'gross_amount', label: 'Gross', format: 'money' },
            { key: 'brokerage', label: 'Brokerage', format: 'money' },
            { key: 'taxes', label: 'Taxes', format: 'money' },
            { key: 'status', label: 'Status', width: 120, render: (row) => <TradeStatus status={row.status} /> },
            {
              key: 'actions', label: '', align: 'right', width: 330,
              render: (row) => (
                <span className="orders-rowactions">
                  {row.status !== 'cancelled' ? <Button size="sm" onClick={() => setDialog({ allocation: row })}>{['entered', 'allocated'].includes(row.status) ? 'Allocate and post' : 'Allocation'}</Button> : null}
                  <Button size="sm" onClick={() => fetchFile(`/orders/deals/${row.id}/ticket.pdf`, `deal-${row.id}.pdf`)}>Deal ticket</Button>
                  {canDeal && row.status !== 'cancelled' ? <Button size="sm" variant="danger" onClick={() => setDialog({ cancelDeal: row })}>Cancel deal</Button> : null}
                </span>
              ),
            },
          ]}
          rows={b.deals}
          maxHeight="none"
          empty={{ title: 'No deals yet', description: b.status === 'open' ? 'Send the block to the broker, then enter each execution as a deal.' : 'Enter each execution the broker reports as a deal.' }}
        />
      </section>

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
