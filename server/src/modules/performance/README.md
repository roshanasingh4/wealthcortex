# performance: returns, benchmark comparison, risk and composites

Files: `returns.js` (pure decimal.js calculations, no database), `service.js` (everything that
reads the daily valuation tables), `reports.js` (report registrations), `index.js` (routes and
the composite CRUD resources; re-exports `service.js`, and `returns.js` as `returns`).

```js
import { computeReturns, periodTable } from '../performance/service.js';
```

## Conventions every caller must know

- **A period runs from the close of `from` to the close of `to`.** The beginning value is
  `account_value_daily.net_value` on `from`; flows and expenses dated after `from`, up to and
  including `to`, belong to the period. A financial year is `from = 31 March`, `to = 31 March`.
  "Since inception" starts the day before the start date, where the value is zero.
  (The reports take the first day of the period instead and convert; see Reports.)
- **Flows count from the start of their day.** A deposit on day d is invested for the whole of
  d: daily TWR is `close / (previous close + flow) - 1`, a modified Dietz weight is
  `(to - d + 1) / (to - from)`, and XIRR dates the flow at the previous close (d - 1).
- **A day with no capital** (previous close + flow <= 0) contributes a zero return. It is counted
  in `flagged_days` unless the closing value is zero too (before the first deposit, after a full
  withdrawal).
- **Returns come twice**: `return` is a fraction with 8 decimals (`'0.05000000'`), for further
  arithmetic; `return_pct` is a percentage with 4 decimals (`'5.0000'`), for display.
  `return` is always the cumulative period return. `annualized_return` is null unless the period
  is longer than the `annualize_after_days` parameter (compound, 365-day year). `return_pct` is
  the figure to show: the annualized one when there is one (`annualized: true`).
- **Before expenses** adds back `account_value_daily.expenses`: TWR adds the day's expenses to its
  closing value; the other methods treat them as money taken out on the day charged.
- **Aggregates are computed on summed values and flows**, never by averaging account returns.
- **Daily values are a cache.** Functions call `ensureDaily`, which fills dates that have no row.
  Rows that exist are trusted: after back-dated postings or price changes run
  `POST /api/performance/batch`, `POST /api/valuation/rebuild`, or `ensureDaily(..., { refresh: true })`.
- `db` may be the pool or a transaction client. Functions that write (`ensureDaily`,
  `storeSeries`) open their own transaction when given the pool.

## Parameters

| Key | Default | Use |
|---|---|---|
| `default_return_method` | `twr_daily` | Method when none is asked for (`nav` falls back to `twr_daily`) |
| `annualize_after_days` | `365` | Periods longer than this are annualized |
| `risk_free_rate_pct` | `6.5` | Annual risk-free rate for Sharpe and Sortino. Created at startup by `ensurePerformanceParams` |

## `returns.js` (pure)

All return a `Decimal` fraction, or `null` when the figure is not defined.

```js
simpleReturn(beginValue, endValue, netFlow = 0)          // (end - begin - flow) / begin; null if begin <= 0
dietz(beginValue, endValue, netFlow = 0)                 // gain / (begin + flow / 2)
flowWeight(date, from, to)                               // (to - date + 1) / (to - from), clamped to 0..1
modifiedDietz(beginValue, endValue, flows, from, to)     // flows: [{ date, amount }]
twrDaily(days, { base = 100 })                           // days: [{ date, value, flow, addBack? }], days[0] = opening valuation
  // -> { return, index, days: [{ date, open, flow, close, return, index, flagged, empty }], flagged: [date] }
xirr(cashflows, { guess = 0.1 })                         // [{ date, amount }], Actual/365; Newton then bisection; null without a sign change
  // several sign changes can mean several roots: the one Newton reaches from `guess` is returned (as in Excel);
  // null when no rate between -99.9999% and 1e18 solves it
navReturn(startNav, endNav)
annualize(ret, days, { method: 'compound' | 'simple', threshold = 365 })   // unchanged unless days > threshold
linkReturns([r1, r2, ...])                               // (1 + r1)(1 + r2)... - 1, nulls skipped
stdev(returns)                                           // sample (n - 1)
volatility(returns, periodsPerYear = 252)
maxDrawdown(returns)                                     // -> { drawdown (<= 0), peak, trough } indexes into returns (peak -1 = start)
sharpe(returns, rf = 0, periodsPerYear = 252)            // rf is an annual fraction
sortino(returns, rf = 0, periodsPerYear = 252)           // downside deviation over all observations, target rf / periodsPerYear
beta(returns, benchmark)
trackingError(returns, benchmark, periodsPerYear = 252)
informationRatio(returns, benchmark, periodsPerYear = 252)
```

