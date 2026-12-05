// Parallel run: load a book and the results another system reported for it, recompute here in an
// isolated workspace, compare figure by figure, see why figures differ, and sign off.
import { RunList } from './RunList.jsx';
import { RunPage } from './RunPage.jsx';
import { READ } from './util.js';

export default {
  nav: [{ group: 'Operations', label: 'Parallel run', path: '/parallel-run', order: 5.5, permission: READ }],
  routes: [
    { path: '/parallel-run', element: <RunList />, permission: READ, title: 'Parallel run' },
    { path: '/parallel-run/:id', element: <RunPage />, permission: READ, title: 'Parallel run' },
  ],
};
