// Trading: the order book, blocks and deals, and systematic plans.
import { BlockDetail, Blocks } from './Blocks.jsx';
import { OrderBook } from './OrderBook.jsx';
import { Plans } from './Plans.jsx';

export default {
  nav: [
    { group: 'Trading', label: 'Order book', path: '/orders', order: 4 },
    { group: 'Trading', label: 'Blocks and deals', path: '/orders/blocks', order: 5 },
    { group: 'Trading', label: 'Systematic plans', path: '/orders/plans', order: 6 },
  ],
  routes: [
    { path: '/orders', element: <OrderBook /> },
    { path: '/orders/blocks', element: <Blocks /> },
    { path: '/orders/blocks/:id', element: <BlockDetail /> },
    { path: '/orders/plans', element: <Plans /> },
  ],
};
