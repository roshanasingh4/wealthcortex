// Regulatory and compliance reporting: filing packs, the complaints register and the investor disclosure statement.
// Related parties use the generic screen at /r/related-parties (declared by the server resource).
import { Complaints } from './Complaints.jsx';
import { Disclosure } from './Disclosure.jsx';
import { Filing } from './Filing.jsx';
import { Filings } from './Filings.jsx';

export default {
  nav: [
    // The Funds pages belong to the funds module; the link is listed here because modules load in name order
    // and it has to follow the existing Portfolio links.
    { group: 'Portfolio', label: 'Funds', path: '/funds' },
    { group: 'Compliance', label: 'Filings', path: '/regulatory/filings', permission: 'regulatory.filings.read' },
    { group: 'Compliance', label: 'Complaints', path: '/regulatory/complaints', permission: 'regulatory.complaints.read' },
    { group: 'Compliance', label: 'Investor disclosure statement', path: '/regulatory/disclosure' },
  ],
  routes: [
    { path: '/regulatory/filings', element: <Filings />, permission: 'regulatory.filings.read', title: 'Filings' },
    { path: '/regulatory/filings/:id', element: <Filing />, permission: 'regulatory.filings.read', title: 'Filings' },
    { path: '/regulatory/complaints', element: <Complaints />, permission: 'regulatory.complaints.read', title: 'Complaints' },
    { path: '/regulatory/disclosure', element: <Disclosure /> },
  ],
};