## `service.js`

```js
computeReturns(db, accountIds, { from, to, method, beforeExpenses = false })
// method: 'simple' | 'dietz' | 'modified_dietz' | 'twr_daily' | 'xirr' (default: the parameter)
// -> { from, to, method, before_expenses, annualize_after_days,
//      rows:  [{ account_id, account_code, account_name, begin_value, end_value, net_flow, expenses, gain, days,
//                return, annualized_return, annualized, return_pct, flagged_days }],
//      total: { the same fields without the account } }
// `days` is the length used for annualization: from the later of `from` and the day before the
// account's start date. XIRR: `return` is the rate compounded from the first cash flow to the last (the closing value
// counts as one; an account emptied before `to` stops at its last withdrawal), `annualized_return` the rate itself.
// Throws 400 for a missing or reversed range or an unknown method.

periodTable(db, accountIds, asOf, { method, beforeExpenses = false })
// -> { as_of, method, before_expenses, annualize_after_days, inception_date,
//      benchmark: { id, code, name, mixed } | null,
//      periods: [{ key, label, from, to, days, available,
//                  begin_value, end_value, net_flow, expenses, gain,
//                  return, annualized_return, annualized, return_pct, flagged_days,
//                  benchmark_return, benchmark_annualized_return, benchmark_return_pct,
//                  excess_return, excess_return_pct }],
//      notes: [string] }
// keys: 1m, 3m, 6m, 1y, 3y, 5y, fytd (from the 31 March close), si (since inception: the earliest
// performance_start_date, else inception_date, of the accounts). A period starting before that is
// `available: false` with null figures. The benchmark is annualized like the portfolio and the
// excess is the difference of the two figures shown.

ensureDaily(db, accountIds, from, to, { refresh = false })      // -> { rebuilt }
resolveBenchmark(db, accountIds, asOf)                          // -> { id, code, name, mixed } | null
benchmarkLevels(db, benchmarkId, dates)                         // -> Map(date -> Decimal), 100 on dates[0]
dailyAudit(db, accountIds, from, to, { beforeExpenses })        // -> { rows: [{ date, opening_value, flow, expenses, closing_value, daily_return, daily_return_pct, linked_index, flagged }], totals }
chartSeries(db, accountIds, from, to, { beforeExpenses, benchmarkId })   // -> { from, to, benchmark, rows: [{ date, portfolio_index, benchmark_index }] }
periodHistory(db, accountIds, from, to, { frequency: 'monthly' | 'quarterly' | 'yearly', method, beforeExpenses })
splitPeriods(from, to, frequency)                               // -> [{ label, from, to }]; yearly = financial years

storeSeries(db, scopeKind, scopeId, accountIds, from, to, { beforeExpenses = false, ensure = true })
// Writes return_series (level 'portfolio', method 'twr_daily'). -> { scope_kind, scope_id, from, to, rows, linked_index }
readSeries(db, scopeKind, scopeId, from, to, { beforeExpenses })   // -> [{ date, period_return, linked_index }]
runPerformanceBatch(db, { from, to, user })                     // pass the pool. -> { job_run_id, status, accounts, failed, days, series_rows }

bySegment(db, accountIds, from, to, { level: 'asset_class' | 'security_type' | 'sector' | 'security', beforeExpenses })
byAssetClass(db, accountIds, from, to, opts)   bySecurity(db, accountIds, from, to, opts)
// -> { from, to, level, rows: [{ key, label, code, securities, security_id?, asset_class, asset_class_code,
//      begin_value, end_value, net_flow, gain, return, return_pct, avg_weight_pct, end_weight_pct,
//      contribution, contribution_pct }], totals }
contribution(db, accountIds, from, to, { method, beforeExpenses })
// -> { rows (by security), totals: { contribution_sum(_pct), modified_dietz_return_pct, portfolio_return(_pct), residual(_pct) } }
attribution(db, accountIds, benchmarkWeights, from, to, { beforeExpenses })
// benchmarkWeights: [{ asset_class_code, weight, return?, benchmark_id? }] | null
// -> { rows: [{ asset_class_code, asset_class, portfolio_weight_pct, benchmark_weight_pct, portfolio_return_pct,
//      benchmark_return_pct, allocation_pct, selection_pct, interaction_pct, total_effect_pct }], totals, notes }

compositeReturn(db, compositeId, from, to)
// -> { composite, from, to, days, return, annualized_return, annualized, return_pct, accounts, assets, flagged_days }
compositeMonthly(db, compositeId, from | null, to)
// -> { composite, from, to, rows: [{ label, from, to, return, return_pct, cumulative_return_pct, accounts, assets,
//      benchmark_return_pct, excess_return_pct }], total }

riskSummary(db, accountIds, from, to, { beforeExpenses, benchmarkId })
// -> { observations, risk_free_rate_pct, benchmark, portfolio: { return_pct, annualized_return_pct, volatility_pct,
//      max_drawdown_pct, drawdown_peak_date, drawdown_trough_date, sharpe, sortino },
//      benchmark_stats | null, relative: { excess_return_pct, beta, tracking_error_pct, information_ratio } | null, notes }

defaultMethod(db)   annualizeThreshold(db)   processingDate(db)   ensurePerformanceParams(db)
METHODS   METHOD_LABELS   SEGMENT_LEVELS   PERIODS
```

