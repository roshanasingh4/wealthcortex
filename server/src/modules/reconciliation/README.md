# reconciliation

Compares the books with what a custodian or bank reports, records every difference as a break,
and lets operations explain or resolve each one.

Files: `match.js` (pure matching), `templates.js` (statement templates for the import
framework), `service.js` (runs and breaks), `index.js` (routes and reports; re-exports the
others).

Tables (migration 035): `recon_run`, `recon_break`. "Ours" is the books, "theirs" is the
statement, and `difference = ours − theirs` everywhere.

## How a reconciliation works

1. A statement file is loaded through the import framework with one of the statement
   templates. It is validated like any import (heading mapping, row errors, corrections) and
   stays `validated`: statements are never submitted or posted.
2. `runRecon` compares the **valid** rows of that batch with the books and stores the breaks.
3. Breaks are marked `explained` or `resolved` with a note, or reopened.
4. `rerunRecon` compares again after corrections.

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
- **Tolerance** is an absolute figure: units for holdings, money for cash and for the amount of
  a transaction. A difference up to and including it is a match.
- Several statement lines for one account + security are added up. A zero line with nothing in
  the books is a match.
- **Transactions** (`matchTransactions`): first pair rows of the same account that carry the
  same reference (`txn.external_ref`, case ignored); such a pair is a `quantity` break if the
  quantities differ, an `amount` break if the amounts differ by more than the tolerance.
  Then pair what is left on account, security, date, quantity and amount within tolerance;
  among several candidates the closest amount wins, then the lowest id, and every row is used
  once. Quantities and amounts are compared without sign; a statement row with no amount is
  matched on the other attributes. Leftovers are `missing_ours` (on the statement only) and
  `missing_theirs` (in the books only).

Break types: `missing_ours`, `missing_theirs`, `quantity`, `amount` (`price` is allowed by the
table but not produced). `recon_break.key` is `accountId|securityId` for holdings, the account
id for cash, and the reference (or `date type quantity`, or `txn <id>`) for transactions.
`detail` carries `date` and, where they apply, `row_no`, `txn_id`, `matched_by`, `type`,
`our_amount`, `their_amount`.

A rerun replaces the run's breaks. The status and note of a break survive only when the same
break (type, account, security, key) is still there with the same difference.

## Routes

All under `/api/recon`. Reads need any signed-in user; writes need `admin` or `operations`.

| Route | Result |
|---|---|
| `POST /runs` `{ kind, batch_id, as_of?, from?, to?, tolerance? }` | 201 with the run as `GET /runs/:id` returns it. 422 if the batch is not a validated statement of the matching template or has no valid rows |
| `GET /runs?kind=&batch_id=&page=&pageSize=` | `{ rows, total, page, pageSize }`, newest first; each row has `open_count`, `created_by_name`, `batch_status` |
| `GET /runs/:id` | the run plus `summary: [{ break_type, total, open, explained, resolved }]` |
| `POST /runs/:id/rerun` | compares again; same shape |
| `GET /runs/:id/breaks.csv` | every break of the run |
| `GET /breaks?run_id=&status=&break_type=&account_id=&kind=&q=&page=&pageSize=` | `{ rows, total, page, pageSize }` with `account_code/name`, `security_code/name`, `isin`, `resolved_by_name`, `kind` |
| `PUT /breaks/:id` `{ status, note }` | the break. `status`: `open`, `explained`, `resolved`; a note is required unless reopening |
| `POST /breaks/bulk` `{ ids, status, note }` | `{ updated, rows }` |
| `GET /meta` | `{ kinds, break_statuses }` |

Reports (`registerReport`, category Operations): `recon-open-breaks` (open breaks of runs made
since a date, optionally one kind) and `recon-holdings-statement` (every line of a holdings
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
setBreakStatus(db, ids, { status, note }, user)                    // -> updated rows; audits each
breaksCsv(db, runId)      // -> CSV text
holdingsStatement(db, runId)   // -> { run, lines } with matched lines included
compareHoldings(db, rows, { asOf, tolerance })      // rows: [{ row_no, account_id, security_id, quantity, as_of }]
compareCash(db, rows, { asOf, tolerance })          // rows: [{ row_no, account_id, balance, date }]
compareTransactions(db, rows, { from, to, tolerance })
breakLabel(type)  KINDS  BREAK_STATUSES  TEMPLATE_FOR_KIND

// match.js (pure)
compareBalances(ours, theirs, { tolerance, type })  // [{ key, value }] each -> { lines, matched, breaks }
matchTransactions(ours, theirs, { tolerance })      // -> { pairs, unmatched_ours, unmatched_theirs, matched }
```

## Known limits

- Reconciliations against a fund accountant (trial balance, P&L, balance sheet) and file
  exchange with custodians are not built.
- A run is not limited by the user's coverage; the routes are for operations staff.
- Transaction matching is greedy in statement order, not a best overall assignment.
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
- `setBreakStatus` reads `status` and `note` only (note at most 2,000 characters, at most 5,000 ids);
  `runRecon` reads `kind`, `batch_id`, `as_of`, `from`, `to`, `tolerance` only.
- `breaks.csv` is an attachment with `nosniff`; statement references and notes go through `safeRows`.
- The two reports (`recon-open-breaks`, `recon-holdings-statement`) are limited to operations, checker
  and compliance and, having no coverage, are refused by the report runner to restricted users.
- Audit: `run` and `rerun` on `recon_run`, `explain` / `resolve` / `reopen` on `recon_break`, in the
  transaction of the change.
