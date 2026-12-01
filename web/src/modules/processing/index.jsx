import { Processing } from './Processing.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Daily processing', path: '/processing', order: 1 }],
  routes: [{ path: '/processing', element: <Processing /> }],
};
