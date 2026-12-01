// Funds: unitized pooled vehicles. The "Funds" rail link is declared by the regulatory module's index.jsx
// (modules load in name order, and that is the only way to place it after the existing Portfolio links).
import { registerAccountTab } from '../clients/accountTabs.js';
import { AccountUnits } from './AccountUnits.jsx';
import { FundList } from './FundList.jsx';
import { FundPage } from './FundPage.jsx';

registerAccountTab({
  key: 'units',
  label: 'Units',
  order: 250,
  render: ({ account }) => <AccountUnits account={account} />,
});

export default {
  nav: [],
  routes: [
    { path: '/funds', element: <FundList /> },
    { path: '/funds/:id', element: <FundPage /> },
  ],
};
