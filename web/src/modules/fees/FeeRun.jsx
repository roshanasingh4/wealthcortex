import { Fragment, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { Ban, BookCheck, Check, ChevronRight, Download, FileText, MoreHorizontal } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney } from '../../lib/format.js';
import {
  Badge, Banner, Button, ConfirmDialog, DropdownMenu, EmptyState, ErrorState, Field, IconButton, KeyValue, MenuItem, MetricCard, MetricRow, PageHeader, Skeleton,
  SkeletonTable, StatusBadge, Stepper, Textarea, useToast,
} from '../../ui';
import { ASKED, PendingRequest, isPendingApproval, usePendingRequests, useSecondApproval } from '../../crud/secondApproval.jsx';
import { RunStatus } from './FeeRuns.jsx';
import { InvoiceLines, Rupees } from './LineDetail.jsx';
import { componentLabel, isZero } from './util.js';
import './fees.css';

export const downloadInvoice = (invoice) => download(`/fees/invoices/${invoice.id}/pdf`, undefined, { filename: `${invoice.number.replaceAll('/', '-')}.pdf` });

/** The day of a timestamp, in the user's time zone: '12 Mar 2026'. */
const dayOf = (at) => (at ? formatDateTime(at).replace(/,[^,]*$/, '') : undefined);

function Warnings({ warnings }) {
  if (!warnings?.length) return null;
  const skipped = warnings.filter((w) => w.kind === 'skipped');
  const cash = warnings.filter((w) => w.kind === 'insufficient_cash');
  const list = (items) => <ul>{items.slice(0, 12).map((w, i) => <li key={i}>{w.account_code} {w.account_name}: {w.message}</li>)}{items.length > 12 ? <li>and {items.length - 12} more</li> : null}</ul>;
  return (
    <>
      {cash.length ? (
        <Banner tone="error" className="fees-wide" title={`${cash.length} account${cash.length === 1 ? ' does' : 's do'} not hold enough cash for the invoice.`}>
          Posting takes the bank balance below zero; the shortfall shows under fees due.
          {list(cash)}
        </Banner>
      ) : null}
      {skipped.length ? (
        <Banner tone="warning" className="fees-wide" title={`${skipped.length} account${skipped.length === 1 ? ' was' : 's were'} not billed.`}>
          {list(skipped)}
        </Banner>
      ) : null}
    </>
  );
}

