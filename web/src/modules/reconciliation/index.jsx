// Reconciliation: compare the books with custodian and bank statements and work through the breaks.
import { ReconRun } from './ReconRun.jsx';
import { Reconciliation } from './Reconciliation.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Reconciliation', path: '/reconciliation', order: 5 }],
  routes: [
    { path: '/reconciliation', element: <Reconciliation /> },
    { path: '/reconciliation/:id', element: <ReconRun /> },
  ],
};
