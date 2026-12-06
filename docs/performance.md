# Performance at the size of a real firm

How WealthCortex behaves with 500, 2,000 and 10,000 client accounts: what was slow, what was fixed, what is still
slow and why, and what to give it in production. Every figure here was measured on the machine described below
unless it says **extrapolated**. Run it again on your own hardware before relying on it (see "How to re-run").

## Summary

| At 10,000 accounts, 5 years, 2.45 million transactions | Before | After |
|---|---:|---:|
| Returns of every account for the whole firm, 3 years | API process died (out of memory at 4.4 GB), every user signed out | 89.8 s, 1.2 GB |
| Returns of every account for the whole firm, 1 year | 41.9 s, 3.6 GB | 30.9 s, 0.7 GB |
| Monthly report to the regulator (the invented data stops it at its validation step, after all the work) | more than 5 minutes (gave up), 3 GB | 25.5 s, 0.8 GB |
| Cancelling a posted fee run for the firm (one invoice per account) | about 6 minutes more than after (36 ms per invoice, measured) | 91 s |
| Transaction list for the whole firm, first page | 1.76 s | 0.20 s |
| Performance summary for the whole firm | 5.57 s | 2.23 s |
| Holdings for the whole firm, combined, today | 6.59 s | 4.67 s |
| Dashboard for the whole firm | 6.82 s | 4.73 s |
| Holdings statement for the whole firm on screen | 8.1 s, 134 MB of JSON | 5.1 s, 7.3 MB (first 10,000 lines; files have all) |
| Holdings statement for the whole firm as PDF / Excel | not run: about 35 KB and 20 KB of memory a row (measured at 2,000 accounts) means about 7 GB and 4 GB for 196,000 rows | refused with a message that suggests CSV |
| Transaction statement for the whole firm, 1 year (CSV) | not run: quadratic paging (8.5 s at 2,000 accounts) | 7.2 s |
| Alert evaluation, three rules over the firm | 27.3 s | 7.1 s |
| Daily processing, one business day, every step | 137 s | 103 s |
| Fee accruals for the firm, 30 days | 99.6 s | 42.0 s |

| At 2,000 accounts, 4 years | Before | After |
|---|---:|---:|
| Transaction statement for the whole firm, 1 year (CSV) | 8.5 s, 352 statements | 1.0 s, 7 statements |
| Monthly report to the regulator / quarterly disclosure tables | 84 s / 29.6 s | 2.3 s / 3.1 s |
| Returns of every account for the whole firm, 1 year | 8.0 s, 2.2 GB | 5.8 s, 0.7 GB |
| Performance summary for the whole firm | 0.63 s | 0.36 s |
| Fee run for the firm: calculate / create | 17.0 s / 15.9 s | 13.3 s / 11.1 s |
| Fee accruals for the firm, 30 days | 15.1 s | 5.9 s |

At 500 accounts every read measured answers in under 0.5 s for one user, except whole-firm returns by account
(1.4 s for a year, 3.9 s for three) and the whole-firm holdings PDF (1.1 s).

## Method

- **Data.** `npm run loadgen -w server` (`server/src/cli/loadgen.js`) builds an invented firm of a given size in a
  scratch database named `wealthcortex_load_<name>`. It refuses any other name and refuses to run with
  `NODE_ENV=production`; it drops and creates again the database it is given. Everything follows from `--seed`
  (default 20240501) and `--as-of`, so two runs give the same data.
- **How the bulk load stays honest.** Posting millions of transactions one at a time would take many hours, so the
  generator works out every transaction in date order in memory, takes its amounts from the posting service's own
  `computeAmounts`, its lots, closures, ledger entries and capital flows from the engine's own `applyTxn`, and each
  security's holding-period rule from the engine's `holdingRule` (so every closure's term comes from `termOf`, as
  `postTransaction` does it), then inserts everything in bulk. It checks the whole load (no orphans, every
  transaction's ledger balanced, every lot's remaining quantity equal to opened less closed, no negative cash) and
  replays a deterministic sample of 25 accounts, transaction by transaction, through the real `postTransaction`
  into shadow accounts, comparing every stored row: each transaction column by column (tax parts included), then
  lots, closures, ledger entries, capital flows, audit rows, positions (quantity and cost per security) and the
  balance of every ledger account, cash among them. The replay is rolled back. `--verify-only` repeats the replay
  against an existing scratch database after applying pending migrations (and refuses one that the benchmark's
  write suites have changed since it was generated). Daily valuations, positions and returns
  are built by the real performance batch.
