import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { formatDate, formatMoney, signOf } from '../../lib/format.js';
import { ConfirmDialog, Field, Textarea, useToast } from '../../ui';
import { abs } from './lib/decimal.js';

/** What reversing will do to this transaction, in one sentence per effect. */
export function reversalConsequence(txn) {
  const parts = [`A mirror entry is posted on ${formatDate(txn.trade_date)} and both are marked reversed; nothing is deleted.`];
  const direction = signOf(txn.net_amount);
  if (direction > 0) parts.push(`${formatMoney(txn.net_amount)} leaves the account's cash again.`);
  if (direction < 0) parts.push(`${formatMoney(abs(txn.net_amount))} returns to the account's cash.`);
  if (txn.lot_action && txn.lot_action !== 'none') parts.push(`The lots of ${txn.security_name || 'this security'} are rebuilt, so later sales may be matched to different lots.`);
  parts.push('This cannot be undone. To correct a mistake, amend the transaction instead.');
  return parts.join(' ');
}

/**
 * Asks for a reason, states the consequence, then calls
 * POST /api/transactions/:id/reverse. `onDone(result)` runs after success.
 */
export function ReverseDialog({ txn, open, onClose, onDone }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [error, setError] = useState(null);

  const reverse = useMutation({
    mutationFn: () => api.post(`/transactions/${txn.id}/reverse`, { reason: reason.trim() }),
    onSuccess: (result) => {
      for (const key of ['transactions', 'transaction', 'valuation', 'accounting']) queryClient.invalidateQueries({ queryKey: [key] });
      toast.success('Transaction reversed');
      setReason('');
      setError(null);
      if (onDone) onDone(result);
    },
    onError: (e) => setError(errorMessage(e)),
  });

  if (!txn) return null;
  return (
    <ConfirmDialog
      open={open}
      title={`Reverse ${txn.type_name ? txn.type_name.toLowerCase() : 'transaction'} ${txn.id}?`}
      message={reversalConsequence(txn)}
      confirmLabel="Reverse transaction"
      cancelLabel="Keep transaction"
      destructive
      busy={reverse.isPending}
      confirmDisabled={!reason.trim()}
      onConfirm={() => reverse.mutate()}
      onCancel={() => {
        setError(null);
        onClose();
      }}
    >
      <div className="transactions-reverse__reason">
        <Field label="Reason" required error={error} help="Kept in the audit trail">
          <Textarea rows={2} value={reason} onChange={setReason} data-autofocus />
        </Field>
      </div>
    </ConfirmDialog>
  );
}
