import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatQty } from '../../lib/format.js';
import { useNav } from '../../shell/nav.js';
import { EmptyState, ErrorState, PageHeader, Spinner, Stat, StatRow } from '../../ui';
import './home.css';

// Figures shown when the summary carries them. Anything missing is skipped.
const FIGURES = [
  { key: 'aum', label: 'Assets under management', format: (v) => formatMoney(v, { currency: 'INR' }) },
  { key: 'account_count', label: 'Accounts', format: (v) => formatQty(v) },
  { key: 'net_flow', label: 'Net capital flow', format: (v) => formatMoney(v, { currency: 'INR', sign: true }), signed: true },
  { key: 'pending_approvals', label: 'Awaiting approval', format: (v) => formatQty(v) },
];

function Summary() {
  // 1. Read the shared coverage. `params` is { scope_kind, scope_id?, as_of? }.
  const coverage = useCoverage();

  // 2. Put the params in the query key so the page refetches when coverage changes.
  const summary = useQuery({
    queryKey: ['dashboard', 'summary', coverage.params],
    queryFn: () => api.get('/dashboard/summary', coverage.params),
  });

  // 3. Handle loading, failure and emptiness before showing data.
  if (summary.isPending) return <Spinner label="Loading summary" />;
  if (summary.error && summary.error.status === 404) {
    return <EmptyState compact title="No summary yet" description="Figures appear here once the first day of transactions has been processed. Start with the masters under Reference and Clients." />;
  }
  if (summary.error) return <ErrorState compact error={summary.error} title="The summary could not be loaded" onRetry={summary.refetch} />;

  const data = summary.data || {};
  const figures = FIGURES.filter((figure) => data[figure.key] !== undefined && data[figure.key] !== null);
  if (!figures.length) {
    return <EmptyState compact title={`Nothing to summarise for ${coverage.scope_label}`} description="Pick a wider coverage or a later as-of date in the bar at the top." />;
  }
  const asOf = data.as_of || coverage.as_of;
  return (
    <>
      <StatRow>
        {figures.map((figure) => (
          <Stat key={figure.key} label={figure.label} value={figure.format(data[figure.key])} signValue={figure.signed ? data[figure.key] : undefined} />
        ))}
      </StatRow>
      {asOf ? <p className="muted wc-home__asof">As of {formatDate(asOf)}.</p> : null}
    </>
  );
}

export function Home() {
  const { groups } = useNav();
  const sections = groups.map(({ group, links }) => ({ group, links: links.filter((link) => link.path !== '/') })).filter((section) => section.links.length);
  return (
    <div className="stack-lg">
      <div>
        <PageHeader title="Home" description="Figures follow the coverage and as-of date in the bar above. Change them there and every page follows." />
        <Summary />
      </div>
      <section aria-labelledby="wc-home-pages">
        <h2 id="wc-home-pages">All pages</h2>
        <div className="wc-home__groups">
          {sections.map(({ group, links }) => (
            <div key={group} className="wc-home__group">
              <h3>{group}</h3>
              <ul>
                {links.map((link) => (
                  <li key={link.path}>
                    <Link to={link.path}>{link.label}</Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {!sections.length ? <p className="muted">Pages appear here as modules and masters are added.</p> : null}
      </section>
    </div>
  );
}