- **Load.** `npm run bench -w server` (`server/bench/run.js`) starts the API as its own process on port 4100
  against a scratch database, with `WC_SERVER_TIMING=1` so that each response carries the time spent waiting for
  PostgreSQL and the number of statements, signs in as the generated users and runs suites:
  - `reads`: the endpoints behind the busiest screens, one user, 15 calls each (5 for whole-firm work) after one
    warm-up call; p50, p95, database time, statements, payload, and the API's peak resident memory during the
    read (resident memory shrinks slowly, so it is an upper bound for that read).
  - `pickers`: size and time of every picker and list the web app fills by itself.
  - `load`: a weighted mix of the reads at 1, 10 and 50 concurrent virtual users for 20 seconds each, two in three
    of them relationship managers limited to their own clients, each sending its next request as soon as the last
    one is answered. A person reading screens sends one every few seconds, so 50 such users are far more than 50
    people.
  - `writes` and `batch`: posting; a 5,000-row import (check, approve, post, delete); a cash dividend for every
    holder of the most widely held share and its reversal; a fee run for the whole firm (calculate, create, approve,
    post, cancel with a second approval); a model rebalance for a strategy; a 200-account block order to allocation;
    then alert evaluation, a full day of daily processing, 30-day cache, performance, income and fee accrual
    rebuilds, and regulatory output. They undo what can be undone; each run moves the processing date one business
    day on and leaves a little more data behind (the reversed rows), so a later run works on a slightly larger
    database.
  The driver uses only Node's built-in `http` client and the `pg` driver the server already depends on.
- **Before and after.** "Before" is the code at commit `ad977f0`, started from a copy of it with `--server-dir`;
  "after" is the code with the fixes below. Both run against the same database. At 10,000 accounts some "before"
  reads were not run, or were stopped, because they took the API down or would have run for hours; each is marked.
- **Identical results.** The fixes do not change any answer. The same 17 requests (returns, performance summaries,
  holdings combined and by account, today and a year ago, the holdings, appraisal and transaction statement
  reports, the dashboard, a page of transactions) were answered by the old and the new code against the same
  database and compared byte for byte: the only difference is the report's `generated_at`. A rebuild of 91 days of
  the daily cache for 200 accounts by the new code over rows written by the old code rewrote none of the 296,413
  position rows (the old code, run the same way, rewrote the same 5,400 account-value rows that were out of date).
  The server test suite passes.

## Machine and PostgreSQL

- Apple M5 Pro, 18 cores, 64 GB of memory, internal SSD; macOS (Darwin 27.2); Node.js 26.4.0.
- PostgreSQL 16.14 (Homebrew), on the same machine, **at its default settings**: `shared_buffers` 128MB,
  `work_mem` 4MB, `maintenance_work_mem` 64MB, `effective_cache_size` 4GB, `max_connections` 100,
  `max_wal_size` 1GB, `random_page_cost` 4, `max_parallel_workers_per_gather` 2, `jit` on, `synchronous_commit` on.
- The API ran with its defaults: one process, `PG_POOL_MAX` 20.
- With the database on the same machine every statement's round trip is well under a millisecond. On a separate
  database server, work that runs many statements (imports, fee posting, daily processing) slows down by the round
  trip times the statement count shown in the tables.

## Tiers

| Tier | Accounts | Families / owners | Securities | History | Prices | Transactions (per account per year) | Lots | Ledger entries | Daily position rows | Database | Generated in |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|
| S | 500 | 227 / 333 | 300 | 3 years, 762 business days | 228,600 | 50,236 (33) | 19,193 | 121,250 | 5.6 million | 1.3 GB | 85 s |
| M | 2,000 | 909 / 1,333 | 800 | 4 years, 1,016 business days | 812,800 | 272,965 (34) | 97,123 | 663,559 | 33.3 million | 7.0 GB | 488 s |
| L | 10,000 | 4,545 / 6,667 | 2,000 | 5 years, 1,270 business days | 2,540,000 | 2,452,188 (49) | 939,159 | 6,151,568 | 235 million | 48 GB | about 5 hours |

Securities are three quarters listed shares, the rest mutual funds and bonds; each strategy trades a part of the
list, accounts hold 18 to 34 names, buy and sell some 22 times a year and also receive dividends, coupons, fees,
deposits and withdrawals. Six in ten accounts are older than the history; the rest open during it. The middle and
large tiers were generated with an earlier version of the generator and of the cache rebuild (the small tier now
builds in 85 s instead of 113 s); `--verify-only` replayed their samples against the posting code as it is now.

| Replay through `postTransaction` (25 accounts each) | S | M | L |
|---|---:|---:|---:|
| Stored rows compared, all identical | 13,347 | 16,943 | 33,221 |

At 10,000 accounts, `position_daily` is 35 GB of the 48 GB (about 150 bytes a row with its index): the database
grows by about 1 MB per account per year of history, nearly all of it the daily valuation cache.

## Results

### Reads, one user

Median (p50) of each read; the full results (p95, database time, statements, payload, memory) are in the JSON the runner writes. "Before" at 500 and 2,000 accounts was measured again with the same driver as "after"; at 10,000 accounts "failed" means the API process had died in the read before (whole-firm returns, out of memory) and "not run" that the old code was left out because it would have run for hours or exhausted memory (the paged transaction statement, the whole-firm PDF and Excel files). At 10,000 accounts reads that touch one account or family read cold pages from a 48 GB database through 128 MB of shared buffers, so they vary from run to run more than the others. The whole-firm holdings PDF at 2,000 accounts (4.6 s after) was measured before the PDF row limit existed; it has more than 20,000 rows, so it is now refused with the suggestion to download CSV. The model drift screen grows with each run of the write suite, which leaves a model assigned to the strategy behind.

