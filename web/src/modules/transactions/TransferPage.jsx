import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowRightLeft } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, formatQty, today } from '../../lib/format.js';
import { Banner, Button, Card, CardBody, CardHeader, DataTable, DateInput, Field, FormActions, FormSection, LinkButton, NoAccess, NumberInput, PageHeader, Textarea, useToast } from '../../ui';
import { AccountPicker } from './AccountPicker.jsx';
import { SecurityPicker } from './SecurityPicker.jsx';
import { mul } from './lib/decimal.js';
import './transactions.css';

const EMPTY = { from_account_id: null, to_account_id: null, security_id: null, trade_date: '', quantity: '', price: '', narration: '' };

/** What still has to be filled in, as field labels. */
export function missingForTransfer(values) {
  const out = [];
  if (!values.from_account_id) out.push('Account to transfer from');
  if (!values.to_account_id) out.push('Account to transfer to');
  if (!values.security_id) out.push('Security');
  if (!values.trade_date) out.push('Transfer date');
  if (!String(values.quantity).trim()) out.push('Quantity');
  if (!String(values.price).trim()) out.push('Value per unit');
  return out;
}

/**
 * Move a holding from one account to another. Each lot goes across with its cost and its
 * acquisition date, so nothing is realised and the holding period carries on.
 */
export function TransferPage() {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [values, setValues] = useState({ ...EMPTY, trade_date: today() });
  const [errors, setErrors] = useState({});
  const [done, setDone] = useState(null);
  const set = (patch) => setValues((v) => ({ ...v, ...patch }));
  const canWrite = hasRole(user, 'admin', 'operations');

  const save = useMutation({
    mutationFn: () => api.post('/transactions/transfer', {
      from_account_id: values.from_account_id, to_account_id: values.to_account_id, security_id: values.security_id, trade_date: values.trade_date,
      quantity: String(values.quantity).trim(), price: String(values.price).trim(), narration: values.narration.trim() || undefined,
    }),
    onSuccess: (result) => {
      setDone(result);
      setErrors({});
      setValues((v) => ({ ...EMPTY, trade_date: v.trade_date }));
      queryClient.invalidateQueries({ queryKey: ['transactions'] });
      toast.success(`Transfer posted: ${formatQty(result.quantity)} moved in ${result.in.length} ${result.in.length === 1 ? 'lot' : 'lots'}`);
    },
    onError: (error) => setErrors(fieldErrors(error)),
  });

  if (!canWrite) return <NoAccess title="You cannot transfer holdings" reason="Transfers between accounts are entered by operations users" />;

  const missing = missingForTransfer(values);
  const sameAccount = values.from_account_id && values.from_account_id === values.to_account_id;
  const value = mul(values.quantity, values.price, 2);

  return (
    <>
      <PageHeader
        title="Transfer between accounts"
        description="Moves a holding to another account. Each lot keeps its cost and the date it was acquired, so no gain is booked and the holding period carries on."
        back={{ to: '/transactions', label: 'Transactions' }}
      />
      {done ? (
        <Banner tone="success" title={`Transfer of ${formatQty(done.quantity)} posted`} onDismiss={() => setDone(null)}>
          Cost carried over {formatMoney(done.cost)}; recorded as capital moved at {formatMoney(done.value)}.{' '}
          <Link to={`/transactions/${done.out.txn.id}`}>Open the transfer out</Link>
        </Banner>
      ) : null}
      {save.error && !Object.keys(errors).length ? <Banner tone="error" title="This transfer cannot be posted">{errorMessage(save.error)}</Banner> : null}
      <form
        className="stack-lg"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!missing.length && !sameAccount) save.mutate();
        }}
      >
        <FormSection title="Accounts" description="The holding leaves the first account by its tax-lot method and arrives in the second." columns={2}>
          <Field label="Transfer from" required error={errors.from_account_id}>
            <AccountPicker value={values.from_account_id} onChange={(id) => set({ from_account_id: id })} />
          </Field>
          <Field label="Transfer to" required error={errors.to_account_id || (sameAccount ? 'Choose a different account from the one transferred from' : undefined)}>
            <AccountPicker value={values.to_account_id} onChange={(id) => set({ to_account_id: id })} />
          </Field>
        </FormSection>
        <FormSection title="Holding" description="The value per unit is what performance treats as capital taken out of one account and put into the other." columns={2}>
          <Field label="Security" required error={errors.security_id} span="full">
            <SecurityPicker
              value={values.security_id}
              onChange={(id, security) => set({ security_id: id, price: security?.price && !values.price ? formatQty(security.price, { maxDecimals: 6 }).replace(/,/g, '') : values.price })}
            />
          </Field>
          <Field label="Transfer date" required error={errors.trade_date}>
            <DateInput value={values.trade_date} max={today()} onChange={(v) => set({ trade_date: v })} />
          </Field>
          <Field label="Quantity" required error={errors.quantity}>
            <NumberInput value={values.quantity} allowNegative={false} onChange={(v) => set({ quantity: v })} />
          </Field>
          <Field label="Value per unit" required error={errors.price} help="Usually the closing price on the transfer date">
            <NumberInput value={values.price} allowNegative={false} onChange={(v) => set({ price: v })} />
          </Field>
          <Field label="Value transferred" help="Quantity × value per unit">
            <NumberInput value={value} disabled onChange={() => {}} />
          </Field>
          <Field label="Reason" optional error={errors.narration} span="full">
            <Textarea value={values.narration} rows={2} maxLength={500} onChange={(v) => set({ narration: v })} />
          </Field>
        </FormSection>
        <FormActions>
          <LinkButton to="/transactions" variant="secondary">
            Cancel
          </LinkButton>
          <Button type="submit" variant="primary" icon={ArrowRightLeft} loading={save.isPending} disabled={missing.length > 0 || Boolean(sameAccount)}>
            Post transfer
          </Button>
        </FormActions>
        {missing.length ? <p className="muted">Still needed: {missing.join(', ')}.</p> : null}
      </form>
      {done ? (
        <Card>
          <CardHeader title="Lots carried over" description={`Received on ${formatDate(done.out.txn.trade_date)}`} />
          <CardBody>
            <DataTable
              caption="Lots carried over"
              columns={[
                { key: 'acquired_date', label: 'Acquired', format: 'date' },
                { key: 'quantity', label: 'Quantity', format: 'qty' },
                { key: 'cost', label: 'Cost carried over', format: 'money' },
              ]}
              rows={done.out.closures.map((c, i) => ({ id: i, acquired_date: c.acquired_date, quantity: c.quantity, cost: c.cost }))}
              maxHeight="none"
            />
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}
