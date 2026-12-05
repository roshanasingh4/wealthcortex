# regulatory: compliance registers, working reports and filing packs

Complaints register, related-party register, ten working reports for portfolio managers and alternative funds,
and a filing workflow that stores the figures of a period, has them reviewed by a second person and freezes them
once filed.

Two things live here and must not be confused:

- **Working reports and filing packs** (`builders.js`, `service.js`): internal reports prepared to assist a filing.
  Their content follows what portfolio managers and funds commonly disclose; they are not an official format and
  every one says so in a footnote (`WORKING_NOTE`).
- **Regulatory formats** (`formats/`): output that reproduces the layout of a regulator's annexure or published
  template, with validation, cross-checks and a filing register. See "Regulatory formats" below, including the
  table of how far each layout was verified. **The firm's compliance officer must review every output against the
  regulator's current requirements before it is filed**; the screens and every generated file say so.

Files: `builders.js` (one function per report; read-only), `reports.js` (report registrations), `service.js`
(filings, export, comparison, complaints), `index.js` (routes and the two CRUD resources; re-exports
`service.js`, and `builders.js` as `builders`). Migration `075_regulatory.sql`: `complaint`, `related_party`,
`regulatory_filing`, and the parameters `regulatory_disclosure_disclaimer`, `regulatory_security_limit_pct`
(10) and `regulatory_issuer_limit_pct` (15).

## Builders (`builders.js`)

Each takes `(db, { accountIds, from, to, strategy_id? })`, where `from` is the **first day** of the period and
`to` the last (opening values are at the close of the day before `from`), and returns
`{ key, title, tables: [{ title, columns, rows, totals }], notes }`. Tables use the report column types, so a
builder's tables are a report's sections.

| # | Function | Key | What it gives |
|---|---|---|---|
| 1 | `clientAssetsSummary` | `client-assets` | Clients, accounts and assets by client category (resident individual, non-resident, corporate and other non-individual; from `owner.kind` and `account.residency`) and by service type; opening + inflows - outflows + market movement = closing, by service type |
| 2 | `assetsByCategory` | `assets-by-category` | Listed equity, unlisted equity, debt by broad type, mutual funds, derivatives, cash, others, with percent of total (adds up to exactly 100) |
| 3 | `performanceByStrategy` | `performance` | Per strategy: portfolio (time-weighted, after fees), benchmark and excess for the period and for 1m, 3m, 6m, 1y, 3y, 5y and since inception, from `computeReturns` and `periodTable` |
| 4 | `portfolioTurnover` | `turnover` | Lesser of purchases and sales / average assets, by strategy and by account |
| 5 | `feesAndExpenses` | `fees-expenses` | Management fee, performance fee, custody, brokerage, transaction charges, other expenses by strategy, as amounts and as a percent of average assets |
| 6 | `relatedParties` | `related-parties` | Holdings and transactions in securities of the related-party register, with percent of portfolio; brokerage by broker |
| 7 | `complaintsSummary` | `complaints` | Pending at start, received, resolved, pending at end, average days to resolve, by category; complaints still pending with their age |
| 8 | `disclosureStatement(db, { accountId, from, to, disclaimer? })` | `disclosure` | One account: details, value reconciliation, holdings with weights, transactions, income, fees and charges, performance against benchmark, disclaimer |
| 9 | `largeHoldings` (+ `security_limit_pct`, `issuer_limit_pct`) | `large-holdings` | Securities above X% of any portfolio; issuers above Y% of all assets |
| 10 | `aifFundSummary(db, { to, strategy_id? })` | `aif-summary` | Per fund: corpus (commitments), drawn, received, undrawn, investments, net assets, units, NAV, investors by category, investments by type and sector. Empty when the funds tables do not exist |

How the figures are defined

- **Client** = an owner with at least one account open on the closing date (`inception_date <= to` and not
  closed by then). An owner with accounts in two categories counts in each and once in the total.