| Read (p50) | S before | S after | M before | M after | L before | L after |
|---|---:|---:|---:|---:|---:|---:|
| holdings: one account, today | 11.7 ms | 10.3 ms | 12.4 ms | 9.5 ms | 41.1 ms | 42.5 ms |
| holdings: one family, today | 10.4 ms | 9.4 ms | 19.7 ms | 15.9 ms | 158 ms | 242 ms |
| holdings: one relationship manager | 56.9 ms | 51.1 ms | 110 ms | 105 ms | 201 ms | 186 ms |
| holdings: whole firm, consolidated, today | 175 ms | 168 ms | 758 ms | 724 ms | 6.59 s | 4.67 s |
| holdings: whole firm, a year ago | 134 ms | 125 ms | 621 ms | 583 ms | 6.41 s | 3.87 s |
| holdings: whole firm, a line per account | 248 ms | 216 ms | 1.00 s | 884 ms | - | 5.53 s |
| valuation by account: whole firm | 149 ms | 138 ms | 661 ms | 617 ms | 5.77 s | 4.03 s |
| transactions: one account, first page | 1.9 ms | 1.9 ms | 5.1 ms | 4.8 ms | 12.3 ms | 8.6 ms |
| transactions: whole firm, first page | 11.3 ms | 12.1 ms | 29.2 ms | 31.2 ms | 1.76 s | 195 ms |
| transactions: whole firm, page 500 | 24.9 ms | 25.9 ms | 44.4 ms | 39 ms | 1.66 s | 217 ms |
| transactions: whole firm, search a contract reference | 30.6 ms | 21.1 ms | 56.9 ms | 46.3 ms | 514 ms | 380 ms |
| client search (three letters) | 1.1 ms | 1.2 ms | 2.5 ms | 2.4 ms | 16.3 ms | 10.5 ms |
| account picker (lookup) | 0.8 ms | 0.8 ms | 1.8 ms | 1.5 ms | 5.4 ms | 6.9 ms |
| security search | 1.4 ms | 1.3 ms | 2.9 ms | 1.9 ms | 4.6 ms | 6.1 ms |
| dashboard: whole firm | 186 ms | 178 ms | 817 ms | 742 ms | 6.82 s | 4.73 s |
| dashboard: one relationship manager | 58.4 ms | 53.5 ms | 120 ms | 111 ms | 217 ms | 200 ms |
| dashboard: one family | 9.1 ms | 9.1 ms | 14.6 ms | 13.9 ms | 29.3 ms | 25 ms |
| performance summary: one account | 36 ms | 26.4 ms | 48.5 ms | 35.9 ms | 32.1 ms | 27.1 ms |
| performance summary: whole firm | 163 ms | 107 ms | 627 ms | 359 ms | 5.57 s | 2.23 s |
| returns: one account, 5 years | 31.9 ms | 21 ms | 34.6 ms | 24.5 ms | 32.8 ms | 22.3 ms |
| returns: whole firm by account, 1 year | 1.98 s | 1.41 s | 7.99 s | 5.85 s | 41.9 s | 30.9 s |
| returns: whole firm by account, 3 years | 5.45 s | 3.92 s | 24.2 s | 17.3 s | API died, out of memory | 89.8 s |
| report: holdings, one account (PDF) | 10 ms | 10.7 ms | 10.3 ms | 11.5 ms | 14.5 ms | 8.5 ms |
| report: holdings, whole firm (JSON) | 224 ms | 194 ms | 1.12 s | 817 ms | 8.11 s | 5.14 s |
| report: holdings, whole firm (Excel) | 532 ms | 482 ms | 2.30 s | 1.99 s | not run | refused: 195,991 rows |
| report: holdings, whole firm (PDF) | 1.13 s | 1.07 s | 4.71 s | 4.59 s | not run | refused: 195,991 rows |
| report: transaction statement, whole firm, 1 month (Excel) | 179 ms | 103 ms | 596 ms | 305 ms | not run | 2.05 s |
| report: transaction statement, whole firm, 1 year (CSV) | 936 ms | 280 ms | 8.52 s | 1.01 s | not run | 7.24 s |
| report: assets under management | 153 ms | 145 ms | 662 ms | 659 ms | 5.24 s | 5.48 s |
| approvals inbox | 1.7 ms | 1.6 ms | 2.1 ms | 2 ms | 6 ms | 4.2 ms |
| reconciliation breaks | 0.8 ms | 0.8 ms | 1.4 ms | 1.4 ms | 2.4 ms | 1 ms |
| alerts summary (menu badge) | 0.5 ms | 0.5 ms | 1.4 ms | 1.3 ms | 1.9 ms | 4 ms |
| model drift: one strategy | 58.1 ms | 56.6 ms | 252 ms | 252 ms | 1.23 s | 1.53 s |
| firm context (every page load) | 0.6 ms | 0.6 ms | 0.6 ms | 0.6 ms | 2.5 ms | 0.9 ms |

### Under load

The weighted mix of reads, 20 seconds per level, every virtual user sending its next request as soon as the last is answered. Before and after with the same driver.

500 accounts:

