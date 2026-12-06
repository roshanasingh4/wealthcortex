# imports: the import framework

One way to load a file: read it, map its headings to a template, validate every row, show the
errors per row, hold the batch for approval, post it, and undo a posted batch.

Files: `parse.js` (pure value and heading parsing), `files.js` (CSV and XLSX readers),
`lookups.js` (codes resolved in bulk), `service.js` (batches and their lifecycle),
`templates/` (`registry.js` plus one file per group of templates), `index.js` (routes, the
batch register report; re-exports everything below), `testkit.js` (helpers for tests that drive
the routes).

Tables (migration 030): `import_template`, `import_mapping`, `import_batch`, `import_row`. Migration 111 adds
`import_mapping.version`, `import_mapping_version`, `import_batch.mapping_id / mapping_name / mapping_version`
and `import_row.business_key`.

## Lifecycle

```
upload ──► validated ──► pending_approval ──► approved ──► posting ──► posted ──► deleted
              │  ▲              │                 │            │
              │  └ correct rows │ reject          │ reject     └► failed (nothing saved; post again)
              └────────────────►┴────────────────►┴► rejected
   (any status before posting can be discarded with `delete` ──► deleted)
```

- **Upload** parses and validates every row and stores them. Nothing is posted.
- **Approval** is per template: `import_template.options.requires_approval` (true for
  transactions, masters and corporate actions; false for prices, benchmark values and
  statements). The value in force at upload is copied to `import_batch.options`. When it is
  false a validated batch can be posted directly; `submit` is then optional and has no effect
  on posting.
- **Approve / reject** need role `checker` (or `admin`) and cannot be done by the uploader,
  unless the `allow_self_approval` parameter is true. Reject needs a reason.
- **Post** processes the valid rows, each inside its own savepoint: a row that fails becomes
  an `error` row with the reason and the rest carry on. The batch ends `posted` with counts.
  It records a `job_run` named `import_post` (`params.batch_id`, `summary.posted/skipped/errors`).
  Posting runs inside the HTTP request.
- **Delete** before posting only discards the batch. For a posted batch it undoes every posted
  row and is all or nothing: if any row cannot be undone, nothing is changed and the 422 lists
  those rows in `details` (`{ path: 'row 12', message, row_no }`).
  - transaction templates: `reverseTransaction` for each, latest trade date first;
  - prices and benchmark values: created rows are deleted, replaced ones get their old value back
    (for a price both the close and the settlement price as they were);
  - masters: created records are deleted (refused when something refers to them), updated
    ones get the changed fields back;
  - corporate actions: drafts are deleted; refused once a draft has moved on.
- **The same file twice**: a unique index on `(template_code, file_hash)` covers batches that
  are not `deleted`, `rejected` or `failed`. A second upload is a 409 naming the earlier batch.
  An `admin` can send `options.force = true`; the batch is then stored with `forced = true`.
