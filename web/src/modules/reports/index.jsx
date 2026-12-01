import { Catalogue } from './Catalogue.jsx';
import { Library } from './Library.jsx';
import { Packs } from './Packs.jsx';
import { RunReport } from './RunReport.jsx';
import { Schedules } from './Schedules.jsx';

export default {
  nav: [
    { group: 'Reports', label: 'Report catalogue', path: '/reports', order: 1 },
    { group: 'Reports', label: 'Generated reports', path: '/reports/library', order: 2 },
    { group: 'Reports', label: 'Report packs', path: '/reports/packs', order: 3 },
    { group: 'Reports', label: 'Report schedules', path: '/reports/schedules', order: 4, permission: 'reports.schedules' },
  ],
  routes: [
    { path: '/reports', element: <Catalogue /> },
    { path: '/reports/library', element: <Library /> },
    { path: '/reports/packs', element: <Packs /> },
    { path: '/reports/schedules', element: <Schedules />, permission: 'reports.schedules', title: 'Report schedules' },
    { path: '/reports/:code', element: <RunReport /> },
  ],
};
