// Compliance: constraint rules, the breaches inbox and the account check.
import { Constraints } from './Constraints.jsx';

export default {
  nav: [
    { group: 'Compliance', label: 'Constraint rules', path: '/constraints', order: 1 },
    { group: 'Compliance', label: 'Constraint breaches', path: '/constraints/breaches', order: 2 },
  ],
  routes: [
    { path: '/constraints', element: <Constraints tab="rules" /> },
    { path: '/constraints/breaches', element: <Constraints tab="breaches" /> },
    { path: '/constraints/check', element: <Constraints tab="check" /> },
  ],
};
