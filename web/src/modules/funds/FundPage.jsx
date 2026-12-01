import { useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { ErrorState, PageHeader, Spinner, StatusBadge, Tabs } from '../../ui';
import { Distributions } from './Distributions.jsx';
import { InvestorStatement } from './InvestorStatement.jsx';
import { NavTab } from './NavTab.jsx';
import { Overview } from './Overview.jsx';
import { UnitHolders } from './UnitHolders.jsx';
import { UnitTransactions } from './UnitTransactions.jsx';
import './funds.css';

const TABS = [
  { id: 'overview', label: 'Overview' }, { id: 'nav', label: 'NAV' }, { id: 'holders', label: 'Unit holders' }, { id: 'transactions', label: 'Unit transactions' },
  { id: 'distributions', label: 'Distributions' }, { id: 'statement', label: 'Investor statement' },
];

export function FundPage() {
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.some((t) => t.id === searchParams.get('tab')) ? searchParams.get('tab') : 'overview';
  const summary = useQuery({ queryKey: ['funds', id, 'summary'], queryFn: () => api.get(`/funds/${id}/summary`) });

  if (summary.isPending) return <Spinner label="Loading fund" />;
  if (summary.error) return <ErrorState error={summary.error} onRetry={summary.refetch} />;
  const s = summary.data;
  const fund = s.fund;
  const tabs = TABS.map((t) => (t.id === 'transactions' && s.pending_transactions ? { ...t, count: s.pending_transactions } : t.id === 'nav' && s.draft_navs ? { ...t, count: s.draft_navs } : t));
  return (
    <>
      <PageHeader
        title={fund.name}
        description={`Strategy ${fund.strategy_code} ${fund.strategy_name}. Assets are held in account ${fund.fund_account_code}.`}
        back={{ to: '/funds', label: 'funds' }}
        status={<StatusBadge status={fund.status} />}
      />
      <Tabs label="Fund sections" tabs={tabs} value={tab} onChange={(next) => setSearchParams(next === 'overview' ? {} : { tab: next })} />
      {tab === 'overview' ? <Overview summary={s} /> : null}
      {tab === 'nav' ? <NavTab fund={fund} classes={s.classes} /> : null}
      {tab === 'holders' ? <UnitHolders fund={fund} /> : null}
      {tab === 'transactions' ? <UnitTransactions fund={fund} classes={s.classes} navDate={s.nav_date} /> : null}
      {tab === 'distributions' ? <Distributions fund={fund} /> : null}
      {tab === 'statement' ? <InvestorStatement fund={fund} /> : null}
    </>
  );
}