- Rows can be corrected only while the batch is `uploaded` or `validated`.
- **The same row twice** (`flagDuplicates` in `service.js`): a template may declare `businessKey(parsed)`, an
  array of the values that make a row what it is, and optionally a `keySpace` shared with other templates.
  Validation hashes it into `import_row.business_key` (text without case, numbers by value) and adds a
  **warning** to a row whose key was already posted by another batch ("Looks the same as row 3 of batch
  12 ...") or appears earlier in the same file. The entry is `{ path: '', message, warning: true,
  duplicate: true, duplicate_of: { batch_id, row_no } }`; the row stays valid and is posted like any other
  unless somebody corrects or the batch is discarded: two identical trades on one day do happen, so a person
  decides. `GET /batches/:id` counts them as `duplicate_rows` and `GET /batches/:id/rows?duplicates=1` lists
  them. Rows with errors have no key. The five transaction templates share the key space `transaction`
  (account, type, security, trade date, quantity, price, gross and net amount) and leave out rows that carry
  an external reference, which is how those are recognised (the same reference again is skipped at posting).
  One query per validated batch; none for templates without a key.
- **Saved mappings have versions.** Saving a changed mapping under an existing name, or changing it with
  `PUT`, adds 1 to `import_mapping.version` and keeps a copy of every version in `import_mapping_version`
  (a rename or an unchanged save is not a new version; deleting a mapping keeps its versions). A batch
  uploaded with `mapping_id` records `mapping_id`, `mapping_name` and `mapping_version`; when a `mapping`
  sent with it differs from the saved one for a heading both name, `options.mapping_adjusted` is true.

Row statuses: `valid`, `error`, `posted`, `skipped` (reason in `errors`), `deleted`.
`import_row.errors` is `[{ path, message, warning? }]`; `path` is a template column key, or
`''` when the problem is not about one column. An entry with `warning: true` does not make the
row an error (used for "this reference is already in the books; the row will be skipped").
`import_row.created_ref` is `{ entity, id, action?: 'created' | 'updated', before? }`.

## File reading and parsing

- CSV: delimiter detected among comma, semicolon, tab and pipe on the first non-empty line
  (quotes respected), BOM stripped, quoted fields, short rows tolerated. UTF-8 is assumed.
- XLSX: the first sheet, or `options.sheet` by name. Dates, numbers and formula results are
  turned into text. Old `.xls` is refused with a message.
- The first non-empty row is the heading row. Blank headings become `Column N`, repeated ones
  get ` (2)`. Blank rows are skipped. `row_no` is the spreadsheet row (headings = 1).
- Headings match a column by key, label or alias, ignoring case, spaces and punctuation; a
  column takes the first heading that matches. An explicit mapping (`mapping` in the request,
  or a saved one by `mapping_id`) wins; a heading mapped to `''` is left out on purpose.
  Required columns with no heading are a 400 that lists them, and nothing is stored.
- Dates: `YYYY-MM-DD`, `YYYY/MM/DD`, `DD/MM/YYYY`, `DD-MM-YYYY`, `DD.MM.YYYY`, `DD-Mon-YYYY`
  (also `DD Mon YYYY` and full month names), Excel serials. Day is always before month.
  Two-digit years are refused.
- Numbers: Indian and Western thousands separators, `(1,500.00)` and a trailing minus for
  negatives, trailing `Dr` (negative) / `Cr` (positive), a percent sign (the figure is kept as
  written), a leading currency mark, exponent notation. A decimal comma is not accepted.
- Booleans: `y/n/yes/no/true/false/1/0`.
- Codes are resolved with one query per referenced table per batch (`lookups.js`), without
  regard to case. A security column accepts a code or an ISIN (the code wins; an ISIN shared
  by two securities is an error). Users with `user_scope` rows cannot use the import routes at
  all (see Security); called directly, the service still marks rows for accounts outside the
  user's coverage as errors.

## System templates

| Code | Target | Posts as |
|---|---|---|
| `prices` | price | `setPrice`, source `import` unless the file gives one. Optional `settle` column (settlement price of a futures or options contract; left empty, a stored settlement price is kept). The feeds module loads the derivatives bhavcopy through it |
| `benchmark_values` | benchmark_value | upsert on (benchmark, date) |
| `transactions` | transaction | `postTransaction`, `source: 'import'`, `batch_id`; rows sorted by trade date then row number |
| `opening_holdings` | transaction | `SEC_IN` with `cost_override` = total cost and `acquired_date` |
| `opening_cash` | transaction | `DEPOSIT` (a negative amount: `WITHDRAWAL`) |
| `transactions` (levies) | transaction | Optional columns `stt`, `stamp_duty` and `gst` are parts of `taxes`: with no total on the row the taxes are their sum, with one it must cover them (the rest is other levies). A heading "Stamp duty" maps to `stamp_duty`, no longer to other charges. `stt_treatment` (`cost` or `expense`, also read from "Tax treatment") books the row's transaction tax into the lot's cost or as an expense; empty means the account's own setting, and a treatment on a row with no tax is refused |
| `dividends_interest` | transaction | `DIVIDEND` / `INTEREST`; amount is gross, `tds` goes to `taxes` |
| `capital_flows` | transaction | `DEPOSIT` for amount in, `WITHDRAWAL` for amount out |
| `corporate_actions` | corporate_action | draft rows in `corporate_action`, only if that table exists |
| `securities` | master | upsert by code |
| `family_groups`, `owners`, `accounts` | master | upsert by code; parents by code |
| `account_banks` | master | upsert by (account, bank account number) |
| `account_custody` | master | upsert by (account, client id) |

The reconciliation module adds `custodian_holdings`, `bank_balances` and
`custodian_transactions` (target `statement`, never posted). The orders module adds `executions` (target `deal`):
broker fills against sent blocks, each entered, allocated and posted as a deal (see the orders README).

Behaviour worth knowing:

- **Transaction templates** check the account (approved, active, date not before inception)
  and the security (approved, active), then do a **dry run** at validation: every valid row is
  posted in date order inside a savepoint that is rolled back, so rules that depend on the
  books (selling more than is held, net amount not agreeing, a type that cannot carry charges)
  are reported before approval. `options.dry_run = false` at upload turns it off. Correcting a
  single row does not repeat the dry run; use `validate` for that.
- A row whose `external_ref` already exists on a posted transaction of the account is
  **skipped**, not an error. Quantities and gross amounts are taken without their sign (the
  type says the direction).
- **Masters** are validated with the resource definition the CRUD screens use: `parseBody`
  plus the resource's `beforeSave` (so `validateSecurity` with its family rules, the account
  rules, the single-default rule for banks and custody). A blank cell leaves the field alone:
  defaults apply to a new record, the stored value stays on an update. A code that appears
  twice in one file is an error on the later row.
- Records with maker-checker are saved **approved** when the batch was approved
  (`approved_by` = the batch's approver) and `pending` otherwise.
- A new **account** in an approved batch goes through `activateOnApproval`: with an inception
  date it becomes `active` on that date with an `account_status_history` row; without one it
  stays `pending`. A joint account with no holders fails at posting with that rule's message.
- In `securities`, the security type may be left blank when the detailed type is given.
- `corporate_actions` reports "not available" (422 on upload, `available: false` in the
  template list) while `to_regclass('public.corporate_action')` is null (the check is
  `corporateActionsProbe.tableExists` in `templates/corporateActions.js`, which tests stub to
  simulate a system without that module). Drafts are created with `approval_status = 'pending'`. When the table exists
  it writes each value to the first matching column the table has (`kind` / `action_type` /
  `type`, `pay_date` / `payment_date` / `effective_date`, `amount` / `amount_per_unit` /
  `rate`, ...) and sets `status = 'draft'`, `source = 'import'`, `batch_id` where present.

## Routes

All under `/api/imports`. Reads need any signed-in user; writes need `admin` or `operations`
unless noted.

| Route | Result |
|---|---|
| `GET /templates` | `[{ code, name, target, description, columns, options, requires_approval, postable, system, available, unavailable_reason }]` |
| `GET /templates/:code/sample.csv` | the headings and one row of examples |
| `GET /mappings?template_code=` | saved mappings |
| `POST /mappings` `{ template_code, name, mapping }` | 201; the same name again replaces it |
| `PUT /mappings/:id` `{ name?, mapping? }`, `DELETE /mappings/:id` | |
| `GET /mappings/:id/versions` | `{ id, template_code, name, version, versions: [{ version, name, mapping, saved_at, saved_by, batches }] }`, newest first |
| `POST /inspect` (multipart: `file`, `template_code`, `mapping?`, `mapping_id?`, `options?`) | `{ headers, row_count, sample (5 rows), columns, mapping, missing_required, unmapped_headers, duplicate_of, unavailable_reason }`; stores nothing |
| `POST /batches` (multipart, same fields; 10 MB) | 201 with the batch as `GET /batches/:id` returns it. `options`: `{ sheet, delimiter, dry_run, force }` |
| `GET /batches?template_code=&target=&status=&uploaded_by=&from=&to=&q=&page=&pageSize=` | `{ rows, total, page, pageSize }`, newest first; deleted batches only with `status=deleted` or `include_deleted=1` |
| `GET /batches/:id` | the batch with names (`uploaded_by_name`, ...), `template_name`, `template_target`, `requires_approval`, `postable`, `columns`, `first_errors` (20 rows) |
| `GET /batches/:id/rows?status=&duplicates=&page=&pageSize=` | `{ rows, total, page, pageSize }`; `status` may be a comma-separated list; `duplicates=1` keeps the rows flagged as a possible second copy |
| `PUT /rows/:id` `{ values: { column key: text } }` | `{ row, batch }` after validating that row again |
| `POST /batches/:id/validate` | validates every row again |
| `POST /batches/:id/submit` | `validated → pending_approval` |
| `POST /batches/:id/approve` | `checker`; not the uploader |
| `POST /batches/:id/reject` `{ reason }` | `checker`; not the uploader |
| `POST /batches/:id/post` | posts; the batch with final counts |
| `POST /batches/:id/delete` `{ reason? }` | a batch that was never posted is discarded at once (adds `undone: 0`). A posted batch needs `reason` and a second approver: 202 with the batch as it stands plus `pending_approval: true` and `action_request`; it is undone when a different checker or administrator approves at `POST /api/action-requests/:id/approve` (`result` is the deleted batch with `undone`) |
| `GET /batches/:id/errors.csv` | the error rows as they were in the file plus an `Errors` column |

Report (`registerReport`, category Operations): `import-batch-register`.

## Exported functions

From `modules/imports/index.js` (or the file named). `db` is a transaction client from `withTx`
unless marked *(pool ok)*.

```js
// service.js
inspectFile(db, { template_code, file_name, buffer, mapping?, mapping_id?, options? })   // (pool ok)
createBatch(db, { template_code, file_name, buffer, mapping?, mapping_id?, options? }, user)  // -> import_batch row, status 'validated'
revalidateBatch(db, batchId, user)          // -> batch
updateRow(db, rowId, values, user)          // -> { row, batch }
submitBatch(db, batchId, user)              // -> batch
approveBatch(db, batchId, user)             // -> batch
rejectBatch(db, batchId, reason, user)      // -> batch
postBatch(batchId, user)                    // -> batch. Opens its own transactions and writes the job_run; do not call inside withTx
postBatchRows(db, batchId, user)            // the posting itself, for a batch already set to 'posting'
deleteBatch(db, batchId, user, { unpostedOnly? })   // -> batch + { undone }. Does not ask for a second approver (the route does, kind
                                            // `import_batch_delete` in lib/secondApproval.js); unpostedOnly: 409 for a posted batch