function Loading() {
  return (
    <div className="fees-page" role="status">
      <span className="visually-hidden">Loading fee run</span>
      <div><Skeleton width={180} height={24} /></div>
      <div><Skeleton width={420} height={14} /></div>
      <MetricRow>
        {['Invoices', 'Fees before tax', 'Tax', 'Total', 'Warnings'].map((label) => <MetricCard key={label} label={label} loading />)}
      </MetricRow>
      <SkeletonTable rows={6} columns={6} label="Loading invoices" />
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
  // Cancelling a posted run is asked for by one person and done when another approves.
  const second = useSecondApproval();
  const requests = usePendingRequests({ target_table: 'fee_run', target_id: id });

  const act = useMutation({
    mutationFn: ({ action, body }) => api.post(`/fees/runs/${id}/${action}`, body),
    onSuccess: (data, { action }) => {
      setAsking(null);
      setReason('');
      if (isPendingApproval(data)) {
        queryClient.invalidateQueries({ queryKey: ['action-requests'] });
        queryClient.invalidateQueries({ queryKey: ['approvals'] });
        toast.success(ASKED);
        return;
      }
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

  if (run.isPending) return <Loading />;
  if (run.error) return <ErrorState error={run.error} onRetry={run.refetch} />;
  const r = run.data;
  const canWrite = hasRole(user, 'admin', 'operations');
  const isMaker = String(r.created_by) === String(user?.id);
  const canApprove = r.status === 'draft' && hasRole(user, 'checker', 'admin') && !isMaker;
  const canPost = r.status === 'approved' && canWrite;
  const cancelRequest = r.status === 'posted' ? requests.find('fee_run_cancel', r.id) : undefined;
  // A posted run is cancelled in two steps while the firm keeps the second approver on.
  const askToCancel = r.status === 'posted' && second.required;
  const canCancel = canWrite && r.status !== 'cancelled' && !cancelRequest;
  const afterDecision = () => {
    run.refetch();
    queryClient.invalidateQueries({ queryKey: ['fees', 'runs'] });
    queryClient.invalidateQueries({ queryKey: ['fees', 'invoices'] });
  };
  const period = `${formatDate(r.period_from)} to ${formatDate(r.period_to)}`;
  const count = `${r.invoices.length} invoice${r.invoices.length === 1 ? '' : 's'}`;
  const toggle = (invoiceId) => setOpen((list) => (list.includes(invoiceId) ? list.filter((x) => x !== invoiceId) : [...list, invoiceId]));
  const warnings = r.warnings ?? [];
  const short = warnings.filter((w) => w.kind === 'insufficient_cash').length;
  const skipped = warnings.filter((w) => w.kind === 'skipped').length;
  const warningHint = [short ? `${short} short of cash` : null, skipped ? `${skipped} not billed` : null].filter(Boolean).join(', ');
  const who = (name, at) => (at ? `${name || 'Unknown'}, ${formatDateTime(at)}` : null);

  return (
    <>
      <PageHeader
        title={`Fee run ${r.id}`}
        description={`${period} for ${r.scope_label || 'the chosen coverage'}`}
        status={<RunStatus status={r.status} />}
        actions={(
          <>
            {canCancel ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                <MenuItem icon={Ban} danger onSelect={() => setAsking('cancel')}>{askToCancel ? 'Ask to cancel run' : 'Cancel run'}</MenuItem>
              </DropdownMenu>
            ) : null}
            {canApprove ? <Button variant="primary" icon={Check} onClick={() => setAsking('approve')}>Approve</Button> : null}
            {canPost ? <Button variant="primary" icon={BookCheck} onClick={() => setAsking('post')}>Post to ledger</Button> : null}
          </>
        )}
      />
      <div className="fees-page">
        {r.status === 'cancelled' ? (
          <Banner tone="neutral" icon={Ban} title={`This run was cancelled${r.cancelled_at ? ` on ${formatDateTime(r.cancelled_at)}` : ''}.`}>
            {r.cancel_reason ? `Reason: ${r.cancel_reason}` : 'No reason was given.'} Its invoices stay on record as cancelled.
          </Banner>
        ) : (
          <Stepper
            className="fees-steps"
            label="Progress of this run"
            current={r.status}
            steps={[
              { id: 'draft', label: 'Draft', description: dayOf(r.created_at) },
              { id: 'approved', label: 'Approved', description: r.approved_at ? dayOf(r.approved_at) : 'Waiting for a checker' },
              { id: 'posted', label: 'Posted', description: r.posted_at ? dayOf(r.posted_at) : r.status === 'approved' ? 'Ready to post' : 'After approval' },
            ]}
          />
        )}
        {cancelRequest ? <PendingRequest request={cancelRequest} onChanged={afterDecision} className="fees-wide" /> : null}
        {r.status === 'draft' && isMaker ? <Banner tone="info">You created this run, so someone else with the checker role has to approve it.</Banner> : null}
        <MetricRow className="fees-metrics">
          <MetricCard label="Invoices" value={String(r.invoices.length)} />
          <MetricCard label="Fees before tax" value={<Rupees value={r.subtotal} />} />
          <MetricCard label="Tax" value={<Rupees value={r.tax} />} />
          <MetricCard label="Total" value={<Rupees value={r.total} />} />
          <MetricCard label="Warnings" value={String(warnings.length)} hint={warningHint || 'Every account was billed'} />
        </MetricRow>
        <Warnings warnings={r.warnings} />
        <KeyValue card title="Run details" columns={2 + (r.approved_at ? 1 : 0) + (r.posted_at ? 1 : 0) + (isZero(r.distributor_share) ? 0 : 1)} items={[
          { label: 'Charges', value: <span className="fees-badges">{(r.components ?? []).map((c) => <Badge key={c}>{componentLabel(c)}</Badge>)}</span> },
          { label: 'Created', value: who(r.created_by_name, r.created_at) ?? (r.created_by_name || 'Unknown') },
          { label: 'Approved', value: who(r.approved_by_name, r.approved_at), hidden: !r.approved_at },
          { label: 'Posted', value: who(r.posted_by_name, r.posted_at), hidden: !r.posted_at },
          { label: 'Distributor share', value: formatMoney(r.distributor_share), hidden: isZero(r.distributor_share) },
        ]} />
        {r.invoices.length ? (
          <div className="fees-review">
            <table>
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
                      <tr className={expanded ? 'fees-review__row is-open' : 'fees-review__row'} onClick={(e) => !e.target.closest('button, a') && toggle(inv.id)}>
                        <td>
                          <button type="button" className="fees-review__toggle" aria-expanded={expanded} title={expanded ? 'Hide the working' : 'Show how the fee was worked out'} onClick={() => toggle(inv.id)}>
                            <ChevronRight className="fees-review__chevron" size={14} strokeWidth={2} aria-hidden="true" />
                            <span className="fees-acct"><span className="fees-acct__code">{inv.account_code}</span> <span>{inv.account_name}</span></span>
                          </button>
                        </td>
                        <td className="is-mono">{inv.number}</td>
                        <td>{inv.fee_template_name}</td>
                        <td className="is-right">{formatMoney(inv.subtotal)}</td>
                        <td className="is-right">{formatMoney(inv.tax)}</td>
                        <td className="is-right">{formatMoney(inv.total)}</td>
                        <td><StatusBadge status={inv.status} /></td>
                        <td><IconButton icon={Download} size="sm" label={`Download ${inv.number} as PDF`} onClick={() => pdf.mutate(inv)} /></td>
                      </tr>
                      {expanded ? (
                        <tr className="fees-review__detail">
                          <td colSpan={8}>
                            <InvoiceLines invoice={inv} />
                            {inv.detail?.notes?.length ? <ul className="fees-review__notes">{inv.detail.notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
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
                  <td className="is-right">{formatMoney(r.subtotal)}</td>
                  <td className="is-right">{formatMoney(r.tax)}</td>
                  <td className="is-right">{formatMoney(r.total)}</td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <EmptyState icon={FileText} title="This run has no invoices" description="No account in the coverage had a fee to bill for the period. See the warnings above for the accounts that were skipped." />
        )}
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
        open={asking === 'cancel'} title={askToCancel ? 'Ask to cancel this fee run?' : 'Cancel this fee run?'} destructive={!askToCancel}
        message={r.status === 'posted'
          ? `Every transaction this run posted is reversed, so ${formatMoney(r.total)} goes back to the accounts' banks, and the high-water marks it set are removed. The invoices stay on record as cancelled.${askToCancel ? ' Nothing changes until someone else with the checker or administrator role approves.' : ''}`
          : 'The draft invoices are marked cancelled. Nothing was posted, so no account is affected.'}
        confirmLabel={askToCancel ? 'Send for approval' : 'Cancel fee run'} cancelLabel="Keep run" busy={act.isPending} confirmDisabled={r.status === 'posted' && !reason.trim()}
        onConfirm={() => act.mutate({ action: 'cancel', body: { reason } })} onCancel={() => setAsking(null)}
      >
        <Field label="Reason" required={r.status === 'posted'} help={askToCancel ? 'Shown to the person who approves, and kept with the run and on the reversing transactions' : 'Kept with the run and on the reversing transactions'}>
          <Textarea rows={2} value={reason} onChange={setReason} />
        </Field>
      </ConfirmDialog>
    </>
  );
}