### How things are worked out

- **Benchmark**: an account's own `account_benchmark` row with no asset class (latest `valid_from`
  on or before the date), else its strategy's benchmark. When the accounts do not share one, the
  benchmark covering the largest net value is used and `mixed` is true (the table says so in a note).
  Returns come from `benchmarkReturn` in the securities module.
- **Stored series**: the linked index starts at 100 on `from` when nothing earlier is stored,
  otherwise it continues from the latest stored row on or before `from`. Rows after `to` are rescaled
  so the index stays continuous. Scope id 0 is the firm. The batch stores `account` scopes only, both
  after and before expenses.
- **Batch**: for every `active` account, 25 per transaction: `rebuildDaily` then `storeSeries`. A
  failing chunk is retried account by account; failures are listed in the `job_run` summary
  (`job = 'performance_batch'`, `business_date = to`).
- **Segments (modified Dietz per segment)**: a segment's value is market value plus accrued income
  from `position_daily`. Its flows are the posted transactions in its securities that trade or pay
  income: cash paid in (+) or received (-) is `-net_amount`; a transaction with a capital flow
  (`SEC_IN`, `SEC_OUT`, capital-treated trades) uses that amount; `CA_IN` and `IPO_ALLOT` use the lot
  cost; `CA_OUT` uses quantity x price, else the cost of the lots closed; `DIV_REINVEST` is zero.
  "Cash and other net assets" is the rest of the portfolio (cash, margin and application money, less
  payables), takes the opposite side of every security flow, and bears the expenses.
- **Contribution** = segment gain / portfolio average capital = average weight x segment return. The
  contributions add up to the portfolio's modified Dietz return exactly; `residual` is the gap to the
  return by the chosen method.
- **Attribution** (Brinson-Fachler with a separate interaction term), per asset class:
  allocation `(wp - wb)(Rb_i - Rb)`, selection `wb (Rp_i - Rb_i)`, interaction `(wp - wb)(Rp_i - Rb_i)`.
  `wp` and `Rp_i` are the average weight and modified Dietz return from `byAssetClass`. Weights are
  normalised. A class's benchmark return is the `return` supplied (a fraction), else the return of
  its `benchmark_id`. The three effects add up to the active return. Without weights, or with a
  class return missing, the effects are null and a note says why.
- **Composite**: on each day the composite is the accounts that are members that day (`entry_date` to
  `exit_date`, both inclusive). Opening value = their previous closes, so each account contributes its
  own return for each member day, weighted by opening assets. `accounts` and `assets` are as at the
  period end.
- **Risk**: daily time-weighted returns between weekdays (weekends fold into Monday), 252 periods a
  year, leading days before the first capital left out.

## CRUD resources

| Resource | Table | Notes |
|---|---|---|
| `composites` | `composite` | `code`, `name`, `strategy_id`, `benchmark_id`, `inception_date`, `description`, `active`. Writes: admin, operations, fund_manager. A user limited to some clients sees a composite only when every member account is theirs (or it is an empty one they created) |
| `composite-members` | `composite_member` | `composite_id`, `account_id`, `entry_date`, `exit_date`. Filter with `?composite_id=`. 400 if exit is before entry; 422 if the account already has an overlapping membership |

