import { Fragment, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney } from '../../lib/format.js';
import { Button, ConfirmDialog, ErrorState, Field, KeyValue, PageHeader, Spinner, Stat, StatRow, StatusBadge, Textarea, useToast } from '../../ui';
import { RunStatus } from './FeeRuns.jsx';
import { InvoiceLines } from './LineDetail.jsx';
import { componentLabel } from './util.js';
import './fees.css';

export const downloadInvoice = (invoice) => download(`/fees/invoices/${invoice.id}/pdf`, undefined, { filename: `${invoice.number.replaceAll('/', '-')}.pdf` });

function Warnings({ warnings }) {
  if (!warnings?.length) return null;
  const skipped = warnings.filter((w) => w.kind === 'skipped');
  const cash = warnings.filter((w) => w.kind === 'insufficient_cash');
  const list = (items) => <ul>{items.slice(0, 12).map((w, i) => <li key={i}>{w.account_code} {w.account_name}: {w.message}</li>)}{items.length > 12 ? <li>and {items.length - 12} more</li> : null}</ul>;
  return (
    <div className="stack">
      {cash.length ? <div className="fees-notice fees-notice--bad" role="alert"><strong>{cash.length} account{cash.length === 1 ? ' does' : 's do'} not hold enough cash for the invoice.</strong> Posting takes the bank balance below zero; the shortfall shows under fees due.{list(cash)}</div> : null}
      {skipped.length ? <div className="fees-notice"><strong>{skipped.length} account{skipped.length === 1 ? ' was' : 's were'} not billed.</strong>{list(skipped)}</div> : null}
    </div>
  );
}