getBatch(db, id, user?)                         // (pool ok) batch with names, columns, first_errors; 404
listBatches(db, filters)                    // (pool ok)
listRows(db, batchId, { status, page, pageSize }, user?)   // (pool ok) with `user`, identifiers are masked unless they load or approve batches
errorsCsv(db, batchId, user?)               // (pool ok) -> CSV text, formula-safe; masking as listRows
listTemplates(db)                           // (pool ok)
requiresApproval(db, handler)               // (pool ok) -> boolean
sampleCsv(code)                             // -> CSV text
businessKeyOf(handler, row)                 // -> 40 hex characters, or null (no key declared, a reference, or errors)
listMappingVersions(db, mappingId)          // (pool ok) -> the mapping with every version it has had; 404
listMappings(db, templateCode?)  saveMapping(db, { template_code, name, mapping }, user)
updateMapping(db, id, { name?, mapping? }, user)  deleteMapping(db, id, user)       // (pool ok)
validateRows(ctx, rows, { single })         // the validation pass, in place
describeError(err)                          // -> [{ path, message }] for any thrown error
syncTemplates(db)                           // writes handler columns to import_template (run at startup)

// parse.js (pure)
parseDate(v) parseNumber(v) parseInteger(v) parseBoolean(v) parseChoice(v, options) parseValue(column, v)
excelSerialToDate(n) normalizeHeader(s)
matchHeaders(headers, columns, explicit?)   // -> { mapping, missing_required, unmapped_headers }
ParseError                                  // thrown by the parsers; null means a blank cell

