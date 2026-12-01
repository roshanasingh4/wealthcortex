// Portfolio: holdings with lots and allocation, the accounts overview, value over
// time and realized gains. All of it reads the valuation and accounting routes.
import { registerAccountTab } from '../clients/accountTabs.js';
import { AccountsOverview } from './AccountsOverview.jsx';
import { Holdings, HoldingsView } from './Holdings.jsx';
import { RealizedGains } from './RealizedGains.jsx';
import { ValueOverTime } from './ValueOverTime.jsx';

export { HoldingsView } from './Holdings.jsx';
export { AllocationBar } from './AllocationBar.jsx';
export { PositionDialog } from './PositionDialog.jsx';

registerAccountTab({
  key: 'holdings',
  label: 'Holdings',
  order: 200,
  render: ({ account }) => <HoldingsView scope={{ scope_kind: 'account', scope_id: account.id }} showAllocation={false} />,
});

export default {
  nav: [
    { group: 'Portfolio', label: 'Holdings', path: '/portfolio/holdings', order: 1 },
    { group: 'Portfolio', label: 'Accounts overview', path: '/portfolio/accounts', order: 2 },
    { group: 'Portfolio', label: 'Value over time', path: '/portfolio/value', order: 3 },
    { group: 'Portfolio', label: 'Realized gains', path: '/portfolio/gains', order: 6 },
    // The page belongs to the accounting module; the link is listed here so it follows the pages above.
    { group: 'Portfolio', label: 'Books of account', path: '/accounting', order: 7 },
  ],
  routes: [
    { path: '/portfolio/holdings', element: <Holdings /> },
    { path: '/portfolio/accounts', element: <AccountsOverview /> },
    { path: '/portfolio/value', element: <ValueOverTime /> },
    { path: '/portfolio/gains', element: <RealizedGains /> },
  ],
};
