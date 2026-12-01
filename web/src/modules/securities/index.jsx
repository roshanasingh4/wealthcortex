// Securities: search, the security page and form, price entry and benchmarks.
// Reference masters (types, issuers, dimensions, rating agencies, exchange rates)
// use the generic screens under /r/.
import { BenchmarkPage, Benchmarks } from './Benchmarks.jsx';
import { PriceEntry } from './PriceEntry.jsx';
import { SecurityForm } from './SecurityForm.jsx';
import { SecurityPage } from './SecurityPage.jsx';
import { SecuritySearch } from './SecuritySearch.jsx';

export default {
  nav: [
    { group: 'Securities', label: 'Securities', path: '/securities', order: 1 },
    { group: 'Securities', label: 'Price entry', path: '/securities/prices', order: 2 },
    { group: 'Securities', label: 'Benchmarks', path: '/securities/benchmarks', order: 3 },
  ],
  routes: [
    { path: '/securities', element: <SecuritySearch /> },
    { path: '/securities/new', element: <SecurityForm /> },
    { path: '/securities/prices', element: <PriceEntry /> },
    { path: '/securities/benchmarks', element: <Benchmarks /> },
    { path: '/securities/benchmarks/:id', element: <BenchmarkPage /> },
    { path: '/securities/:id', element: <SecurityPage /> },
    { path: '/securities/:id/edit', element: <SecurityForm /> },
  ],
};
