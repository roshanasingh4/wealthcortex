// Where the record behind an audit entry lives in the app. The audit log stores the table
// name (`entity`) and the row id; this maps the ones that have a page of their own.
//
//   auditRoute({ entity: 'txn', entity_id: 41 })            → '/transactions/41'
//   auditRoute({ entity: 'owner', entity_id: 3 }, resources) → '/r/owners/3'
//   auditRoute({ entity: 'deal', entity_id: 9 })            → null (no page for one deal)
//
// Purpose-built pages first; then the generic CRUD page when the table is a resource the
// server lists (pass `resources` from useResourceMeta). A deleted record has no page.

// entity → path for one record ((id) => string), or a fixed page for records without one of their own.
const PAGES = {
  account: (id) => `/clients/accounts/${id}`,
  client_list: (id) => `/clients/lists/${id}`,
  drawdown: (id) => `/clients/drawdowns/${id}`,
  security: (id) => `/securities/${id}`,
  benchmark: (id) => `/securities/benchmarks/${id}`,
  txn: (id) => `/transactions/${id}`,
  corporate_action: (id) => `/corporate-actions/${id}`,
  fee_run: (id) => `/fees/runs/${id}`,
  fee_template: (id) => `/fees/templates/${id}`,
  fund: (id) => `/funds/${id}`,
  import_batch: (id) => `/imports/batches/${id}`,
  model: (id) => `/models/${id}`,
  order_block: (id) => `/orders/blocks/${id}`,
  recon_run: (id) => `/reconciliation/${id}`,
  regulatory_filing: (id) => `/regulatory/filings/${id}`,
  composite: (id) => `/performance/composites/${id}`,
  alert_rule: (id) => `/alerts/rules/${id}`,
  app_user: (id) => `/admin/users/${id}`,
  // Lists: the record is a row on this page.
  alert_event: () => '/alerts',
  account_fee_assignment: () => '/fees/assignments',
  constraint_rule: () => '/constraints',
  constraint_breach: () => '/constraints/breaches',
  trade_order: () => '/orders',
  systematic_plan: () => '/orders/plans',
  report_pack: () => '/reports/packs',
  report_schedule: () => '/reports/schedules',
  job_run: () => '/admin/jobs',
  firm: () => '/admin/parameters',
  parameter: () => '/admin/parameters',
  complaint: () => '/regulatory/complaints',
};

// Table names that do not read well when simply humanized ("Txn", "App user").
const ENTITY_LABELS = {
  txn: 'Transaction',
  app_user: 'User',
  trade_order: 'Order',
  recon_run: 'Reconciliation run',
  recon_break: 'Reconciliation break',
  account_fee_assignment: 'Fee template assignment',
  model_header: 'Model portfolio',
  model: 'Model portfolio',
  fx_rate: 'Exchange rate',
};

/** What to call the kind of record an audit entry is about: 'txn' → 'Transaction', 'fee_run' → 'Fee run'. */
export function entityLabel(entity) {
  if (!entity) return '';
  if (ENTITY_LABELS[entity]) return ENTITY_LABELS[entity];
  const words = String(entity).replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Tables whose resource name is not simply the table name with dashes and an "s".
const RESOURCE_NAMES = {
  account_custody: 'account-custody',
  staff: 'staff',
  settlement_calendar: 'settlement-calendar',
  model_header: 'model-headers',
  holiday: 'holidays',
  fx_rate: 'fx-rates',
  price: 'prices',
};

function resourceFor(entity, resources) {
  if (!Array.isArray(resources) || !resources.length) return null;
  const names = new Set(resources.map((resource) => resource.name));
  const kebab = String(entity).replace(/_/g, '-');
  const guesses = [RESOURCE_NAMES[entity], `${kebab}s`, kebab.replace(/y$/, 'ies'), `${kebab}es`, kebab];
  return guesses.find((name) => name && names.has(name)) || null;
}

/** The in-app path of the record an audit entry is about, or null when there is none to open. */
export function auditRoute(row, resources) {
  if (!row || !row.entity) return null;
  const id = row.entity_id;
  const hasId = id !== null && id !== undefined && id !== '';
  // The record is gone: its old page would be a "not found".
  const deleted = row.action === 'delete';
  const page = PAGES[row.entity];
  if (page) {
    // A page for one record needs that record; a list page is always there.
    const single = page.length > 0;
    if (single && (!hasId || deleted)) return null;
    return page(id);
  }
  if (!hasId || deleted) return null;
  const resource = resourceFor(row.entity, resources);
  return resource ? `/r/${resource}/${id}` : null;
}
