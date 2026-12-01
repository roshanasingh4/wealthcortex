// Trading: model portfolios, rebalancing and the rebalance tools. Adds a "Model and drift" tab to the account page.
import { registerAccountTab } from '../clients/accountTabs.js';
import { AccountModelTab } from './AccountModelTab.jsx';
import { ModelEditor, Models } from './Models.jsx';
import { Rebalance } from './Rebalance.jsx';
import { Tools } from './Tools.jsx';

registerAccountTab({
  key: 'model',
  label: 'Model and drift',
  order: 210,
  render: ({ account }) => <AccountModelTab accountId={account.id} />,
});

export default {
  nav: [
    { group: 'Trading', label: 'Model portfolios', path: '/models' },
    { group: 'Trading', label: 'Rebalance', path: '/rebalance' },
    { group: 'Trading', label: 'Rebalance tools', path: '/rebalance/tools' },
  ],
  routes: [
    { path: '/models', element: <Models /> },
    { path: '/models/new', element: <ModelEditor /> },
    { path: '/models/:id', element: <ModelEditor /> },
    { path: '/rebalance', element: <Rebalance tab="rebalance" /> },
    { path: '/rebalance/drift', element: <Rebalance tab="drift" /> },
    { path: '/rebalance/tools', element: <Tools /> },
  ],
};
