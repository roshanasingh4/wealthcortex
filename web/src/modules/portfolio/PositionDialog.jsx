import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, qs } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { ArrowLeftRight, Layers, Minus, Plus } from 'lucide-react';
import { formatDate, formatMoney, formatPct, formatQty, signClass } from '../../lib/format.js';
import { DataTable, Dialog, KeyValue, LinkButton, Section } from '../../ui';
import { TermBadge } from '../transactions/PreviewPanel.jsx';
import './portfolio.css';

/**
 * One position in detail: its open lots and its latest transactions, with
 * shortcuts into the entry form. `row` is a holdings row; `scope` is the coverage
 * the holdings were read with ({ scope_kind, scope_id }).
 */
export function PositionDialog({ row, scope, asOf, onClose }) {
  const { user } = useAuth();
  const open = Boolean(row);
  // A row for one account narrows to that account; a combined row keeps the page's coverage.
  const narrowed = row && row.account_id ? { scope_kind: 'account', scope_id: row.account_id } : scope;

  const lots = useQuery({
    queryKey: ['accounting', 'open-lots', narrowed, asOf, row?.security_id],
    queryFn: () => api.get('/accounting/open-lots', { ...narrowed, as_of: asOf, security_id: row.security_id }),
    enabled: open,
  });
  const txns = useQuery({
    queryKey: ['transactions', narrowed, { security_id: row?.security_id }, 'recent'],
    queryFn: () => api.get('/transactions', { ...narrowed, security_id: row.security_id, status: 'posted', pageSize: 10, sort: 'trade_date', dir: 'desc' }),
    enabled: open,
  });

  if (!row) return null;
  const entry = (type) => `/transactions/new${qs({ account_id: row.account_id ?? undefined, security_id: row.security_id, type })}`;
  const combined = !row.account_id;
  const canWrite = hasRole(user, 'admin', 'operations');

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="xl"
      title={row.security_name}
      description={[row.security_code, row.isin].filter(Boolean).join(' · ')}
      footer={
        <>
          <LinkButton variant="ghost" icon={ArrowLeftRight} to={`/transactions${qs({ security_id: row.security_id, account_id: row.account_id ?? undefined })}`}>
            All transactions
          </LinkButton>
          {canWrite ? (
            <>
              <LinkButton to={entry('SELL')} icon={Minus}>
                Sell
              </LinkButton>
              <LinkButton to={entry('BUY')} variant="primary" icon={Plus}>
                Buy more
              </LinkButton>
            </>
          ) : null}
        </>
      }
    >
      {/* Focus starts on the body, not on the account link, so nothing is ringed before the user tabs. */}
      <div className="portfolio-position" tabIndex={-1} data-autofocus>
        <KeyValue
          columns={4}
          items={[
            { label: 'Account', value: combined ? `${row.accounts} accounts combined` : <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code} - {row.account_name}</Link>, span: 2 },
            { label: 'Quantity', value: formatQty(row.quantity) },
            { label: 'Price', value: row.price ? `${formatQty(row.price, { minDecimals: 2 })} on ${formatDate(row.price_date)}` : 'No price, carried at cost' },
            { label: 'Cost', value: formatMoney(row.cost) },
            { label: 'Market value', value: formatMoney(row.market_value) },
            { label: 'Unrealized gain', value: <span className={signClass(row.unrealized_gain)}>{formatMoney(row.unrealized_gain, { sign: true })}{row.gain_pct !== null && row.gain_pct !== undefined ? ` (${formatPct(row.gain_pct, { sign: true })})` : ''}</span> },
            { label: 'Weight', value: formatPct(row.weight_pct), hidden: row.weight_pct === null || row.weight_pct === undefined },
          ]}
        />
        <Section title="Open lots">
          <DataTable
            caption="Open lots"
            density="compact"
            maxHeight={236}
            rowKey="lot_id"
            skeletonRows={3}
            columns={[
              ...(combined ? [{ key: 'account_code', label: 'Account', mono: true }] : []),
              { key: 'acquired_date', label: 'Acquired', format: 'date' },
              { key: 'quantity', label: 'Quantity', format: 'qty' },
              { key: 'cost', label: 'Cost', format: 'money' },
              { key: 'holding_days', label: 'Days held', align: 'right', format: (v) => formatQty(v) },
              { key: 'term', label: 'Term', render: (lot) => <TermBadge term={lot.term} /> },
              { key: 'unrealized_gain', label: 'Unrealized gain', format: 'money', signed: true },
            ]}
            rows={lots.data?.rows}
            loading={lots.isPending}
            error={lots.error}
            onRetry={lots.refetch}
            totals={lots.data?.rows?.length > 1 ? { acquired_date: undefined, cost: row.cost, unrealized_gain: row.unrealized_gain } : undefined}
            empty={{ icon: Layers, title: 'No open lots on this date', description: 'The position was opened after the as-of date, or has been sold.' }}
          />
        </Section>
        <Section title="Recent transactions">
          <DataTable
            caption="Recent transactions"
            density="compact"
            maxHeight={236}
            skeletonRows={3}
            columns={[
              { key: 'trade_date', label: 'Trade date', format: 'date' },
              ...(combined ? [{ key: 'account_code', label: 'Account', mono: true }] : []),
              { key: 'type_name', label: 'Type', render: (t) => <Link to={`/transactions/${t.id}`}>{t.type_name}</Link> },
              { key: 'quantity', label: 'Quantity', format: 'qty' },
              { key: 'price', label: 'Price', align: 'right', format: (v) => formatQty(v, { minDecimals: 2 }) },
              { key: 'net_amount', label: 'Net amount', format: 'money', signed: true },
            ]}
            rows={txns.data?.rows}
            loading={txns.isPending}
            error={txns.error}
            onRetry={txns.refetch}
            empty={{ icon: ArrowLeftRight, title: 'No transactions found', description: 'Nothing is posted for this security in the accounts you can see.' }}
          />
        </Section>
      </div>
    </Dialog>
  );
}
