// Performance: period returns against a benchmark, segment and risk analysis, the daily
// valuation audit, and composites.
import { registerAccountTab } from '../clients/accountTabs.js';
import { AccountPerformance } from './AccountPerformance.jsx';
import { CompositePage, Composites } from './Composites.jsx';
import { Performance } from './Performance.jsx';

export { PeriodTable } from './PeriodTable.jsx';
export { PerformanceChart } from './PerformanceChart.jsx';

registerAccountTab({
  key: 'performance',
  label: 'Performance',
  order: 300,
  render: ({ account }) => <AccountPerformance accountId={account.id} />,
});

export default {
  nav: [
    { group: 'Portfolio', label: 'Performance', path: '/performance', order: 4 },
    { group: 'Portfolio', label: 'Composites', path: '/performance/composites', order: 5 },
  ],
  routes: [
    { path: '/performance', element: <Performance /> },
    { path: '/performance/composites', element: <Composites /> },
    { path: '/performance/composites/:id', element: <CompositePage /> },
  ],
};
