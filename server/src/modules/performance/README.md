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
- **The day an account is emptied** (opening value above zero, a net withdrawal, closing value
  exactly zero) is the one exception to start-of-day flows: the payout counts at the end of that
  day, `(add-back - flow) / previous close - 1`. A closing fee of 10 taken with a payout of 990 on
  1,000 is -1% after expenses and 0% before, not the -100% a start-of-day payout would give. A part
  withdrawal that leaves anything in the account stays a start-of-day flow.
- **Only the days with capital are measured.** Leading and trailing days on which the accounts held
  nothing (previous close, flow, close and expenses all zero) are left out of a period before it is
  calculated: Dietz and money-weighted figures, the day count for annualization and the benchmark
  all run from `measured_from` to `measured_to`. Idle days in the middle stay in. An account closed
  a year ago is therefore not annualized over the year it stood empty, and an account funded three
  weeks after its inception date is compared with its benchmark from the day the money came.
- **After and before expenses come together.** Period results carry `net_return(_pct)` and
  `gross_return(_pct)` whatever `beforeExpenses` says; `return(_pct)` is the one asked for and the
  one the excess is taken against. Expenses are the transactions posted with an expense kind
  (management and performance fees, custody and other charges, with their taxes: gross amount plus
  brokerage, taxes and other charges of that transaction). Brokerage and taxes on a trade are part
  of the trade and stay in both figures. `EXPENSES_NOTE` says this in report notes.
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
| `risk_free_rate_pct` | `6.5` | Annual risk-free rate for Sharpe, Sortino, alpha and Treynor. Created at startup by `ensurePerformanceParams`, like the three below |
| `risk_min_daily_observations` | `20` | Fewest daily returns before volatility, the ratios and benchmark-relative risk measures are shown |
| `risk_min_monthly_observations` | `12` | The same for monthly returns |
| `benchmark_blend_rebalancing` | `none` | `none`: a blend's weights apply at the start of each measured period and drift inside it. `monthly`: back to the stated weights at every calendar month end |

## `returns.js` (pure)

All return a `Decimal` fraction, or `null` when the figure is not defined.

```js
simpleReturn(beginValue, endValue, netFlow = 0)          // (end - begin - flow) / begin; null if begin <= 0
dietz(beginValue, endValue, netFlow = 0)                 // gain / (begin + flow / 2)
flowWeight(date, from, to)                               // (to - date + 1) / (to - from), clamped to 0..1
modifiedDietz(beginValue, endValue, flows, from, to)     // flows: [{ date, amount }]
twrDaily(days, { base = 100, series = true })            // days: [{ date, value, flow, addBack? }], days[0] = opening valuation
  // -> { return, index, days: [{ date, open, flow, close, return, index, flagged, empty }], flagged: [date] }
dayReturn(open, flow, close, addBack = 0)                // one day by the same rules -> { open, flow, close, return, flagged, empty }
activeSpan(days)                                         // -> { start, end } indexes of the part with capital, or null when there is none
xirr(cashflows, { guess = 0.1 })                         // [{ date, amount }], Actual/365; Newton then bisection; null without a sign change
  // several sign changes can mean several roots: the one Newton reaches from `guess` is returned (as in Excel);
  // null when no rate between -99.9999% and 1e18 solves it
navReturn(startNav, endNav)
annualize(ret, days, { method: 'compound' | 'simple', threshold = 365 })   // unchanged unless days > threshold
linkReturns([r1, r2, ...])                               // (1 + r1)(1 + r2)... - 1, nulls skipped
stdev(returns, { population = false })                   // sample (n - 1) unless population
volatility(returns, periodsPerYear = 252, { population })
weightedStdev(values, weights)                           // sqrt(sum(w (x - weighted mean)^2)), weights scaled to 1; equal weights = population
downsideDeviation(returns, target = 0)                   // per period, over all observations
maxDrawdown(returns)                                     // -> { drawdown (<= 0), peak, trough } indexes into returns (peak -1 = start)
sharpe(returns, rf = 0, periodsPerYear = 252)            // rf is an annual fraction
sortino(returns, rf = 0, periodsPerYear = 252)           // downside deviation over all observations, target rf / periodsPerYear
beta(returns, benchmark)
trackingError(returns, benchmark, periodsPerYear = 252, { population })
informationRatio(returns, benchmark, periodsPerYear = 252, { population })
captureRatio(returns, benchmark, 'up' | 'down')           // geometric mean return of the portfolio over the benchmark's, in its up (down) periods
jensenAlpha(returns, benchmark, rf = 0, periodsPerYear = 252)   // (mean - rf_p - beta (benchmark mean - rf_p)) x periods
treynor(returns, benchmark, rf = 0, periodsPerYear = 252)       // (mean - rf_p) x periods / beta
```

