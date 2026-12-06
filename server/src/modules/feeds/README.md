# feeds: files in the layouts they are published in

Imports load any CSV or workbook once its columns are mapped. Feeds read the files Indian wealth firms
actually receive (exchange bhavcopies, the AMFI NAV file, registrar transaction reports) in their native
layout: pick "NSE equity bhavcopy", upload the file, and there is nothing to map.

A feed never posts anything itself. It parses and matches a file, shows a preview, and on commit hands the
matched rows to the imports module as a batch; validation, maker-checker, posting and undo are that
module's (`createBatch`, `submitBatch`, `postBatch`). That holds for every feed, the derivatives
bhavcopy included, so every committed run has a batch and with it an undo.

Files: `text.js` (zip, character set, delimited records), `fields.js` (strict cell readers),
`connectors/` (one parser per feed, pure), `registry.js`, `match.js` (instruments, folios, registrar
codes), `evaluate.js` (parsed rows → import lines and items), `runs.js` (runs: preview, resolve, commit,
discard, history), `profiles.js` (layout profiles), `download.js` (optional download), `index.js` (routes
and CRUD resources), `testkit.js`, `fixtures/` (invented rows in the real layouts).

Tables (migrations 095, 096): `feed_run`, `feed_run_item`, `feed_alias`, `feed_txn_type_map` (seeded),
`feed_profile`, `feed_source` (seeded, all disabled). Parameters (category Feeds): `feeds_auto_download`
(false), `feeds_download_after`, `feeds_download_user_agent`, `feeds_unmatched_keep_days`.

## Connectors, and how each layout was verified

"Checked" means the parser was run against the real file named, fetched from the publisher on
6 December 2026, and read every row without an error. The real files are not in the repository; the
fixtures are invented rows under the real headings (a few large-cap symbols and ISINs, which are public
reference data, with made-up prices).

| Feed (`feed_code`) | Layout | Layout version | How it was verified |
|---|---|---|---|
| NSE equity bhavcopy (`nse_cm_bhavcopy`) | UDiFF common bhavcopy, 34 columns | In use since 8 July 2024 | Checked: `BhavCopy_NSE_CM_0_0_0_20261204_F_0000.csv.zip` (3,732 rows) |
| | `cmDDMMMYYYYbhav.csv` | Published until 5 July 2024 | Checked: archived `cm05JUL2024bhav.csv.zip` (2,775 rows) |
| | `sec_bhavdata_full_DDMMYYYY.csv` (no ISIN) | As published December 2026 | Checked: `sec_bhavdata_full_04122026.csv` (3,563 rows) |
| BSE equity bhavcopy (`bse_cm_bhavcopy`) | UDiFF common bhavcopy | In use since 8 July 2024 | Checked: `BhavCopy_BSE_CM_0_0_0_20261204_F_0000.CSV` (5,025 rows) |
| | `EQ_ISINCODE_DDMMYY.CSV` | Published until 5 July 2024 | Checked: archived `EQ_ISINCODE_050724.zip` (4,373 rows) |
| | `EQDDMMYY.CSV` (no ISIN, no date) | Published until 5 July 2024 | Checked: archived `EQ050724_CSV.ZIP` (4,373 rows) |
| AMFI daily NAV (`amfi_nav`) | `NAVAll.txt`, 8 fields (Plan and Option columns) | As published December 2026 | Checked: `NAVAll.txt` of 6 December 2026 (14,492 rows) |
| | `NAVAll.txt`, 6 fields | The long-standing earlier layout | **Not checked against a file** (AMFI no longer serves it); built as the same file without the two new fields |
| NSE futures and options (`nse_fo_bhavcopy`) | UDiFF common bhavcopy | In use since 8 July 2024 | Checked: `BhavCopy_NSE_FO_0_0_0_20261204_F_0000.csv.zip` (38,892 rows) |
| | `foDDMMMYYYYbhav.csv` | Published until 5 July 2024 | Checked: archived `fo05JUL2024bhav.csv.zip` (33,930 rows) |
| NSE listed securities (`nse_listed_securities`) | `EQUITY_L.csv`, 8 columns | As published December 2026 | Checked: `EQUITY_L.csv` (2,641 rows) |
| BSE list of scrips (`bse_listed_securities`) | "List of scrips" website download | Column names as of 2024 | **Not checked**: BSE refused the automated download (403). Built from the known column names; a file with other headings is refused |
| AMFI scheme master (`amfi_scheme_master`) | Scheme data download, 10 columns | As served December 2026 | Checked: the portal's download (16,595 rows) |
| NSE corporate actions (`nse_corporate_actions`) | `CF-CA-equities` download, 9 columns | As served December 2026 | Checked: announcements of June to December 2026 (1,612 rows; 1,501 read as actions, 111 listed as left out) |
| CAMS investor transactions (`cams_transactions`) | Transaction-wise report WBR2, CSV | Column names seen in 2024 to 2026 exports | **Not checked against a registrar file or specification.** Neither is public. Built from the column names and type codes documented by an open-source reverse-feed library (Apache-2.0, facts only, no code taken) |
| KFintech investor transactions (`kfintech_transactions`) | Transaction report MFSD201, CSV | Column names seen in 2024 to 2026 exports | **Not checked**, same source and caveat as CAMS |

