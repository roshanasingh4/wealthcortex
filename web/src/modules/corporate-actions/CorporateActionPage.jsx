import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, formatQty } from '../../lib/format.js';
import { Button, ConfirmDialog, DataTable, ErrorState, Field, KeyValue, LinkButton, PageHeader, Spinner, Tabs, Textarea, useToast } from '../../ui';
import { explain, plainNumber, termsSummary, valuesFromRow } from './kinds.js';
import { ActionStatus, ApplicationStatus } from './status.jsx';
import './corporate-actions.css';

const accounts = (n) => `${n} ${n === 1 ? 'account' : 'accounts'}`;

/** One corporate action: its terms, the approval, the entitlement preview, and applying or reversing it. */
export function CorporateActionPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('entitlements');
  const [asking, setAsking] = useState(null); // 'apply' | 'reverse'
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState(null);

  const action = useQuery({ queryKey: ['corporate-actions', 'full', String(id)], queryFn: () => api.get(`/corporate-actions/${id}/full`) });
  const entitlements = useQuery({ queryKey: ['corporate-actions', 'entitlements', String(id)], queryFn: () => api.get(`/corporate-actions/${id}/entitlements`) });
  const applications = useQuery({ queryKey: ['corporate-actions', 'applications', String(id)], queryFn: () => api.get(`/corporate-actions/${id}/applications`) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['corporate-actions'] });

  const row = action.data || null;
  const approval = useApproval({ resource: 'corporate-actions', row, label: 'Corporate action', onDone: refresh });

  const apply = useMutation({
    mutationFn: () => api.post(`/corporate-actions/${id}/apply`, {}),
    onSuccess: (result) => {
      setAsking(null);
      setFailure(null);
      refresh();
      if (result.failed) {
        setTab('results');
        toast.error(`Corporate action applied to ${accounts(result.applied)}; ${result.failed} failed. The results show why.`);
      } else toast.success(`Corporate action applied to ${accounts(result.applied + result.skipped)}`);
    },
    onError: (error) => { setAsking(null); setFailure({ title: 'The corporate action was not applied', message: errorMessage(error) }); },
  });
  const reverse = useMutation({
    mutationFn: () => api.post(`/corporate-actions/${id}/reverse`, { reason: reason.trim() }),
    onSuccess: (result) => {
      setAsking(null);
      setReason('');
      setFailure(null);
      refresh();
      setTab('results');
      if (result.failed) toast.error(`Corporate action reversed for ${accounts(result.reversed)}; ${result.failed} could not be reversed. The results show why.`);
      else toast.success('Corporate action reversed');
    },
    onError: (error) => { setAsking(null); setFailure({ title: 'The corporate action was not reversed', message: errorMessage(error) }); },
  });

  if (action.isPending) return <Spinner label="Loading corporate action" />;
  if (action.error) return <ErrorState error={action.error} onRetry={action.refetch} />;

  const canWrite = hasRole(user, 'admin', 'operations');
  const totals = entitlements.data?.totals;
  const results = applications.data?.rows || [];
  const failed = results.filter((r) => r.status === 'failed').length;
  const editable = canWrite && ['draft', 'approved'].includes(row.status) && !row.accounts_applied;
  const canApply = canWrite && row.status === 'approved' && row.approval_status === 'approved';
  const canReverse = canWrite && (row.status === 'applied' || (row.status === 'approved' && row.accounts_applied > 0));
  const isNameChange = row.kind === 'name_change';
  const names = { security: row.security_name, newSecurity: row.new_security_name };

  return (
    <>
      <PageHeader
        title={`${row.kind_label}: ${row.security_name}`}
        description={termsSummary(row) || undefined}
        back={{ to: '/corporate-actions', label: 'corporate actions' }}
        status={<ActionStatus row={row} />}
        actions={
          <>
            {editable ? <LinkButton to={`/corporate-actions/${row.id}/edit`}>Edit</LinkButton> : null}
            {canReverse ? <Button variant="danger" onClick={() => setAsking('reverse')}>Reverse</Button> : null}
            {approval.actions}
            {canApply ? <Button variant="primary" onClick={() => setAsking('apply')} disabled={entitlements.isPending}>{isNameChange ? 'Apply name change' : 'Apply to all accounts'}</Button> : null}
          </>
        }
      />
      <div className="stack-lg">
        <div className="stack">
          {approval.notices}
          {failure ? (
            <p className="corporate-actions__notice corporate-actions__notice--error" role="alert">
              <strong>{failure.title}.</strong> {failure.message}
            </p>
          ) : null}
          {row.status === 'reversed' ? <p className="corporate-actions__notice">Reversed on {formatDate(row.reversed_at?.slice(0, 10))}: {row.reversal_reason}</p> : null}
          <div className="corporate-actions__explain" role="note" aria-label="What will happen">
            <span className="corporate-actions__explain-label">{row.status === 'applied' ? 'What was applied' : 'What will happen'}</span>
            {explain(valuesFromRow(row), names)}
          </div>
        </div>

        <KeyValue
          columns={4}
          items={[
            { label: 'Security', value: `${row.security_code} ${row.security_name}` },
            { label: 'New security', value: row.new_security_name ? `${row.new_security_code} ${row.new_security_name}` : null, hidden: !row.new_security_id },
            { label: 'Ex-date', value: formatDate(row.ex_date), hidden: !row.ex_date },
            { label: 'Record date', value: formatDate(row.record_date), hidden: !row.record_date },
            { label: 'Holders as of', value: formatDate(row.holding_date), hidden: !row.holding_date },
            { label: 'Effective date', value: formatDate(row.effective_date), hidden: !row.effective_date },
            { label: 'Payment date', value: formatDate(row.payment_date), hidden: !row.payment_date },
            { label: 'Transactions dated', value: formatDate(row.posting_date), hidden: !row.posting_date || isNameChange },
            { label: 'Tax deducted', value: `${plainNumber(row.tds_rate)}%`, hidden: !row.tds_rate },
            { label: 'Created by', value: 'Daily processing', hidden: !row.system_generated },
            { label: 'Notes', value: row.notes, hidden: !row.notes },
          ]}
        />

        {isNameChange ? (
          <p className="muted">A name change has no entitlements: it updates the security master and posts no transactions.</p>
        ) : (
          <div className="stack">
            <Tabs
              value={tab}
              onChange={setTab}
              label="Corporate action detail"
              tabs={[{ id: 'entitlements', label: 'Entitlements', count: totals?.accounts }, { id: 'results', label: 'Results by account', count: results.length || undefined }]}
            />
            {tab === 'entitlements' ? (
              <DataTable
                columns={[
                  { key: 'account_code', label: 'Account', width: 120 },
                  { key: 'account_name', label: 'Name' },
                  { key: 'holding', label: 'Holding', format: 'qty' },
                  { key: 'entitled_quantity', label: 'Entitlement', format: 'qty' },
                  { key: 'cash', label: 'Cash', format: 'money' },
                  { key: 'tds', label: 'Tax deducted', format: 'money' },
                  { key: 'fraction', label: 'Fraction', format: 'qty' },
                  { key: 'fraction_cash', label: 'Fraction cash', format: 'money' },
                  { key: 'application_status', label: 'Applied', width: 130, render: (r) => <ApplicationStatus status={r.application_status} /> },
                ]}
                rows={entitlements.data?.rows}
                rowKey="account_id"
                loading={entitlements.isPending}
                error={entitlements.error}
                onRetry={entitlements.refetch}
                totals={totals ? { account_name: accounts(totals.accounts), holding: totals.holding, entitled_quantity: totals.entitled_quantity, cash: totals.cash, tds: totals.tds, fraction_cash: totals.fraction_cash } : undefined}
                empty={{ title: 'No account held this security on the entitlement date', description: `Holders are taken at the close of ${formatDate(row.holding_date)}. Check the dates if you expected holdings.` }}
              />
            ) : (
              <DataTable
                columns={[
                  { key: 'account_code', label: 'Account', width: 120 },
                  { key: 'account_name', label: 'Name' },
                  { key: 'status', label: 'Result', width: 130, render: (r) => <ApplicationStatus status={r.status} /> },
                  { key: 'entitled_quantity', label: 'Units', format: 'qty' },
                  { key: 'cash', label: 'Cash', align: 'right', render: (r) => <span className="num">{formatMoney(r.result?.cash)}</span> },
                  { key: 'transactions', label: 'Transactions', align: 'right', width: 110, render: (r) => <span className="num">{r.txn_ids?.length || 0}</span> },
                  { key: 'error', label: 'Problem', render: (r) => (r.error ? <span className="corporate-actions__error">{r.error}</span> : '—') },
                ]}
                rows={results}
                rowKey="id"
                loading={applications.isPending}
                error={applications.error}
                onRetry={applications.refetch}
                empty={{ title: 'Not applied to any account yet', description: canApply ? 'Check the entitlements, then apply to all accounts.' : 'Results appear here once the corporate action is approved and applied.' }}
              />
            )}
            {failed ? <p className="corporate-actions__error" role="status">{accounts(failed)} could not be applied. Fix the problem shown and apply again; accounts already applied are left alone.</p> : null}
          </div>
        )}
      </div>

      {approval.dialog}
      <ConfirmDialog
        open={asking === 'apply'}
        title={isNameChange ? 'Apply this name change?' : `Apply to ${accounts(totals?.to_apply ?? 0)}?`}
        message={isNameChange
          ? 'The security master is updated. No transactions are posted.'
          : 'Transactions are posted to each account. An account that fails is listed with the reason and does not stop the others.'}
        confirmLabel={isNameChange ? 'Apply name change' : 'Apply to all accounts'}
        cancelLabel="Cancel"
        busy={apply.isPending}
        onConfirm={() => apply.mutate()}
        onCancel={() => setAsking(null)}
      >
        {!isNameChange && totals ? (
          <div className="corporate-actions__summary">
            <KeyValue
              columns={2}
              items={[
                { label: 'Accounts to apply', value: totals.to_apply },
                { label: 'Already applied', value: totals.applied, hidden: !totals.applied },
                { label: 'Total holding', value: formatQty(totals.holding) },
                { label: 'Units received', value: formatQty(totals.entitled_quantity), hidden: plainNumber(totals.entitled_quantity) === '0' },
                { label: 'Cash received', value: formatMoney(totals.cash), hidden: plainNumber(totals.cash) === '0' },
                { label: 'Tax deducted', value: formatMoney(totals.tds), hidden: plainNumber(totals.tds) === '0' },
                { label: 'Transactions dated', value: formatDate(row.posting_date) },
              ]}
            />
          </div>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'reverse'}
        title="Reverse this corporate action?"
        message={isNameChange
          ? 'The security gets its previous name, code and ISIN back.'
          : `Every transaction it posted is reversed with a linked entry, for ${accounts(row.accounts_applied)}. Holdings, cost and cash return to what they were.`}
        confirmLabel="Reverse corporate action"
        cancelLabel="Keep it"
        destructive
        busy={reverse.isPending}
        confirmDisabled={!reason.trim()}
        onConfirm={() => reverse.mutate()}
        onCancel={() => setAsking(null)}
      >
        <Field label="Reason" required help="Recorded on the corporate action and on each reversing transaction.">
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </ConfirmDialog>
    </>
  );
}