| Users | Before req/s | Before p50 / p95 / p99 | After req/s | After p50 / p95 / p99 | Errors after | API peak MB after |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 137.6 | 2.5 / 51.3 / 65.1 ms | 154.1 | 2.2 / 37 / 62.2 ms | 0 | 603 |
| 10 | 378.3 | 9.9 / 112.6 / 171.5 ms | 425.8 | 8.9 / 97.2 / 150.8 ms | 0 | 461 |
| 50 | 379.2 | 104.1 / 367.6 / 601.6 ms | 428.4 | 93.7 / 326.5 / 521.1 ms | 0 | 542 |

2,000 accounts:

| Users | Before req/s | Before p50 / p95 / p99 | After req/s | After p50 / p95 / p99 | Errors after | API peak MB after |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 89.4 | 2.9 / 95.7 / 107.2 ms | 93.7 | 2.9 / 102.7 / 115.5 ms | 0 | 2025 |
| 10 | 270.6 | 11.2 / 221.5 / 363.2 ms | 333.3 | 7.4 / 173.3 / 313.3 ms | 0 | 615 |
| 50 | 291.8 | 120.2 / 594.8 / 972 ms | 339.4 | 96.3 / 476.5 / 785.8 ms | 0 | 647 |

10,000 accounts:

| Users | Before req/s | Before p50 / p95 / p99 | After req/s | After p50 / p95 / p99 | Errors after | API peak MB after |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 30.9 | 5.1 / 80.2 / 209.9 ms | 40 | 5.1 / 46.1 / 207.3 ms | 0 | 728 |
| 10 | 133.3 | 17.2 / 337.2 / 962.2 ms | 178.1 | 14.9 / 262.1 / 751.7 ms | 0 | 1291 |
| 50 | 183.5 | 170.6 / 1073.8 / 1813.3 ms | 189.3 | 158.2 / 1029.8 / 1667.5 ms | 0 | 1284 |

### Pickers and lists the web app fills by itself (after, 10,000 accounts)

| List | Rows | KB | ms |
|---|---:|---:|---:|
| account picker, nothing typed (`/accounts?lookup=1`) | 50 | 2.5 | 11 |
| account picker, typed (`/accounts?lookup=1&q=sha`) | 50 | 2.5 | 13 |
| owner picker (`/owners?lookup=1&q=sha`) | 50 | 1.7 | 7 |
| family picker (`/family-groups?lookup=1&q=sha`) | 50 | 2 | 6 |
| security picker (`/securities?lookup=1&q=ar`) | 50 | 2.3 | 3 |
| security search (`/securities/search?q=ar`) | 25 | 3.7 | 15 |
| client search (`/clients/search?q=sha`) | 30 | 2.7 | 12 |
| client tree (`/clients/tree`) | - | 30.1 | 11 |
| account list at the largest page size (`/accounts?page=1&pageSize=500`) | 500 | 667.5 | 18 |
| owner list at the largest page size (`/owners?page=1&pageSize=500`) | 500 | 254.6 | 22 |
| price list at the largest page size (`/prices?page=1&pageSize=500`) | 500 | 147.2 | 827 |
| transaction list at the largest page size (`/transactions?scope_kind=firm&page=1&pageSize=500`) | 500 | 583.4 | 215 |
| strategy picker (`/strategies?lookup=1`) | 8 | 0.3 | 1 |
| fee assignments (`/fees/assignments`) | 10000 | 3396.5 | 53 |
| fee assignment accounts (`/fees/assignments/accounts`) | 2000 | 574.3 | 9 |
| model assignments (`/models/assignments`) | 0 | 0 | 1 |
| approvals inbox (`/approvals/pending`) | 0 | 0 | 5 |
| alerts (`/alerts`) | 100 | 91.9 | 17 |
| audit log (`/admin/audit-log`) | 50 | 71.5 | 46 |
| corporate action search (`/corporate-actions/search`) | 0 | 0 | 3 |
| orders (`/orders`) | 0 | 0.1 | 10 |
| invoices (`/fees/invoices`) | 0 | 0.1 | 7 |
| fee runs (`/fees/runs`) | 0 | 0 | 3 |
| import batches (`/imports/batches`) | 0 | 0 | 3 |
| stored reports (`/reports/runs`) | 50 | 33.7 | 3 |
| tasks (`/tasks`) | 0 | 0 | 3 |
| notes (`/notes`) | 0 | 0 | 2 |
| reconciliation breaks (`/recon/breaks`) | 0 | 0 | 2 |
| user picker (`/admin/users/lookup`) | 8 | 0.7 | 1 |
| fee accruals (`/fees/accruals`) | 10000 | 1884.4 | 223 |
| fees due (`/fees/due`) | 0 | 0.1 | 5 |
| missing prices (`/prices/missing`) | 0 | 0.1 | 13 |
| rebalance runs (`/rebalance/runs`) | 0 | 0 | 2 |
| constraint breaches (`/constraints/breaches`) | 0 | 0 | 7 |
| filings (`/regulatory/filings`) | 1 | 0.6 | 2 |
| jobs (`/admin/jobs`) | 10 | 6 | 1 |

Every picker returns at most 50 matches and searches on the server; every list pages (500 rows at most). The exceptions are listed under "What remains slow".

