import { Processing } from './Processing.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Daily processing', path: '/processing' }],
  routes: [{ path: '/processing', element: <Processing /> }],
};
