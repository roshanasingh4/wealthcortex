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
    { group: 'Compliance', label: 'Filings', path: '/regulatory/filings' },
    { group: 'Compliance', label: 'Complaints', path: '/regulatory/complaints' },
    { group: 'Compliance', label: 'Investor disclosure statement', path: '/regulatory/disclosure' },
  ],
  routes: [
    { path: '/regulatory/filings', element: <Filings /> },
    { path: '/regulatory/filings/:id', element: <Filing /> },
    { path: '/regulatory/complaints', element: <Complaints /> },
    { path: '/regulatory/disclosure', element: <Disclosure /> },
  ],
};
