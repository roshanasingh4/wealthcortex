# parallel-run: compare with another system

Load a book exported from another system together with that system's reported results, recompute
everything here with the production code, and compare figure by figure with a likely cause for each
difference. Built so that the comparison of a real, anonymised portfolio is one afternoon's work.
Anonymise the exports first: `docs/anonymising-exports.md`.

Files: `tabular.js` (reading exports), `datasets.js` (what can be loaded, wording maps),
`workspace.js` (the isolated schema), `load.js` (building the book), `compare.js` (comparison and
cause inference), `service.js`, `index.js` (routes). Tables: migration 099.

## Isolation guarantee

Each run works in a PostgreSQL schema of its own, `prw_<run id>`, built from the same migration
files the live database has applied (about 0.2 s). Every statement of a run goes through
`withWorkspace(schema, fn)`, which opens a transaction and sets its `search_path` to that schema
only. So:

- the book's accounts, securities, prices, transactions, lots and daily values exist **only** in the
  workspace; no row is written to a live table;
- nothing else in the application names a `prw_` schema, so workspace accounts cannot appear in
  firm AUM, dashboards, fee runs, regulatory output, reports or coverage. There is no flag that a
  query could forget to filter on;
- the workspace cannot see live data either;
- `withWorkspace` refuses any schema name that is not `prw_<digits>`.

The price of this is that the ordinary screens cannot show a workspace account; the module's own
drill-down does. The database user needs `CREATE` on the database (it already runs migrations).
What is stored in `public`: the run, its parsed files (`parallel_run_file.records`, the other
system's rows as loaded), the results and the sign-offs. Deleting a run drops its schema and files.

Tested in `parallel-run.test.js` ("isolation"): row counts of ten live tables, the firm coverage and
the firm valuation are identical before and after a run, and the workspace sees none of the live rows.

## What can be loaded

CSV or XLSX, at most 10 MB and 50,000 rows a file. `GET /api/parallel-runs/meta` lists the fields.

| Dataset | Kind | Contents |
|---|---|---|
| `securities` | book | optional: type, face value, coupon rate and frequency, day count, issue and maturity dates. Securities not listed are created as listed equity |
| `positions` | book | opening holdings, one row per lot where available (acquisition date, quantity, cost or cost per unit) |
| `cash` | book | opening cash per account |
| `transactions` | book | full history: date, settlement date, type, security, quantity, price, amount, brokerage, taxes, other charges, accrued interest, net amount |
| `prices` | book | closing prices |
| `ref_holdings` | reference | quantity, cost, price, market value, unrealised gain, accrued income as of a date |
| `ref_realised` | reference | realised gains: totals per period (short, long or total) or one row per sale |
| `ref_cash` | reference | cash balance as of a date |
| `ref_returns` | reference | TWR and/or XIRR in percent for a period |
| `ref_fees` | reference | fees charged for a period |
| `ref_nav` | reference | net assets, units, NAV per unit |

Reading tolerates: title lines above the headings (the heading row is the one among the first 40
with the most recognised headings, or `options.header_row`), blank lines, heading rows repeated down
the file, total and subtotal rows, rows with none of the identifying fields, Indian and Western
thousands separators, negatives in brackets or with a trailing minus, `Dr`/`Cr`, currency marks,
`dd/mm/yyyy`, `dd-Mon-yyyy`, ISO dates and Excel serial dates. Each file reports rows skipped (with
the reason) and cells it could not read; a row with an unreadable cell is left out and listed.

Columns are matched to fields by heading synonyms; an explicit `mapping` (`{ field: heading }`)
overrides, and can be saved as a named profile per dataset. Transaction wording is mapped to
transaction types by `mapTxnType` (for example "Purchase", "Bonus shares", "Capital infusion");
wording it does not know is reported with `unmapped_type` and can be mapped in
`settings.type_map`.

How the book is built (`loadBook`): one account per account code; opening positions as `SEC_IN`
with `cost_override` and `acquired_date`; opening cash as `DEPOSIT`; transactions through
`postTransactions` per account, falling back to one at a time in date order when the batch is
refused so that only the rows at fault are left out (each is reported with the posting service's
own message); prices; then `accrueInterest` for bonds and deposits. A corporate action must be in
the transactions (a bonus as a securities-in row at nil cost); the corporate-action module is not
run in the workspace.

## Comparison

Figures: quantity, cost, market value, unrealised gain, accrued income (per account, security and
date); cash; realised gain in total, short term and long term (per account and period, per security
when the file gives one); TWR and XIRR; fees charged; net assets and NAV per unit.

Tolerances per figure, absolute and relative; a figure matches when the difference is within either.
Defaults: quantity 0.0005; money 1.00 or 0.001%; returns 0.01 percentage points; NAV per unit
0.0001. Set per run in `tolerances`.

Each difference gets a likely cause **only when the data supports it**; otherwise it is
`unexplained`, with a hint. How each cause is established:

| Cause | Evidence required |
|---|---|
| `lot_method_differs` | replaying the pair under another lot method gives the reference cost or gain |
| `charges_in_cost` | replaying without brokerage, taxes or both gives the reference figure |
| `corporate_action_not_applied` | the two quantities stand in an exact simple bonus or split ratio and the transactions have no corporate action for the security (or have one the reference lacks) |
| `trade_vs_settlement_date` | quantity or cash by settlement date equals the reference, with the unsettled trades named; or the difference is exactly one later-dated transaction |
| `missing_transaction` | rows the posting service refused for that account and security; or the difference is exactly one transaction |
| `price_difference`, `price_missing` | the reference price (given, or market value ÷ quantity) differs from the price used; names the date whose loaded price equals it, and how stale the price used is |
| `accrued_in_market_value` | reference market value = ours + accrued income |
| `day_count_convention`, `accrual_day_boundary` | interest from the last coupon date under another convention, or to a day more or less, equals the reference |
| `holding_period_rule` | total gain agrees and the split agrees under a day count or another threshold; else lots within a week of the threshold or nil-cost lots are named |
| `grandfathering_not_applied` | equity lots acquired before 1 Feb 2018 are among those sold |
| `return_method` | the reference equals the cumulative, annualised, before-expenses, shifted-period, modified Dietz or XIRR variant |
| `fee_tax_basis`, `fee_basis` | the reference equals fees before tax; or, with `settings.fee_rate_pct`, the rate on the average daily, period-end, opening or month-end value |
| `rounding` | within a paisa per lot, or prices agree to two decimals |
| `follows_*` | a derived figure whose parent differs (gain from cost, cost from quantity, return or NAV from valuation) |

Period convention for returns: the file's "from" is taken as the first day of the period (the
computation starts at the close of the day before) unless `settings.returns_from_is_close`.