Not built, and why:

- **BSE corporate actions**: the file could not be fetched to check its layout. Load NSE's, or define a
  layout profile.
- **Depository statements (NSDL, CDSL)**: the downloads a depository participant gets (CDSL DPM3/DPM4/
  DP57/DPC9, NSDL statement of holding and of transaction) are specified for participants, are in the
  middle of moving to UDiFF, and their field-level specifications could not be retrieved; the statements a
  wealth firm that is not a participant receives come from its custodian in the custodian's own layout.
  These go through **layout profiles** into the reconciliation module's statement templates.
- **Broker contract notes**: SEBI prescribes what a contract note states, not a file layout, and every
  broker's back-office export differs. Use a layout profile that loads into `transactions`.
- **DBF and XLS** variants of the registrar reports: only CSV (optionally zipped) is read.

Before relying on a registrar feed, load one of your own files and compare the preview with the report:
in particular whether the amount includes stamp duty (this feed assumes it does not: stamp duty is added
on top as `other_charges`), and the meaning of each transaction code in "Registrar transaction types".

## A run

```
upload ──► preview ──► (resolve / add securities / check again)* ──► commit ──► import batch ──► …
              │                                                        (prices: posted at once;
              └────────────► discard                                    anything else: submitted for approval)
```

- **Upload** (`POST /feeds/runs`) reads the file, recognises the layout from its heading row (the
  detected layout and version are stored on the run), parses every row strictly and matches it against
  the masters. Nothing reaches the books. The file is kept in `feed_run.content` only while the run is a
  preview and is cleared on commit or discard.
- **A file that is not in a layout the feed reads is refused whole** (400, `details: [{ path: 'file' }]`):
  another exchange's file ("This is a BSE cash market file, not the NSE equity bhavcopy"), a spreadsheet,
  a zip with several files. Nothing is stored.
- **Row-level errors** are items with the line number, the field and what was expected, for example
  `{ line_no: 6, field: 'ClsPric', message: 'expected a closing price, found "two fifty"' }`. Commit is
  refused while a run has them unless the request says `accept_errors: true`; the rows are then left out
  and stay on record.
- **Dates and numbers** are read in the format of the layout only (ISO dates in UDiFF, `04-Dec-2026` in
  the older exchange and AMFI files, `05-Jul-24` in the old BSE file). No thousands separators except in
  registrar reports. Registrar reports read `DD-MMM-YYYY`, `YYYY-MM-DD` and `DD/MM/YYYY`; pass
  `options = { date_order: 'MDY' }` for month-first files, because the file cannot say which it is.
- **Idempotency.** The SHA-256 of the file is stored. Uploading a file whose earlier run still stands (a
  preview, or a committed run whose batch has not been deleted or rejected) stores nothing and answers
  200 with that run and `already_loaded: true`. Two simultaneous uploads are serialised with an advisory
  lock. Beyond the file: prices upsert on (security, date, source); a registrar transaction carries
  `external_ref = CAMS/<folio>/<trxnno>` (or `KFIN/…`), so an overlapping later report skips what is
  already in the books; a corporate action already present for the same security, kind, ex-date and
  amount or ratio is left out with "Already in Corporate actions".