Risk conventions: sample standard deviation unless asked otherwise; annualization by the square root
of the periods a year (standard deviation) and by the periods a year (means); the annual risk-free
rate becomes a per-period rate by simple division; downside deviation counts every observation.

## `service.js`

```js
computeReturns(db, accountIds, { from, to, method, beforeExpenses = false, totalOnly = false })
// method: 'simple' | 'dietz' | 'modified_dietz' | 'twr_daily' | 'xirr' (default: the parameter)
// -> { from, to, method, before_expenses, annualize_after_days,
//      rows:  [{ account_id, account_code, account_name, begin_value, end_value, net_flow, expenses, gain, days,
//                return, annualized_return, annualized, return_pct, flagged_days,
//                net_return, net_return_pct, gross_return, gross_return_pct, measured_from, measured_to }],
//      total: { the same fields without the account } }
// `days` is the length used for annualization: from the later of `measured_from` and the day before the
// account's start date, to `measured_to`. XIRR: `return` is the rate compounded from the first cash flow to the last (the closing value
// counts as one; an account emptied before `to` stops at its last withdrawal), `annualized_return` the rate itself.
// Throws 400 for a missing or reversed range or an unknown method.

periodTable(db, accountIds, asOf, { method, beforeExpenses = false })
// -> { as_of, method, before_expenses, annualize_after_days, inception_date,
//      benchmark: { id, code, name, mixed } | null (the one in force on as_of),
//      benchmark_changes: [{ from, to, benchmark_id, benchmark_name }] (empty unless it changed), blend_rebalancing,
//      periods: [{ key, label, from, to, days, available, measured_from, measured_to, measured_days,
//                  begin_value, end_value, net_flow, expenses, gain,
//                  return, annualized_return, annualized, return_pct, flagged_days,
//                  net_return, net_return_pct, gross_return, gross_return_pct,
//                  benchmark_return, benchmark_annualized_return, benchmark_return_pct,
//                  excess_return, excess_return_pct }],
//      notes: [string] }
// keys: 1m, 3m, 6m, 1y, 3y, 5y, fytd (from the 31 March close), si (since inception: the earliest
// performance_start_date, else inception_date, of the accounts). A period starting before that is
// `available: false` with null figures. The benchmark is annualized like the portfolio and the
// excess is the difference of the two figures shown.

ensureDaily(db, accountIds, from, to, { refresh = false })      // -> { rebuilt }
resolveBenchmark(db, accountIds, asOf)                          // -> { id, code, name, mixed } | null
benchmarkSchedule(db, accountIds, from, to)                     // -> { segments: [{ from, to, benchmark }], current, changed }
benchmarkCalc(db)                                               // -> { rebalancing, isBlend(id), ret(id, from, to) }: remembered returns, blend convention applied
benchmarkLevels(db, benchmarkId, dates, { calc })               // -> Map(date -> Decimal), 100 on dates[0]
inceptionOpen(db, accountIds)                                   // the close before the accounts' first day, or null
dailyAudit(db, accountIds, from, to, { beforeExpenses })        // -> { rows: [{ date, opening_value, flow, expenses, closing_value, daily_return, daily_return_pct, linked_index, flagged }], totals }
chartSeries(db, accountIds, from, to, { beforeExpenses, benchmarkId })   // -> { from, to, benchmark, rows: [{ date, portfolio_index, benchmark_index }] }
periodHistory(db, accountIds, from, to, { frequency: 'monthly' | 'quarterly' | 'yearly' | 'calendar_yearly', method, beforeExpenses })
// rows carry net_return_pct and gross_return_pct, measured_from and measured_to; totals also annualized_return_pct and
// benchmark_annualized_return_pct (null unless longer than the threshold); notes. A row with no capital has no benchmark figure.
splitPeriods(from, to, frequency)                               // -> [{ label, from, to }]; yearly = financial years, calendar_yearly = to 31 December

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
attribution(db, accountIds, benchmarkWeights, from, to, { beforeExpenses, method })
// benchmarkWeights: [{ asset_class_code, weight, return?, benchmark_id? }] | null
// -> { rows: [{ asset_class_code, asset_class, portfolio_weight_pct, benchmark_weight_pct, portfolio_return_pct,
//      benchmark_return_pct, allocation_pct, selection_pct, interaction_pct, total_effect_pct }], totals,
//      reconciliation: { actual_portfolio_return_pct, actual_benchmark_return_pct, actual_active_return_pct, explained_pct,
//                        residual_pct, portfolio_residual_pct, benchmark_residual_pct }, notes }

compositeReturn(db, compositeId, from, to, { weighting: 'asset' | 'equal' })
// -> { composite, from, to, days, weighting, return, annualized_return, annualized, return_pct, net_return_pct,
//      gross_return, gross_return_pct, accounts, assets, flagged_days }
compositeMonthly(db, compositeId, from | null, to, { weighting })
// -> { composite, from, to, weighting, rows: [{ label, from, to, return, return_pct, net_return_pct, gross_return_pct,
//      cumulative_return_pct, accounts, assets, benchmark_return_pct, excess_return_pct }], total, notes }
compositeAnnual(db, compositeId, to, { from, year: 'financial' | 'calendar', weighting, firmAssets = true })
// -> { composite, from, to, year, weighting, dispersion_min_accounts, rows: [{ label, from, to, full_year, net_return_pct,
//      gross_return_pct, benchmark_return_pct, excess_return_pct, accounts, assets, firm_assets, pct_of_firm_assets,
//      dispersion_accounts, dispersion_asset_weighted_pct, dispersion_equal_weighted_pct, three_year_sd_pct,
//      benchmark_three_year_sd_pct }], notes }
membershipWindow({ entry_date, exit_date }, rule)               // -> { from, to | null } | null
compositeRuleNotes(composite, weighting)                        // the construction rules as sentences

riskSummary(db, accountIds, from, to, { beforeExpenses, benchmarkId, frequency: 'daily' | 'monthly', deviation: 'sample' | 'population' })
// -> { frequency, periods_per_year, deviation, observations, minimum_observations, sufficient, risk_free_rate_pct, benchmark,
//      conventions: { returns, standard_deviation, annualization, risk_free_rate, downside_deviation, capture, alpha, minimum_observations },
//      portfolio: { return_pct, annualized_return_pct, volatility_pct, downside_deviation_pct, max_drawdown_pct,
//                   drawdown_peak_date, drawdown_trough_date, sharpe, sortino },
//      benchmark_stats | null,
//      relative: { excess_return_pct, beta, tracking_error_pct, information_ratio, up_capture, down_capture,
//                  jensen_alpha_pct, treynor } | null, notes }

defaultMethod(db)   annualizeThreshold(db)   processingDate(db)   ensurePerformanceParams(db)
METHODS   METHOD_LABELS   SEGMENT_LEVELS   PERIODS   FREQUENCIES   RISK_FREQUENCIES   DEVIATIONS
MEMBERSHIP_RULES   COMPOSITE_WEIGHTINGS   COMPOSITE_YEARS   BLEND_REBALANCING   EXPENSES_NOTE
```