Both are hidden from the generic screens; the web module has its own pages.

## Routes (`/api/performance/…`)

Read routes take coverage (`scope_kind`, `scope_id`), `method`, `before_expenses=true`, and dates:
`to` (default `as_of`, then the firm's processing date, then today) and `from`, the opening valuation
date (default: the 31 March before `to`). At most ten years per request.

| Route | Result |
|---|---|
| `GET summary?as_of&chart_from&chart_to` | `periodTable` plus `accounts`, `default_method`, `methods: [{ value, label }]` and `chart: { from, to, rows: [{ date, portfolio_index, benchmark_index }] }`, both rebased to 100 on `chart_from` (default: one year before `as_of`, or the day before inception if later) |
| `GET returns` | `computeReturns` plus `columns` |
| `GET history?frequency` | `periodHistory` |
| `GET by-asset-class?level` | `bySegment`; `level` = `asset_class` (default), `security_type`, `sector` |
| `GET by-security` | `bySecurity` |
| `GET contribution` | `contribution` |
| `GET attribution?benchmark_weights=<JSON list>` | `attribution` |
| `GET risk` | `riskSummary` |
| `GET series` | `{ stored, rows }`: the stored series for the scope, or computed on the fly when nothing is stored |
| `GET audit?format=csv` | `dailyAudit` plus `columns`; with `format=csv` a CSV attachment |
| `GET composites/:id/returns?from&to` | `compositeMonthly` |
| `POST batch` `{ from, to }` | admin, operations. `runPerformanceBatch` |

## Reports (category "Performance")

`portfolio-performance`, `performance-with-benchmark`, `performance-history`, `performance-by-security`,
`contribution-analysis`, `performance-attribution`, `risk-adjusted-performance`, `performance-audit`,
`composite-performance` (no coverage; needs `composite_id`).

In reports `from` is the **first day** of the period (default `fy_start`, 1 April) and the report
measures from the close of the day before. Percent columns are in percent units.

## Tests

```
WC_TEST_DB=wealthcortex_test_perf WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,performance WC_MIGRATION_PREFIXES=00,06 npx vitest run src/modules/performance
```

## Known limits

- Stale daily rows are not detected (see "Daily values are a cache").
- `nav` (unit value) is in the library only; there is no unit ledger to compute it from.
- No exclusion of marked securities.
- A blend benchmark costs one `benchmarkReturn` call per point: the chart samples it to about sixty
  points, and the risk summary is slow for a blend over a long period.
- Segment flows use the cash that moved, so accrued interest bought with a bond counts as money put
  into it; a merger posted as `CA_OUT` at cost plus `CA_IN` moves value between the two securities at
  cost, not market value.
- One currency.

## Security

| Route | Roles | Coverage rule |
|---|---|---|
| `GET /api/performance/summary`, `returns`, `history`, `by-asset-class`, `by-security`, `contribution`, `attribution`, `risk`, `audit` | any signed-in user | computed from the accounts the coverage resolves to for the caller |
| `GET /api/performance/series` | any signed-in user | stored rows are read only when the whole scope is the caller's: another client's account, owner or family group is a 404; for anything wider a limited user gets the series computed from their own accounts (`stored: false`) |
| `GET /api/performance/composites/:id/returns` | any signed-in user | every member account must be visible, else 404 (`assertCompositeVisible`); the `composite-performance` report applies the same check |
| `POST /api/performance/batch` | admin, operations; never a user limited to some clients (403) | firm-wide. Writes an audit row (`job_run`, `performance_batch`) |
| `composites`, `composite-members` (CRUD) | reads: any; writes: admin, operations, fund_manager | composites: see above (`scope.where`); members: by `account_id`, and the composite must be visible |

- Periods are capped: ten years on every screen route and report, twenty years for a composite.
- `method`, `level`, `frequency` and the coverage kind come from fixed lists. `benchmark_weights` is
  at most 200 entries of a short asset-class code and bounded numbers; only those fields are passed on.
- The CSV download goes through `safeRows` and `downloadHeaders` from `lib/safeCell.js`.

Exported for this: `assertCompositeVisible(db, user, compositeId, { orOwnEmpty? })`, `MAX_COMPOSITE_DAYS`.
