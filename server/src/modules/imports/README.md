# imports: the import framework

One way to load a file: read it, map its headings to a template, validate every row, show the
errors per row, hold the batch for approval, post it, and undo a posted batch.

Files: `parse.js` (pure value and heading parsing), `files.js` (CSV and XLSX readers),
`lookups.js` (codes resolved in bulk), `service.js` (batches and their lifecycle),
`templates/` (`registry.js` plus one file per group of templates), `index.js` (routes, the
batch register report; re-exports everything below), `testkit.js` (helpers for tests that drive
the routes).

Tables (migration 030): `import_template`, `import_mapping`, `import_batch`, `import_row`.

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
  - prices and benchmark values: created rows are deleted, replaced ones get their old value back;
  - masters: created records are deleted (refused when something refers to them), updated
    ones get the changed fields back;
  - corporate actions: drafts are deleted; refused once a draft has moved on.
- **The same file twice**: a unique index on `(template_code, file_hash)` covers batches that
  are not `deleted`, `rejected` or `failed`. A second upload is a 409 naming the earlier batch.
  An `admin` can send `options.force = true`; the batch is then stored with `forced = true`.
- Rows can be corrected only while the batch is `uploaded` or `validated`.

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
  by two securities is an error). Users with `user_scope` rows get an error on accounts
  outside their coverage.

## System templates

| Code | Target | Posts as |
|---|---|---|
| `prices` | price | `setPrice`, source `import` unless the file gives one |
| `benchmark_values` | benchmark_value | upsert on (benchmark, date) |
| `transactions` | transaction | `postTransaction`, `source: 'import'`, `batch_id`; rows sorted by trade date then row number |
| `opening_holdings` | transaction | `SEC_IN` with `cost_override` = total cost and `acquired_date` |
| `opening_cash` | transaction | `DEPOSIT` (a negative amount: `WITHDRAWAL`) |
| `dividends_interest` | transaction | `DIVIDEND` / `INTEREST`; amount is gross, `tds` goes to `taxes` |
| `capital_flows` | transaction | `DEPOSIT` for amount in, `WITHDRAWAL` for amount out |
| `corporate_actions` | corporate_action | draft rows in `corporate_action`, only if that table exists |
| `securities` | master | upsert by code |
| `family_groups`, `owners`, `accounts` | master | upsert by code; parents by code |
| `account_banks` | master | upsert by (account, bank account number) |
| `account_custody` | master | upsert by (account, client id) |

The reconciliation module adds `custodian_holdings`, `bank_balances` and
`custodian_transactions` (target `statement`, never posted).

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
| `POST /inspect` (multipart: `file`, `template_code`, `mapping?`, `mapping_id?`, `options?`) | `{ headers, row_count, sample (5 rows), columns, mapping, missing_required, unmapped_headers, duplicate_of, unavailable_reason }`; stores nothing |
| `POST /batches` (multipart, same fields; 10 MB) | 201 with the batch as `GET /batches/:id` returns it. `options`: `{ sheet, delimiter, dry_run, force }` |
| `GET /batches?template_code=&target=&status=&uploaded_by=&from=&to=&q=&page=&pageSize=` | `{ rows, total, page, pageSize }`, newest first; deleted batches only with `status=deleted` or `include_deleted=1` |
| `GET /batches/:id` | the batch with names (`uploaded_by_name`, ...), `template_name`, `template_target`, `requires_approval`, `postable`, `columns`, `first_errors` (20 rows) |
| `GET /batches/:id/rows?status=&page=&pageSize=` | `{ rows, total, page, pageSize }`; `status` may be a comma-separated list |
| `PUT /rows/:id` `{ values: { column key: text } }` | `{ row, batch }` after validating that row again |
| `POST /batches/:id/validate` | validates every row again |
| `POST /batches/:id/submit` | `validated → pending_approval` |
| `POST /batches/:id/approve` | `checker`; not the uploader |
| `POST /batches/:id/reject` `{ reason }` | `checker`; not the uploader |
| `POST /batches/:id/post` | posts; the batch with final counts |
| `POST /batches/:id/delete` | discards, or undoes a posted batch; adds `undone` |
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
deleteBatch(db, batchId, user)              // -> batch + { undone }
getBatch(db, id)                            // (pool ok) batch with names, columns, first_errors; 404
listBatches(db, filters)                    // (pool ok)
listRows(db, batchId, { status, page, pageSize })   // (pool ok)
errorsCsv(db, batchId)                      // (pool ok) -> CSV text
listTemplates(db)                           // (pool ok)
requiresApproval(db, handler)               // (pool ok) -> boolean
sampleCsv(code)                             // -> CSV text
listMappings(db, templateCode?)  saveMapping(db, { template_code, name, mapping }, user)
updateMapping(db, id, { name?, mapping? }, user)  deleteMapping(db, id)          // (pool ok)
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
- Templates for systematic plans, orders, models, constraints, fees and mutual fund statements
  are not here; pooled trades are loaded per account.
- There is no column for a bank or custody account on transactions; the posting service's
  defaults apply.

## Tests

```
WC_TEST_DB=wealthcortex_test_imports WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,imports,reconciliation WC_MIGRATION_PREFIXES=00,03 npx vitest run src/modules/imports src/modules/reconciliation
```
