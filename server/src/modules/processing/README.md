# processing: income accruals and the daily run

Files: `accruals.js` (interest and dividend accruals), `service.js` (the daily steps, running a day
or a range, the checklist and calendar), `index.js` (routes; re-exports both).

```js
import { runDay, runRange, processingStatus } from '../processing/service.js';
import { accrueInterest, accrueDividends, accruedInterest } from '../processing/accruals.js';
```

## Tables (migration 015)

`processing_step_run`: one row per `business_date` + `step`, overwritten on a rerun: `status`
(`pending` | `running` | `done` | `failed` | `skipped`), `started_at`, `finished_at`, `summary`
(jsonb; always has a one-line `text`), `error`. Every run also writes a `job_run`
(`daily_processing` or `daily_processing_range`), so it shows on the Jobs screen. The parameter
`block_on_missing_prices` (Processing, boolean, default false) is seeded by the migration.

## Income accruals (`accruals.js`)

```js
accruedInterest(security, quantity, fromDate, toDate)   // pure -> decimal string, 4 places
// quantity x face value x coupon rate x year fraction, from the close of fromDate to the close of toDate.
// security: { face_value, coupon_rate (percent a year), day_count, issue_date?, maturity_date?, family? }.
// Nothing accrues before the issue date or after maturity. A deposit without a face value accrues on
// its quantity as principal.

yearFraction(dayCount, from, to)                        // pure -> Decimal
// ACT/365, ACT/360, 30/360 (ISDA Bond Basis), ACT/ACT (ISDA: each day over the length of its own year).

lastCouponDate(security, date)                          // pure -> 'YYYY-MM-DD' | null
// Latest coupon date on or before `date`, counted back from maturity_date by 12 / coupon_frequency months
// (the issue date when later).

dailyInterest(security, quantity, prev, day)            // pure -> decimal string, 4 places
// One day's interest. For 30/360 it is the accrued interest from the last coupon date to `day` less that to
// `prev`, so the running total equals the quoted accrued interest on every date (30/360 does not add up day
// by day: the 31st would earn nothing). The other conventions are accruedInterest(prev, day).

accrueInterest(db, accountIds, from, to)                // -> { rows, amount, settled }
// One income_accrual row (kind 'interest') per account + security + date for debt and deposit holdings
// with a coupon. The row dated D is the interest from the close of D-1 to the close of D on the quantity
// held at the close of D-1, so a bond bought on the 1st first accrues on the 2nd. Idempotent: unsettled
// rows in the range are replaced, settled rows are left alone. Run inside withTx. Ends with settleAccruals.

settleAccruals(db, accountIds)                          // -> number of rows newly settled
// Sets settled_txn_id on interest accruals: the first posted INTEREST transaction of the account +
// security dated on or after the accrual, or the sale / redemption / maturity that ends a day with
// nothing held. Accruals settled by a transaction that was later reversed are opened again. This is
// how a manually entered INTEREST settles accruals: the next accrual run (or a coupon / redemption
// corporate action, which calls it directly) picks it up.

accrueDividends(db, accountIds, from, to)               // -> { rows, amount }
// For every approved or applied cash dividend (and payout fund dividend) with ex-date <= to and a later
// payment date: one row (kind 'dividend') per entitled account dated the ex-date for the gross dividend.
// Applying the corporate action settles it with the DIVIDEND transaction; reversing the action deletes
// it. Idempotent. Run inside withTx.
```

Valuation reads unsettled accruals (and those settled after the as-of date) as accrued income.
**Amortization of premium or discount is out of scope:** discounted paper and bonds bought away from
par carry no amortized income here. Expense accruals are not created either.

## Daily steps (`service.js`)

Call these with the pool; each step opens the transactions it needs. Accounts taking part are the
approved, active accounts whose inception date is on or before the business date.

