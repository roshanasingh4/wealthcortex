import { AlertRuleForm } from './AlertRuleForm.jsx';
import { AlertRules } from './AlertRules.jsx';
import { Alerts } from './Alerts.jsx';

export default {
  nav: [
    { group: 'Overview', label: 'Alerts', path: '/alerts', order: 3 },
    { group: 'Operations', label: 'Alert rules', path: '/alerts/rules', order: 12 },
  ],
  routes: [
    { path: '/alerts', element: <Alerts /> },
    { path: '/alerts/rules', element: <AlertRules /> },
    { path: '/alerts/rules/new', element: <AlertRuleForm /> },
    { path: '/alerts/rules/:id', element: <AlertRuleForm /> },
  ],
};
