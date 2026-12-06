# valuation: holdings and daily values

Derived entirely from tax lots, lot closures, posted transactions and prices. The three daily
tables (`position_daily`, `cash_daily`, `account_value_daily`) are caches that can be rebuilt at
any time.

```js
import { holdingsAsOf, accountValue, cashBalance, rebuildDaily } from '../valuation/service.js';
```

## Service API (`service.js`)

| Function | Returns |
|---|---|
| `holdingsAsOf(db, accountIds, asOf)` | One row per account + security held on the date: `account_id/code/name`, `security_id/code/name`, `isin`, `sector`, `security_family`, `security_type(_code)`, `security_subtype(_code)`, `asset_class(_id/_code/_order)`, `quantity`, `cost`, `avg_cost`, `price`, `price_date`, `priced`, `market_value`, `unrealized_gain`, `accrued_income`, `multiplier`, `weight_pct` |
| `cashBalance(db, accountIds, asOf)` | `[{ account_id, balance }]`, one per requested account: sum of signed `net_amount` of posted transactions dated ≤ asOf |
| `accountValue(db, accountIds, asOf)` | One row per account: `market_value`, `cost`, `cash`, `accrued`, `other_assets`, `payables`, `net_value` |
| `valuationAsOf(db, accountIds, asOf)` | `{ holdings, accounts }`: both of the above from one set of queries. Use it when you need both |
| `rebuildDaily(db, accountIds, from, to)` | Fills the three daily tables for every calendar date in the range; returns `{ accounts, days, positions }` |
| `valueSeries(db, accountIds, from, to)` | Daily totals over the accounts from `account_value_daily`: `date`, `market_value`, `cash`, `accrued`, `other_assets`, `payables`, `net_value`, `net_flow`, `expenses` |
| `valuePosition(quantity, cost, price, multiplier)` | `{ market_value, unrealized_gain }` as Decimals (the one valuation formula) |

`index.js` also exports `holdingsView(core, { groupBy, consolidate })` and `summaryView(core)`,
which shape a `valuationAsOf` result for the screens.

How values are worked out

- **Quantity and cost** as of a date = lots opened on or before it less closures dated on or
  before it. Exact for any past date. Short positions have negative quantity and cost.
- **Price** = latest `price.close` on or before the date (any source; the latest row wins when
  a date has several).
- **Market value** = quantity × price (× multiplier for futures and options). A security with
  no price at all is carried at cost with `priced: false` (deposits, unlisted assets).
- **Accrued income** = `income_accrual` rows of kind `interest` or `dividend` dated ≤ asOf that
  are unsettled, or settled by a transaction dated after asOf, **plus the accrued interest paid on
  purchase and not yet recovered** (the RECEIVABLE ledger balance of a security still held), so a
  bond bought between coupons is worth what was paid for it. Kind `expense` goes to
  `payables`. Nothing in this module creates accruals.
- **Other assets** = ledger balance of MARGIN and APPLICATION (margin deposits, IPO money).
- **net_value = market_value + cash + accrued + other_assets − payables.**
- **weight_pct** = (market_value + accrued_income) ÷ the account's net value × 100, or `null`
  when the net value is not positive.

`rebuildDaily`

- Run it inside `withTx`. It leaves the range exactly as a delete and insert of every row would, so it is
  idempotent, and rebuilding any sub-range gives the same rows as rebuilding the whole. Only days whose rows
  differ from what is stored are written (compared per account and day), so repeating a rebuild of days that
  are already right reads but does not write.
- Per batch of 50 accounts it loads lot events, cash movements, accruals, flows and prices once
  and rolls forward in memory; inserts are batched.
- `account_value_daily.net_flow` = sum of `capital_flow` on the date; `expenses` = fee and
  expense transactions on the date (every type with an `expense_kind`, including `TDS`), gross
  plus charges. `other_assets` is a column added in migration 008.
- `position_daily.saleable_quantity` equals `quantity` (pledges and unsettled quantities are
  not modelled yet).
- Call it after posting or reversing transactions dated in the past, and after price changes,
  for the dates affected. Nothing triggers it automatically.

## Routes

| Route | Result |
|---|---|
| `GET /api/valuation/holdings?scope_kind&scope_id&as_of&group_by&consolidate` | `{ as_of, columns, rows, groups, totals }`. `group_by`: `asset_class` (default), `security_type`, `sector`, `account`, `none`; each row carries its `group` key and `groups` has subtotals. Rows include a synthetic **Cash** line (`security_code: 'CASH'`, `synthetic: true`) and, when non-zero, a margin and application money line (`OTHER_ASSETS`), per account or once when consolidated. `consolidate=true` merges the same security across accounts (`accounts` = how many) and weights are of the whole coverage. Every row has `gain_pct` (unrealized gain ÷ cost; null for cash lines, unpriced holdings and a cost that is not positive), `weight_pct` (of its own account unless consolidated) and `weight_of_total_pct` (always of the whole coverage). Groups carry `gain_pct` over their holdings. In `totals`, `cost`, `unrealized_gain` and `gain_pct` are of the holdings only, like `market_value`: cash is in `cash` and `net_value`, never in `cost` |
| `GET /api/valuation/summary?scope…&as_of` | `rows`: totals by asset class including cash; `totals`: `market_value`, `cash`, `accrued`, `other_assets`, `payables`, `net_value`, `cost`, `unrealized_gain`, `gain_pct` (the last three of holdings only) |
| `GET /api/valuation/accounts?scope…&as_of` | One row per account plus `totals` |
| `POST /api/valuation/rebuild` `{ scope_kind, scope_id, from, to }` | admin, operations. Runs `rebuildDaily`; at most ten years per call |
| `GET /api/valuation/series?scope…&from&to` | Daily series summed over the accounts, from `account_value_daily` |

`as_of` defaults to the firm's processing date, then today.

## Closing an account (`closeCheck.js`)

`register()` adds `closeCheck` to the clients module's `closeChecks`. An account cannot be closed
while it has open tax lots, a cash balance that is not zero (to 2 decimals), open orders
(`trade_order` in draft, verified, blocked, sent or part filled) or fee invoices not yet posted
(`invoice` in draft or approved); the last two only when those modules' tables exist. The 422
message names what is left, for example "Account AC01 cannot be closed: it still has 1 holding
(ALPHA) and a cash balance of 89,540.00. ...". `accountLeftovers(db, accountId)` returns the
phrases on their own.

## Security

| Route | Roles | Coverage rule |
|---|---|---|
| `GET /api/valuation/holdings`, `summary`, `accounts`, `series` | any signed-in user | the accounts the coverage resolves to for the caller; another client's scope gives nothing |
| `POST /api/valuation/rebuild` | admin, operations | cut down to the accounts the caller may see |

A rebuild writes an `audit_log` row (`valuation`, `rebuild`) in the same transaction. `group_by` is
looked up as an own property of the fixed list; `series` and `rebuild` take at most ten years.
The close check runs inside the clients module's closing transaction, on an account that module has
already checked the caller may see; its message names that account only.