| Step | Phase | What it does | Fails when |
|---|---|---|---|
| `apply_due_corporate_actions` | start of day | `applyCorporateAction` for every `dueCorporateActions(date)` | any account could not be applied |
| `accrue_income` | start of day | `accrueInterest` and `accrueDividends` from `periodStart(date)` (the day after the previous business day) to the date, so a Monday run covers the weekend | |
| `debt_maturities` | start of day | For each debt, deposit or discounted security held whose `maturity_date` ≤ date: creates a `redemption` corporate action (approved, `system_generated`, `include_accrued`, dated the maturity date) and applies it. An action left over from a failed run is reused. A security still held after its redemption was applied is listed under `warnings` | any redemption could not be posted |
| `expire_derivatives` | start of day | Futures and options held past `expiry_date` are closed (`SELL_CLOSE` / `BUY_CLOSE`, `source: 'system'`, `source_ref: 'expiry:<security id>'`) at the security's `settle` (else `close`) price on the expiry date, or for an option without one at its intrinsic value from the underlying's close that day. With neither, the position is listed under `warnings` and left open | a close-out could not be posted |
| `generate_plan_orders` * | start of day | The orders module's `generatePlanOrders(tx, date, user)`: draft orders for systematic plans (SIP, SWP, STP) that are due. A plan that could not be ordered is listed under `warnings` | the function throws |
| `verify_prices` | end of day | `findStalePrices` for securities held (deposits excluded: they are carried at cost). The list is in `summary.warnings` | only when `block_on_missing_prices` is true |
| `accrue_fees` * | end of day | The fees module's `accrueFees(tx, accountIds, periodStart(date), date, user)` for the processing accounts. It runs before the valuation so that the day's values carry the accrued fee under payables | the function throws |
| `value_portfolios` | end of day | `rebuildDaily` from `periodStart(date)` to the date, so the daily tables have a row for every calendar day | |
| `compute_performance` * | end of day | The performance module's `runPerformanceBatch(db, { from: date, to: date, user })` | the batch reports failed accounts |
| `review_constraints` * | end of day | The constraints module's `reviewAll(tx, date, user)` on the day's holdings: opens, refreshes and resolves breaches | the function throws |
| `evaluate_alerts` * | end of day | The alerts module's `evaluateAlerts(db, date, user)`: the rules due that day. Rules that could not be evaluated are listed under `warnings` | the function throws |
| `advance_processing_date` | end of day | Sets `firm.processing_date` to the date; never moves it backwards | there is no firm row |

\* A step that belongs to another module (`optional: true` in `STEPS`). Its function is found with a guarded dynamic
`import()` of that module's files (`OPTIONAL` in `service.js`). When the module's folder is absent, it fails to load,
or it is left out by `WC_ONLY_MODULES`, the step is recorded as `skipped` with a note ("The fees module is not
installed, so no fees were accrued") and the day carries on. Pass `{ accrueFees: fn | null, reviewAll, evaluateAlerts,
generatePlanOrders, performanceBatch }` as the last argument of `runStep` / `runDay` / `runRange` to supply the
function or to simulate the module being absent (`null`); tests do both.

```js
runDay(db, date, user, { steps?, ...overrides } = {})
// -> { date, status: 'done' | 'failed', failed_step, error, job_run_id, steps: [{ step, status, summary, error }] }
// Runs the steps in the standard order (a `steps` subset keeps that order) and stops at the first failure;
// the steps after it are not touched. Every step is idempotent, so running a finished day again changes
// nothing. 400 for a bad date or an unknown step; 409 when a run started in the last 30 minutes is still running.

runRange(db, from, to, user)
// -> { from, to, status, job_run_id, days: [{ date, status, failed_step, error }] }
// Every business day in order, stopping at the first day that fails. At most 366 days.