### How things are worked out

- **Benchmark**: an account's own `account_benchmark` row with no asset class (latest `valid_from`
  on or before the date), else its strategy's benchmark. When the accounts do not share one, the
  benchmark covering the largest net value is used and `mixed` is true (the table says so in a note).
  Returns come from `benchmarkReturn` in the securities module.
- **A benchmark that changed**: a row with `valid_from` = d applies to the return of day d and
  later, so the period is cut at the close of d - 1, each piece is measured with the benchmark in
  force in it and the pieces are chain-linked (`benchmarkSchedule`). The period table, the history,
  the chart, the risk summary and the attribution reconciliation all do this; a note names the
  benchmarks and the date. A stretch before the first benchmark was set takes the one that follows
  it. A benchmark passed by id (`benchmarkId`) is used alone. Composites have one benchmark, without history.
- **Blended benchmarks**: the securities module applies the blend's weights at the start of the
  period to each component's return over the whole period (no rebalancing inside it; a change of
  composition splits the period). So a figure for a year is buy-and-hold from the start of that
  year, while twelve linked monthly figures are rebalanced monthly, and the two differ slightly.
  With `benchmark_blend_rebalancing` = `monthly` every blend return is split at calendar month ends
  and linked, which makes the two agree. A note under each table states which applies.
