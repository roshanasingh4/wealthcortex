import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { formatMoney, today } from '../../lib/format.js';
import { Button, DateInput, Dialog, Field, FormGrid, NumberInput, useToast } from '../../ui';
import { subtractDecimals } from './util.js';

/**
 * Records money received against one drawdown payment request.
 * `payment` is a drawdown_payment row (null keeps the dialog closed).
 */
export function ReceiptDialog({ payment, onClose, onSaved }) {
  const toast = useToast();
  const [amount, setAmount] = useState('');
  const [paidDate, setPaidDate] = useState(today());
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  const balance = payment ? subtractDecimals(payment.amount_due, payment.amount_paid) : '';

  useEffect(() => {
    if (!payment) return;
    setAmount(subtractDecimals(payment.amount_due, payment.amount_paid));
    setPaidDate(today());
    setErrors({});
    setFailure('');
  }, [payment]);

  const receive = useMutation({
    mutationFn: () => api.post(`/drawdown-payments/${payment.id}/receive`, { amount, paid_date: paidDate }),
    onSuccess: () => {
      toast.success('Receipt recorded');
      onSaved();
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFailure(errorMessage(error));
    },
  });

  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!amount) found.amount = 'Enter the amount received.';
    if (!paidDate) found.paid_date = 'Enter the date it was received.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) receive.mutate();
  };

  return (
    <Dialog
      open={Boolean(payment)}
      onClose={onClose}
      title="Record receipt"
      size="sm"
      footer={
        <>
          <Button onClick={onClose} disabled={receive.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="clients-receipt" variant="primary" busy={receive.isPending}>
            Record receipt
          </Button>
        </>
      }
    >
      <form id="clients-receipt" onSubmit={submit} noValidate className="stack">
        {failure ? (
          <p className="clients-alert" role="alert">
            {failure}
          </p>
        ) : null}
        <p className="muted">
          {formatMoney(balance)} is still due of {formatMoney(payment?.amount_due)}.
        </p>
        <FormGrid columns={2}>
          <Field label="Amount received" required error={errors.amount}>
            <NumberInput value={amount} onChange={setAmount} allowNegative={false} />
          </Field>
          <Field label="Received on" required error={errors.paid_date}>
            <DateInput value={paidDate} onChange={setPaidDate} />
          </Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

/** 'Paid', 'Part paid' or 'Due' for a drawdown payment row. */
export function paymentState(row) {
  const balance = subtractDecimals(row.amount_due, row.amount_paid);
  if (/^-|^0$/.test(balance)) return { tone: 'good', label: 'Paid' };
  if (/[1-9]/.test(String(row.amount_paid))) return { tone: 'neutral', label: 'Part paid' };
  return { tone: 'neutral', label: 'Due' };
}