- **Inflows and outflows** are `capital_flow` rows of posted transactions (reversed pairs are left out).
  **Market movement** is the balancing figure: income and gains less fees and expenses.
- **Average assets** = the sum of the daily `account_value_daily.net_value` over the period / days in the
  period (days before an account opened count as zero). The daily cache is filled through the performance
  module's `ensureDaily`; existing rows are trusted, so rebuild it after back-dated postings.
- **Turnover** counts the gross value of `BUY`, `SWITCH_IN` (purchases) and `SELL`, `SWITCH_OUT`, `BUYBACK`
  (sales). Deposits, maturities, derivatives and corporate actions are left out. It is not annualized.
- **Fees** are posted transactions whose type has an `expense_kind` other than `tax`, at the cash that left
  (so tax posted on the same transaction is included); kinds other than management fee, performance fee,
  custody and brokerage go to "other expenses". Brokerage and transaction charges also take the `brokerage` and
  `taxes + other_charges` of trades.
- **Related parties** in force: `valid_from <= to` and (`valid_to` empty or `>= from`). An `issuer_id` row covers
  every security of that issuer.
- **Complaints**: pending at start = received before `from` and not resolved before it. Complaints are firm-wide;
  with a strategy they are limited to complaints about accounts of that strategy.
- **Issuer concentration**: a security with no `issuer_id` is treated as its own issuer.

Pure helpers: `shares(values)` (percentages that add up to 100.00), `turnoverPct(purchases, sales, average)`,
`clientCategory(ownerKind, residency)`, `serviceLabel(serviceType)`, `investmentCategory(holding)`,
`daysOpen(complaint, asOf)`, `ageBucket(days)`; also `scopeAccounts(db, accountIds, strategyId)`,
`averageAssets(db, ids, from, to)`, `PACK_SECTIONS`, `WORKING_NOTE`.

## Reports (category "Compliance")

`reg-client-assets-summary`, `reg-assets-by-category`, `reg-performance-by-strategy`, `reg-portfolio-turnover`,
`reg-fees-expenses`, `reg-related-parties`, `reg-complaints-summary`, `reg-large-holdings`,
`reg-aif-fund-summary`: parameters `from`, `to`, `strategy_id` (plus the two limits on large holdings); they use
coverage; roles compliance, operations, checker, fund_manager.

`investor-disclosure-statement`: parameters `from`, `to`, `disclaimer`; any role; needs a coverage of exactly
one account (`scope_kind=account`) or `consolidate_by=account` to split a wider coverage. Its sections render
through the reports exporter, PDF included.

## Filings (`service.js`)

A filing is a pack of builders for a period with the figures stored in `regulatory_filing.snapshot`.

- Kinds: `portfolio_manager` (builders 1, 2, 3, 4, 5, 6, 7, 9 over every account the user may see except fund
  accounts and fund investors) and `alternative_fund` (10, 2, 5, 6, 7, 9 over fund accounts only).
- `draft` → `reviewed` → `filed`. Review needs the compliance role (or admin) **and a different user from the
  preparer**. Filing needs a reviewed filing, the compliance role and a `filed_on` date not before the period end.
- A filed filing is immutable: rebuild, notes, review, file and delete all return 409. Rebuilding a reviewed
  filing clears the review (back to draft). Only a draft can be deleted.

