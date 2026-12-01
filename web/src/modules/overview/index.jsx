// The home page: the first screen after sign-in.
import { Home } from './Home.jsx';

export default {
  nav: [{ group: 'Overview', label: 'Home', path: '/' }],
  routes: [{ path: '/', element: <Home /> }],
};
