# reconciliation

Compares the books with what a custodian or bank reports, records every difference as a break,
and lets operations explain or resolve each one.

Files: `match.js` (pure matching), `templates.js` (statement templates for the import
framework), `service.js` (runs and breaks), `index.js` (routes and reports; re-exports the
others).

Tables: `recon_run`, `recon_break` (migration 035), `recon_tolerance`, `recon_break_comment` and the sign-off,
ageing and assignment columns (migration 110). "Ours" is the books, "theirs" is the
statement, and `difference = ours − theirs` everywhere.

## How a reconciliation works

1. A statement file is loaded through the import framework with one of the statement
   templates. It is validated like any import (heading mapping, row errors, corrections) and
   stays `validated`: statements are never submitted or posted.
2. `runRecon` compares the **valid** rows of that batch with the books and stores the breaks.
3. Breaks are assigned, commented on, and marked `explained` or `resolved` with a note and a reason, or reopened.
4. `rerunRecon` compares again after corrections.
5. When no break is open, somebody other than the person who ran it signs the run off.

| Kind | Statement template | Ours | Compared on |
|---|---|---|---|
| `holdings` | `custodian_holdings` (account code or custody client id, security ISIN or code, quantity, as-of date) | `holdingsAsOf` quantity | account + security |
| `cash` | `bank_balances` (account code or bank account number, date, balance) | `cashBalance` | account |
| `transactions` | `custodian_transactions` (account, security, trade date, type, quantity, amount, reference) | posted `txn` rows with a security whose type moves quantity | one to one, see below |

- **Scope is the accounts on the statement.** A holding in an account the statement does not
  mention is not a break; a security we hold in an account that is on the statement, but which
  the statement leaves out, is `missing_theirs`.
- **Dates.** Holdings and cash are compared on each statement row's own date; `as_of` in the
  request overrides them all. Transactions cover the first to the last trade date on the
  statement unless `from` / `to` are given. What was asked for is kept in `recon_run.params`;
  `as_of` / `period_from` / `period_to` hold what the run covered.
- **Tolerance.** A run started without `tolerance` uses the tolerance rules (below). With `tolerance`, that
  one absolute figure applies to every line: units for holdings, money for cash and for the amount of a
  transaction. A difference up to and including the tolerance is a match.
- Several statement lines for one account + security are added up. A zero line with nothing in
  the books is a match.
- **Transactions** (`matchTransactions`): first pair rows of the same account that carry the
  same reference (`txn.external_ref`, case ignored); such a pair is a `quantity` break if the
  quantities differ, an `amount` break if the amounts differ by more than the tolerance.
  Then pair what is left on account, security, date, quantity and amount within tolerance;
  among several candidates the closest amount wins, then the lowest id, and every row is used
  once. Quantities and amounts are compared without sign; a statement row with no amount is
  matched on the other attributes. With a date window (tolerance rules) rows that many days apart
  are paired too, after every same-date pair. Then, with group matching on, what is still left is
  matched several to one by account, security and date: one book entry against two or more
  statement lines whose quantities add up to it (and whose amounts add up within tolerance), then
  one statement line against two or more book entries of one type. All the candidates together
  are tried first, then smaller combinations (at most 12 candidates are searched). Leftovers are
  `missing_ours` (on the statement only) and `missing_theirs` (in the books only).

## Tolerance rules

`recon_tolerance` is a declared master (`/api/recon-tolerances`, screen under Reference) with
maker-checker: a new or edited rule counts only once someone else has approved it, and only while
it is active. One row per kind and security type; the row without a security type is the kind's default.

- `abs_tolerance` and `pct_tolerance`: a difference is within tolerance when it is at most the
  absolute figure, **or** at most that percentage of the statement's figure. A percentage never
  matches a figure against nothing. Holdings and transactions take the rule of the security's
  type, else the default; cash has only a default.
- `date_window_days` (0 to 10) and `group_matching` are read from the transactions default row.
  Without a default row: exact figures, same date, group matching on.
- The rules a run used are copied into `recon_run.params.rules` (`tolerance_source` is `rules` or
  `request`), so a rerun compares the same way even if the rules changed since. Runs made before
  the rules existed are rerun with their one figure and without group matching.

## Breaks from run to run

- `first_seen_on` is the statement date of the line when a break is first found. `lineage_id` is
  the id of the first break of the chain; comments (`recon_break_comment`) hang on it.
- A new run looks, for each account on its statement, at the latest earlier finished run of the
  same kind that covered that account (`recon_run.account_ids`). A break with the same type,
  account, security and key keeps its first-seen date, comment thread and assignee
  (`carried_from_run_id` says where from). It keeps status, note and reason only if it was
  `explained` and the difference is the same size. A break that was marked `resolved` and is
  still there is open again with `detail.recurred = true`.