- **Partial periods**: the benchmark is measured over `measured_from` to `measured_to`, the days the
  accounts held capital, with the latest value on or before each of the two dates.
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
- **Attribution residual**: the effects explain the active return built from the asset classes
  (`totals.active_return_pct`). `reconciliation` sets that against the active return a reader sees
  elsewhere, the portfolio return by the chosen method less the return of the accounts' benchmark,
  and gives the residual in two parts: portfolio side (chosen method against the modified Dietz
  build-up) and benchmark side (weighted asset-class benchmark returns against the benchmark
  itself). One period only: effects are not linked across periods.
- **Composite membership** (`composite.membership_rule`): `daily` (default) counts an account on
  every day from `entry_date` to `exit_date`, both inclusive. `full_months` counts it from the start
  of its first full calendar month under management (the entry month when the entry date is the
  1st, else the next) to the end of its last full month (the exit month when the exit date is its
  last day, else the one before).
- **Composite minimum size** (`composite.minimum_assets`, empty = none): an account worth less than
  the minimum at the close before its first member day of a calendar month sits that whole month
  out. An account funded on its entry day therefore joins from the next month.
- **Composite return**: asset-weighted (default): opening value = the members' previous closes, so
  each account contributes its own return for each member day, weighted by opening assets.
  Equal-weighted (`weighting: 'equal'`): each day's return is the simple average of the members'
  own returns that day, so the equal weights are reset daily. Net is after expenses, gross adds the
  members' expenses of the day back. `accounts` and `assets` are as at the period end.
- **Composite by year** (`compositeAnnual`): financial or calendar years; a first or last part year
  is marked `full_year: false` and is not annualized.
  - *Internal dispersion*, full years only: the standard deviation of the annual returns before
    expenses of the accounts that were in the composite on every day of the year. Equal-weighted is
    the population standard deviation (divide by n); asset-weighted weighs each account by its value
    at the start of the year, counting money that arrived on the first day. Null when fewer than
    `composite.dispersion_min_accounts` (default 6) accounts qualify; `dispersion_accounts` says how many did.
  - *Three-year standard deviation*: sample standard deviation of the 36 monthly returns before
    expenses (full calendar months) ending at the year end, times the square root of 12, for the
    composite and its benchmark. Null until 36 consecutive full months exist.
  - *Firm assets*: the net value of every account on the platform that had started by the year end
    (daily values are filled where missing). Not given to a user limited to some clients.
- **Risk**: daily time-weighted returns between weekdays (weekends fold into Monday), 252 periods a
  year, or with `frequency: 'monthly'` the returns of full calendar months, 12 periods a year (a
  part month at either end is left out of the statistics; the return shown still covers it). Leading
  days before the first capital are left out. Below the minimum number of observations (parameters,
  20 daily or 12 monthly) volatility, the ratios and every benchmark-relative risk measure are null
  and a note says so; the return and the drawdown stay. The conventions used come back in `conventions`.

## CRUD resources

