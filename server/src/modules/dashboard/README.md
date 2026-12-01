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
  figures for their clients. Asking for a scope outside them gives zeros, not an error.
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
- **Pending approvals** counts every maker-checker resource. For a user limited by `user_scope`,
  accounts, owners and family groups are limited to theirs; other masters are firm-wide.

### Attention items

In this order, each only when its count is above zero:

| `kind` | What | `link` |
|---|---|---|
| `approval:<resource>` | Pending rows of one maker-checker resource | `/approvals` |
| `negative_cash` | Accounts with cash below zero on the date | the account, or `/clients` when several |
| `stale_prices` | Held securities from `findStalePrices` | `/securities/prices` |
| `pending_activation` | Accounts with status `pending` | the account, or `/clients` |
| `maturing_debt` | Held debt, deposit and discounted securities maturing within 30 days | the security, or `/securities` |
| `drawdown_overdue` | Drawdown payments not fully paid whose drawdown date is before the date | `/clients/drawdowns` |
| `open_alerts` | Open alert events in the coverage | `/alerts` |
| `overdue_tasks` | The user's open tasks past their due date | `/tasks` |
| `constraint_breaches` | `constraint_breach` rows with status open / active / new | `/compliance/breaches` |
| `import_batches` | `import_batch` rows with status pending / uploaded / staged / validated / awaiting_review / review | `/imports` |
| `corporate_actions_due` | `corporate_action` rows with status pending / announced / approved / open / draft and `ex_date` (else `effective_date`, `record_date`, `pay_date`) on or before the date | `/corporate-actions` |

The last three belong to other modules. Each is read only after `to_regclass` finds the table and
`information_schema` shows the columns it needs; anything missing, or any error, leaves the item
out. **The table names, status values and links are guesses** made while those modules were being
written: adjust `attention()` in `service.js` once they exist.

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

- `top-holdings`: params `as_of`, `limit` (default 25).
- `capital-flows-by-month`: params `from`, `to`; the first month starts at `from`.

## Tests

```
WC_TEST_DB=wealthcortex_test_alerts WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,dashboard,alerts,notes WC_MIGRATION_PREFIXES=00,05 npx vitest run src/modules/dashboard
```
