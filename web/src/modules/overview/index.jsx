// The home page: the first screen after sign-in.
import { Home } from './Home.jsx';

export default {
  nav: [{ group: 'Overview', label: 'Home', path: '/', order: 1 }],
  routes: [{ path: '/', element: <Home /> }],
};