Re-running rebuilds the workspace from nothing, so correcting a file and running again equals a
fresh run. Any change to files, settings or tolerances marks the last comparison `stale`.

Sign-off: a comment, a comparison of the current data, a role of checker or admin, and a person
other than the one who ran it (unless `allow_self_approval`). A sign-off stores the summary it was
given for and is marked `superseded` when the data changes and the comparison is run again. A
signed-off run cannot be deleted.

## Routes

All need a firm-wide user. Read: admin, operations, checker, compliance. Write: admin, operations.

| Route | Result |
|---|---|
| `GET /api/parallel-runs/meta` | datasets and fields, figures and default tolerances, causes, lot methods, transaction types |
| `GET /api/parallel-runs`, `POST`, `GET /:id`, `PUT /:id`, `DELETE /:id` | runs. `GET /:id` adds `files`, `signoffs`, `issues`, `summary`, `effective_tolerances`, `stale` |
| `POST /api/parallel-runs/inspect` (multipart `file`, `dataset`, `mapping`, `options`, `profile_id`) | how the file would be read; stores nothing |
| `POST /api/parallel-runs/:id/files` (same, plus `replace`), `DELETE /:id/files/:fileId` | load or remove a file |
| `GET`/`POST /api/parallel-runs/profiles`, `DELETE /profiles/:id` | saved column mappings |
| `POST /api/parallel-runs/:id/run` | build the workspace, compute, compare |
| `GET /api/parallel-runs/:id/results?status&metric&cause&account&q&page&pageSize` | results, differences first |
| `GET /api/parallel-runs/:id/results/:resultId` | both sides: the reference file rows, and the lots, transactions, closures or daily values behind the computed figure |
| `GET /api/parallel-runs/:id/export?format=csv\|xlsx` | the comparison as a download, cells passed through `lib/safeCell.js` |
| `POST /api/parallel-runs/:id/sign-off` `{ comment }` | admin, checker |

Exported: everything in `service.js`, `compareBook`, `summarise`, `METRICS`, `CAUSES`,
`withWorkspace`, `createWorkspace`, `dropWorkspace`, `schemaName`.

## Limits

- One currency. Derivatives load, but margin and mark-to-market conventions will differ.
- Fees are compared as the fee transactions in the history; the fee engine is not run in the
  workspace. With a rate in the settings the common bases are tested as explanations.
- NAV per unit is net assets over the units the reference gives; unit transactions are not loaded.
- Security identity across files is the ISIN when given, else the exact name (case and spacing
  ignored). The same security named differently in two files becomes two securities.
- A workspace stays until its run is deleted. Parsed files hold the other system's rows as loaded:
  load anonymised exports.
- The run executes inside the request (seconds for a few thousand transactions). A very large book
  may need a longer `REQUEST_TIMEOUT_MS`.