export function FeeRun() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState([]);
  const [asking, setAsking] = useState(null);
  const [reason, setReason] = useState('');
  const run = useQuery({ queryKey: ['fees', 'run', id], queryFn: () => api.get(`/fees/runs/${id}`) });

  const act = useMutation({
    mutationFn: ({ action, body }) => api.post(`/fees/runs/${id}/${action}`, body),
    onSuccess: (data, { action }) => {
      setAsking(null);
      setReason('');
      queryClient.setQueryData(['fees', 'run', id], data);
      queryClient.invalidateQueries({ queryKey: ['fees', 'runs'] });
      queryClient.invalidateQueries({ queryKey: ['fees', 'invoices'] });
      toast.success({ approve: 'Fee run approved', post: 'Fee run posted', cancel: 'Fee run cancelled' }[action]);
      const short = action === 'post' ? (data.warnings ?? []).filter((w) => w.kind === 'insufficient_cash').length : 0;
      if (short) toast.info(`${short} account${short === 1 ? '' : 's'} did not hold enough cash; see the warning on the run`);
    },
    onError: (error) => {
      setAsking(null);
      toast.error(errorMessage(error));
    },
  });
  const pdf = useMutation({ mutationFn: downloadInvoice, onError: (error) => toast.error(errorMessage(error)) });

  if (run.isPending) return <Spinner label="Loading fee run" />;
  if (run.error) return <ErrorState error={run.error} onRetry={run.refetch} />;
  const r = run.data;
  const canWrite = hasRole(user, 'admin', 'operations');
  const isMaker = String(r.created_by) === String(user?.id);
  const canApprove = r.status === 'draft' && hasRole(user, 'checker', 'admin') && !isMaker;
  const period = `${formatDate(r.period_from)} to ${formatDate(r.period_to)}`;
  const count = `${r.invoices.length} invoice${r.invoices.length === 1 ? '' : 's'}`;
  const toggle = (invoiceId) => setOpen((list) => (list.includes(invoiceId) ? list.filter((x) => x !== invoiceId) : [...list, invoiceId]));

  return (
    <>
      <PageHeader
        title={`Fee run ${r.id}`}
        description={`${period} for ${r.scope_label || 'the chosen coverage'}: ${(r.components ?? []).map(componentLabel).join(', ').toLowerCase()}.`}
        back={{ to: '/fees/runs', label: 'fee runs' }}
        status={<RunStatus status={r.status} />}
        actions={(
          <>
            {canWrite && r.status !== 'cancelled' ? <Button variant={r.status === 'posted' ? 'danger' : 'secondary'} onClick={() => setAsking('cancel')}>Cancel run</Button> : null}
            {canApprove ? <Button variant="primary" onClick={() => setAsking('approve')}>Approve</Button> : null}
            {r.status === 'approved' && canWrite ? <Button variant="primary" onClick={() => setAsking('post')}>Post to ledger</Button> : null}
          </>
        )}
      />
      <div className="stack-lg">
        <StatRow>
          <Stat label="Invoices" value={String(r.invoices.length)} />
          <Stat label="Fees before tax" value={formatMoney(r.subtotal)} />
          <Stat label="Tax" value={formatMoney(r.tax)} />
          <Stat label="Total" value={formatMoney(r.total)} />
          <Stat label="Distributor share" value={formatMoney(r.distributor_share)} />
        </StatRow>
        {r.status === 'draft' && isMaker ? <p className="fees-notice">You created this run, so someone else with the checker role has to approve it.</p> : null}
        <KeyValue columns={3} items={[
          { label: 'Created', value: `${r.created_by_name || 'Unknown'}, ${formatDateTime(r.created_at)}` },
          { label: 'Approved', value: r.approved_at ? `${r.approved_by_name || 'Unknown'}, ${formatDateTime(r.approved_at)}` : null, hidden: !r.approved_at },
          { label: 'Posted', value: r.posted_at ? `${r.posted_by_name || 'Unknown'}, ${formatDateTime(r.posted_at)}` : null, hidden: !r.posted_at },
          { label: 'Cancelled', value: r.cancelled_at ? `${formatDateTime(r.cancelled_at)}: ${r.cancel_reason || ''}` : null, hidden: !r.cancelled_at },
        ]} />
        <Warnings warnings={r.warnings} />
        <table className="fees-review">
          <caption className="visually-hidden">Invoices of this run</caption>
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Invoice</th>
              <th scope="col">Fee template</th>
              <th scope="col" className="is-right">Fees</th>
              <th scope="col" className="is-right">Tax</th>
              <th scope="col" className="is-right">Total</th>
              <th scope="col">Status</th>
              <th scope="col"><span className="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {r.invoices.map((inv) => {
              const expanded = open.includes(inv.id);
              return (
                <Fragment key={inv.id}>
                  <tr>
                    <td>
                      <button type="button" className="fees-review__toggle" aria-expanded={expanded} onClick={() => toggle(inv.id)}>
                        {inv.account_code} {inv.account_name}
                      </button>
                      <div className="muted">{expanded ? 'Hide the working' : `Show how ${formatMoney(inv.subtotal)} was reached`}</div>
                    </td>
                    <td>{inv.number}</td>
                    <td>{inv.fee_template_name}</td>
                    <td className="num">{formatMoney(inv.subtotal)}</td>
                    <td className="num">{formatMoney(inv.tax)}</td>
                    <td className="num">{formatMoney(inv.total)}</td>
                    <td><StatusBadge status={inv.status} /></td>
                    <td><Button size="sm" onClick={() => pdf.mutate(inv)}>Download PDF</Button></td>
                  </tr>
                  {expanded ? (
                    <tr className="fees-review__detail">
                      <td colSpan={8}>
                        <InvoiceLines invoice={inv} />
                        {inv.detail?.notes?.length ? <ul className="fees-working">{inv.detail.notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3}>Total</td>
              <td className="num">{formatMoney(r.subtotal)}</td>
              <td className="num">{formatMoney(r.tax)}</td>
              <td className="num">{formatMoney(r.total)}</td>
              <td colSpan={2} />
            </tr>
          </tfoot>
        </table>
      </div>

      <ConfirmDialog
        open={asking === 'approve'} title="Approve this fee run?"
        message={`${count} for ${period}, ${formatMoney(r.total)} in all, become approved. Nothing is posted yet: posting is a separate step.`}
        confirmLabel="Approve run" cancelLabel="Not yet" busy={act.isPending} onConfirm={() => act.mutate({ action: 'approve' })} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'post'} title="Post this fee run to the ledger?"
        message={`${count} are posted: each account's bank is reduced by its invoice total, ${formatMoney(r.total)} in all, dated ${formatDate(r.period_to)}. Fees and tax are booked as expenses and high-water marks are updated. An account without enough cash is still charged and listed in a warning.`}
        confirmLabel="Post fee run" cancelLabel="Not yet" busy={act.isPending} onConfirm={() => act.mutate({ action: 'post' })} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'cancel'} title="Cancel this fee run?" destructive
        message={r.status === 'posted'
          ? `Every transaction this run posted is reversed, so ${formatMoney(r.total)} goes back to the accounts' banks, and the high-water marks it set are removed. The invoices stay on record as cancelled.`
          : 'The draft invoices are marked cancelled. Nothing was posted, so no account is affected.'}
        confirmLabel="Cancel fee run" cancelLabel="Keep run" busy={act.isPending} confirmDisabled={r.status === 'posted' && !reason.trim()}
        onConfirm={() => act.mutate({ action: 'cancel', body: { reason } })} onCancel={() => setAsking(null)}
      >
        <Field label="Reason" required={r.status === 'posted'} help="Kept with the run and on the reversing transactions">
          <Textarea rows={2} value={reason} onChange={setReason} />
        </Field>
      </ConfirmDialog>
    </>
  );
}
