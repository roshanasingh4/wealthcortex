import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, formatMoney, formatQty, humanize, signClass } from '../../lib/format.js';
import { Button, ErrorState, KeyValue, LinkButton, PageHeader, Spinner, StatusBadge } from '../../ui';
import { LedgerEntries, LotsClosed, LotsOpened } from './PreviewPanel.jsx';
import { ReverseDialog } from './ReverseDialog.jsx';
import { isZero } from './lib/decimal.js';
import './transactions.css';

const TREATMENT = { cash: "Paid from the account's cash", capital: 'Brought in or taken out by the investor' };

function History({ txnId }) {
  const log = useQuery({
    queryKey: ['transaction', String(txnId), 'audit'],
    queryFn: () => api.get('/admin/audit-log', { entity: 'txn', entity_id: txnId, pageSize: 20 }),
    retry: false,
  });
  const rows = log.data?.rows || [];
  if (!rows.length) return null;
  return (
    <ul className="transactions-detail__history">
      {rows.map((row) => (
        <li key={row.id}>
          <span>{humanize(row.action)}</span> by {row.user_name || row.user_login || `user ${row.user_id}`} on {formatDateTime(row.at)}
          {row.after?.reason || row.before?.reason ? <span className="muted">: {row.after?.reason || row.before?.reason}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Everything about one transaction, with Reverse and Amend. */
export function TransactionDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const [reversing, setReversing] = useState(false);
  const query = useQuery({ queryKey: ['transaction', id], queryFn: () => api.get(`/transactions/${id}`) });

  if (query.isPending) return <Spinner label="Loading transaction" />;
  if (query.error) {
    return (
      <>
        <PageHeader title={`Transaction ${id}`} back={{ to: '/transactions', label: 'transactions' }} />
        <ErrorState error={query.error} onRetry={query.refetch} title="This transaction could not be loaded" />
      </>
    );
  }

  const txn = query.data;
  const canWrite = hasRole(user, 'admin', 'operations');
  const isMirror = Boolean(txn.reverses_txn_id);
  const live = txn.status === 'posted' && !isMirror;
  const money = (v) => formatMoney(v);
  const optionalMoney = (label, v) => ({ label, value: money(v), hidden: isZero(v) });
  // The server sends the names; the id is the fallback for a user that no longer exists.
  const by = (name, userId) => (name ? ` by ${name}` : userId ? ` by user ${userId}` : '');

  return (
    <div className="stack-lg">
      <div>
        <PageHeader
          title={`${txn.type_name}${txn.security_name ? `, ${txn.security_name}` : ''}`}
          description={`Transaction ${txn.id} in ${txn.account_code} - ${txn.account_name}`}
          back={{ to: '/transactions', label: 'transactions' }}
          status={<StatusBadge status={txn.status} />}
          actions={
            canWrite && live ? (
              <>
                <LinkButton to={`/transactions/${txn.id}/amend`}>Amend</LinkButton>
                <Button variant="danger" onClick={() => setReversing(true)}>
                  Reverse
                </Button>
              </>
            ) : null
          }
        />
        {txn.reversed_by_txn_id ? (
          <p className="transactions-detail__note">
            Reversed by <Link to={`/transactions/${txn.reversed_by_txn_id}`}>transaction {txn.reversed_by_txn_id}</Link>
            {txn.reversed_by_name ? ` (${txn.reversed_by_name}${txn.reversed_at ? `, ${formatDateTime(txn.reversed_at)}` : ''})` : ''}. It no longer counts towards holdings, cash or the books.
            {txn.reversal_reason ? ` Reason: ${txn.reversal_reason}` : ''}
          </p>
        ) : null}
        {isMirror ? (
          <p className="transactions-detail__note">
            This is the reversing entry for <Link to={`/transactions/${txn.reverses_txn_id}`}>transaction {txn.reverses_txn_id}</Link>.
            {txn.reversal_reason ? ` Reason: ${txn.reversal_reason}` : ''}
          </p>
        ) : null}
        <KeyValue
          columns={3}
          items={[
            { label: 'Account', value: <Link to={`/clients/accounts/${txn.account_id}`}>{txn.account_code} - {txn.account_name}</Link> },
            { label: 'Type', value: `${txn.type_name} (${txn.type_code})` },
            { label: 'Security', value: txn.security_id ? <Link to={`/securities/${txn.security_id}`}>{txn.security_code} - {txn.security_name}</Link> : null, hidden: !txn.security_id },
            { label: 'Trade date', value: formatDate(txn.trade_date) },
            { label: 'Settle date', value: formatDate(txn.settle_date) },
            { label: 'Quantity', value: formatQty(txn.quantity), hidden: isZero(txn.quantity) },
            { label: 'Price', value: formatQty(txn.price, { minDecimals: 2 }), hidden: isZero(txn.price) },
            { label: 'Gross amount', value: money(txn.gross_amount) },
            optionalMoney('Brokerage', txn.brokerage),
            optionalMoney(txn.income_kind ? 'Tax deducted at source' : 'Taxes', txn.taxes),
            optionalMoney('Other charges', txn.other_charges),
            optionalMoney('Accrued interest', txn.accrued_interest),
            { label: 'Net cash effect', value: <span className={signClass(txn.net_amount)}>{formatMoney(txn.net_amount, { sign: true })}</span> },
            { label: 'How the money moved', value: TREATMENT[txn.capital_treatment], hidden: txn.cash_effect === 0 && txn.native_treatment !== 'capital' },
            { label: 'Total cost given', value: money(txn.cost_override), hidden: txn.cost_override === null || txn.cost_override === undefined },
            { label: 'Original acquisition date', value: formatDate(txn.acquired_date), hidden: !txn.acquired_date },
            { label: 'External reference', value: txn.external_ref, hidden: !txn.external_ref },
            { label: 'Narration', value: txn.narration, hidden: !txn.narration },
          ]}
        />
      </div>

      {txn.lots?.length ? (
        <section className="stack" aria-labelledby="txn-lots-opened">
          <h2 id="txn-lots-opened">Lots opened</h2>
          <LotsOpened lots={txn.lots} />
        </section>
      ) : null}
      {txn.closures?.length ? (
        <section className="stack" aria-labelledby="txn-lots-closed">
          <h2 id="txn-lots-closed">Lots closed</h2>
          <LotsClosed closures={txn.closures} />
        </section>
      ) : null}
      <section className="stack" aria-labelledby="txn-ledger">
        <h2 id="txn-ledger">Ledger entries</h2>
        {txn.ledger_entries?.length ? <LedgerEntries entries={txn.ledger_entries} /> : <p className="muted">This transaction has no ledger entries.</p>}
      </section>

      <section className="stack" aria-labelledby="txn-audit">
        <h2 id="txn-audit">Audit</h2>
        <KeyValue
          columns={3}
          items={[
            { label: 'Source', value: humanize(txn.source) },
            { label: 'Source reference', value: txn.source_ref, hidden: !txn.source_ref },
            { label: 'Import batch', value: txn.batch_id, hidden: !txn.batch_id },
            { label: 'Entered', value: `${formatDateTime(txn.created_at)}${by(txn.created_by_name, txn.created_by)}` },
            { label: 'Last changed', value: `${formatDateTime(txn.updated_at)}${by(txn.updated_by_name, txn.updated_by)}`, hidden: txn.updated_at === txn.created_at },
            { label: 'Reason for the reversal', value: txn.reversal_reason, hidden: !txn.reversal_reason },
          ]}
        />
        {hasRole(user, 'admin', 'compliance') ? <History txnId={txn.id} /> : null}
      </section>

      <ReverseDialog txn={txn} open={reversing} onClose={() => setReversing(false)} onDone={() => setReversing(false)} />
    </div>
  );
}