### Writes and batch jobs

One run of each step. Each run of the suite leaves a little more data than the last (reversed postings stay), so "after" works on a slightly larger database than "before": the dividend reaches more holders each run (500 accounts: 105 holders before, 276 after; 2,000: 149 and 371; 10,000: 371), which is why that step is slower after. The monthly report to the regulator does all its work and then stops at its validation step (422) on the invented data. At 10,000 accounts only the batch suite was run with the old code, and it was stopped during the regulatory steps.

| Step | S before | S after | M before | M after | L before | L after |
|---|---:|---:|---:|---:|---:|---:|
| post a transaction: 30 single postings, one after another | 8.4 ms | 8.3 ms | 8.9 ms | 5.8 ms | - | 6.1 ms |
| post a transaction: POST /transactions/batch with 500 rows | 414 ms | 509 ms | 421 ms | 459 ms | - | 408 ms |
| import 5000 transactions: upload, validate and dry run | 10.6 s | 9.94 s | 11.1 s | 10.8 s | - | 15.8 s |
| import 5000 transactions: post | 11.0 s | 9.63 s | 12.6 s | 10.8 s | - | 15.9 s |
| import 5000 transactions: second approval | 810 ms | 953 ms | 850 ms | 908 ms | - | 987 ms |
| corporate action for every holder: apply to every holder | 231 ms | 606 ms | 378 ms | 859 ms | - | 1.25 s |
| corporate action for every holder: reverse | 152 ms | 390 ms | 212 ms | 513 ms | - | 673 ms |
| fee run for the firm: calculate (preview) | 3.25 s | 3.06 s | 17.0 s | 13.3 s | - | 1.3 min |
| fee run for the firm: create the run | 3.60 s | 2.52 s | 15.9 s | 11.1 s | - | 1.3 min |
| fee run for the firm: post | 4.16 s | 3.65 s | 18.7 s | 16.5 s | - | 1.8 min |
| fee run for the firm: second approval | 3.77 s | 3.17 s | 16.5 s | 14.2 s | - | 1.5 min |
| model rebalance for a strategy: drift screen | 68 ms | 85 ms | 251 ms | 275 ms | - | 1.84 s |
| model rebalance for a strategy: preview the rebalance | 240 ms | 272 ms | 1.01 s | 1.11 s | - | 5.85 s |
| block order across 200 accounts: create the orders | 514 ms | 504 ms | 594 ms | 654 ms | - | 910 ms |
| block order across 200 accounts: verify (constraint checks) | 585 ms | 571 ms | 659 ms | 662 ms | - | 876 ms |
| block order across 200 accounts: post the allocations | 407 ms | 415 ms | 424 ms | 414 ms | - | 506 ms |
| alerts: evaluate every rule | 364 ms | 301 ms | 1.89 s | 1.14 s | 27.3 s | 7.08 s |
| daily processing: run, every step | 2.21 s | 2.67 s | 14.2 s | 12.4 s | 2.3 min | 1.7 min |
| daily processing step: accrue_income | 158 ms | 162 ms | 1.07 s | 910 ms | 17.9 s | 6.33 s |
| daily processing step: accrue_fees | 557 ms | 394 ms | 2.90 s | 2.22 s | 29.7 s | 23.1 s |
| daily processing step: value_portfolios | 322 ms | 312 ms | 2.11 s | 1.96 s | 18.6 s | 20.3 s |
| daily processing step: compute_performance | 556 ms | 886 ms | 4.98 s | 4.68 s | 32.3 s | 30.3 s |
| daily processing step: review_constraints | 229 ms | 418 ms | 1.36 s | 1.39 s | 15.6 s | 14.8 s |
| daily processing step: evaluate_alerts | 359 ms | 450 ms | 1.69 s | 1.13 s | 22.1 s | 6.86 s |
| valuation: rebuild the daily cache, whole firm, 30 days | 1.41 s | 1.21 s | 5.89 s | 4.88 s | 48.1 s | 35.4 s |
| valuation: performance batch, whole firm, 30 days | 2.73 s | 2.53 s | 11.0 s | 9.82 s | 1.2 min | 1.1 min |
| accruals: income accruals, whole firm, 30 days | 480 ms | 561 ms | 2.27 s | 2.39 s | 22.4 s | 14.5 s |
| accruals: fee accruals, whole firm, 30 days | 3.44 s | 1.47 s | 15.1 s | 5.94 s | 1.7 min | 42.0 s |
| regulatory: monthly report to the regulator | 13.3 s (422) | 730 ms (422) | 1.4 min (422) | 2.25 s (422) | 5.0 min (gave up) | 25.5 s (422) |
| regulatory: quarterly disclosure tables | 4.63 s | 733 ms | 29.6 s | 3.05 s | 5.0 min (gave up) | 20.2 s |
| regulatory: portfolio manager filing for the quarter | 2.07 s | 1.04 s | 8.96 s | 3.86 s | - | 29.9 s |
| regulatory: client statement, one account | 1.05 s | 67 ms | 8.13 s | 227 ms | - | 1.18 s |
| regulatory: investor disclosure statements (PDF) for one strategy | 2.70 s | 2.04 s | 13.6 s | 11.3 s | - | 1.2 min |