```js
buildPack(db, { kind, period_from, period_to, strategy_id? }, user)   // -> the snapshot; writes nothing
createFiling(db, { kind, period_from, period_to, strategy_id?, notes? }, user)
getFiling(db, id)   listFilings(db, { status?, kind? })               // the list carries no snapshot
rebuildFiling(db, id, user)   reviewFiling(db, id, user)   fileFiling(db, id, { filed_on }, user)
updateFilingNotes(db, id, notes, user)   deleteFiling(db, id, user)
filingResults(filing)   filingResult(filing)                          // report results for the exporter: one per section / all in one
exportFiling(db, id, 'pdf' | 'xlsx')                                  // -> { buffer, file_name, content_type }
compareSnapshots(a, b)   compareFilings(db, idA, idB)
// Tables are matched by position within a section, rows by the text of their non-numeric columns, totals as "Total".
// -> { a, b, changed, sections: [{ key, title, in_a, in_b, changed, tables: [{ title, columns (numeric), changed,
//      rows: [{ label, status: 'both' | 'only_a' | 'only_b', changed, is_total, values: { <column>: { a, b, diff } } }] }] }] }, diff = b - a
filingAccounts(db, user, kind)   FILING_KINDS   mayPrepare(user)

listComplaints(db, { status?, as_of?, q? })   // -> { as_of, rows (+ days_open, age), open, resolved, ageing: [{ age, count }] }
resolveComplaint(db, id, { resolved_date, resolution }, user)
checkComplaint   checkRelatedParty            // CRUD hooks
```

`days_open` is computed when read: received date to the resolved date, else to `as_of` (default today).
Age bands: 0-7, 8-21, 22-30 days, over 30 days.

## CRUD resources (group "Compliance")

| Resource | Table | Notes |
|---|---|---|
| `complaints` | `complaint` | Writes: admin, compliance, operations. Hidden from the rail (the register screen replaces the list). A resolved complaint needs `resolved_date` (400) |
| `related-parties` | `related_party` | Writes: admin, compliance. Needs a `security_id` or an `issuer_id` |

## Routes

| Route | Roles | Result |
|---|---|---|
| `GET /api/regulatory/filings?status&kind` | admin, compliance, operations, checker, fund_manager | `{ rows, kinds: [{ value, label }] }` |
| `POST /api/regulatory/filings` | admin, compliance, operations | 201 the filing with its snapshot |
| `GET /api/regulatory/filings/:id` | as the list | the filing: `snapshot.sections[].tables[]` |
| `PUT /api/regulatory/filings/:id` `{ notes }` | admin, compliance, operations | the filing |
| `DELETE /api/regulatory/filings/:id` | admin, compliance, operations | 204 (draft only) |
| `POST /api/regulatory/filings/:id/rebuild` | admin, compliance, operations | the filing, back to draft |
| `POST /api/regulatory/filings/:id/review` | admin, compliance; not the preparer | the filing |
| `POST /api/regulatory/filings/:id/file` `{ filed_on }` | admin, compliance | the filing |
| `GET /api/regulatory/filings/:id/export?format=pdf\|xlsx` | as the list | the file (PDF: each section starts a new page; Excel: one sheet per table) |
| `GET /api/regulatory/filings/:id/compare/:otherId` | as the list | `compareFilings` |
| `GET /api/regulatory/complaints?status&as_of&q` | as the list | `listComplaints` |
| `POST /api/regulatory/complaints/:id/resolve` `{ resolved_date, resolution }` | admin, compliance, operations | the complaint |
| `POST /api/regulatory/disclosure/generate-all` `{ scope_kind, scope_id, from, to }` | admin, compliance, operations | 201 `{ job_run_id, accounts, generated, failed, runs }`: one stored PDF per account of the coverage through the reports module's `generateRun`; records a `job_run` named `investor_disclosure_statements` |

## Regulatory formats (`formats/`)

Files: `templates/` (one file per format and version, plus `index.js`, the catalogue), `engine.js` (fills a template
and renders Excel and CSV), `calc.js` (the calculation rules, pure), `classify.js` (category lists and how a category is
derived), `data/` (one builder per format family; read-only), `service.js` (catalogue, validation, generation, register).
Migrations `097_regulatory_classifications.sql` and `098_regulatory_format_filings.sql`.

### Verification table

Sources were fetched and read in December 2026. "Verified" means the headings, rows and order were checked against the
published annexure or template itself. It does not mean the regulator or anyone else has accepted the output.