// files.js
detectDelimiter(text) readCsv(bufferOrText, { delimiter }) readXlsx(buffer, { sheet }) readFile(buffer, fileName, options)
// -> { headers, rows: [{ row_no, raw: { heading: text } }] }

// templates/registry.js
registerTemplate(handler) getTemplate(code) allTemplates() col(key, label, type, extra) req(key, label, type, extra)
```

## Security

Roles (admin always passes; the guard runs before anything is read from the request):

| Route | Roles |
|---|---|
| `GET /imports/templates`, `GET /imports/templates/:code/sample.csv` | any signed-in user |
| `GET /imports/mappings`, `GET /imports/mappings/:id/versions`, `GET /imports/batches`, `/batches/:id`, `/batches/:id/rows`, `/batches/:id/errors.csv` | any role, but only users who see every client |
| `POST /imports/inspect`, `POST /imports/batches`, `PUT /imports/rows/:id`, `POST/PUT/DELETE /imports/mappings`, `POST /batches/:id/validate`, `submit`, `post`, `delete` | operations |
| `POST /batches/:id/approve`, `reject` | checker |

- **Coverage.** Every route except the two template routes carries `requireUnrestricted`: a user whose
  access is limited to some clients (`user_scope`) gets 403. A file holds many clients' rows next to
  firm-wide masters, prices and statements; its validation messages say which codes, bank account numbers
  and custody ids exist; its duplicate check names other people's files. None of that can be cut down to
  one client.
- **Maker-checker.** `approve` and `reject` lock the batch row, check its status, and then refuse anyone
  who uploaded the batch or corrected one of its rows (from the audit trail: `upload` and `update_row`),
  whatever roles they hold, unless the firm switched `allow_self_approval` on (`mayDecideOn`).
- **Uploads.** One file of at most 10 MB (413 beyond that), held in memory; at most 8 text fields of 64 KB
  each. The content decides the type: a workbook must be a zip, a CSV must be plain text, anything else is
  a 400 whatever the file is called. Before a workbook reaches exceljs its zip container is checked by
  `inspectXlsxContainer`: every entry is inflated with a hard output limit, so the 100 MB total is measured
  on what the data really expands to, not on what the zip headers claim; more than 2,000 entries, Zip64,
  encryption and unknown compression methods are refused, and so is a sheet with more than 50,000 rows or
  2,000,000 cells. CSV and XLSX alike: at most 50,000 data rows, 200 columns, 2,000 characters in a cell
  (`FILE_LIMITS` in `files.js`). What is not bounded: exceljs still builds the whole workbook (up to those
  limits) in memory.
- **Fields.** `mapping` and `options` must each be one flat JSON object; keys `__proto__`, `constructor`
  and `prototype` are refused. Of `options` only `sheet`, `delimiter`, `dry_run` and `force` are kept.
  Headings named like a built-in object property get " (column)" appended. File names are stored through
  `safeFileName`.
- **Exports.** `errors.csv` and the sample files are sent as attachments with `nosniff`. Every cell of
  `errors.csv` goes through `safeRows`, so text starting with `= + - @`, tab or CR gets a leading
  apostrophe and plain numbers (negative ones too) stay as they are.
- **Identifiers.** Tax ids, dates of birth, bank account numbers, custody client ids and KYC references
  in rows, `first_errors` and `errors.csv` are shown in full to operations, checkers and administrators
  and masked for everyone else.
- **Parsers.** Dates longer than 40 characters and numbers longer than 60 are refused before any pattern
  runs; exponents beyond e+/-30 are refused; error messages repeat at most 60 characters of the cell.
- **Audit.** `upload`, `update_row` (before and after of the corrected fields), `revalidate`, `submit`,
  `approve`, `reject`, `post`, `post_failed`, `delete` on `import_batch`; `save`, `update`, `delete` on
  `import_mapping`. Each is written in the transaction of the change, with the acting user.

### Second approver for deleting posted data

Deleting a posted batch reverses everything it posted, so one person cannot do it alone (`lib/secondApproval.js`,
kind `import_batch_delete`, target `import_batch`, registered in `index.js`). An operations user asks with a reason;
a different checker or administrator approves, and `deleteBatch` runs inside the approval's transaction as the
approver. The person who asked can withdraw the request and can never approve it. One open request per batch (409).
If a row can no longer be undone when the request is approved, nothing is changed, the approver gets the 422 that
lists the rows, and the request is closed as `stale`. Requests about batches span the firm: like every import
route they are not shown to, and cannot be decided by, a user limited to some clients. Discarding a batch that was
never posted stays a single step. While the admin-only parameter `second_approval_required` is `false` the route
deletes at once. `testkit.js` has `removeBatch(maker, checker, batchId)` for tests.

## Adding a template

Call `registerTemplate` from your module (see the comment at the top of
`templates/registry.js` for every hook) and insert a row for it in `import_template` from your
own migration so batches can refer to it. Columns are written to the table at startup.

```js
registerTemplate({
  code: 'fee_overrides', name: 'Fee overrides', target: 'master', requiresApproval: true,
  columns: [req('account', 'Account code', 'code', { lookup: 'account' }), req('rate', 'Rate (%)', 'number', { positive: true })],
  validateRow(ctx, row) { return []; },                       // [{ path, message }]
  async postRow(ctx, row) { /* write */ return { status: 'posted', created_ref: { entity: 'fee_override', id } }; },
  async undoRow(ctx, row) { /* reverse it, or throw rule('...') to refuse */ },
});
```

`ctx` is `{ db, user, batch, options, approved, lookups, state, record(lookup, text) }`.
`ctx.record` works only during validation; posting reads `row.parsed`, so put anything
`postRow` needs there. `postable: false` makes a template a statement that is never posted.

## Volume

Validation of a 5,000-row price file takes one lookup query and five row inserts (fewer than
40 statements in all; the test asserts it); rows are inserted and updated 1,000 at a time.
Posting costs a savepoint, the write and a release per row.

Measured on a development laptop:

| File | Validate | Post | Delete posted |
|---|---|---|---|
| 5,000 prices (50 securities) | under 1 s | about 1 s | not measured |
| 5,000 transactions (50 accounts, one security, 100 each) | 0.15 s, or 8 s with the dry run | 8.5 s | 66 to 101 s |
| 20,000 transactions (100 accounts, one security, 200 each) | 38 s with the dry run | 203 s | stopped after 7 minutes, unfinished |

Transaction time is the posting service's, not the import's: it grows with the number of
transactions an account already has in the security, and each reversal rebuilds that
account's lots for the security.

## Known limits

- Posting and deleting run inside the HTTP request, with no progress report and no background
  job. Prices and masters are fast; transactions cost what `postTransaction` costs per row
  (see Volume). Deleting a posted transaction batch is one bulk reversal
  (`reverseTransactions` through the handler's `undoBatch` hook): the lots of each account and
  security are rebuilt once, so a batch of 5,000 rows is reversed in under a second (the
  "delete" column of the Volume table was measured before this, row by row).
- `validateSecurity` and the other `beforeSave` rules run queries per row, so master files are
  not meant for tens of thousands of rows.
- A parent and its child cannot come in the same file (an option on a new underlying, an
  account under a new owner): load the parents first.
- A blank cell never clears a stored value.
- Undoing a master batch restores the fields it changed but not the approval status.
- A possible second copy is a warning only; there is no setting that refuses such rows, and master,
  benchmark and corporate-action templates declare no business key (masters are upserts by code).
- A file is read into memory whole (10 MB at most): there is no streamed or chunked reading.
- Templates for systematic plans, orders, models, constraints, fees and mutual fund statements
  are not here; pooled trades are loaded per account.
- There is no column for a bank or custody account on transactions; the posting service's
  defaults apply.

## Tests

```
WC_TEST_DB=wealthcortex_test_imports WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,imports,reconciliation WC_MIGRATION_PREFIXES=00,03 npx vitest run src/modules/imports src/modules/reconciliation
```
