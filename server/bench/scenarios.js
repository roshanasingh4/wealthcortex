// What the load test asks the API. Every path is one the web app calls. `ctx` carries ids sampled from the
// scratch database (see sampleContext in run.js); `i` is the iteration, used to vary the target.

const pick = (list, i) => list[i % list.length];
const qs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const acct = (c, i) => ({ scope_kind: 'account', scope_id: pick(c.accounts, i) });
const fam = (c, i) => ({ scope_kind: 'family_group', scope_id: pick(c.families, i) });
const firm = { scope_kind: 'firm' };

/**
 * Single-request reads. { name, path(ctx, i), n (iterations, default 15), user (default admin), heavy (firm-wide:
 * fewer iterations), w (weight in the mixed workload; absent = not part of it) }.
 */
export const READS = [
  { name: 'session: who am I', path: () => '/auth/me', w: 2 },
  { name: 'holdings: one account, today', path: (c, i) => `/valuation/holdings?${qs(acct(c, i))}`, w: 16 },
  { name: 'holdings: one account, a year ago', path: (c, i) => `/valuation/holdings?${qs({ ...acct(c, i), as_of: c.pastDate })}`, w: 4 },
  { name: 'holdings: one family, today', path: (c, i) => `/valuation/holdings?${qs({ ...fam(c, i), consolidate: true })}`, w: 6 },
  { name: 'holdings: one relationship manager', path: (c) => `/valuation/holdings?${qs({ scope_kind: 'relationship_manager', scope_id: c.rmStaffId, consolidate: true })}`, user: 'rm', w: 2 },
  { name: 'holdings: whole firm, consolidated, today', path: () => `/valuation/holdings?${qs({ ...firm, consolidate: true })}`, heavy: true },
  { name: 'holdings: whole firm, a year ago', path: (c) => `/valuation/holdings?${qs({ ...firm, consolidate: true, as_of: c.pastDate })}`, heavy: true },
  { name: 'holdings: whole firm, a line per account', path: () => `/valuation/holdings?${qs(firm)}`, heavy: true },
  { name: 'valuation summary: whole firm', path: () => `/valuation/summary?${qs(firm)}`, heavy: true },
  { name: 'valuation by account: whole firm', path: () => `/valuation/accounts?${qs(firm)}`, heavy: true },
  { name: 'transactions: one account, first page', path: (c, i) => `/transactions?${qs({ ...acct(c, i), page: 1, pageSize: 50 })}`, w: 12 },
  { name: 'transactions: one account, buys in a year', path: (c, i) => `/transactions?${qs({ ...acct(c, i), type: 'BUY', from: c.pastDate, to: c.asOf })}`, w: 4 },
  { name: 'transactions: whole firm, first page', path: () => `/transactions?${qs({ ...firm, page: 1, pageSize: 50 })}`, w: 2 },
  { name: 'transactions: whole firm, page 500', path: () => `/transactions?${qs({ ...firm, page: 500, pageSize: 50 })}` },
  { name: 'transactions: whole firm, one security, one month', path: (c, i) => `/transactions?${qs({ ...firm, security_id: pick(c.securities, i), from: c.monthAgo, to: c.asOf })}`, w: 2 },
  { name: 'transactions: whole firm, search a contract reference', path: (c, i) => `/transactions?${qs({ ...firm, q: pick(c.refs, i) })}`, w: 1 },
  { name: 'transactions: one transaction', path: (c, i) => `/transactions/${pick(c.txns, i)}`, w: 4 },
  { name: 'client search (three letters)', path: (c, i) => `/clients/search?q=${pick(c.nameQueries, i)}`, w: 12 },
  { name: 'client tree', path: () => '/clients/tree', w: 2 },
  { name: 'account list, first page', path: () => '/accounts?page=1&pageSize=50', w: 3 },
  { name: 'account list, search', path: (c, i) => `/accounts?q=${pick(c.nameQueries, i)}&page=1&pageSize=50`, w: 3 },
  { name: 'account picker (lookup)', path: (c, i) => `/accounts?lookup=1&q=${pick(c.nameQueries, i)}`, w: 6 },
  { name: 'account: full record', path: (c, i) => `/accounts/${pick(c.accounts, i)}/full`, w: 6 },
  { name: 'security search', path: (c, i) => `/securities/search?q=${pick(c.secQueries, i)}`, w: 8 },
  { name: 'security picker (lookup)', path: (c, i) => `/securities?lookup=1&q=${pick(c.secQueries, i)}`, w: 4 },
  { name: 'security list, first page', path: () => '/securities?page=1&pageSize=50', w: 1 },
  { name: 'price grid for today', path: (c) => `/securities/price-grid?date=${c.asOf}&page=1&pageSize=50`, w: 1 },
  { name: 'prices missing today', path: (c) => `/prices/missing?date=${c.asOf}` },
  { name: 'dashboard: whole firm', path: () => `/dashboard/overview?${qs(firm)}`, heavy: true, w: 1 },
  { name: 'dashboard: one relationship manager', path: () => '/dashboard/overview', user: 'rm', w: 4 },
  { name: 'dashboard: one family', path: (c, i) => `/dashboard/overview?${qs(fam(c, i))}`, w: 2 },
  { name: 'performance summary: one account', path: (c, i) => `/performance/summary?${qs(acct(c, i))}`, w: 6 },
  { name: 'performance summary: one family', path: (c, i) => `/performance/summary?${qs(fam(c, i))}`, w: 2 },
  { name: 'performance summary: whole firm', path: () => `/performance/summary?${qs(firm)}`, heavy: true },
  { name: 'returns: one account, 1 year', path: (c, i) => `/performance/returns?${qs({ ...acct(c, i), from: c.y1, to: c.asOf })}`, w: 2 },
  { name: 'returns: one account, 3 years', path: (c, i) => `/performance/returns?${qs({ ...acct(c, i), from: c.y3, to: c.asOf })}` },
  { name: 'returns: one account, 5 years', path: (c, i) => `/performance/returns?${qs({ ...acct(c, i), from: c.y5, to: c.asOf })}` },
  { name: 'returns: whole firm by account, 1 year', path: (c) => `/performance/returns?${qs({ ...firm, from: c.y1, to: c.asOf })}`, heavy: true },
  { name: 'returns: whole firm by account, 3 years', path: (c) => `/performance/returns?${qs({ ...firm, from: c.y3, to: c.asOf })}`, heavy: true },
  { name: 'risk: one account, 1 year', path: (c, i) => `/performance/risk?${qs({ ...acct(c, i), from: c.y1, to: c.asOf })}`, w: 1 },
  { name: 'performance by security: one account, 1 year', path: (c, i) => `/performance/by-security?${qs({ ...acct(c, i), from: c.y1, to: c.asOf })}`, w: 1 },
  { name: 'report: holdings, one account (JSON)', path: (c, i) => `/reports/holdings/run?${qs(acct(c, i))}`, w: 3 },
  { name: 'report: holdings, one account (PDF)', path: (c, i) => `/reports/holdings/run?${qs({ ...acct(c, i), format: 'pdf' })}`, w: 1 },
  { name: 'report: holdings, one account (Excel)', path: (c, i) => `/reports/holdings/run?${qs({ ...acct(c, i), format: 'xlsx' })}`, w: 1 },
  { name: 'report: capital gains, one account, 1 year (JSON)', path: (c, i) => `/reports/capital-gains/run?${qs({ ...acct(c, i), from: c.y1, to: c.asOf })}`, w: 1 },
  { name: 'report: transaction statement, one account, 1 year (PDF)', path: (c, i) => `/reports/transaction-statement/run?${qs({ ...acct(c, i), from: c.y1, to: c.asOf, format: 'pdf' })}`, w: 1 },
  { name: 'report: holdings, whole firm (JSON)', path: () => `/reports/holdings/run?${qs(firm)}`, heavy: true },
  { name: 'report: holdings, whole firm (Excel)', path: () => `/reports/holdings/run?${qs({ ...firm, format: 'xlsx' })}`, heavy: true },
  { name: 'report: holdings, whole firm (PDF)', path: () => `/reports/holdings/run?${qs({ ...firm, format: 'pdf' })}`, heavy: true },
  { name: 'report: transaction statement, whole firm, 1 month (Excel)', path: (c) => `/reports/transaction-statement/run?${qs({ ...firm, from: c.monthAgo, to: c.asOf, format: 'xlsx' })}`, heavy: true },
  { name: 'report: transaction statement, whole firm, 1 year (CSV)', path: (c) => `/reports/transaction-statement/run?${qs({ ...firm, from: c.y1, to: c.asOf, format: 'csv' })}`, heavy: true },
  { name: 'report: assets under management', path: () => `/reports/aum/run?${qs(firm)}`, heavy: true },
  { name: 'report: client master (JSON)', path: () => `/reports/client-master/run?${qs(firm)}`, heavy: true },
  { name: 'approvals inbox', path: () => '/approvals/pending', user: 'checker', w: 3 },
  { name: 'approvals summary (menu badge)', path: () => '/approvals/summary', user: 'checker', w: 6 },
  { name: 'second approvals', path: () => '/action-requests', user: 'checker', w: 1 },
  { name: 'reconciliation runs', path: () => '/recon/runs', w: 1 },
  { name: 'reconciliation breaks', path: () => '/recon/breaks?page=1&pageSize=100', w: 1 },
  { name: 'alerts list', path: () => '/alerts?page=1&pageSize=100', w: 2 },
  { name: 'alerts summary (menu badge)', path: () => '/alerts/summary', w: 6 },
  { name: 'audit log, first page', path: () => '/admin/audit-log?page=1&pageSize=50', w: 1 },
  { name: 'processing status', path: () => '/processing/status', w: 2 },
  { name: 'fees due', path: (c) => `/fees/due?as_of=${c.asOf}`, heavy: true },
  { name: 'fee assignments', path: () => '/fees/assignments', heavy: true },
  { name: 'model drift: one strategy', path: (c) => `/rebalance/drift?${qs({ scope_kind: 'strategy', scope_id: c.strategyId })}`, heavy: true },
  { name: 'orders list', path: () => '/orders?page=1&pageSize=50', w: 2 },
  { name: 'firm context (every page load)', path: () => '/meta/context', w: 4 },
];

