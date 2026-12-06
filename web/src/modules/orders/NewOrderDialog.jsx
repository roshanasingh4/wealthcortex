import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatMoney } from '../../lib/format.js';
import { ShieldCheck } from 'lucide-react';
import { Banner, Button, DateInput, Dialog, Field, FormGrid, NumberInput, RefPicker, SegmentedControl, Select, Spinner, Textarea, useToast } from '../../ui';
import { CheckResult, useDebounced } from './util.jsx';
import './orders.css';

/** The request body for an order form, or null while it is not complete enough to check. */
export function orderBody(v) {
  if (!v.account_id || !v.security_id || !v.side) return null;
  const size = v.basis === 'amount' ? v.amount : v.quantity;
  if (!size || !/^\d+(\.\d+)?$/.test(size) || /^0+(\.0+)?$/.test(size)) return null;
  if (v.order_type === 'limit' && !v.limit_price) return null;
  return {
    account_id: v.account_id, security_id: v.security_id, side: v.side, ...(v.basis === 'amount' ? { amount: v.amount } : { quantity: v.quantity }),
    order_type: v.order_type, limit_price: v.order_type === 'limit' ? v.limit_price : null, reason_id: v.reason_id || null, note: v.note || null,
    ...(v.valid_until ? { valid_until: v.valid_until } : {}),
  };
}

/** Enter one order. The pre-trade checks run as the order is typed, before anything is saved. */
export function NewOrderDialog({ onClose, onCreated }) {
  const toast = useToast();
  const coverage = useCoverage();
  const [v, setV] = useState({
    account_id: coverage.scope_kind === 'account' ? coverage.scope_id : null, security_id: null, side: 'buy', basis: 'quantity', quantity: '', amount: '',
    order_type: 'market', limit_price: '', reason_id: '', note: '', valid_until: '',
  });
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((current) => ({ ...current, ...patch }));
  const body = orderBody(v);
  const settled = useDebounced(body ? JSON.stringify(body) : '');

  const reasons = useQuery({ queryKey: ['orders', 'reasons'], queryFn: () => api.get('/orders/reasons'), staleTime: Infinity });
  const check = useQuery({
    queryKey: ['orders', 'check', settled],
    queryFn: () => api.post('/orders/check', JSON.parse(settled)),
    enabled: Boolean(settled),
    retry: false,
  });
  const create = useMutation({
    mutationFn: () => api.post('/orders', body),
    onSuccess: (order) => {
      toast.success(order.has_errors ? `Order ${order.id} created as a draft with errors` : `Order ${order.id} created`);
      onCreated(order);
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  const result = settled && check.data ? check.data : null;
  const blocked = (result?.check_result?.errors || []).length > 0;

  return (
    <Dialog
      open
      onClose={onClose}
      title="New order"
      description="The pre-trade checks run as you type, before anything is saved."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="orders-new" disabled={!body} busy={create.isPending}>
            {blocked ? 'Create draft order' : 'Create order'}
          </Button>
        </>
      }
    >
      <form
        id="orders-new"
        onSubmit={(e) => {
          e.preventDefault();
          setErrors({});
          if (body) create.mutate();
        }}
      >
        <FormGrid columns={2}>
          <Field label="Account" required error={errors.account_id}>
            <RefPicker resource="accounts" value={v.account_id} onChange={(account_id) => set({ account_id })} labelField="code" />
          </Field>
          <Field label="Security" required error={errors.security_id}>
            <RefPicker resource="securities" value={v.security_id} onChange={(security_id) => set({ security_id })} />
          </Field>
          <Field label="Side" required error={errors.side}>
            <SegmentedControl block value={v.side} onChange={(side) => set({ side })} options={[{ value: 'buy', label: 'Buy' }, { value: 'sell', label: 'Sell' }]} />
          </Field>
          <Field label="Order for">
            <SegmentedControl block value={v.basis} onChange={(basis) => set({ basis })} options={[{ value: 'quantity', label: 'Units' }, { value: 'amount', label: 'Amount (funds)' }]} />
          </Field>
          {v.basis === 'amount' ? (
            <Field label="Amount" required error={errors.amount}>
              <NumberInput value={v.amount} onChange={(amount) => set({ amount })} allowNegative={false} />
            </Field>
          ) : (
            <Field label="Quantity" required error={errors.quantity}>
              <NumberInput value={v.quantity} onChange={(quantity) => set({ quantity })} allowNegative={false} />
            </Field>
          )}
          <Field label="Order type">
            <SegmentedControl block value={v.order_type} onChange={(order_type) => set({ order_type })} options={[{ value: 'market', label: 'Market' }, { value: 'limit', label: 'Limit' }]} />
          </Field>
          {v.order_type === 'limit' ? (
            <Field label="Limit price" required error={errors.limit_price}>
              <NumberInput value={v.limit_price} onChange={(limit_price) => set({ limit_price })} allowNegative={false} />
            </Field>
          ) : null}
          <Field label="Good until" optional help="The order is cancelled at the start of the next business day after this date. Leave empty for no end." error={errors.valid_until}>
            <DateInput value={v.valid_until} onChange={(valid_until) => set({ valid_until })} />
          </Field>
          <Field label="Reason" optional error={errors.reason_id} span={v.order_type === 'limit' ? undefined : 'full'}>
            <Select value={v.reason_id} onChange={(reason_id) => set({ reason_id })} placeholder="Choose a reason" options={(reasons.data || []).map((r) => ({ value: String(r.id), label: r.name }))} />
          </Field>
          <Field label="Note" optional span="full">
            <Textarea value={v.note} onChange={(note) => set({ note })} rows={2} />
          </Field>
        </FormGrid>
      </form>
      <section className="orders-checkpanel" aria-live="polite" aria-labelledby="orders-new-check">
        <h3 id="orders-new-check">
          <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
          Pre-trade check
        </h3>
        {!body ? <p className="orders-check__ok">Choose the account, the security and the size to see the checks.</p> : null}
        {body && (check.isFetching || settled !== JSON.stringify(body)) ? <Spinner size="sm" label="Checking cash, holdings and constraints" /> : null}
        {body && check.error && !check.isFetching ? <Banner tone="error">{errorMessage(check.error)}</Banner> : null}
        {body && result && !check.isFetching && settled === JSON.stringify(body) ? (
          <>
            {result.est_value ? <p className="orders-checkpanel__estimate">Estimated value {formatMoney(result.est_value)} at {formatMoney(result.est_price, { decimals: 4 })}, plus estimated charges of {formatMoney(result.check_result.est_charges)}.</p> : null}
            <CheckResult result={result.check_result} />
            {blocked ? <p className="orders-note">The order can still be saved as a draft. It cannot be verified until the errors are fixed or, for constraint errors, overridden by compliance.</p> : null}
          </>
        ) : null}
      </section>
    </Dialog>
  );
}