| Format (code) | Regulator source | Template version | Verification level | Known gaps |
|---|---|---|---|---|
| Portfolio manager monthly report to SEBI (`pms-monthly-sebi`) | Master Circular for Portfolio Managers, SEBI/HO/IMD/IMD-POD-1/P/CIR/2025/104, 16 Jul 2025, para 5.1 and Annexure 5A | 2025.07 | verified against the published annexure I fetched (the section E table is an image and was read from a page render) | Portal entry screens and the association's upload file not seen (login needed), so this is for transcription, not upload. Foreign corporates of section L not separated. One-year turnover of section J has no stated formula. No rounding or annualisation rule is stated. The IA-wise turnover "Table 2" of the 16 Dec 2022 circular is not in Annexure 5A and is not produced. New regulations take effect 1 Apr 2027 and the formats are due to be revised |
| Portfolio manager quarterly report to client (`pms-client-quarterly`) | Same master circular, paras 5.5 and 5.6.2 and Annexure 5D; Regulation 31 of the 2020 regulations | 2025.07 | verified against the published annexure I fetched | Section E statements (deviations, defaults, collateral, receivables, passive breaches, ratings, co-investment) are left for the manager to write. Client money-weighted return and the minimum, maximum and median of para 5.6.2 not produced. Tax number, contact details, distributor and commission not printed. Unrealised gain is a balancing figure |
| Portfolio manager complaint data for the website (`pms-complaints-website`) | Same master circular, para 7.2 and Annexure 7A | 2025.07 | verified against the published annexure I fetched | Number of years in the annual table is not stated (four shown). Precision of the average resolution time is not stated (one decimal) |
| Disclosure document data tables (`pms-disclosure-tables`) | SEBI/HO/IMD/IMD-RAC-3/P/CIR/2025/125, 9 Sep 2025; master circular Annexure 4C and para 4.7.2 | 2025.09 | verified against the published annexure I fetched | Only items 12(i), 14 and 16. No year-by-year layout is prescribed for 12(i). Related-party transactions under accounting standards, financial statements and audit observations are not produced |
| Alternative fund quarterly activity report (`aif-quarterly-activity`) | SEBI circular HO/19/28/(1)2026-AFD-SEC3/I/6176/2026, 4 Mar 2026; quarterly reporting workbook published by the industry association, 5 Mar 2026 | 2026.03 | verified against the published template I fetched (workbook and PDF) | How the portal takes the report is not public. Re-investment drawdowns not recorded (zero). Distributions are capital distributions only. Investments and divestments are derived from the fund account's trades. Not filed for the March quarter |
| Alternative fund investor complaints data (`aif-complaints`) | Master Circular for AIFs, HO/19/34/11(6)2025-AFD-POD1/I/12928/2026, 3 Jun 2026, paras 2.3.3-2.3.4 and Annexure 5 | 2026.06 | verified against the published annexure I fetched | The annexure is per scheme; complaints are not recorded per scheme, so one table covers all schemes |
| Investment adviser complaint data for the website (`ia-complaints-website`) | Master Circular for Investment Advisers, HO/38/12/11(2)2026-MIRSD-POD/I/4300/2026, 6 Feb 2026, para 7.5 and Annexure C | 2026.02 | verified against the published annexure I fetched | Only complaints marked as about investment advice are counted. Number of years in the annual table is not stated |
| Investment adviser half-yearly periodic report, parts 2 and 3 (`ia-periodic-half-yearly`) | SEBI/HO/MIRSD/MIRSD-PoD-2/P/CIR/2024/38, 7 May 2024, Annexure I; IA master circular para 30 | 2024.05 | built from the regulation text: the 2024 annexure was read, but the master circular now points to the supervisory body's own form, which is behind a login and was not seen. **Not to be presented as the current official form** | Part 1 not produced. Complaint types and fee modes not held. Agreements are taken from account opening and closing dates. Assets under advice cover every advisory account |