- **Age** is today minus `first_seen_on` (`age_days`). Buckets: 0 to 1, 2 to 3, 4 to 7, 8 to 30,
  over 30 days (`ageBuckets()`).
- A break **still stands** (`current=1`, the ageing summary and report) unless a later finished
  run replaced it: for holdings and cash a later run covering the account, for transactions a
  later run of the same statement.
- Reasons (`REASON_CODES`): `timing`, `missing_transaction`, `corporate_action`, `booking_error`,
  `statement_error`, `fees_charges`, `rounding`, `other`. Optional in the API, asked for by the screen.

## Sign-off

`POST /runs/:id/sign-off` records who confirmed the run and when. It is refused while a break is
open (422), and to the person who started the run or ran it last (403; the firm's
`allow_self_approval` parameter applies). A signed-off run cannot be rerun and its breaks cannot
change status (422) until `POST /runs/:id/reopen` with a reason takes the sign-off back. Comments
and assignment stay possible. Both steps are audited.

Break types: `missing_ours`, `missing_theirs`, `quantity`, `amount` (`price` is allowed by the
table but not produced). `recon_break.key` is `accountId|securityId` for holdings, the account
id for cash, and the reference (or `date type quantity`, or `txn <id>`) for transactions.
`detail` carries `date` and, where they apply, `row_no`, `txn_id`, `matched_by`, `type`,
`our_amount`, `their_amount`.

A rerun replaces the run's breaks. A break that is still there (type, account, security, key) keeps
its first-seen date, comments and assignee; its status, note and reason survive only with the same difference.

## Routes

All under `/api/recon`. Reads need any signed-in user; writes need `admin` or `operations`.

| Route | Result |
|---|---|
| `POST /runs` `{ kind, batch_id, as_of?, from?, to?, tolerance? }` | 201 with the run as `GET /runs/:id` returns it. 422 if the batch is not a validated statement of the matching template or has no valid rows |
| `GET /runs?kind=&batch_id=&page=&pageSize=` | `{ rows, total, page, pageSize }`, newest first; each row has `open_count`, `created_by_name`, `batch_status` |
| `GET /runs/:id` | the run plus `summary: [{ break_type, total, open, explained, resolved }]` |
| `POST /runs/:id/rerun` | compares again; same shape |
| `GET /runs/:id/breaks.csv` | every break of the run |
| `POST /runs/:id/sign-off` `{ note? }`, `POST /runs/:id/reopen` `{ reason }` | the run (admin, operations, checker) |
| `GET /breaks?run_id=&status=&break_type=&account_id=&kind=&q=&assigned_to=&mine=1&unassigned=1&reason_code=&min_age=&current=1&sort=age&page=&pageSize=` | `{ rows, total, page, pageSize }` with `account_code/name`, `security_code/name`, `isin`, `resolved_by_name`, `kind`, `first_seen_on`, `age_days`, `assigned_to_name`, `comment_count`, `signed_off` |
| `GET /breaks/:id` | one break, same shape |
| `PUT /breaks/:id` `{ status, note, reason_code? }` | the break. `status`: `open`, `explained`, `resolved`; a note is required unless reopening |
| `POST /breaks/bulk` `{ ids, status, note, reason_code? }` | `{ updated, rows }` |
| `POST /breaks/assign` `{ ids, assigned_to }` | `{ updated, rows }`; `assigned_to: null` takes them back |
| `GET /breaks/:id/comments`, `POST /breaks/:id/comments` `{ body }` | the thread, oldest first; 201 with the new comment |
| `GET /ageing?kind=` | `{ buckets, rows: [{ kind, total, oldest_days, unassigned, d0_1, d2_3, d4_7, d8_30, d31 }], total }` of open breaks that still stand |
| `GET /meta` | `{ kinds, break_statuses, reason_codes, age_buckets }` |
| `/api/recon-tolerances` | the tolerance rules as a CRUD resource with approve / reject |

Reports (`registerReport`, category Operations): `recon-open-breaks` (open breaks of runs made
since a date, optionally one kind), `recon-break-ageing` (open breaks that still stand, oldest first,
with the count per age bucket) and `recon-holdings-statement` (every line of a holdings
run, matched or not; `recon_run_id` defaults to the latest holdings run). The statement reads
the books as they stand when the report is run.

## Exported functions

From `modules/reconciliation/index.js`. Functions that write expect a transaction client.