## What was fixed

In order of what it did for people using the system. Each gives the same results as before.

1. **Whole-firm returns ran out of memory.** `GET /performance/returns` for the whole firm read every account's
   daily values at once and held every day of every account as decimals: 2.2 GB at 2,000 accounts, and at 10,000
   accounts over three years the API process died at 4.4 GB, signing everybody out. It now reads 250 accounts at a
   time (`computeReturns`; memory stays flat and other requests are served between batches), and a period's
   time-weighted return no longer builds a daily index and a row per day that nothing reads
   (`twrDaily(days, { series: false })`), which halves the 40-digit multiplications. Regulatory output that needs
   only the total of a group of accounts asks for just that (`computeReturns(..., { totalOnly: true })`, summed by
   the database) instead of working out every account's return and discarding them: the monthly report to the
   regulator went from 13.3 s to 0.7 s at 500 accounts and from 84 s to 2.3 s at 2,000.
2. **A missing index made fee accruals and income accruals slow down every day.** `fee_accrual.income_accrual_id`
   references `income_accrual` with `ON DELETE SET NULL`, and income accruals are deleted and written again each
   time they are recomputed. Without an index on the referencing column, every deleted accrual made PostgreSQL scan
   all of `fee_accrual`, which gains a row per account per day. `EXPLAIN (ANALYZE)`: 22,707 deletions against
   17,500 fee accrual rows took 12.3 s in the foreign-key trigger; with the index (migration 102), 30 ms. Income
   accruals for the firm over 30 days at 500 accounts had grown from 0.5 s to 12.0 s after a few fee accrual runs;
   with the index they take 0.56 s on the larger table.
3. **Cancelling a posted fee run scanned every income accrual once per invoice** (`where settled_txn_id = any(...)`
   with no index on that column): 9 ms per invoice at 2,000 accounts, 36 ms at 10,000, so about 6 minutes for one
   firm-wide run. Migration 102 adds the index: 0.02 ms per invoice.
4. **Holdings, and anything valued on a date, for many accounts.** The valuation query summed each lot's closures
   with one index probe per lot (939,159 probes at 10,000 accounts); it now sums the closures of the accounts in one
   pass and joins them to the lots by hash. `EXPLAIN (ANALYZE, BUFFERS)` at 10,000 accounts: 3.07 s to 1.48 s for
   the position query; a relationship manager's 105 accounts at 2,000: 86 ms to 15 ms; one account is unchanged
   (under 1 ms). It sits under the holdings screen, the dashboard, valuation summaries, the holdings and appraisal
   reports, alerts and the regulatory formats.
5. **Quadratic loops over holdings.** Four places filtered the whole firm's holdings once per account: the holdings
   and appraisal reports (`positionLines`), the holdings screen with a line per account, alert evaluation, and the
   step that matches open income accruals to the interest received. At 10,000 accounts that is 1.76 billion
   comparisons a call. Each now groups once (same order, same rows). Alert evaluation at 10,000 accounts: 27.3 s to
   7.1 s.
6. **The transaction list across many accounts** sorted every transaction in coverage to show 50. Migration 101
   adds `txn (trade_date, id)`, so the page is read backwards from the newest: `EXPLAIN ANALYZE` of the firm's first
   page at 10,000 accounts, 2,203 ms to 0.6 ms. The request is now 0.2 s; what is left is the count and totals of
   everything in coverage, which the screen shows (see what remains).
7. **The transaction statement report** read its rows 500 at a time through the paged list, each page with a fresh
   count and a growing offset, quadratic in the number of transactions: 8.5 s and 352 statements for one year at
   2,000 accounts. It now reads them in one statement (`listTransactions(..., { all: true })`, same rows, same
   order): 1.0 s and 7 statements.
