// Imports: load a file against a template, map its headings, review the validation result and
// take the batch through approval and posting.
import { BatchDetail } from './BatchDetail.jsx';
import { ImportData } from './ImportData.jsx';
import { ImportHistory } from './ImportHistory.jsx';

export default {
  nav: [
    { group: 'Operations', label: 'Import data', path: '/imports' },
    { group: 'Operations', label: 'Import history', path: '/imports/batches' },
  ],
  routes: [
    { path: '/imports', element: <ImportData /> },
    { path: '/imports/batches', element: <ImportHistory /> },
    { path: '/imports/batches/:id', element: <BatchDetail /> },
  ],
};
