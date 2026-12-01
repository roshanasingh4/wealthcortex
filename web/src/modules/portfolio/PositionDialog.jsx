import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, qs } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatQty } from '../../lib/format.js';
import { DataTable, Dialog, KeyValue, LinkButton } from '../../ui';

const TERM = { short: 'Short term', long: 'Long term' };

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
    queryFn: () => api.get('/accounting/open-lots', { ...narrowed, as_of: asOf }),
    enabled: open,
    select: (data) => ({ ...data, rows: data.rows.filter((lot) => lot.security_id === row.security_id) }),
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
      size="lg"
      title={`${row.security_name} (${row.security_code})`}
      footer={
        <>
          <LinkButton to={`/transactions${qs({ security_id: row.security_id, account_id: row.account_id ?? undefined })}`}>All transactions</LinkButton>
          {canWrite ? (
            <>
              <LinkButton to={entry('SELL')}>Sell</LinkButton>
              <LinkButton to={entry('BUY')} variant="primary">
                Buy more
              </LinkButton>
            </>
          ) : null}
        </>
      }
    >
      <div className="stack">
        <KeyValue
          columns={2}
          items={[
            { label: 'Account', value: combined ? `${row.accounts} accounts combined` : <Link to={`/clients/accounts/${row.account_id}`}>{row.account_code} - {row.account_name}</Link> },
            { label: 'Quantity', value: formatQty(row.quantity) },
            { label: 'ISIN', value: row.isin },
            { label: 'Price', value: row.price ? `${formatQty(row.price, { minDecimals: 2 })} on ${formatDate(row.price_date)}` : 'No price, carried at cost' },
          ]}
        />
        <section className="stack" aria-labelledby="position-lots">
          <h3 id="position-lots">Open lots</h3>
          <DataTable
            caption="Open lots"
            maxHeight={260}
            rowKey="lot_id"
            columns={[
              ...(combined ? [{ key: 'account_code', label: 'Account' }] : []),
              { key: 'acquired_date', label: 'Acquired', format: 'date' },
              { key: 'quantity', label: 'Quantity', format: 'qty' },
              { key: 'cost', label: 'Cost', format: 'money' },
              { key: 'holding_days', label: 'Days held', align: 'right', format: (v) => formatQty(v) },
              { key: 'term', label: 'Term', format: (v) => TERM[v] || v },
              { key: 'unrealized_gain', label: 'Unrealized gain', format: 'money', signed: true },
            ]}
            rows={lots.data?.rows}
            loading={lots.isPending}
            error={lots.error}
            onRetry={lots.refetch}
            totals={lots.data?.rows?.length > 1 ? { acquired_date: undefined, cost: row.cost, unrealized_gain: row.unrealized_gain } : undefined}
            empty={{ title: 'No open lots on this date', description: 'The position was opened after the as-of date, or has been sold.' }}
          />
        </section>
        <section className="stack" aria-labelledby="position-txns">
          <h3 id="position-txns">Recent transactions</h3>
          <DataTable
            caption="Recent transactions"
            maxHeight={260}
            columns={[
              { key: 'trade_date', label: 'Trade date', format: 'date' },
              ...(combined ? [{ key: 'account_code', label: 'Account' }] : []),
              { key: 'type_name', label: 'Type', render: (t) => <Link to={`/transactions/${t.id}`}>{t.type_name}</Link> },
              { key: 'quantity', label: 'Quantity', format: 'qty' },
              { key: 'price', label: 'Price', align: 'right', format: (v) => formatQty(v, { minDecimals: 2 }) },
              { key: 'net_amount', label: 'Net amount', format: 'money', signed: true },
            ]}
            rows={txns.data?.rows}
            loading={txns.isPending}
            error={txns.error}
            onRetry={txns.refetch}
            empty={{ title: 'No transactions found', description: 'Nothing is posted for this security in the accounts you can see.' }}
          />
        </section>
      </div>
    </Dialog>
  );
}
