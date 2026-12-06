import { useQuery } from '@tanstack/react-query';
import { Coins, HandCoins, Layers, Pencil, TrendingUp, Users, Wallet } from 'lucide-react';
import { useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { formatDate, formatPct, formatQty } from '../../lib/format.js';
import { Delta, ErrorState, LinkButton, MetricCard, MetricRow, PageHeader, ProgressBar, Skeleton, SkeletonTable, StatusBadge, Tabs } from '../../ui';
import { Distributions } from './Distributions.jsx';
import { Expenses } from './Expenses.jsx';
import { InvestorStatement } from './InvestorStatement.jsx';
import { NavTab } from './NavTab.jsx';
import { Overview } from './Overview.jsx';
import { Whole } from './parts.jsx';
import { UnitHolders } from './UnitHolders.jsx';
import { UnitTransactions } from './UnitTransactions.jsx';
import { formatNav, formatUnits } from './util.js';
import './funds.css';

const TABS = [
  { id: 'overview', label: 'Overview' }, { id: 'nav', label: 'NAV' }, { id: 'expenses', label: 'Expenses' }, { id: 'holders', label: 'Unit holders' }, { id: 'transactions', label: 'Unit transactions' },
  { id: 'distributions', label: 'Distributions' }, { id: 'statement', label: 'Investor statement' },
];

/**
 * The change between the two latest published NAVs of a fund without classes, in percent.
 * The server sends no change figure, so this one display value is worked out from floats.
 */
function navChange(summary, series) {
  if (!summary.nav_per_unit || !series || series.some((r) => r.class_code)) return null;
  const rows = [...series].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (rows.length < 2) return null;
  const last = Number(rows[rows.length - 1].nav_per_unit);
  const previous = Number(rows[rows.length - 2].nav_per_unit);
  if (!Number.isFinite(last) || !Number.isFinite(previous) || previous <= 0) return null;
  return { pct: (((last - previous) / previous) * 100).toFixed(2), since: rows[rows.length - 2].date };
}

function FundMetrics({ summary, series }) {
  const s = summary;
  const c = s.commitments;
  const change = navChange(s, series);
  const hasCommitments = c && /[1-9]/.test(String(c.committed));
  return (
    <MetricRow className="funds-metrics">
      <MetricCard
        size="lg"
        label="NAV per unit"
        icon={TrendingUp}
        value={s.nav_per_unit ? formatNav(s.nav_per_unit) : s.navs.length ? 'By class' : 'Not published'}
        delta={change ? <Delta value={change.pct} /> : undefined}
        hint={change ? `since ${formatDate(change.since)}` : s.nav_date ? `Published for ${formatDate(s.nav_date)}` : 'Compute and publish the first NAV'}
      />
      <MetricCard label="Net assets" icon={Wallet} value={<Whole value={s.net_assets} />} hint={s.nav_date ? `Units at the NAV of ${formatDate(s.nav_date)}` : 'Units at the latest NAV'} />
      <MetricCard className="funds-metric-wide" label="Units outstanding" icon={Coins} value={formatUnits(s.units_outstanding)} />
      <MetricCard label="Investors" icon={Users} value={formatQty(s.investor_count)} />
      {hasCommitments ? (
        <MetricCard
          className="funds-metric-drawn funds-metric-wide"
          label="Commitments drawn"
          icon={HandCoins}
          value={formatPct(c.pct_drawn)}
          // A bar needs a width, so this is the one place the percentage becomes a float.
          delta={<ProgressBar className="funds-metric-drawn__bar" value={Number(c.pct_drawn ?? 0)} max={100} />}
          hint={<><Whole value={c.called} /> of <Whole value={c.committed} /></>}
        />
      ) : null}
    </MetricRow>
  );
}

function FundSkeleton() {
  return (
    <>
      <PageHeader title="Fund" />
      <MetricRow className="funds-metrics">
        {['NAV per unit', 'Net assets', 'Units outstanding', 'Investors'].map((label) => <MetricCard key={label} label={label} loading />)}
      </MetricRow>
      <Skeleton width="100%" height={32} radius="var(--radius-md)" />
      <SkeletonTable rows={6} columns={5} label="Loading fund" />
    </>
  );
}

export function FundPage() {
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.some((t) => t.id === searchParams.get('tab')) ? searchParams.get('tab') : 'overview';
  const summary = useQuery({ queryKey: ['funds', id, 'summary'], queryFn: () => api.get(`/funds/${id}/summary`) });
  // The published NAVs give the header its change figure and the overview its chart; the NAV tab reads the same cache.
  const series = useQuery({ queryKey: ['funds', id, 'nav-series'], queryFn: () => api.get(`/funds/${id}/nav-series`) });

  if (summary.isPending) return <div className="funds-page"><FundSkeleton /></div>;
  if (summary.error) return <ErrorState error={summary.error} onRetry={summary.refetch} />;
  const s = summary.data;
  const fund = s.fund;
  const tabs = TABS.map((t) => (t.id === 'transactions' && s.pending_transactions ? { ...t, count: s.pending_transactions } : t.id === 'nav' && s.draft_navs ? { ...t, count: s.draft_navs } : t));
  return (
    <div className="funds-page">
      <PageHeader
        title={fund.name}
        description={`Strategy ${fund.strategy_code} ${fund.strategy_name} · assets held in account ${fund.fund_account_code}`}
        status={<StatusBadge status={fund.status} />}
        actions={(
          <>
            {fund.classes_enabled ? <LinkButton to={`/r/fund-classes?fund_id=${fund.id}`} icon={Layers}>Unit classes</LinkButton> : null}
            <LinkButton to={`/r/funds/${fund.id}?return_to=/funds/${fund.id}`} icon={Pencil}>Edit fund</LinkButton>
          </>
        )}
      />
      <FundMetrics summary={s} series={series.data?.rows} />
      <Tabs label="Fund sections" tabs={tabs} value={tab} onChange={(next) => setSearchParams(next === 'overview' ? {} : { tab: next })} />
      {tab === 'overview' ? <Overview summary={s} series={series} /> : null}
      {tab === 'nav' ? <NavTab fund={fund} classes={s.classes} /> : null}
      {tab === 'expenses' ? <Expenses fund={fund} /> : null}
      {tab === 'holders' ? <UnitHolders fund={fund} /> : null}
      {tab === 'transactions' ? <UnitTransactions fund={fund} classes={s.classes} navDate={s.nav_date} /> : null}
      {tab === 'distributions' ? <Distributions fund={fund} /> : null}
      {tab === 'statement' ? <InvestorStatement fund={fund} /> : null}
    </div>
  );
}
