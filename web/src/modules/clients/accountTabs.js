// Extension point for the account page (/clients/accounts/:id).
//
// Other modules add their own tab without editing this folder. Call it at import
// time from the module's index.jsx:
//
//   import { registerAccountTab } from '../clients/accountTabs.js';
//   registerAccountTab({
//     key: 'holdings',                       // unique; also the ?tab= value
//     label: 'Holdings',
//     order: 200,                            // optional; built-in tabs use 10 to 70, default 100
//     count: (account) => undefined,         // optional badge beside the label
//     render: ({ account, refetch }) => <AccountHoldings accountId={account.id} />,
//   });
//
// `account` is the object from GET /api/accounts/:id/full. `refetch()` reloads it.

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
