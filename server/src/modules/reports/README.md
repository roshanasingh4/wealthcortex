# reports

Lists, runs, renders, exports, stores, packs and schedules reports. A report itself is a small definition
registered with `registerReport` from `lib/reports.js`; any module can add its own (see
[How to add a report](#how-to-add-a-report)). This module registers the core set in `definitions/`.

Files: `runner.js` (validation, coverage, roles, normalising), `format.js` (formatting by column type),
`export/` (`csv.js`, `xlsx.js`, `pdf.js`, `index.js`), `bond.js` (pure fixed-income arithmetic), `store.js`
(library and packs), `schedule.js` (next-run arithmetic, run-due, timer), `definitions/` (core reports),
`index.js` (routes; re-exports the service functions), `testing.js` (the sample book used by the tests).

Tables (migration `065_reports.sql`): `report_run`, `report_pack`, `report_pack_item`, `report_schedule`.

## The result every report produces

`runReport` returns, and every exporter and the screen consume:

```js
{
  code, title, subtitle, category,
  coverage_label,                    // 'All clients', a family group's name, ... (null when the report has no coverage)
  coverage: { scope_kind, scope_id },
  consolidate_by,                    // the level it was split by, or null
  generated_at,                      // ISO timestamp
  params,                            // the resolved parameters, defaults filled in
  sections: [{ title, group?, columns: [{ key, label, type, signed? }], rows, totals }],
  groups?: [{ key, label, sections }],   // only when split: the same sections, one group per entity
  notes: [],                         // footnotes
  row_count,
}
```

- A definition that returns top-level `columns` / `rows` / `totals` becomes one untitled section.
- Column types: `text`, `date`, `integer`, `quantity`, `price`, `money`, `percent`. A column may add
  `signed: true` (gains, losses, flows): the screen colours it by sign.
- `totals` is keyed by column key. It may put a label in a text column (`{ name: 'Net profit', amount }`);
  when it does not, exporters and the screen print "Total" in the first column.
- A row may carry `_style: 'heading'` (a group heading inside the table) or `_style: 'subtotal'`. Both print
  bold; a subtotal gets a rule above it. Use them for one table with groups (the appraisal, profit and loss);
  use several sections for separate tables (capital gains short term / long term).

## How to add a report

1. In your own module folder, create a file that calls `registerReport` and import it from your module's
   `index.js` (importing is what registers it). Do not add files to this module.

```js
import { registerReport } from '../../lib/reports.js';
import { myFeeRows } from './service.js';

registerReport({
  code: 'fee-invoices',                 // unique, kebab-case; it is the URL: /reports/fee-invoices
  name: 'Fee invoices',
  category: 'Fees',                     // Appraisal | Accounting | Income and gains | Performance | Fixed income |
                                        // Allocation | Management | Fees | Fund | Compliance | Operations
  description: 'One line shown in the catalogue',
  coverage: true,                       // false when the report is not about a set of accounts
  splittable: true,                     // optional: may be run once per account / owner / family group / strategy
  roles: ['operations'],                // optional: only these roles (admin always) see and run it
  params: [
    { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' },
    { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
    { name: 'status', label: 'Status', type: 'select', options: [{ value: 'open', label: 'Open' }] },
    { name: 'top_n', label: 'Rows', type: 'integer', default: 20, min: 1, max: 500 },
  ],
  async run(db, { accountIds, params, user, coverage }) {
    const rows = await myFeeRows(db, accountIds, params.from, params.to);
    return {
      title: 'Fee invoices',
      subtitle: `${params.from} to ${params.to}`,
      columns: [
        { key: 'account_code', label: 'Account' },
        { key: 'invoice_date', label: 'Date', type: 'date' },
        { key: 'amount', label: 'Amount', type: 'money' },
      ],
      rows,
      totals: { amount: '…' },
      notes: ['Amounts include tax.'],
    };
  },
});
```

2. What you get for free: it appears in `GET /api/reports` and on the catalogue screen, gets a parameter form,
   runs on screen, exports to PDF / XLSX / CSV, can be put in packs and schedules, and lands in the library.

Rules for `run`:

- `accountIds` is already resolved from the coverage and limited to what the user may see; never widen it.
  With `splittable` and a `consolidate_by`, `run` is called once per entity with that entity's accounts
  (`coverage.group = { key, label }`), so write it for "these accounts" and it splits by itself.
- `params` are validated and typed before `run` is called: dates are `'YYYY-MM-DD'` strings, `integer` and
  `ref` are numbers, `decimal` a string, `boolean` a boolean, absent optional values are `null`.
  A `from` after `to` is rejected for you.
- Param types: `text`, `integer` (optional `min`, `max`), `decimal`, `date`, `boolean`, `select` (`options`),
  `ref` (`resource`: a CRUD resource name, e.g. `'securities'`). Add `help` for a line under the field.
- Date defaults: a literal date, or `'processing_date'` (the firm's processing date, else today),
  `'month_start'`, `'fy_start'` (1 April) and `'year_ago'`. The last three are worked out from the report's
  own as-of date: its `as_of` parameter, else `to`, else the processing date. So name your parameters
  `as_of`, or `from` and `to`; the file name, the screen and the scheduler rely on those names too.
- Return decimals as strings and do the arithmetic with `lib/money.js`. Keep `run` thin: call your module's
  service functions and shape the table.
- Reports only read. Never write from `run`; it is called by exports, packs and the scheduler.
- Test it by calling `runReport(db, code, params, user)` from `modules/reports/runner.js` in your own tests
  (add `reports` to `WC_ONLY_MODULES` only if you need the routes).

## Routes

| Route | Roles | Result |
|---|---|---|
| `GET /api/reports` | any | `{ categories: [{ category, reports: [{ code, name, category, description, coverage, splittable, roles, params }] }], defaults: { processing_date, month_start, fy_start, year_ago }, consolidate_levels, formats }`. Only reports the user's roles allow. Categories come in the standard order |
| `GET /api/reports/:code` | any | One definition plus `defaults`; 404 when unknown or not allowed |
| `POST /api/reports/:code/run` | per report | Body: the report's params plus `scope_kind`, `scope_id`, `consolidate_by` (`account`, `owner`, `family_group`, `strategy`, `firm`). Returns the JSON result; on screen it carries at most 10,000 table rows (`SCREEN_ROWS`): beyond that the first rows are sent with `truncated: { shown_rows, row_count }` and a note, while `row_count`, the totals and the files keep every row (docs/performance.md). A PDF holds at most 20,000 rows and a spreadsheet 100,000 (`FILE_ROW_LIMITS`, both are built whole in memory); a bigger one is refused with a 400 that suggests CSV, which has no limit. With `format` = `csv`, `xlsx` or `pdf` (body or query) it stores a `report_run` and returns the file (`Content-Disposition: attachment; filename="<title>_<coverage>_<date>.<ext>"`, header `X-Report-Run-Id`) |
| `GET /api/reports/:code/run?…` | per report | The same, with everything in the query string. The web app uses this for downloads |
| `GET /api/reports/runs?code&requested_by&status&from&to&page&pageSize` | any | Library: `{ rows, total, page, pageSize }`, newest first, without file bytes. `from` / `to` filter on the day generated. Admin and operations see every run; everyone else sees their own; see Security for users limited to some clients |
| `GET /api/reports/runs/:id/download` | owner, admin, operations | The stored file |
| `DELETE /api/reports/runs/:id` | owner, admin, operations | 204 |
| `GET /api/report-packs`, `GET /api/report-packs/:id` | any | Packs with their ordered `items: [{ position, report_code, report_name, params, available }]` |
| `POST /api/report-packs`, `PUT /api/report-packs/:id`, `DELETE …` | admin, operations, relationship_manager, fund_manager, compliance | Body `{ name, description?, active?, items: [{ report_code, params }] }`; `PUT` replaces the items in the order given. 400 with `details` paths like `items.1.params.top_n` |
| `POST /api/report-packs/:id/run` | admin, operations, relationship_manager, fund_manager, compliance (and every report's role) | Body `{ scope_kind, scope_id, output }`. `merged`: one PDF with every report for the coverage. `per_account`: one merged PDF per account in the coverage. 201 `{ output, runs: [{ id, file_name, coverage_label, account_id? }], run_ids }`; fetch the files from the library |
| `GET /api/report-schedules`, `GET …/:id` | admin, operations | Schedules with `report_name` or `pack_name`, `coverage_label`, `last_run_at`, `last_status` (`done`, `failed`, `retrying`), `last_error`, `next_run_at`, `attempts` |
| `GET /api/report-schedules/:id/runs` | admin, operations | The delivery log: `{ schedule_id, attempts, last_status, next_run_at, rows: [{ id, code, title, status, format, file_name, file_size, row_count, coverage_label, error, started_at, finished_at, duration_ms }], totals: { done, failed } }`, newest first, at most 200, without file bytes |
| `POST /api/report-schedules`, `PUT …/:id`, `DELETE …/:id` | admin, operations | Body `{ name, report_code \| report_pack_id, params?, scope_kind, scope_id, frequency, run_day, format, output, active }` |
| `POST /api/report-schedules/:id/pause`, `…/resume` | admin, operations | Sets `active`; a paused schedule has no `next_run_at` |
| `POST /api/report-schedules/run-due` | admin, operations | Runs every active schedule due now. `{ job_run_id, due, succeeded, failed, retrying, runs: [{ schedule_id, name, status, run_ids, error, attempt, retry_at, files?, failed_account_ids? }] }` (see "Retries") |

Errors follow the usual shape: 400 `validation` with one `details` entry per bad parameter, 403 when the
report is restricted to other roles, 404 for an unknown report, run, pack or schedule.

## Security

| Route | Roles | Coverage and ownership |
|---|---|---|
| `GET /reports`, `GET /reports/:code` | any | only reports the user's roles allow; firm-wide reports are left out for users limited to some clients |
| `POST` / `GET /reports/:code/run` | any, then the report's own `roles` | see below |
| `GET /reports/runs`, `GET /reports/runs/:id/download` | any | `mayOpenRun` |
| `DELETE /reports/runs/:id` | every role but viewer | `mayOpenRun` |
| `GET /report-packs`, `GET /report-packs/:id` | any | configuration, no client data |
| `POST /report-packs` | operations, relationship_manager, fund_manager, compliance | |
| `PUT` / `DELETE /report-packs/:id` | same | the pack's maker or an administrator (403 otherwise) |
| `POST /report-packs/:id/run` | same | every report's `roles`; coverage as for a run; at most 500 files per call |
| `GET /report-schedules`, `GET /report-schedules/:id` | operations | users limited to some clients see their own only (404 otherwise) |
| `POST /report-schedules` | operations | the report's `roles`, the coverage rules of a run, at most 100 schedules per user |
| `PUT` / `DELETE /report-schedules/:id`, `/pause`, `/resume` | operations | the schedule's owner or an administrator (403 otherwise) |
| `POST /report-schedules/run-due` | operations | users who see every client only |

- **Coverage of a run.** `resolveCoverage` cuts every selection down to the accounts the user may see. An
  account, owner or family group outside a restricted user's coverage is a 404 (it used to produce an empty
  report labelled with that client's name). A report with `coverage: false` is firm-wide and is refused
  (403) to users limited to some clients, unless its definition says `referenceData: true` (nothing in it
  belongs to a client outside the user's coverage: reference data, or the report filters by `user` itself).
- **Stored files.** Each `report_run` records `account_ids`, the accounts its figures are about (migration
  088; null for firm-wide reports and for files made before the column existed). `mayOpenRun`: the creator,
  or operations and administrators; and a user limited to some clients only while every one of those
  accounts is inside their coverage today. Anything else is a 404, in the list, the download and the delete.
- **Schedules.** A schedule runs as its owner (`run_as`, set from the session when it is created and never
  from a request). At each run the owner is read again: inactive means nothing is produced; the owner's
  roles and access rules of that moment decide what may run and which accounts it covers. Before it runs, a
  schedule is claimed by moving its `next_run_at` on, so two runners never produce it twice. Frequencies are
  daily at most.
- **Requests.** Only declared parameters, `scope_kind`, `scope_id`, `consolidate_by` and `format` are read
  from a run request; packs and schedules store only declared parameters, as typed values. `format` and
  `consolidate_by` are checked against their lists as own values (`constructor` is not a format).
- **Exports.** CSV cells go through `safeRows`; in XLSX numeric columns are written as numbers and all text
  through `safeCell`, never as formula objects. Files are sent with `downloadHeaders` (attachment, a
  `safeFileName` name, `nosniff`).
- **Errors.** A failed run or schedule shows our own messages only (`publicError`); the text of a database
  error stays in the server log.
- **Audit.** `create` / `update` / `pause` / `resume` / `delete` on `report_schedule`, `create` / `update`
  / `delete` on `report_pack`, `delete` on `report_run`, each in the transaction of the change. Running a
  report writes a `report_run` row; a run-due writes a `job_run` row.

## Behaviour to know

- **Validation happens before anything is stored.** A download with a bad parameter returns 400 and leaves
  no `report_run`. Scheduled runs that fail are stored with `status = 'failed'` and the error, packs included
  (one failed run per account file that could not be produced), so the delivery log shows every attempt.
- **Retries.** A scheduled run that fails unexpectedly (not one of our own refusals, such as an owner who may no
  longer run the report) is tried again after `report_schedule_retry_minutes` (30), at most
  `report_schedule_retries` (2) times, and never later than the schedule's next regular run (`retryPlan`). While it
  waits the schedule shows `last_status = 'retrying'` and `attempts`; success or giving up resets `attempts` to 0.
- **Packs with one file per account** run unattended keep going past an account whose file cannot be produced:
  the others are stored, the failure is recorded for that account, and the schedule counts as failed (or
  retrying) with a message naming how many accounts failed and the first reason. A retry produces only the
  accounts that failed (`report_schedule.retry_account_ids`, migration 112), so nobody gets a second copy. Run
  by hand (`POST /report-packs/:id/run`) a pack still stops at the first failure. Each account's reports are
  rendered and stored before the next account is worked on, so memory holds one account's file at a time; a
  merged pack holds the whole coverage's results until its single PDF is written.
- **Files are kept in the database** (`report_run.file`, `bytea`). Nothing prunes the library; delete runs
  from the screen or with the route.
- **Formats.** PDF: A4, landscape when any table has more than six columns; firm name (first `firm` row),
  title, period, coverage and generation time; ruled tables with right-aligned numerals; the column header is
  repeated after each page break; totals with a double rule; numbered footnotes; "Page n of m" and the
  `report_footer` parameter on every page. XLSX: one sheet per section (bold frozen header, typed cells,
  totals row, fitted widths) plus an "About" sheet. CSV: one file, sections one after another, each under a
  title row; values are plain (`1234567.50`, ISO dates) so the file can be read back by a program.
- **Number formats** (`format.js`): money 2 dp with Indian grouping (`12,34,567.50`), quantity up to 4 dp
  trimmed, price 2 to 4 dp, percent 2 dp with a `%` sign (values are already in percent), dates `12 Mar 2026`.
- **Schedules** fire at 01:00 UTC on the day they are due: `daily`; `weekly` on `run_day` 0 (Sunday) to 6;
  `monthly` on `run_day` 1 to 31, which falls on the last day of a shorter month; `quarterly` on that day of
  January, April, July and October. A schedule stores no dates: each run uses the report's defaults for the
  day it runs. It runs as the user who created it (`run_as`), with that user's coverage limits and roles; if
  that user is deactivated the run fails and says so. A schedule for a pack always produces PDF.
- **Timer.** `register` starts an in-process timer that calls run-due every five minutes, unless
  `process.env.VITEST` or `WC_DISABLE_SCHEDULER` is set. With several server processes, set
  `WC_DISABLE_SCHEDULER` on all but one. Each run-due call that finds something due (and every call through
  the route) records a `job_run` row named `report_schedules`.

## Exported functions

From `modules/reports/index.js` (or the file named).

```js
// runner.js
runReport(db, code, rawParams, user)        // -> the normalised result above. 400 / 403 / 404 as HttpError
resolveParams(db, def, raw)                 // -> validated params with defaults; throws 400 with details
coerceParam(param, raw)                     // -> { value } | { error }
catalogue(user)                             // -> [{ category, reports }] the user may run
resolvedDefaults(db)                        // -> { processing_date, month_start, fy_start, year_ago }
processingDate(db)                          // -> firm.processing_date, else today
consolidationGroups(db, accountIds, by)     // -> [{ key, label, accountIds }]
canRun(def, user)                           // role check for a definition
sectionsOf(rawResult)                       // raw run() output -> normalised sections
CONSOLIDATE_LEVELS, CATEGORY_ORDER, DATE_DEFAULTS, STANDARD_KEYS

// export/index.js
exportReport(result, format, ctx)           // -> Promise<Buffer>; format 'csv' | 'xlsx' | 'pdf'; PDF also takes an array of results
exportContext(db)                           // -> { firmName, footer } for the PDF
fileName(result, format, label?)            // -> 'holdings-statement_sample-family_2025-03-31.pdf'
renderCsv(result) / renderXlsx(result) / renderPdf(results, ctx)
pdfPageCount(buffer)                        // pages in a PDF made by renderPdf
FORMATS                                     // { csv: { ext, contentType }, xlsx, pdf }

// format.js
formatMoney(v) formatQuantity(v) formatPrice(v) formatPercent(v) formatInteger(v) formatDate(v) formatDateTime(v)
formatCell(value, type)                     // text for a cell by column type
plainCell(value, type)                      // the CSV form
groupIndian(digits) formatNumber(v, { minDp, maxDp }) labelledTotals(section) slug(text)

// store.js
generateRun(db, code, rawParams, format, user, { scheduleId?, packId?, recordFailure? })   // run + export + store -> { id, file_name, content_type, buffer, result }
generatePackRuns(db, packId, { scope_kind, scope_id, output }, user, { scheduleId? })      // -> [{ id, file_name, coverage_label, account_id? }]
listRuns(db, filters, user) getRun(db, id, user) deleteRun(db, id, user) seesAllRuns(user)
listPacks(db) getPack(db, id) savePack(db, id | null, { name, description, active, items }, user)   // savePack inside withTx
validatePackItems(db, items, user)

// schedule.js
nextRunAt({ frequency, run_day }, after = new Date())   // -> Date, strictly after `after` (pure)
firesOn(schedule, day)                                  // does it fire on this UTC day (pure)
runDueSchedules(db, now = new Date(), user = null)      // what the route and the timer call
startScheduler(db, { intervalMs, log }) stopScheduler()
FREQUENCIES, RUN_HOUR_UTC

// bond.js (pure)
yieldToMaturity({ price, face, couponRate, frequency, settle, maturity, redemption?, issue? })   // -> '7.7412' (percent) | null
couponDates({ maturity, frequency, after, until })                                              // -> ['2025-07-01', ...]
projectCashFlows({ security, quantity, schedule, after, until, unitPrincipal? })                // -> [{ date, kind, amount }]

// definitions/appraisal.js
positionLines(db, accountIds, asOf)   // holdings plus cash, other assets, payables: rows whose `value` adds up to net value
mergeBySecurity(rows)                 // one line per security across accounts
```

## Core reports

| Category | Code | Parameters | Notes |
|---|---|---|---|
| Appraisal | `holdings` | `as_of` | Per account and security, with a cash line; weights are of net value and add up to 100 |
| | `portfolio-appraisal` | `as_of`, `group_by` (`asset_class`, `security_type`, `sector`) | One table with a heading and a subtotal per group; the same security in several accounts is one line |
| | `diversification` | `as_of` | Sections by asset class and by sector |
| | `portfolio-summary` | `as_of` | One line per account |
| | `top-holdings` | `as_of`, `top_n` | Cash is not ranked but is part of the weight base |
| | `whole-wealth` | `as_of` | Adds `held_away_asset` rows (valued on or before the date) of the owners in the coverage |
| | `client-statement` | `from`, `to`, `transactions`, `lots`, `performance` | The client's statement for a period in one document: movement of value (opening + capital in − capital out + realized gains + income − tax deducted − fees and expenses + change in unrealized gains and accruals = closing), holdings, allocation, transactions, realized and unrealized gains, income, fees and expenses, returns against the benchmark, and the firm's closing note (parameter `client_statement_disclaimer`). Every section is built from the same books as the single reports and agrees with them (tested) |
| | `allocation-by-classification` | `as_of`, `dimension_id`, `detail` | Weights by any classification dimension, using the value in force on the date |
| | `concentration` | `as_of`, `top_n` (20), `limit_pct` (10) | Holdings ranked by weight with a running total, those above the limit flagged, and concentration measures (`concentrationMeasures`) |
| | `settled-holdings` | `as_of`, `unsettled_only` | Trade-date holdings and cash next to settled ones: quantities to receive or deliver, money to come in or go out |
| Accounting | `transaction-statement` | `from` (month start), `to`, `family`, `type` | Posted transactions only |
| | `bank-book` | `from` (month start), `to` | One section per account with opening and closing balance |
| | `security-ledger` | `from`, `to`, `security_id` | |
| | `capital-register` | `from`, `to` | |
| | `open-lots` | `as_of` | |
| | `trial-balance` | `as_of` | |
| | `trial-balance-movement` | `from`, `to` | Opening, debits, credits and closing per ledger account; each pair of columns balances |
| | `general-ledger` | `from` (month start), `to`, `ledger` | Entries with a running balance that ends on the trial balance figure |
| | `profit-loss` | `from`, `to` | |
| | `balance-sheet` | `as_of` | Investments at cost, market value in a footnote |
| | `brokerage-summary` | `from`, `to` | By `txn.broker_id`; purchases and sales that moved cash |
| | `corporate-benefits` | `from`, `to` | Dividends and interest on securities, plus any transaction of the corporate action family or with `source = 'corporate_action'` (signed quantity) |
| Income and gains | `capital-gains` | `from` (financial year start), `to` | Sections Short term, Long term, Summary |
| | `dividend-statement`, `interest-statement` | `from`, `to` | |
| | `expense-statement` | `from`, `to` | With a summary by kind |
| | `tds-summary` | `from`, `to` | Tax deducted on income plus `TDS` transactions |
| | `capital-gains-tax-statement` | `from` (financial year start), `to`, `detail` (`lots`, `summary`) | Realized gains by financial year (April to March), asset class and term; by the five advance-tax periods of a year; by security; and every lot. Each view adds up to the same totals; the short or long term of a closure is the one the posting engine stored (`termOf`) |
| | `income-statement` | `from`, `to`, `basis` (`receipt`, `accrual`) | By security with tax deducted. Accrual = received + accrued and unreceived at the end − accrued at the start |
| | `lots-turning-long-term` | `as_of`, `days` (90) | "Long term on" is `longTermOn` of the shared holding-period rule (`transactions/README.md`); lots that are never long term are left out, and a note says which periods apply |
| Fixed income | `fixed-income-portfolio` | `as_of` | Debt, deposit and discounted holdings with yield to maturity |
| | `maturity-ladder` | `as_of` | Buckets by maturity year |
| | `projected-cash-flows` | `as_of` | Next 12 months, from `debt_schedule` when recorded, else from coupon terms |
| Management | `aum` | `as_of`, `by` (`strategy`, `relationship_manager`, `distributor`, `service_type`) | Roles: operations, fund_manager, relationship_manager, compliance (all Management reports) |
| | `top-clients` | `as_of`, `level` (`family_group`, `owner`, `account`), `top_n` | |
| | `new-accounts-flows` | `from` (month start), `to` | |
| | `client-master` | `status` | |
| | `account-anniversaries` | `as_of`, `days` (30) | Inception anniversaries of active and suspended accounts |
| Operations | `missing-prices` | `as_of` | `findStalePrices` limited to securities held in the coverage |
| | `negative-cash` | `as_of` | |
| | `reversed-transactions` | `from` (month start), `to` | Roles: operations, checker, compliance. Reason and user from `audit_log` |

All except `bank-book`, `security-ledger`, `capital-register`, `portfolio-summary`, `whole-wealth`,
`brokerage-summary`, `corporate-benefits`, the Management reports and the Operations reports are `splittable`.

## Known limits

- Yield to maturity is for plain fixed-coupon instruments: it takes the price as clean, ignores call and put
  dates, floating rates and day-count conventions other than actual days in the coupon period, and uses cost
  per unit when a holding has no price.
- `debt_schedule.amount` is read as an amount per unit held; a coupon row without an amount pays
  face x rate / frequency. Projected cash flows are before tax.
- Excel cells are numbers, so figures beyond 15 significant digits lose precision there (PDF and CSV do not).
  XLSX uses the `#,##0.00` number format; grouping then follows the reader's Excel settings rather than
  Indian grouping.
- PDFs use the built-in Helvetica, which covers Latin-1 only: other characters are replaced (a rupee sign
  becomes "Rs", anything else "?"). Long text is cut to the column width with "...".
- A report runs in the request that asked for it; there is no queue. A very large firm-wide run holds the
  request open, and a per-account pack runs the accounts one after another.
- `per_account` produces separate files, not a zip (no zip library is installed).
- No e-mail delivery and no password-protected output yet.
- The scheduler has no missed-run catch-up beyond one run: after downtime a schedule runs once, then moves
  to its next date.

## Tests

```
WC_TEST_DB=wealthcortex_test_reports WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,reports WC_MIGRATION_PREFIXES=00,06 npx vitest run src/modules/reports
```
