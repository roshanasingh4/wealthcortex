# dashboard: the figures on the home page

Read-only. Everything is derived from `valuationAsOf` (one pass per request, shared by every
sub-result), `capital_flow`, `txn`, `account_value_daily` and the client hierarchy.

Files: `service.js` (the figures), `index.js` (routes and the two management reports; re-exports
`service.js`), `scenario.js` (a test factory with hand-checked numbers, also used by the alerts
and notes tests; not used by the application).

## Routes

All are `GET`, any signed-in user, and take the usual coverage (`scope_kind`, `scope_id`) and
`as_of` (default: the firm's processing date, then today). Every response carries `as_of`.
Money is a 4-decimal string, percentages are in percent with 4 decimals.

| Route | Result |
|---|---|
| `/api/dashboard/summary` | `net_value` (AUM), `market_value`, `cost` (invested cost of holdings), `unrealized_gain`, `unrealized_gain_pct`, `cash`, `cash_pct`, `accrued`, `accounts` / `owners` / `family_groups` (of accounts whose status is `active`), `net_flow_mtd`, `net_flow_fytd`, `fy_start` (1 April), `previous_month_end`, `previous_month_value`, `change_since_month_end`, `change_since_month_end_pct` (all three null unless `account_value_daily` has that date), `pending_approvals`, `processing_date`, `last_business_day`, `processing_behind` |
| `/api/dashboard/allocation` | `rows: [{ code, label, value, weight_pct }]` by asset class plus `CASH`, `total` |
| `/api/dashboard/top-holdings?limit=10` | `rows`: positions merged by security across the coverage, largest market value first: `security_id/code/name`, `asset_class`, `accounts`, `quantity`, `cost`, `market_value`, `unrealized_gain`, `gain_pct`, `weight_pct` |
| `/api/dashboard/top-clients?limit=10&by=family_group\|owner\|account` | `by`, `rows: [{ id, label, accounts, net_value, weight_pct }]` |
| `/api/dashboard/best-worst?limit=5&min_value=0` | `best` (gains, highest gain % first), `worst` (losses, lowest first), `min_value` |
| `/api/dashboard/recent-activity?limit=10` | `rows`: latest posted transactions dated on or before `as_of` with `type_code/name`, `account_id/code/name`, `security_id/code/name`, `quantity`, `price`, `gross_amount`, `net_amount` |
| `/api/dashboard/flows?months=12` | `rows: [{ month: 'YYYY-MM', inflow, outflow, net }]` for the months ending with the as-of month (empty months included), `totals` |
| `/api/dashboard/new-accounts?days=90` | `rows`: accounts whose inception date is in the window, newest first, with `net_value` |
| `/api/dashboard/attention` | `rows: [{ kind, label, count, link }]` (see below) |
| `/api/dashboard/aum-series?months=24` | `rows: [{ date, net_value }]`: month ends, then the as-of date; `[]` when the daily tables are not built |
| `/api/dashboard/overview?limit=10` | Everything above in one call: `scope_label`, `summary`, `attention`, `allocation`, `aum_series`, `top_holdings`, `flows`, `top_clients`, `best_worst`, `recent_activity`, `new_accounts`, `getting_started`, `my_tasks` |

## How the figures are worked out

- **Coverage** goes through `resolveAccounts`, so a user with `user_scope` rows only ever gets
  figures for their clients. Asking by id for an account, owner or family group outside them is a
  404, exactly as if it did not exist (its name is never returned as the scope label); wider
  coverage (the firm, a strategy, a list...) is cut down to the accounts they may see.
- **Allocation** weights are of the net value. Cash is cash + margin and application money −
  payables (+ accruals not tied to a security), so the classes add up to the net value. Weights
  are rounded to 4 places and the rounding remainder goes to the largest class: the column adds
  up to exactly 100. Weights are null when the total is not positive.
- **Flows** come from `capital_flow`, leaving out rows of reversed transactions so that a
  reversed deposit does not show as money in and money out. The financial year starts on 1 April.
- **Gain %** = unrealized gain ÷ cost, only for priced positions with a positive cost. Best holds
  gains only and worst losses only, so a position never appears in both.
- **Change against the previous month end** and the **AUM series** read `account_value_daily`.
  Nothing here builds it: run `rebuildDaily` (valuation module) first.
- **Processing behind**: true when the firm has no processing date or it is earlier than the
  last business day before today (weekdays that are not in `holiday`, any exchange).
- **Pending approvals** counts every maker-checker resource with the same per-client rule the
  records themselves have (`scopeCondition` in `lib/crud.js`): a user limited by `user_scope` counts
  only records they could open; masters that are firm-wide reference data count for everyone.

### Attention items

In this order, each only when its count is above zero:

| `kind` | What | `link` |
|---|---|---|
| `approval:<resource>` | Pending rows of one maker-checker resource (corporate actions are listed under their own kind below) | `/approvals` |
| `negative_cash` | Accounts with cash below zero on the date | the account, or `/clients` when several |
| `stale_prices` | Held securities from `findStalePrices`, leaving out deposits (carried at cost, never priced): the same count as daily processing's `verify_prices` step | `/securities/prices` |
| `pending_activation` | Accounts with status `pending` | the account, or `/clients` |
| `maturing_debt` | Held debt, deposit and discounted securities maturing within 30 days | the security, or `/securities` |
| `drawdown_overdue` | Drawdown payments not fully paid whose drawdown date is before the date | `/clients/drawdowns` |
| `open_alerts` | Alert events with status `open` (not yet acknowledged) in the coverage | `/alerts` |
| `overdue_tasks` | The user's open tasks past their due date | `/tasks` |
| `constraint_breaches` | `constraint_breach` rows with status `open` in the coverage | `/constraints/breaches` |
| `import_batches` | `import_batch` rows with status `validated`, `pending_approval` or `approved` (loaded, not yet posted). Statement templates (`import_template.target = 'statement'`: custodian holdings, bank balances, custodian transactions) are left out: they are never posted | `/imports/batches` |
| `corporate_actions_due` | `corporate_action` rows approved, not applied, whose posting date (the module's `postingDate`) is on or before the date | `/corporate-actions` |
| `corporate_actions_draft` | `corporate_action` drafts whose `approval_status` is `pending` | `/corporate-actions` |
| `fee_runs` | `fee_run` rows with status `draft` (calculated, waiting for a checker) | `/fees/runs` |
| `orders_with_errors` | `trade_order` drafts whose `check_result.errors` is not empty and not overridden, in the coverage | `/orders` |
| `orders_to_block` | `trade_order` rows `verified` and not yet in a block, in the coverage | `/orders` |
| `recon_breaks` | `recon_break` rows with status `open` (in the coverage, or without an account) | `/reconciliation` |
| `processing_behind` | The firm's processing date is before the last business day (count is always 1) | `/processing` |

The items from `open_alerts` down to `recon_breaks` read other modules' tables. Each is counted only
when `to_regclass` finds its table, so the dashboard still works with a subset of modules, and a
count that fails is logged and left out. Tests simulate a missing module by setting
`ctx.tableExists = async () => false` on the context. The definitions are `FOREIGN_ITEMS` in
`service.js`; every `link` is a route of the web app.

## Exported functions (`service.js`, also from `index.js`)

```js
loadContext(db, user, { scope_kind?, scope_id?, as_of? })   // -> ctx; resolves coverage and date, 400 on bad input
makeContext(db, user, accountIds, asOf, { scope_kind?, scope_id? })   // -> ctx for account ids already resolved
// ctx = { db, user, accountIds, asOf, scope_kind, scope_id, core(), meta(), positions() } - the three loaders are memoised

summary(ctx)                          // the summary object above
allocation(ctx)                       // { rows, total }
topHoldings(ctx, limit = 10)          // { rows }
topClients(ctx, limit = 10, by = 'family_group')   // { by, rows }; 400 on an unknown level
bestWorst(ctx, limit = 5, minValue = 0)            // { best, worst, min_value }
recentActivity(ctx, limit = 10)       // { rows }
flows(ctx, months = 12, notBefore = null)          // { from, to, rows, totals }; notBefore trims the first month
newAccounts(ctx, days = 90)           // { from, to, rows }
aumSeries(ctx, months = 24)           // { rows }
attention(ctx)                        // { rows }
gettingStarted(ctx)                   // { has_firm, has_client, has_security, has_transaction, has_processing, complete } (firm-wide)
overview(ctx, { limit = 10 })         // everything the home page needs
intParam(value, fallback, min, max)   // clamp an integer query parameter
```

`db` is normally the pool: sub-results of `overview` run in parallel.

## Reports (category "Management")

- `top-holdings-with-gains` ("Top holdings with cost and gain"; the reports module owns the code
  `top-holdings`): params `as_of`, `limit` (default 25).
- `capital-flows-by-month`: params `from`, `to`; the first month starts at `from`.

## Tests

```
WC_TEST_DB=wealthcortex_test_alerts WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,dashboard,alerts,notes WC_MIGRATION_PREFIXES=00,05 npx vitest run src/modules/dashboard
```

## Security

Every route is a `GET` and open to any signed-in user; nothing here changes state. All figures come
from the coverage resolved for the caller, so no widget takes an account id of its own.

For a user limited by `user_scope`, the attention list also leaves out what is not tied to one of
their accounts: alerts without an account, and other modules' firm-level work (import batches, fee
runs, corporate actions). `by` (top clients) is one of `family_group`, `owner`, `account`, looked up
as an own property; `limit`, `months` and `days` are clamped; `min_value` is a plain decimal of at
most 15 digits. The capital-flows report takes at most fifty years.