8. **Checking that the daily cache is complete** counted rows per account over the whole period before every
   performance summary, chart and return (0.99 s for the firm's four years at 2,000 accounts). One count of the
   whole range answers the usual case (the key `(account_id, date)` is unique, so a full count means nothing is
   missing): 0.09 s. Only when something is missing is the per-account plan worked out.
9. **Rebuilding the daily cache** (the fee run's refresh, fee accruals, the nightly valuation and performance
   steps) valued and formatted every position every day. A position's value and text are now worked out again only
   when its quantity, cost, price or accrual has changed, and each price is turned into a decimal once per batch of
   accounts. Fee calculation at 2,000 accounts in the profiler: 14.4 s to 11.0 s.
10. **Reports on screen are bounded.** The JSON answer of `/reports/:code/run` carries at most 10,000 table rows,
    with `truncated` and a note; the row count and totals are of the whole report and the CSV file always has every
    row. PDF and spreadsheet files are built whole in memory (about 35 KB and 20 KB a row, measured), so they are
    refused above 20,000 and 100,000 rows with a message that suggests CSV, instead of exhausting the server's
    memory.
11. **The holdings screen for the whole firm** starts combined by security instead of a line per account and
    security (142 MB at 10,000 accounts); the switch for a line per account is still there.
12. **Small, everywhere:** `eachDay` steps one `Date` instead of making three objects a day, and `D()` returns a
    decimal it is given instead of copying it. Both sit under every performance and valuation loop.
13. **Connections and timeouts** are configurable in `server/src/db.js` (documented in `.env.example`):
    `PG_POOL_MAX` (default 20), `PG_STATEMENT_TIMEOUT_MS` (5 minutes), `PG_IDLE_IN_TX_TIMEOUT_MS` (5 minutes: a
    transaction left idle frees its locks), `PG_LOCK_TIMEOUT_MS` (0, wait), `PG_POOL_ACQUIRE_TIMEOUT_MS` (30 s: a
    request fails instead of hanging when every connection is busy) and `PG_POOL_IDLE_MS`.

Earlier in the same work, before commit `ad977f0` and so already in the "before" figures: the daily cache rebuild
writes only the days that differ, the latest price is found with one index probe per security, and per-request
statement counting (`WC_SERVER_TIMING`). Measured at 500 accounts on the same machine, a firm fee calculation went
from 26.9 s to 3.3 s and the fee run's posting from 42.3 s to 4.2 s with them.

## What remains slow, and why

- **One process, one core.** Request handling, report rendering and daily processing share one Node.js process.
  Under the mixed load the rate stops growing at about 430 requests a second at 500 accounts, 340 at 2,000 and 190
  at 10,000: from 10 to 50 virtual users it stays flat and the waiting grows (p95 at 50 users: 0.33 s, 0.48 s,
  1.0 s), because the process is busy. Work that calculates in the process (whole-firm returns, PDF and Excel
  rendering, the cache rebuild inside a fee run) holds everybody else up while it runs. Whole-firm returns now give
  way to other requests every 250 accounts; the others do not.
- **Whole-firm returns by account** cost about 3 ms of CPU per account-year of daily values (40-digit decimal
  arithmetic, one time-weighted chain per account for each of the two bases): 30.9 s for a year and 89.8 s for
  three at 10,000 accounts. Memory no longer grows with the firm. Faster would need fewer digits or the work spread
  over several processes.
- **Whole-firm holdings, valuation and the dashboard** value every position from the lots on the day asked
  (2.7 s of database time at 10,000 accounts, plus decimal arithmetic for 176,000 positions): 4 to 5 s. They do
  not use the nightly valuation cache, so that a posting made during the day shows at once.
- **Counts and totals over a whole firm.** The transaction list shows the count and the cash in and out of
  everything in coverage, which reads every transaction (0.2 s at 10,000 accounts). Firm-wide performance sums
  `account_value_daily` over every account and day: 18 million rows for a five-year summary at 10,000 accounts
  (2.2 s).
- **Imports and postings are linear and talk to the database a lot:** about 20 statements per transaction (checks,
  lots, ledger, audit, reading the result back). A 5,000-row file takes 10 to 16 s to check and the same again to
  post (500 to 10,000 accounts), with PostgreSQL on the same machine; across a network each statement's round trip
  adds to that.
- **Fee runs and fee accruals refresh the valuation cache for their period** before calculating, so that a
  back-dated transaction is never billed on stale values. At 10,000 accounts a firm-wide fee run takes 79 s to
  calculate, 81 s to create, 106 s to post and 91 s to cancel, and 30 days of fee accruals take 42 s. A post or a
  cancel is one database transaction over every account in the run, so postings to those accounts wait until it
  finishes (with `PG_LOCK_TIMEOUT_MS` at its default of 0 they wait rather than fail).
- **Daily processing grows with the firm:** 2.7 s, 12.4 s and 103 s for one business day at the three sizes. At
  10,000 accounts the largest steps are performance (30 s), the fee accrual (23 s), valuation (20 s) and the
  constraint review (15 s), most of it rebuilding the day in the cache.
- **Lists that are still not bounded:** `GET /valuation/holdings` with a line per account (the screen starts
  combined for the whole firm, but its switch asks for every line: 142 MB at 10,000 accounts),
  `GET /valuation/accounts` (one row per account in coverage, 2.5 MB at 10,000 accounts; the accounts overview
  sorts and searches it in the browser) and `GET /fees/assignments` (every assignment, 3.4 MB at 10,000 accounts;
  the web app does not call it). `GET /fees/assignments/accounts` stops at 2,000 accounts, so at a larger firm its
  template filter, which runs in the browser, sees only the first 2,000 unless the list is narrowed by search.
- **Searching transactions by contract reference or narration** is a pattern match over every transaction in
  coverage (0.4 s at 10,000 accounts); an index for it would need the `pg_trgm` extension.
- **Memory of the API at 10,000 accounts:** creating a firm-wide fee run peaked at 2.7 GB of resident memory and a
  year of the firm's transactions as CSV at 2.3 GB. In the "before" run the process died at 4.4 GB, so there is
  headroom, but two such jobs at once would not have much.

## Sizing

Measured on the machine above (one 18-core laptop with the database on it, PostgreSQL untuned). The server sizes
are **extrapolated** from those measurements and from usual PostgreSQL practice, not measured on such servers.

| | S: 500 accounts, 3 years | M: 2,000 accounts, 4 years | L: 10,000 accounts, 5 years |
|---|---|---|---|
| Database size (measured) | 1.3 GB | 7.0 GB | 48 GB |
| API resident memory, highest measured | 1.5 GB (holdings PDF, a year's transactions as CSV) | 2.2 GB (a year's transactions as CSV) | 2.7 GB (creating a fee run for the firm) |
| One business day of daily processing (measured) | 2.7 s | 12.4 s | 103 s |
| A firm-wide fee run, calculate + create + post (measured) | 9 s | 41 s | 4.4 minutes |
| Application server (extrapolated) | 2 vCPU, 3 GB | 2 vCPU, 4 GB | 4 vCPU, 6 GB |
| Database server (extrapolated) | 2 vCPU, 4 GB, 20 GB SSD | 4 vCPU, 16 GB, 60 GB SSD | 8 vCPU, 32 to 64 GB, 250 GB SSD |

- **Disk:** about 1 MB per account per year of history, plus the write-ahead log and at least one backup on other
  storage: plan three times the data.
- **Memory for PostgreSQL:** enough to keep the latest year of the daily cache and the transaction, lot and ledger
  tables in memory: about a fifth of the database. Usual settings, not tuned here: `shared_buffers` a quarter of
  memory, `effective_cache_size` three quarters, `maintenance_work_mem` 512 MB to 1 GB, `random_page_cost` 1.1 on
  SSD, `max_connections` at least `PG_POOL_MAX` plus 10. Raising `work_mem` from 4 MB to 64 MB did not speed up the
  largest valuation query (1.46 s and 1.88 s), so leave it at 16 to 32 MB.
- **CPU:** the API uses one core for everything it calculates; give it two so the operating system and the
  occasional burst have room. PostgreSQL runs whole-firm queries with two parallel workers by default: four cores
  for M, eight for L.
- **Nightly window:** daily processing for one business day takes the times above; add scheduled reports. A firm-wide
  fee run at L holds its accounts for one to two minutes per step (see what remains): run it out of hours.
- **The API process memory:** at L give the container at least 4 GB; the whole-firm fee run peaked at 2.7 GB.

## How to re-run

On a machine with PostgreSQL 16 and the repository installed (`npm ci`), with nothing else using port 4100:

```bash
# Build the tiers (the name must start with wealthcortex_load_; the database is dropped and created again)
npm run loadgen -w server -- --db wealthcortex_load_s --accounts 500   --securities 300  --years 3 --as-of 2026-12-04
npm run loadgen -w server -- --db wealthcortex_load_m --accounts 2000  --securities 800  --years 4 --as-of 2026-12-04
npm run loadgen -w server -- --db wealthcortex_load_l --accounts 10000 --securities 2000 --years 5 --as-of 2026-12-04

# Check an existing scratch database against the posting code as it is now (applies pending migrations first)
npm run loadgen -w server -- --db wealthcortex_load_l --verify-only

# Measure (results as JSON with --out; the API is started and stopped by the runner)
npm run bench -w server -- --db wealthcortex_load_s --suite reads,pickers,load --out s-reads.json
npm run bench -w server -- --db wealthcortex_load_s --suite writes,batch --out s-writes.json
# Compare two versions of the code against the same data: start the API from another checkout
npm run bench -w server -- --db wealthcortex_load_s --suite reads --server-dir ../old/server --out s-old.json
```

Useful options: `--only <text>` and `--skip <regex>` choose reads, `--iterations`, `--users 1,10,50`, `--seconds`,
`--read-timeout` (seconds before a read is given up), `--pool` (the API's `PG_POOL_MAX`), `--server-dir`. Generation
took 2 minutes for the small tier, 8 minutes for the middle one and about 5 hours for the large one on the machine
above, nearly all of it the real performance batch building years of daily values; `--daily-years 1` builds only
the last year. The runner stops and says so if the API process dies.
The sign-ins the generator creates share `LOADGEN_PASSWORD` (a public default): use scratch databases on your own
machine only.

The regression guard in the test suite (`server/test/perf-guard.test.js`) does not time anything. It counts
statements and checks the schema: the busiest reads must cost the same number of statements for eight accounts as
for one, a complete daily cache is confirmed with one statement, the transaction statement reads its rows in one
statement, every foreign key into a table whose rows are deleted and written again has an index behind it, the
indexes of migrations 101 and 102 are there, and the screen and file row limits on reports hold. A
query-per-account loop, a page-at-a-time report or a missing index coming back fails the suite.

## Untested limits

- More than 10,000 accounts, more than 5 years of daily history, or more than 2.5 million transactions.
- Many firms in one PostgreSQL server, or several API processes behind a load balancer (not supported: see
  deploy.md, one application container per firm).
- Real network latency between the application and the database: both ran on one machine, so every statement's
  round trip was well under a millisecond. Work that runs many statements (imports, fee posting, daily processing)
  slows down in proportion to the round trip on a separate database server.
- Tuned PostgreSQL: every figure is with the defaults listed above, including 128 MB of shared buffers and 4 MB of
  work memory on a 48 GB database.
- Browsers: payload sizes were measured through the API; rendering time in a browser was not.
- Concurrent writers: the write suite runs one write at a time; postings and batches competing for the same
  accounts were not measured.
