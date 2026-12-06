// Clients: the family group → owner → account directory, the account page, client
// lists and drawdowns. Simple masters (family groups, owners, commitments, held-away
// assets and the rest) use the generic screens under /r/.
//
// Other modules add tabs to the account page through ./accountTabs.js.
import { AccountPage } from './AccountPage.jsx';
import { ClientDirectory } from './ClientDirectory.jsx';
import { ClientListPage, ClientLists } from './ClientLists.jsx';
import { DrawdownPage, Drawdowns } from './Drawdowns.jsx';
import { KycReview } from './KycReview.jsx';

export default {
  nav: [
    { group: 'Clients', label: 'Client directory', path: '/clients', order: 1 },
    { group: 'Clients', label: 'Client lists', path: '/clients/lists', order: 2 },
    { group: 'Clients', label: 'Drawdowns', path: '/clients/drawdowns', order: 3 },
    { group: 'Clients', label: 'Identity review', path: '/clients/kyc-review', order: 4 },
  ],
  routes: [
    { path: '/clients', element: <ClientDirectory /> },
    { path: '/clients/accounts/:id', element: <AccountPage /> },
    { path: '/clients/lists', element: <ClientLists /> },
    { path: '/clients/lists/:id', element: <ClientListPage /> },
    { path: '/clients/drawdowns', element: <Drawdowns /> },
    { path: '/clients/drawdowns/:id', element: <DrawdownPage /> },
    { path: '/clients/kyc-review', element: <KycReview /> },
  ],
};