Not produced, and said so on the catalogue screen (`NOT_COVERED`): the alternative fund **annual** activity report
(29 tables), the portfolio manager offsite inspection XML, benchmarking-agency data (templates not public), the
adviser's annual audit report (no public data template found), and the portfolio manager's annual certificates.
No XML or XBRL is produced: no public schema was found for the monthly or the fund reports.

### Templates

A template is data: `{ code, name, version, effective_from, source: { reference, date, title }, verification,
verification_note, known_gaps, frequency, period: 'month' | 'quarter' | 'half_year', subject: 'firm' | 'account',
unit: 'crore' | 'lakh' | 'rupee', decimals, title, builder, options?, sheets: [{ name, heading?, tables: [...] }] }`.
A table has `key`, `title`, `columns: [{ key, label, group?, type }]` and either fixed `rows: [{ key, label, type? }]`
or `dynamic: true` (with `totalLabel`). Column types: `text`, `serial`, `date`, `amount`, `count`, `percent`,
`ratio`, `days`, `quantity`, `price`. Titles, headings and notes take `{period_to}`, `{month}`, `{fy}` and the like.
**A revised format is a new file with the same `code`, a new `version` and its `effective_from`**, added to
`templates/index.js`; `templateFor(code, date)` picks the version in force on the last day of the period. Only
headings and field names are kept in the repository, with the citation; no regulation text.

Builders return amounts in rupees; the engine converts to the template's unit (`toUnit`, half up, two decimals of a
crore). A missing return prints `NA`; a missing amount is left empty. Each cell is rounded on its own and totals are
the rounded true total; a footing difference is reported as a warning and nothing is adjusted.

### Calculation rules (`calc.js`, unit-tested with hand-checked numbers)

| Rule | Where it comes from | Function |
|---|---|---|
| Portfolio turnover ratio = **higher** of purchases and sales / daily average assets (a ratio, 4 dp) | Annexure 5A, D.3 and note | `turnoverRatio`, `dailyAverage` |
| TWRR: sub-period (end - begin - contribution + withdrawal) / (begin + contribution - withdrawal), linked; after all fees and expenses; cash and liquid funds included | Master circular para 4.5.3; regulator's FAQ | `twrr`; the reports use `computeReturns(..., { method: 'twr_daily' })` on the approach's accounts together |
| Returns over one year (365 days) are annualised by compounding | Not stated in any source read; industry convention | `annualise` |
| Complaints: pending at start + received - resolved = pending at end; pending over three months; average resolution time | Complaint data annexures | `complaintTally`, `complaintAgeing` |
| Amounts in Rs. crore, AUM on the last calendar day | Para 5.1.3; fund template headings | `toUnit` |

Differences from the existing services (they were not changed):

- **Turnover.** The working report `portfolioTurnover` uses the *lesser* of purchases and sales, as a percent. The
  monthly report needs the *higher*, as a ratio. `calc.turnoverRatio` implements the regulator's rule; a test pins
  both figures on the same data (5.82% against 0.0699).
- **TWRR.** The performance service's daily linking gives the same result as the regulator's formula (flows at the
  start of the day), so it is reused. It annualises beyond the `annualize_after_days` parameter; the formats always use
  365 days, so the two differ only if that parameter is changed.
- **Assets on a date** are `valuationAsOf` net values (holdings at the latest price on or before the date, cash,
  accruals, less payables). Cash, accruals and payables are reported under "Others" so that every row adds up.

### Validation and cross-checks

`prepareFormat` returns findings `{ level: 'error' | 'warning' | 'info', code, message, ref }`. Errors stop generation.
Examples: an account whose investor category cannot be told (`investor_category_missing`), a strategy with no reported
strategy or no benchmark (`strategy_missing`, `benchmark_missing`), an account with no strategy, a complaint with no
activity or type of client, missing fund registration details, a period that is not a calendar month. Warnings: a
category derived from the owner's type and residency, an unpriced holding, missing benchmark values, a registration
number not set, a layout that took effect after the period.

