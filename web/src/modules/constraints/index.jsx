// Compliance: constraint rules, the breaches inbox and the account check.
import { Constraints } from './Constraints.jsx';

export default {
  nav: [
    { group: 'Compliance', label: 'Constraints', path: '/constraints' },
    { group: 'Compliance', label: 'Breaches', path: '/constraints/breaches' },
  ],
  routes: [
    { path: '/constraints', element: <Constraints tab="rules" /> },
    { path: '/constraints/breaches', element: <Constraints tab="breaches" /> },
    { path: '/constraints/check', element: <Constraints tab="check" /> },
  ],
};
