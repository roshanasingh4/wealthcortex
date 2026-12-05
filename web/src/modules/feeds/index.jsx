// Feeds: files in the layouts exchanges, AMFI and mutual fund registrars publish, read without a
// mapping step, plus the firm's own layout profiles for custodian and bank files.
import { FeedHistory } from './FeedHistory.jsx';
import { FeedRun } from './FeedRun.jsx';
import { Feeds } from './Feeds.jsx';
import { FeedSetup } from './FeedSetup.jsx';
import { ProfileForm } from './ProfileForm.jsx';

export default {
  nav: [
    { group: 'Operations', label: 'Feeds', path: '/feeds', order: 4.2 },
    { group: 'Operations', label: 'Feed history', path: '/feeds/runs', order: 4.4 },
    { group: 'Operations', label: 'Feed setup', path: '/feeds/setup', order: 4.6 },
  ],
  routes: [
    { path: '/feeds', element: <Feeds />, permission: 'imports.read', title: 'Feeds' },
    { path: '/feeds/runs', element: <FeedHistory />, permission: 'imports.read', title: 'Feed history' },
    { path: '/feeds/runs/:id', element: <FeedRun />, permission: 'imports.read', title: 'Feed history' },
    { path: '/feeds/setup', element: <FeedSetup />, permission: 'imports.read', title: 'Feed setup' },
    { path: '/feeds/profiles/new', element: <ProfileForm />, permission: 'imports.write', title: 'Feed setup' },
    { path: '/feeds/profiles/:id', element: <ProfileForm />, permission: 'imports.write', title: 'Feed setup' },
  ],
};
