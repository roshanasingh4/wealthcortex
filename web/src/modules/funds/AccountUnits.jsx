import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Coins, Landmark, PiggyBank, Wallet } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { formatDate, today } from '../../lib/format.js';
import { Banner, DateInput, EmptyState, ErrorState, Field, FilterChip, MetricCard, MetricRow, Section, SkeletonTable } from '../../ui';
import { StatementView } from './InvestorStatement.jsx';
import { Whole } from './parts.jsx';
import { formatUnits } from './util.js';
import './funds.css';

/** The "Units" tab of the account page: what a fund investor holds, and their capital account. */
export function AccountUnits({ account }) {
  const isInvestor = account.service_type === 'fund_investor';
  const holdings = useQuery({ queryKey: ['funds', 'investor-holdings', String(account.id)], queryFn: () => api.get(`/funds/investor-holdings/${account.id}`), enabled: isInvestor });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(today());
  if (!isInvestor) {
    return <EmptyState icon={Coins} title="This account holds no fund units" description="Units are held by accounts whose service type is fund investor. This account holds securities directly; see its holdings tab." />;
  }
  if (holdings.isPending) {
    return (
      <div className="funds-stack">
        <MetricRow>{['Units', 'Value', 'Cost'].map((label) => <MetricCard key={label} label={label} loading />)}</MetricRow>
        <SkeletonTable rows={6} columns={3} label="Loading units" />
      </div>
    );
  }
  if (holdings.error) return <ErrorState error={holdings.error} onRetry={holdings.refetch} />;
  const rows = holdings.data.rows;
  if (!rows.length) return <EmptyState icon={Landmark} title="Not an investor in any fund yet" description="Link the account to the fund's strategy, then record a subscription on the fund's unit transactions tab." />;
  return (
    <div className="funds-stack funds-stack--lg">
      {rows.map((h) => (
        <Section key={h.fund_id} className="funds-holding" title={<Link to={`/funds/${h.fund_id}`}>{h.fund_name}</Link>}>
          <div className="funds-stack">
            <MetricRow>
              <MetricCard label="Units" icon={Coins} value={formatUnits(h.units)} />
              <MetricCard label="Value" icon={Wallet} value={<Whole value={h.value} />} hint={h.nav_date ? `At the NAV of ${formatDate(h.nav_date)}` : 'No NAV published yet'} />
              <MetricCard label="Cost" icon={PiggyBank} value={<Whole value={h.cost} />} />
            </MetricRow>
            {h.pending_transactions ? <Banner tone="warning">{h.pending_transactions} unit transaction{h.pending_transactions === 1 ? ' is' : 's are'} pending a NAV.</Banner> : null}
            <StatementView
              fundId={h.fund_id} accountId={account.id} from={from || undefined} to={to || undefined}
              controls={(
                <>
                  <FilterChip label="Statement from" icon={CalendarDays} valueLabel={from ? formatDate(from) : undefined} onClear={() => setFrom('')} width={240}>
                    <Field label="Statement from" help="Empty starts at the fund's launch"><DateInput value={from} onChange={setFrom} /></Field>
                  </FilterChip>
                  <FilterChip label="To" icon={CalendarDays} valueLabel={to ? formatDate(to) : undefined} onClear={() => setTo('')} width={240}>
                    <Field label="To"><DateInput value={to} onChange={setTo} /></Field>
                  </FilterChip>
                </>
              )}
            />
          </div>
        </Section>
      ))}
    </div>
  );
}
