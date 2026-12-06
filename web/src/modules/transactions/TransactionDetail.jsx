import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { usePermission } from '../../lib/permissions.js';
import { formatDate, formatDateTime, formatMoney, formatQty, humanize, signClass } from '../../lib/format.js';
import { Banknote, Coins, Hash, Pencil, Receipt, Tag, Undo2 } from 'lucide-react';
import { useFirmContext } from '../../lib/firm.jsx';
import { Avatar, Badge, Banner, Button, Card, EmptyState, ErrorState, KeyValue, LinkButton, MetricCard, MetricRow, PageHeader, Skeleton, SkeletonText, StatusBadge } from '../../ui';
import { LedgerEntries, LotsClosed, LotsOpened } from './PreviewPanel.jsx';
import { ReverseDialog } from './ReverseDialog.jsx';
import { add, isZero } from './lib/decimal.js';
import './transactions.css';

const TREATMENT = { cash: "Paid from the account's cash", capital: 'Brought in or taken out by the investor' };

/** Who did what to this transaction and when, from the audit log (administrators and compliance only). */
function Activity({ txnId }) {
  const log = useQuery({
    queryKey: ['transaction', String(txnId), 'audit'],
    queryFn: () => api.get('/admin/audit-log', { entity: 'txn', entity_id: txnId, pageSize: 20 }),
    retry: false,
  });
  const rows = log.data?.rows || [];
  let body;
  if (log.isPending) body = <SkeletonText lines={3} />;
  else if (log.error) body = <p className="muted">{log.error.status === 403 ? 'You do not have access to the audit log.' : 'The audit log could not be read.'}</p>;
  else if (!rows.length) body = <p className="muted">Nothing is recorded in the audit log for this transaction.</p>;
  else {
    body = (
      <ol className="transactions-activity">
        {rows.map((row) => {
          const who = row.user_name || row.user_login || `user ${row.user_id}`;
          const reason = row.after?.reason || row.before?.reason;
          return (
            <li key={row.id}>
              <Avatar name={who} size={24} />
              <div className="transactions-activity__body">
                <p>
                  <span className="transactions-activity__action">{humanize(row.action)}</span> by {who}
                </p>
                <p className="transactions-activity__meta">{formatDateTime(row.at)}</p>
                {reason ? <p className="transactions-activity__reason">{reason}</p> : null}
              </div>
            </li>
          );
        })}
      </ol>
    );
  }
  return (
    <Card title="Activity" description="From the audit log">
      {body}
    </Card>
  );
}

