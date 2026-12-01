import { registerAccountTab } from '../clients/accountTabs.js';
import { AccountFees } from './AccountFees.jsx';
import { Assignments } from './Assignments.jsx';
import { FeeRun } from './FeeRun.jsx';
import { FeeRuns } from './FeeRuns.jsx';
import { DistributorShares, FeesDue } from './FeesDue.jsx';
import { FeeTemplateEditor } from './FeeTemplateEditor.jsx';
import { FeeTemplates } from './FeeTemplates.jsx';
import { Invoices } from './Invoices.jsx';

registerAccountTab({
  key: 'fees',
  label: 'Fees',
  order: 300,
  render: ({ account }) => <AccountFees accountId={account.id} />,
});

export default {
  nav: [
    { group: 'Operations', label: 'Fee templates', path: '/fees/templates' },
    { group: 'Operations', label: 'Assign fee templates', path: '/fees/assignments' },
    { group: 'Operations', label: 'Fee runs', path: '/fees/runs' },
    { group: 'Operations', label: 'Invoices', path: '/fees/invoices' },
    { group: 'Operations', label: 'Fees due', path: '/fees/due' },
    { group: 'Operations', label: 'Distributor shares', path: '/fees/distributor-shares' },
  ],
  routes: [
    { path: '/fees/templates', element: <FeeTemplates /> },
    { path: '/fees/templates/new', element: <FeeTemplateEditor /> },
    { path: '/fees/templates/:id', element: <FeeTemplateEditor /> },
    { path: '/fees/assignments', element: <Assignments /> },
    { path: '/fees/runs', element: <FeeRuns /> },
    { path: '/fees/runs/:id', element: <FeeRun /> },
    { path: '/fees/invoices', element: <Invoices /> },
    { path: '/fees/due', element: <FeesDue /> },
    { path: '/fees/distributor-shares', element: <DistributorShares /> },
  ],
};