Cross-checks compare the report with the valuation service's daily record (`account_value_daily`, through
`ensureDaily`): assets on the last day, net capital flows for the financial year, the fund account's net assets; and
internal identities (complaints roll forward, categories add up to totals, approach totals equal category totals).
A failed cross-check is an error (`cross_check_failed`); a rounding difference is a warning.

### Classifications

| Table / column | Used for | Derived when empty |
|---|---|---|
| `regulatory_account_class.investor_category` | Monthly report investor columns, complaints by type of client | Resident company: corporates; resident individual, HUF, partnership, trust: non-corporates; non-resident individual or HUF: non-residents; otherwise an error |
| `.aif_investor_category` | Fund investor tables (31 columns) | Resident individual, HUF, partnership; non-resident individual; otherwise an error |
| `.ia_client_category` | Adviser client table | Individual or not, resident or non-resident; a foreign entity is an error |
| `.is_associate` | Disclosure document client representation | Not an associate |
| `regulatory_strategy_class` (`sebi_strategy`, `approach_name`, `benchmark_id`) | Investment approach rows, benchmark rows | Name and benchmark from the strategy; the reported strategy is never derived |
| `regulatory_security_class` (`pms_asset_bucket`, `aif_*`, `temporary_investment`) | Asset columns; fund holdings table | From the security type; debt is listed when the security has an exchange; fund sector from the security's sector when it matches the list, else "Others" with a warning |
| `complaint.source`, `.activity`, `.investor_category`, `.impersonation` | Complaint tables | Source: direct. Activity: from the account (fund investor: fund; other: portfolio management); none without an account |
| Parameters `regulatory_pms_registration_no`, `regulatory_aif_name`, `regulatory_aif_registration_no`, `regulatory_aif_category`, `regulatory_ia_registration_no` | Printed on the formats | |

CRUD resources (group "Compliance", writes: admin, compliance): `regulatory-account-classes`,
`regulatory-strategy-classes`, `regulatory-security-classes`. The complaint fields are on the `complaints` resource.
No other module's table was changed.

### Functions and routes

```js
catalogue(asOf?)                                             // { formats, not_covered, review_line, verification_levels }
prepareFormat(db, code, { period_from, period_to, subject_id? }, user)
// -> { format, period_from, period_to, subject_id, subject_label, document, validation, cross_checks, errors, warnings, can_generate, figures, review_line }
generateFormat(db, code, input, user)                        // 422 while validation has errors; else the register entry
listFormatFilings(db, { format_code?, status? })   getFormatFiling(db, id)   downloadFormatFiling(db, id, 'xlsx' | 'csv')
reviewFormatFiling(db, id, user)   fileFormatFiling(db, id, { filed_on, filing_reference? }, user)   deleteFormatFiling(db, id, user)
```

| Route | Roles | Result |
|---|---|---|
| `GET /api/regulatory/formats?as_of` | admin, compliance, operations, checker, fund_manager | the catalogue |
| `POST /api/regulatory/formats/:code/validate` `{ period_from, period_to, subject_id? }` | as above | `prepareFormat` (stores nothing in the register) |
| `POST /api/regulatory/formats/:code/generate` (+ `notes`) | admin, compliance, operations | 201 the register entry |
| `GET /api/regulatory/format-filings?format_code&status`, `/:id` | as the catalogue | list (no document); one entry with `document`, `validation`, `cross_checks` |
| `GET /api/regulatory/format-filings/:id/download?format=xlsx\|csv` | as the catalogue | the stored file, byte for byte; `X-Content-SHA256` |
| `POST /api/regulatory/format-filings/:id/review` | admin, compliance; not the user who generated it | the entry |
| `POST /api/regulatory/format-filings/:id/file` `{ filed_on, filing_reference? }` | admin, compliance | the entry |
| `DELETE /api/regulatory/format-filings/:id` | admin, compliance, operations | 204 (only while not reviewed) |

