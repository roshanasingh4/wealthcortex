# regulatory: compliance registers, working reports and filing packs

Complaints register, related-party register, ten working reports for portfolio managers and alternative funds,
and a filing workflow that stores the figures of a period, has them reviewed by a second person and freezes them
once filed.

**Everything here is an internal working report prepared to assist regulatory filing.** The content follows what
portfolio managers and funds commonly disclose; it is not an official format and reproduces no regulator's form.
Every report and pack says so in a footnote (`WORKING_NOTE`).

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

## Tests

```
WC_TEST_DB=wealthcortex_test_funds WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,performance,fees,reports,funds,regulatory WC_MIGRATION_PREFIXES=00,02,06,07 npx vitest run src/modules/regulatory
```

## Known limits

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
