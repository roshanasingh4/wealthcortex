import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { formatDate, formatMoney, today } from '../../lib/format.js';
import { DateInput, EmptyState, ErrorState, Field, Spinner, Stat, StatRow, Toolbar, ToolbarSpacer } from '../../ui';
import { StatementView } from './InvestorStatement.jsx';
import { formatUnits } from './util.js';
import './funds.css';

/** The "Units" tab of the account page: what a fund investor holds, and their capital account. */
export function AccountUnits({ account }) {
  const isInvestor = account.service_type === 'fund_investor';
  const holdings = useQuery({ queryKey: ['funds', 'investor-holdings', String(account.id)], queryFn: () => api.get(`/funds/investor-holdings/${account.id}`), enabled: isInvestor });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(today());
  if (!isInvestor) {
    return <EmptyState title="This account holds no fund units" description="Units are held by accounts whose service type is fund investor. This account holds securities directly; see its holdings tab." />;
  }
  if (holdings.isPending) return <Spinner label="Loading units" />;
  if (holdings.error) return <ErrorState error={holdings.error} onRetry={holdings.refetch} />;
  const rows = holdings.data.rows;
  if (!rows.length) return <EmptyState title="Not an investor in any fund yet" description="Link the account to the fund's strategy, then record a subscription on the fund's unit transactions tab." />;
  return (
    <div className="stack-lg">
      {rows.map((h) => (
        <section key={h.fund_id} className="funds-section stack">
          <h2><Link to={`/funds/${h.fund_id}`}>{h.fund_name}</Link></h2>
          <StatRow>
            <Stat label="Units" value={formatUnits(h.units)} />
            <Stat label="Value" value={formatMoney(h.value)} hint={h.nav_date ? `At the NAV of ${formatDate(h.nav_date)}` : 'No NAV published yet'} />
            <Stat label="Cost" value={formatMoney(h.cost)} />
          </StatRow>
          {h.pending_transactions ? <p className="funds-notice funds-notice--pending">{h.pending_transactions} unit transaction{h.pending_transactions === 1 ? ' is' : 's are'} pending a NAV.</p> : null}
          <Toolbar className="funds-noprint">
            <Field label="Statement from" help="Empty starts at the fund's launch"><DateInput value={from} onChange={setFrom} /></Field>
            <Field label="To"><DateInput value={to} onChange={setTo} /></Field>
            <ToolbarSpacer />
          </Toolbar>
          <StatementView fundId={h.fund_id} accountId={account.id} from={from || undefined} to={to || undefined} />
        </section>
      ))}
    </div>
  );
}