| Resource | Table | Notes |
|---|---|---|
| `composites` | `composite` | `code`, `name`, `strategy_id`, `benchmark_id`, `inception_date`, `membership_rule` (`daily`, `full_months`), `minimum_assets`, `dispersion_min_accounts` (2 or more), `description`, `active`. Writes: admin, operations, fund_manager. A user limited to some clients sees a composite only when every member account is theirs (or it is an empty one they created) |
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
| `GET history?frequency&since_inception` | `periodHistory`. `frequency` = `monthly` (default), `quarterly`, `yearly`, `calendar_yearly`; `since_inception=true` starts at the close before the accounts' first day (at most ten years back) |
| `GET by-asset-class?level` | `bySegment`; `level` = `asset_class` (default), `security_type`, `sector` |
| `GET by-security` | `bySecurity` |
| `GET contribution` | `contribution` |
| `GET attribution?benchmark_weights=<JSON list>` | `attribution` |
| `GET risk?frequency&deviation` | `riskSummary`. `frequency` = `daily` (default), `monthly`; `deviation` = `sample` (default), `population` |
| `GET series` | `{ stored, rows }`: the stored series for the scope, or computed on the fly when nothing is stored |
| `GET audit?format=csv` | `dailyAudit` plus `columns`; with `format=csv` a CSV attachment |
| `GET composites/:id/returns?from&to&weighting` | `compositeMonthly`. `weighting` = `asset` (default), `equal` |
| `GET composites/:id/annual?from&to&year&weighting` | `compositeAnnual`. `year` = `financial` (default), `calendar`. Firm assets are null for a user limited to some clients |
| `POST batch` `{ from, to }` | admin, operations. `runPerformanceBatch` |

## Reports (category "Performance")

`portfolio-performance`, `performance-with-benchmark`, `performance-history`, `performance-by-security`,
`contribution-analysis`, `performance-attribution`, `risk-adjusted-performance`, `performance-audit`,
`composite-performance` and `composite-annual-performance` (no coverage; need `composite_id`).

The two period reports and the history show the return after expenses and before expenses in
separate columns next to the one chosen. `performance-history` takes `frequency` (also
`calendar_yearly`) and `since_inception`, which together give the year-by-year table since
inception with benchmark and excess. `risk-adjusted-performance` takes `frequency` and `deviation`
and prints the conventions in its notes. `performance-attribution` adds a residual line and the
actual active return under the asset classes. The composite reports take `weighting` and state the
construction rules in their notes.

In reports `from` is the **first day** of the period (default `fy_start`, 1 April) and the report
measures from the close of the day before. Percent columns are in percent units.

## Tests

```
WC_TEST_DB=wealthcortex_test_perf npx vitest run src/modules/performance test/reference/returns.diff.test.js
```

(All migrations are needed: the composite options are in `108_composite_rules.sql`.)
`depth.test.js` and `composites.depth.test.js` hold the hand-checked edge cases: partial periods,
benchmark changes, blends, residuals, risk conventions and composite construction.

## Known limits

- Stale daily rows are not detected (see "Daily values are a cache").
- `nav` (unit value) is in the library only; there is no unit ledger to compute it from.
- No exclusion of marked securities.
- The emptied-account rule needs a closing value of exactly zero. A large withdrawal that leaves a
  small balance on a day a fee is charged is still a start-of-day flow and can show a large one-day loss.
- Whole-year periods are annualized on their days over 365: one year that contains 29 February is
  366 days and is shown annualized.
- A composite has one benchmark with no history, no large-flow policy, and its membership windows and
  minimum are applied to calendar months only. Attribution covers one period; effects are not linked.
- Equal-weighted composite returns reset the weights daily; monthly averaging of account returns is not offered.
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
- `GET /api/performance/composites/:id/annual` and the `composite-annual-performance` report apply the same composite
  check, and leave firm assets and the share of firm assets out for a user limited to some clients.
- `method`, `level`, `frequency`, `deviation`, `weighting`, `year` and the coverage kind come from fixed lists. `benchmark_weights` is
  at most 200 entries of a short asset-class code and bounded numbers; only those fields are passed on.
- The CSV download goes through `safeRows` and `downloadHeaders` from `lib/safeCell.js`.

Exported for this: `assertCompositeVisible(db, user, compositeId, { orOwnEmpty? })`, `MAX_COMPOSITE_DAYS`.
