// Extension point for the account page (/clients/accounts/:id).
//
// Other modules add their own tab without editing this folder. Call it at import
// time from the module's index.jsx:
//
//   import { registerAccountTab } from '../clients/accountTabs.js';
//   registerAccountTab({
//     key: 'holdings',                       // unique; also the ?tab= value
//     label: 'Holdings',
//     order: 11,                             // optional; see "Order" below. Default 100
//     count: (account) => undefined,         // optional badge beside the label
//     render: ({ account, refetch }) => <AccountHoldings accountId={account.id} />,
//   });
//
// `account` is the object from GET /api/accounts/:id/full. `refetch()` reloads it.
//
// Order. The strip holds what fits and puts the rest under "More", so what people open
// every day comes first and the set-up tabs last:
//   10      Overview (built in)
//   11-19   the working tabs: Holdings 11, Transactions 12, Performance 13, Model and drift 14,
//           Units 15, Fees 16, Notes and tasks 17
//   20-70   the account's set-up (built in): Holders and nominees, Bank and custody,
//           Benchmarks, Commitments and drawdowns, Documents, History
//   100+    anything else

const registered = new Map();

export function registerAccountTab(tab) {
  if (!tab || !tab.key || !tab.label || typeof tab.render !== 'function') {
    throw new Error('registerAccountTab needs { key, label, render }');
  }
  registered.set(tab.key, { order: 100, ...tab });
  return () => registered.delete(tab.key);
}

/** Registered tabs in display order. */
export function getAccountTabs() {
  return [...registered.values()].sort((a, b) => a.order - b.order);
}
