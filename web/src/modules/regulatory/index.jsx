// Regulatory and compliance reporting: output in the regulator's layouts with its filing register, working filing
// packs, the complaints register and the investor disclosure statement.
// Related parties use the generic screen at /r/related-parties (declared by the server resource).
import { Complaints } from './Complaints.jsx';
import { Disclosure } from './Disclosure.jsx';
import { Filing } from './Filing.jsx';
import { Filings } from './Filings.jsx';
import { Format, FormatFiling, FormatFilings, Formats } from './Formats.jsx';

export default {
  nav: [
    // The Funds pages belong to the funds module; the link is listed here because modules load in name order
    // and it has to follow the existing Portfolio links.
    { group: 'Portfolio', label: 'Funds', path: '/funds' },
    { group: 'Compliance', label: 'Filings', path: '/regulatory/filings', permission: 'regulatory.filings.read' },
    { group: 'Compliance', label: 'Regulatory formats', path: '/regulatory/formats', permission: 'regulatory.filings.read' },
    { group: 'Compliance', label: 'Filing register', path: '/regulatory/format-filings', permission: 'regulatory.filings.read' },
    { group: 'Compliance', label: 'Complaints', path: '/regulatory/complaints', permission: 'regulatory.complaints.read' },
    { group: 'Compliance', label: 'Investor disclosure statement', path: '/regulatory/disclosure' },
  ],
  routes: [
    { path: '/regulatory/filings', element: <Filings />, permission: 'regulatory.filings.read', title: 'Filings' },
    { path: '/regulatory/filings/:id', element: <Filing />, permission: 'regulatory.filings.read', title: 'Filings' },
    { path: '/regulatory/formats', element: <Formats />, permission: 'regulatory.filings.read', title: 'Regulatory formats' },
    { path: '/regulatory/formats/:code', element: <Format />, permission: 'regulatory.filings.read', title: 'Regulatory formats' },
    { path: '/regulatory/format-filings', element: <FormatFilings />, permission: 'regulatory.filings.read', title: 'Filing register' },
    { path: '/regulatory/format-filings/:id', element: <FormatFiling />, permission: 'regulatory.filings.read', title: 'Filing register' },
    { path: '/regulatory/complaints', element: <Complaints />, permission: 'regulatory.complaints.read', title: 'Complaints' },
    { path: '/regulatory/disclosure', element: <Disclosure /> },
  ],
};