/** Pickers and lists the web app fills on its own: each must stay small and quick however large the firm is. */
export const PICKERS = [
  ['/accounts?lookup=1', 'account picker, nothing typed'], ['/accounts?lookup=1&q=sha', 'account picker, typed'], ['/owners?lookup=1&q=sha', 'owner picker'],
  ['/family-groups?lookup=1&q=sha', 'family picker'], ['/securities?lookup=1&q=ar', 'security picker'], ['/securities/search?q=ar', 'security search'],
  ['/clients/search?q=sha', 'client search'], ['/clients/tree', 'client tree'], ['/accounts?page=1&pageSize=500', 'account list at the largest page size'],
  ['/owners?page=1&pageSize=500', 'owner list at the largest page size'], ['/prices?page=1&pageSize=500', 'price list at the largest page size'],
  ['/transactions?scope_kind=firm&page=1&pageSize=500', 'transaction list at the largest page size'], ['/strategies?lookup=1', 'strategy picker'],
  ['/fees/assignments', 'fee assignments'], ['/fees/assignments/accounts', 'fee assignment accounts'], ['/models/assignments', 'model assignments'],
  ['/approvals/pending', 'approvals inbox'], ['/alerts', 'alerts'], ['/admin/audit-log', 'audit log'], ['/corporate-actions/search', 'corporate action search'],
  ['/orders', 'orders'], ['/fees/invoices', 'invoices'], ['/fees/runs', 'fee runs'], ['/imports/batches', 'import batches'], ['/reports/runs', 'stored reports'],
  ['/tasks', 'tasks'], ['/notes', 'notes'], ['/recon/breaks', 'reconciliation breaks'], ['/admin/users/lookup', 'user picker'], ['/fees/accruals', 'fee accruals'],
  ['/fees/due', 'fees due'], ['/prices/missing', 'missing prices'], ['/rebalance/runs', 'rebalance runs'], ['/constraints/breaches', 'constraint breaches'],
  ['/regulatory/filings', 'filings'], ['/admin/jobs', 'jobs'],
];
