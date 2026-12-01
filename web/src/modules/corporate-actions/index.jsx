import { CorporateActionForm } from './CorporateActionForm.jsx';
import { CorporateActionPage } from './CorporateActionPage.jsx';
import { CorporateActions } from './CorporateActions.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Corporate actions', path: '/corporate-actions', order: 2 }],
  routes: [
    { path: '/corporate-actions', element: <CorporateActions /> },
    { path: '/corporate-actions/new', element: <CorporateActionForm /> },
    { path: '/corporate-actions/:id', element: <CorporateActionPage /> },
    { path: '/corporate-actions/:id/edit', element: <CorporateActionForm /> },
  ],
};