- **Unmatched rows are never dropped.** Every instrument, folio or transaction type a file has and the
  system does not know is a `feed_run_item` with status `unmatched` (one item however many lines it is
  on, with `occurrences`), counted in `unmatched_rows`, shown on the run and in `items.csv`. For price
  and corporate action feeds they do not stop a commit (a bhavcopy lists the whole market); for registrar
  transactions they do (`strict`): each must be linked or set aside first.
- **Resolve** (`POST /feeds/runs/:id/resolve`): link an instrument to a security or a folio to an
  account (saved in `feed_alias`, used by every later file), give a registrar code a transaction type
  (saved in `feed_txn_type_map`), or set something aside (`ignore`; counted and listed as `ignored`).
  A reversal line of a registrar file can only be set aside, for that file only.
- **Add to the security master** (`POST /feeds/runs/:id/add-securities`): unmatched instruments of a
  price file become an import batch of the `securities` template, submitted for approval. After a
  checker approves and it is posted, "check again" (`/refresh`) matches them. Debt series and layouts
  without an ISIN cannot be added this way; the item says so.
- **Preview of the import itself.** `summary.validation` is what the import template makes of the
  matched rows (`valid_rows`, `error_rows`, `first_errors` by file line): the batch is created inside a
  savepoint and rolled back. For transactions this includes the dry run against the books.
- **Commit** creates the batch (`uploaded_by` = the committer). Templates that need no approval (prices)
  are posted immediately; others are submitted for approval when every row is valid, and left `validated`
  for correction on the import screen when the template refused some. The run then shows its batch's
  status. To undo, delete the batch in Import history; the same file can then be loaded again.
- **Audit.** `feed_run` rows are the history (file name, hash, size, layout, counts, who and when), and
  `audit_log` has `upload`, `resolve`, `add_securities`, `commit`, `discard` on `feed_run` and `link`,
  `ignore`, `delete` on `feed_alias`, each in the transaction of the change.

Item statuses: `unmatched`, `new` (master feeds: not in the master, not chosen), `loaded` (chosen),
`error`, `skipped` (left out by rule, with the reason), `ignored` (set aside by a person or by the type map).

### Matching

Instruments, in this order: a saved alias; the ISIN (`security.isin`; an ISIN on two securities is not
guessed at); an external reference on the security (`ext_refs.nse_symbol`, `bse_code`, `amfi_code`,
`cams_code`, `kfintech_code`); the code (`security.code` = NSE symbol, or `AMFI<scheme code>`), but never
when the file gives an ISIN and the security with that code has another. Folios: a saved alias, then a
custody client id equal to the folio (found through its blind index). Registrar codes: the editable map,
exact code first, then the longest mapped prefix.

### What each feed loads

- **Prices** → template `prices`, source `nse`, `bse` or `amfi`. Two series of one ISIN on a day: the
  main-board series is kept and the other listed as left out. AMFI rows keep their own date (the file
  carries the last NAV of schemes that stopped declaring, years old); "N.A." is listed as left out.
- **NSE futures and options** → matched on a saved alias or code equal to the contract name, else on
  underlying symbol + expiry + future/call/put + strike against derivative securities of the master.
  Close and settlement price go through the import `prices` template (its `settle` column), so the run
  is an import batch like any other price file: deleting the batch in Import history removes the prices
  it created and puts back the close and settlement price of the ones it replaced. A corrected file for
  the day replaces them. (Runs committed before this had no batch; `discard` on one of those says so.) Unknown contracts are reported per underlying, not per strike.