runStep(db, date, step, user, ctx?)   // one step; -> { step, status, summary, error }; never throws for a step failure
businessDays(db, from, to)            // weekdays that are not a holiday row with a null exchange
periodStart(db, date)                 // first calendar day a business date answers for
processingAccounts(db, date)          // account ids taking part on a date
processingStatus(db, date?)           // the checklist; no date = the next business day after firm.processing_date
processingCalendar(db, from, to)      // one entry per calendar day
nextBusinessDate(db)
STEPS, STEP_NAMES
```

Day status in the checklist and calendar: `not_run`, `running`, `failed` (a step failed), `partial`
(some steps finished), `done` (every step finished or skipped).

## Routes

| Route | Roles | Result |
|---|---|---|
| `GET /api/processing/status?date=` | any | `{ date, status, is_business_day, holiday, processing_date, next_date, running, steps: [{ step, label, phase, status, started_at, finished_at, duration_ms, summary, error }] }` |
| `POST /api/processing/run` `{ date, steps? }` | admin, operations | `runDay` result. The request returns when the run ends; poll `status` meanwhile |
| `POST /api/processing/run-range` `{ from, to }` | admin, operations | `runRange` result |
| `POST /api/processing/steps/:step/run` `{ date }` | admin, operations | `runStep` result |
| `GET /api/processing/calendar?from&to` | any | `{ from, to, processing_date, days: [{ date, weekend, holiday, business_day, status, steps_done, steps_failed }] }`; defaults to the three weeks ending today |
| `POST /api/processing/accruals` `{ from, to, scope_kind?, scope_id? }` | admin, operations | Accruals alone for a coverage and period: `{ accounts, interest, dividends }` |

## Tests

```
WC_TEST_DB=wealthcortex_test_ca WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,corporate-actions,processing WC_MIGRATION_PREFIXES=00,01 npx vitest run src/modules/processing
```

## Known limits

- The daily run accrues and values from the day after the previous business day, so weekends and
  holidays are covered by the next business day's run. A business day that was never run is not:
  run it (or the range), or use `POST /processing/accruals` to accrue a period on its own, for
  example the history before the first daily run.
- Accrued interest paid on purchase is not in `income_accrual` (it sits in RECEIVABLE in the ledger),
  so valuation shows interest accrued since the purchase only.
- A partial sale does not settle a share of the accruals: they stay open until the next coupon or
  until the holding goes to zero.
- Runs are synchronous HTTP requests. A long range holds the request open for its whole length.
- Saleable holdings and NAV publication from spec 3.16 are not steps here.
- An expired future with no price on its expiry date is flagged, not closed.

## Security

| Route | Roles | Coverage rule |
|---|---|---|
| `GET /api/processing/status`, `GET /api/processing/calendar` | any signed-in user | firm-level status; a user limited to some clients gets each step's status and times without its `summary` and `error` (those name securities, accounts and actions of the whole firm) |
| `POST /api/processing/run`, `/run-range`, `/steps/:step/run` | admin, operations; never a user limited to some clients (403) | firm-wide |
| `POST /api/processing/accruals` | admin, operations | cut down to the accounts the caller may see |

- Each of the four writes an `audit_log` row (`processing`: `run_day`, `run_range`, `run_step`,
  `accruals`) naming the user; the accruals row is in the same transaction as the accruals. Moving
  the firm's processing date writes its own row (`firm`, `processing_date`) in the same statement.
- Starting a run checks for a running job and records the new one under an advisory lock, so two
  requests arriving together cannot both start.
- Ranges are capped at 366 days (run-range, calendar, accruals) before any work is done. `steps`
  is a list of at most 50 names from `STEP_NAMES`; step names are looked up as own properties of
  fixed tables.
- Other modules' step functions are found with a dynamic `import()` whose path is built only from
  the `OPTIONAL` table in `service.js` and this module's own folder. Nothing from a request, the
  database or a parameter reaches it; `WC_ONLY_MODULES` can only switch a lookup off. The `ctx`
  overrides (`runners`, and a function per optional step) exist for code that calls the service
  directly; the routes pass the date and the step names only.
