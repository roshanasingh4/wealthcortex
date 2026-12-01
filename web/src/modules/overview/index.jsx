// The worked example of a module. Copy this folder to start a new one.
//
// A module default-exports its navigation links and its routes. The shell finds
// the file by itself (src/modules/<name>/index.jsx); there is nothing to register.
import { Home } from './Home.jsx';

export default {
  nav: [{ group: 'Overview', label: 'Home', path: '/' }],
  routes: [{ path: '/', element: <Home /> }],
};