/** Everything about one transaction, with Reverse and Amend. */
export function TransactionDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  // The audit log is for compliance and administrators who see every client.
  const canSeeAudit = usePermission('admin.auditLog').allowed;
  const [reversing, setReversing] = useState(false);
  const firm = useFirmContext();
  const query = useQuery({ queryKey: ['transaction', id], queryFn: () => api.get(`/transactions/${id}`) });

  if (query.isPending) {
    return (
      <>
        <PageHeader title={`Transaction ${id}`} />
        <span className="visually-hidden" role="status">
          Loading transaction
        </span>
        <MetricRow columns={4} className="transactions-metrics">
          {['Net cash effect', 'Gross amount', 'Quantity', 'Charges'].map((label) => (
            <MetricCard key={label} label={label} loading />
          ))}
        </MetricRow>
        <div className="transactions-detail" aria-hidden="true">
          <div className="transactions-detail__main">
            <Card padded>
              <Skeleton width={120} height={16} />
              <SkeletonText lines={5} />
            </Card>
          </div>
          <div className="transactions-detail__side">
            <Card padded>
              <SkeletonText lines={4} />
            </Card>
          </div>
        </div>
      </>
    );
  }
  if (query.error) {
    return (
      <>
        <PageHeader title={`Transaction ${id}`} />
        <ErrorState error={query.error} onRetry={query.refetch} title="This transaction could not be loaded" />
      </>
    );
  }

  const txn = query.data;
  const currency = firm.base_currency || undefined;
  const canWrite = hasRole(user, 'admin', 'operations');
  const isMirror = Boolean(txn.reverses_txn_id);
  const live = txn.status === 'posted' && !isMirror;
  const money = (v) => formatMoney(v);
  const headline = (v, options) => <span title={formatMoney(v, options)}>{formatMoney(v, { currency, decimals: 0, ...options })}</span>;
  const optionalMoney = (label, v) => ({ label, value: money(v), hidden: isZero(v) });
  const charges = add(add(txn.brokerage || '0', txn.taxes || '0'), txn.other_charges || '0');
  const hasTrade = !isZero(txn.quantity);
  // The server sends the names; the id is the fallback for a user that no longer exists.
  const by = (name, userId) => (name ? ` by ${name}` : userId ? ` by user ${userId}` : '');

  return (
    <>
      <PageHeader
        title={`${txn.type_name}${txn.security_name ? `, ${txn.security_name}` : ''}`}
        description={`Transaction ${txn.id} in ${txn.account_code} - ${txn.account_name}`}
        status={
          <>
            <Badge icon={Tag} className="transactions-detail__type">
              {txn.type_code}
            </Badge>
            <StatusBadge status={txn.status} />
          </>
        }
        actions={
          canWrite && live ? (
            <>
              <Button variant="danger" icon={Undo2} onClick={() => setReversing(true)}>
                Reverse
              </Button>
              <LinkButton to={`/transactions/${txn.id}/amend`} icon={Pencil}>
                Amend
              </LinkButton>
            </>
          ) : null
        }
      />
      {txn.reversed_by_txn_id ? (
        <Banner tone="warning" title="This transaction has been reversed">
          Reversed by <Link to={`/transactions/${txn.reversed_by_txn_id}`}>transaction {txn.reversed_by_txn_id}</Link>
          {txn.reversed_by_name ? ` (${txn.reversed_by_name}${txn.reversed_at ? `, ${formatDateTime(txn.reversed_at)}` : ''})` : ''}. It no longer counts towards holdings, cash or the books.
          {txn.reversal_reason ? ` Reason: ${txn.reversal_reason}` : ''}
        </Banner>
      ) : null}
      {isMirror ? (
        <Banner tone="info" title="This is a reversing entry">
          It cancels <Link to={`/transactions/${txn.reverses_txn_id}`}>transaction {txn.reverses_txn_id}</Link>.{txn.reversal_reason ? ` Reason: ${txn.reversal_reason}` : ''}
        </Banner>
      ) : null}

      <MetricRow columns={4} className="transactions-metrics">
        <MetricCard label="Net cash effect" icon={Banknote} value={headline(txn.net_amount, { sign: true })} signValue={txn.net_amount} hint={txn.settle_date ? `Settles ${formatDate(txn.settle_date)}` : `Traded ${formatDate(txn.trade_date)}`} />
        <MetricCard label="Gross amount" icon={Coins} value={headline(txn.gross_amount)} hint={`Traded ${formatDate(txn.trade_date)}`} />
        <MetricCard label="Quantity" icon={Hash} value={hasTrade ? formatQty(txn.quantity) : '—'} hint={hasTrade && !isZero(txn.price) ? `At ${formatQty(txn.price, { minDecimals: 2 })} per unit` : 'No quantity moves'} />
        <MetricCard label="Charges" icon={Receipt} value={headline(charges)} hint={txn.income_kind ? 'Brokerage, tax deducted and other' : 'Brokerage, taxes and other'} />
      </MetricRow>

      <div className="transactions-detail">
        <div className="transactions-detail__main">
          <KeyValue
            card
            title="Details"
            columns={3}
            items={[
              { label: 'Account', value: <Link to={`/clients/accounts/${txn.account_id}`}>{txn.account_code} - {txn.account_name}</Link> },
              { label: 'Type', value: txn.type_name },
              { label: 'Security', value: txn.security_id ? <Link to={`/securities/${txn.security_id}`}>{txn.security_code} - {txn.security_name}</Link> : null, hidden: !txn.security_id },
              { label: 'Trade date', value: formatDate(txn.trade_date) },
              { label: 'Settle date', value: formatDate(txn.settle_date) },
              { label: 'Quantity', value: formatQty(txn.quantity), hidden: isZero(txn.quantity) },
              { label: 'Price', value: formatQty(txn.price, { minDecimals: 2 }), hidden: isZero(txn.price) },
              { label: 'Gross amount', value: money(txn.gross_amount) },
              optionalMoney('Brokerage', txn.brokerage),
              optionalMoney(txn.income_kind ? 'Tax deducted at source' : 'Taxes', txn.taxes),
              optionalMoney(txn.stt_treatment === 'expense' ? 'of which transaction tax (charged as an expense)' : 'of which transaction tax', txn.stt),
              optionalMoney('of which stamp duty', txn.stamp_duty),
              optionalMoney('of which GST', txn.gst),
              optionalMoney('Other charges', txn.other_charges),
              optionalMoney('Accrued interest', txn.accrued_interest),
              { label: 'Net cash effect', value: <span className={signClass(txn.net_amount)}>{formatMoney(txn.net_amount, { sign: true })}</span> },
              { label: 'How the money moved', value: TREATMENT[txn.capital_treatment], hidden: txn.cash_effect === 0 && txn.native_treatment !== 'capital' },
              { label: 'Total cost given', value: money(txn.cost_override), hidden: txn.cost_override === null || txn.cost_override === undefined },
              { label: 'Original acquisition date', value: formatDate(txn.acquired_date), hidden: !txn.acquired_date },
              { label: 'External reference', value: txn.external_ref, mono: true, hidden: !txn.external_ref },
              { label: 'Narration', value: txn.narration, hidden: !txn.narration },
            ]}
          />
          {txn.lots?.length ? (
            <Card title="Lots opened" description="Tax lots this transaction created" flush>
              <LotsOpened lots={txn.lots} />
            </Card>
          ) : null}
          {txn.closures?.length ? (
            <Card title="Lots closed" description="Matched lots, with the gain or loss on each" flush>
              <LotsClosed closures={txn.closures} />
            </Card>
          ) : null}
          <Card title="Ledger entries" description="The double entry posted to the books" flush={Boolean(txn.ledger_entries?.length)}>
            {txn.ledger_entries?.length ? <LedgerEntries entries={txn.ledger_entries} /> : <EmptyState compact icon={Receipt} title="No ledger entries" description="This transaction does not touch the books." />}
          </Card>
        </div>
        <div className="transactions-detail__side">
          <KeyValue
            card
            title="Record"
            layout="rows"
            items={[
              { label: 'Source', value: humanize(txn.source) },
              { label: 'Source reference', value: txn.source_ref, mono: true, hidden: !txn.source_ref },
              { label: 'Import batch', value: txn.batch_id, mono: true, hidden: !txn.batch_id },
              { label: 'Entered', value: `${formatDateTime(txn.created_at)}${by(txn.created_by_name, txn.created_by)}` },
              { label: 'Last changed', value: `${formatDateTime(txn.updated_at)}${by(txn.updated_by_name, txn.updated_by)}`, hidden: txn.updated_at === txn.created_at },
              { label: 'Reason for the reversal', value: txn.reversal_reason, hidden: !txn.reversal_reason },
            ]}
          />
          {canSeeAudit ? <Activity txnId={txn.id} /> : null}
        </div>
      </div>

      <ReverseDialog txn={txn} open={reversing} onClose={() => setReversing(false)} onDone={() => setReversing(false)} />
    </>
  );
}
