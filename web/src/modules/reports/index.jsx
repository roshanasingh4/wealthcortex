import { Catalogue } from './Catalogue.jsx';
import { Library } from './Library.jsx';
import { Packs } from './Packs.jsx';
import { RunReport } from './RunReport.jsx';
import { Schedules } from './Schedules.jsx';

export default {
  nav: [
    { group: 'Reports', label: 'Report catalogue', path: '/reports' },
    { group: 'Reports', label: 'Report library', path: '/reports/library' },
    { group: 'Reports', label: 'Report packs', path: '/reports/packs' },
    { group: 'Reports', label: 'Report schedules', path: '/reports/schedules' },
  ],
  routes: [
    { path: '/reports', element: <Catalogue /> },
    { path: '/reports/library', element: <Library /> },
    { path: '/reports/packs', element: <Packs /> },
    { path: '/reports/schedules', element: <Schedules /> },
    { path: '/reports/:code', element: <RunReport /> },
  ],
};