- **Security master** → template `securities`. The preview separates what is already in the master from
  what is new; commit takes `include_new: 'all' | 'selected' | 'none'` (with `item_ids`) and
  `update_existing` (names and face values that differ, written under the security's existing code).
  A row whose code exists here with another ISIN is an error, never an update. AMFI schemes get the code
  `AMFI<scheme code>`; the detailed type comes from the scheme category only when it says equity, debt,
  liquid or hybrid, and the option from the name; anything unclear is left blank for a person to complete
  in the batch. Maker-checker is the batch's: nothing is created before a checker approves.
- **Corporate actions** → template `corporate_actions`: drafts, `status = 'draft'`, pending approval,
  never applied. Read from the purpose text only when it states the terms: cash dividends (several on
  one line are added up and the narration says so), `Bonus A:B` (A new for every B held), face value
  splits and consolidations (Rs 10 to Rs 2 is 5 for 1), `Rights A:B`. Buybacks, interest payments,
  demergers, schemes of arrangement and trust distributions are listed as left out with the reason.
- **Registrar transactions** → template `transactions`. Purchases: gross = amount, stamp duty in
  `other_charges`. Redemptions and dividend payouts: gross = amount, securities transaction tax and tax
  deducted in `taxes`. Types that move no cash carry no charges. Negative units or amount, or mode `R`,
  mark a reversal, which a person handles. PAN and bank columns are never read.

## Layout profiles

The imports module saves heading-to-field mappings per template. A profile (`feed_profile`, CRUD resource
`feed-profiles`) adds what a recurring custodian file needs on top: lines to skip before the heading row,
the delimiter or sheet, day-first or month-first dates, fixed values for fields the file does not carry,
and code translations (`{ "type": { "P": "BUY" } }`). It targets any import template. Uploading with
`profile_id` produces a run like any other (hash, "already loaded", preview with the template's own
validation, commit into a batch). Rows the template refuses (an unknown ISIN, say) are error rows of the
batch, correctable there. `skip_lines` applies to CSV and text; an Excel file is read from its first
non-empty row.

## Optional download

Off by default twice over: the `feeds_auto_download` parameter is false and every `feed_source` is
disabled. With both on, a timer (every 15 minutes, not started under test) fetches each enabled source
once a day after `feeds_download_after`: one GET per source, sources one after another with a 3 second
pause, at most one attempt an hour, 30 second timeout, 25 MB limit, an identifying User-Agent, redirects
not followed. A 404 is "not published yet". The file becomes a preview run (`origin = 'download'`,
`source_url`); with `auto_commit` on a source whose files need no approval it is committed at once, and
its unmatched rows stay on the run. Each round is a `job_run` named `feed_download`. Addresses are
templates with `{YYYYMMDD}`, `{DDMMYYYY}`, `{DDMMYY}`, `{YYYY}`, `{MM}`, `{DD}`, `{MON}`. Exchanges may
refuse automated clients or change addresses; manual upload always works. Tests never reach the network:
under test `transport.fetch` throws unless a stand-in is given.

## Routes

All under `/api/feeds`. Reads need a signed-in user who sees every client; writes need `admin` or `operations`.

| Route | Result |
|---|---|
| `GET /connectors` | `{ connectors: [{ code, name, group, kind, template, accept, description, file_hint, options, strict, layouts: [{ id, label, version, verified }] }], templates, max_bytes }` (any signed-in user) |
| `POST /runs` (multipart: `file`, `feed_code` or `profile_id`, `options?`; 25 MB) | 201 with the run, or 200 with the earlier run and `already_loaded: true`; 400 when the file is not in a layout the feed reads |
| `GET /runs?feed_code=&status=&origin=&from=&to=&q=&page=&pageSize=` | `{ rows, total, page, pageSize }`, newest first |
| `GET /runs/:id` | the run with `feed_name`, `kind`, `strict`, `stands`, `has_file`, `summary { notes, columns, sample, validation, changed, posted? }`, `item_counts`, batch status and counts |
| `GET /runs/:id/items?status=&kind=&q=&page=&pageSize=` | `{ rows: [{ id, line_no, kind, status, key, label, field, message, occurrences, data }], … }` |
| `GET /runs/:id/items.csv` | everything that was not loaded as it is, and why |
| `POST /runs/:id/refresh` | reads the stored file again against the masters as they are now |
| `POST /runs/:id/resolve` `{ resolutions: [{ item_id, action: 'map' \| 'ignore', security_id?, account_id?, txn_type_code? }] }` | the run |
| `POST /runs/:id/add-securities` `{ item_ids }` | `{ batch_id, status, rows, error_rows }` |
| `POST /runs/:id/commit` `{ accept_errors?, include_new?, item_ids?, update_existing? }` | the run, committed |
| `POST /runs/:id/discard` | the run, discarded |
| `GET /aliases?kind=&q=`, `DELETE /aliases/:id` | saved links |
| `GET /download`, `POST /download/run` | settings and sources; fetch now (422 while switched off) |

CRUD resources: `feed-txn-type-maps` (Reference; write: admin, operations), `feed-profiles` (hidden;
purpose-built screen), `feed-sources` (hidden; write: admin only; the address must be https on a named
public host).

## Exported functions

From `modules/feeds/index.js`. `db` is a transaction client unless marked *(pool ok)*.

```js
createRun(db, { feed_code | profile_id, file_name, buffer, options?, origin?, source_url? }, user)  // -> { run, already_loaded }
refreshRun(db, id, user)   resolveItems(db, id, resolutions, user)   addSecurities(db, id, itemIds, user)
commitRun(id, options, user)        // opens its own transactions (posting does); not inside withTx
discardRun(db, id, user)
getRun(db, id)  listRuns(db, filters)  listItems(db, runId, filters)  itemsCsv(db, runId)   // (pool ok)
listAliases(db, filters)  deleteAlias(db, id, user)  purgeOldUnmatched(db)
applyProfile(profile, buffer, fileName)  validateProfile(data, { existing })
runDownloads({ now, fetchImpl, pause, force, user })  downloadNow(user)  downloadSettings(db)  expandUrl  urlProblem  transport
allConnectors()  getConnector(code)  publicConnector(c)  evaluate(db, connector, parsed, context)
readText(buffer, fileName)  unzipSingle(buffer)  FeedFormatError  readPurpose(text)
```

A connector is `{ code, name, group, kind, template, accept, layouts, parse(text, { fileName, options }) }`
returning `{ layout, rows, errors: [{ line, field, message }], skipped: [{ line, label, message }], notes, total }`.
Add it to `registry.js`.

## Security

- Every route except `GET /feeds/connectors` refuses users limited to some clients (403), as the import
  routes do: a file holds every client's rows and the preview says which folios and accounts exist.
- Role guards run before the upload is read. One file of at most 25 MB in memory; a zip must hold exactly
  one file, stored or deflated, not encrypted, not Zip64, and may inflate to at most 64 MB (measured while
  inflating); at most 200,000 lines. Files with NUL bytes (workbooks, DBF) are refused as not text.
- Registrar files carry personal data. The file bytes are held in `feed_run.content` only until commit or
  discard and never appear in an API response or the audit log; PAN and bank columns are not read;
  investor names are kept only on the unmatched-folio item, to let a person identify the folio.
- `items.csv` is an attachment with `nosniff`, every cell through `safeRows`.
- Download addresses can be changed by administrators only and must be https on a named public host (no
  IP literals, no local or internal names, no credentials); redirects are not followed. This does not
  stop a public name that resolves to a private address: restrict egress at the network if that matters.

## Known limits

- The list of unmatched instruments of committed price files is purged after
  `feeds_unmatched_keep_days` (30) at the next commit; the counts stay. Until then a firm that loads all
  three daily price files stores about 23,000 item rows a day.
- A run is parsed in memory and matched against the whole security master in one pass; previews of the
  real files above took under 0.6 s each against an empty master. Loading the whole AMFI scheme master
  (16,000 schemes) as one batch is slow, because security validation runs queries per row: select what you need.
- Parsing is done again at each refresh, resolve and commit.
- With several server processes each runs the download timer; the hash check keeps a file from being
  loaded twice, but a source may be asked once per process.
- No Indian market holiday calendar is consulted: on a holiday the download reports "not published".

## Tests

```
WC_TEST_DB=wealthcortex_p3_feeds npx vitest run src/modules/feeds
```

`parsers.test.js` (pure), `feeds.test.js` (routes end to end), `profiles.test.js` (profiles, download).
`feed_txn_type_map` and `feed_source` are reference tables that `resetDb()` keeps; tests put back what they change.