```js
runRecon(db, { kind, batchId, asOf, from, to, tolerance }, user)   // -> recon_run row (snake_case keys batch_id / as_of are accepted too)
rerunRecon(db, runId, user)                                        // -> recon_run row
getRun(db, id)            // run + summary; 404
listRuns(db, { kind, batch_id, page, pageSize })
listBreaks(db, { run_id, status, break_type, account_id, kind, q, page, pageSize })
setBreakStatus(db, ids, { status, note, reason_code }, user)       // -> updated rows; audits each
assignBreaks(db, ids, assignedTo, user)                            // -> updated rows
getBreak(db, id, user)  listComments(db, breakId, user)  addComment(db, breakId, body, user)
signOffRun(db, id, { note }, user)  reopenRun(db, id, { reason }, user)
ageingSummary(db, user, { kind })                                  // open breaks by age, cut to the user's coverage
loadToleranceRules(db, kind)                                       // { default: { abs, pct, date_window_days, group_matching }, by_type }
REASON_CODES  reasonLabel(code)
breaksCsv(db, runId)      // -> CSV text
holdingsStatement(db, runId)   // -> { run, lines } with matched lines included
compareHoldings(db, rows, { asOf, tolerance })      // rows: [{ row_no, account_id, security_id, quantity, as_of }]
compareCash(db, rows, { asOf, tolerance })          // rows: [{ row_no, account_id, balance, date }]
compareTransactions(db, rows, { from, to, tolerance })
breakLabel(type)  KINDS  BREAK_STATUSES  TEMPLATE_FOR_KIND

// match.js (pure)
compareBalances(ours, theirs, { tolerance, type })  // [{ key, value }] each -> { lines, matched, breaks }; tolerance: figure, { abs, pct } or (item) => either
matchTransactions(ours, theirs, { tolerance, toleranceFor, dateWindow, groups })   // -> { pairs, groups, unmatched_ours, unmatched_theirs, matched }
withinTolerance(ours, theirs, tolerance)  toleranceOf(rules, securityTypeId)  ageBucket(days)  ageBuckets()
```

## Known limits

- Reconciliations against a fund accountant (trial balance, P&L, balance sheet) and file
  exchange with custodians are not built.
- A run is not limited by the user's coverage; the routes are for operations staff.
- Transaction matching is greedy in statement order, not a best overall assignment; group matching
  needs the same account, security and date on both sides and searches at most 12 candidates.
- Statement layouts are the import templates; the saved layout profiles of the `feeds` module are not used here.
- Ageing counts calendar days, and a comment thread whose break disappeared in a rerun is no longer shown.
- Trade and settlement dates are not distinguished: the statement's date is compared with
  `txn.trade_date`.
- Cash is one balance per account (the sum of posted `net_amount`), not per bank account.

## Tests

```
WC_TEST_DB=wealthcortex_test_imports WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,imports,reconciliation WC_MIGRATION_PREFIXES=00,03 npx vitest run src/modules/reconciliation
```

## Security

| Route | Roles | Coverage |
|---|---|---|
| `GET /recon/meta` | any | none (constants) |
| `GET /recon/runs`, `/recon/runs/:id`, `/recon/runs/:id/breaks.csv` | any | users who see every client only (403 otherwise) |
| `POST /recon/runs`, `POST /recon/runs/:id/rerun` | admin, operations | users who see every client only |
| `GET /recon/breaks` | any | cut down to the accounts the user covers |
| `PUT /recon/breaks/:id`, `POST /recon/breaks/bulk` | admin, operations | a break of an account outside the coverage is a 404, and nothing in the call is changed |

- A run compares one whole statement file with the books: its counts, its summary and its export cover
  every client on the statement, so runs are not available to users limited to some clients. Breaks
  belong to one account each and are isolated per account.
| `POST /recon/runs/:id/sign-off`, `/reopen` | admin, operations, checker | users who see every client only; sign-off never by the person who ran it |
| `GET /recon/ageing`, `GET /recon/breaks/:id`, `GET /recon/breaks/:id/comments` | any | cut down to, or 404 outside, the user's accounts |
| `POST /recon/breaks/assign`, `POST /recon/breaks/:id/comments` | admin, operations | 404 outside the coverage, and nothing in the call is changed |
| `/api/recon-tolerances` | read: any; write: admin, operations; approve: checker, admin (never the maker) | none (firm settings) |

- `setBreakStatus` reads `status`, `note` and `reason_code` only (note at most 2,000 characters, at most 5,000 ids);
  `runRecon` reads `kind`, `batch_id`, `as_of`, `from`, `to`, `tolerance` only. A comment is at most 2,000 characters.
- A tolerance rule hides differences, so it is maker-checker: pending and rejected rules are never applied.
- `breaks.csv` is an attachment with `nosniff`; statement references and notes go through `safeRows`.
- The two reports (`recon-open-breaks`, `recon-holdings-statement`) are limited to operations, checker
  and compliance and, having no coverage, are refused by the report runner to restricted users.
- Audit: `run`, `rerun`, `sign_off` and `reopen` on `recon_run`; `explain` / `resolve` / `reopen` / `assign` /
  `comment` on `recon_break`; the CRUD actions on `recon_tolerance`; all in the transaction of the change.