Register entry (`regulatory_format_filing`): format code, template version, period, subject (firm or account), status
`generated` → `reviewed` → `filed`, the filled layout, validation and cross-checks as generated, both files with their
SHA-256, who generated, reviewed and filed it and when, filing reference, notes. Files are stored, so a download is the
file that was hashed. A filed entry cannot change or be deleted. Generating again makes a new entry. Every route needs a
user whose access is not limited to some clients (403 otherwise), as for the filing packs. Text cells that start with
`=`, `+`, `-` or `@` get a leading apostrophe in both files.

The Excel workbook has one worksheet per sheet of the layout, in order, then "About this file" (template version,
source, verification level, known gaps, who generated it, the review line). The CSV has every table in the same order.

## Tests

```
WC_TEST_DB=wealthcortex_p3_regulatory npx vitest run src/modules/regulatory
```

## Known limits

- Regulatory formats: see the verification table and each template's `known_gaps`. Nothing is uploaded anywhere; the
  files are for review and transcription. One currency. Figures follow the daily valuation record, so rebuild it after
  back-dated postings (a stale record shows up as a failed cross-check).
- The register stores each file in the database (a monthly report is a few tens of kilobytes).

- The packs are fixed lists of builders per kind; there is no editor for choosing sections.
- Complaints and the related-party register are firm-wide and not limited by `user_scope`.
- Fee credit notes (`FEE_CREDIT`, an income type) are not netted off fees.
- The fund summary shows no NAV for a fund with unit classes.
- `generate-all` runs in the request, one account after another.
- Comparison matches tables by position, so it is meant for two filings of the same kind.
- One currency.

## Access rules

Roles (admin always passes; `viewer` has no access to filings or the complaints register):

| Route | Roles |
| --- | --- |
| `GET /regulatory/filings`, `/:id`, `/:id/export`, `/:id/compare/:otherId`, `GET /regulatory/complaints` | compliance, operations, checker, fund_manager |
| `POST /regulatory/filings`, `PUT`/`DELETE /regulatory/filings/:id`, `POST /:id/rebuild`, `POST /regulatory/complaints/:id/resolve`, `POST /regulatory/disclosure/generate-all` | compliance, operations |
| `POST /regulatory/filings/:id/review`, `/file` | compliance |

Per-client isolation (users with access rules, see `lib/access.js`):

- A filing pack is about the whole firm, so every filing route (and `buildPack`) refuses a user whose access is limited
  to some clients with 403.
- The complaints register and `resolveComplaint` follow the complaint's account: other clients' complaints are left
  out or answer 404. Complaints recorded against no account stay visible, as in the generic `/complaints` list.
- The compliance reports get `visibleAccountIds` (null for an unrestricted user): `complaintsSummary` counts only
  those accounts' complaints and `aifFundSummary` returns no tables. The other builders already work from `accountIds`.
- Disclosure statements are generated for the accounts of the coverage the user may see.
- Related parties are firm reference data (`scope: false`).

Review: nobody with a hand in the draft may review it: not the user who prepared or rebuilt it, and not one who
changed its notes since the last review (`allow_self_approval` lifts this). Changing the notes of a reviewed filing
sends it back to draft. Review and filing lock the row and check its status.

Request bodies: a filing takes `kind`, `period_from`, `period_to`, `strategy_id`, `notes`; `file` takes `filed_on`;
resolving a complaint takes `resolved_date` and `resolution`. Notes are text of at most 5000 characters.

Exports: downloads are sent with `downloadHeaders` (attachment, safe file name, `nosniff`). For Excel, text cells that
start with `=`, `+`, `-` or `@` get a leading apostrophe (`safeResult`); numeric cells are untouched.
