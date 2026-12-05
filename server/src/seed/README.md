# seed: demo data

Makes a fresh install look like a small working firm, "Northfield Capital Advisors", so that every
screen has something realistic on it: 34 client portfolios in 14 families, two unitized funds with
ten investor accounts (two more families), 75 securities with two years of daily prices, some 4,300
transactions with their lots and ledger, corporate actions, fee runs, daily valuations and returns,
fund NAVs, compliance registers and filings, and non-empty work queues.

```
npm run db:setup                      # migrations (the seeder also runs them)
npm run db:seed                       # refuses if the database already has data
npm run db:seed -- --reset            # empties every non-reference table, then seeds
```

From `server/`: `npm run db:seed -w server -- --reset`, or `node src/seed/index.js --reset`.
The database is the one the server uses (`PGDATABASE`, default `wealthcortex`). The full profile
takes about 25 seconds on a laptop.

| Variable | Default | Meaning |
|---|---|---|
| `SEED_AS_OF` | the last business day before today | The date the demo "is at": the firm's processing date, the last price date, the end of every history. Everything else is derived from it |
| `SEED_PROFILE` | `full` | `full`, or `tiny` (3 client portfolios, the two funds with 5 investors, 8 listed equities plus one of each other instrument, 3 months; used by the test). `--profile=tiny` does the same |
| `SEED_PASSWORD` | `northfield-demo-pass` | Password of every demo sign-in. It must meet the application's password policy for each of them: at least 14 characters (the administrator's minimum; 10 for the others), at most 72 bytes, not a common password, and not containing a login name. This is checked before anything is touched, and a password that fails stops the run with exit code 2 and the reason. The default is printed in the summary with a warning; a password you set is not printed. With `NODE_ENV=production` the seeder refuses to run unless `--allow-production` is passed and `SEED_PASSWORD` is set to a password of your own |
| `SEED_NUMBER` | `20240501` | Seed of the random number generator |

Sign-ins: `admin`, `ops` (operations), `checker`, `fm` (fund manager and dealer), `rm`
(relationship manager, limited to the first five families through `user_scope`), `compliance`,
`compliance2` (a second compliance officer: a regulatory filing is reviewed by a different compliance
user from the one who prepared it), `viewer`. The list is `DEMO_USERS` in `masters.js`.
Each signs in with the login and `SEED_PASSWORD` alone: two-step sign-in is optional until the
parameter `mfa_required_roles` names a role, and it is empty in a seeded database. The demo tax ids,
KYC references, bank account numbers and custody ids are stored encrypted like real ones, with
`WC_DATA_KEY` (the public development key when it is not set). A database seeded by an older version
holds them in clear: `npm run db:encrypt -w server` encrypts them in place.

## Safe to run

- Without `--reset` it stops (exit code 2) when the database already has accounts, or users, a firm
  or securities, and changes nothing.
- With `--reset` it truncates every table that is not commented `'reference'` (the same rule as
  `resetDb` in `server/test/helpers.js`; `schema_migrations` is kept) and seeds again.

## Deterministic

All randomness comes from a seeded mulberry32 generator (`rng.js`), and each part of the data draws
from its own stream, so two runs with the same `SEED_AS_OF`, `SEED_PROFILE` and `SEED_NUMBER` give
the same rows and the same values. The default `SEED_AS_OF` depends on the day you run it, which is
the one thing that is not fixed: set `SEED_AS_OF` when you need the same data on another day.
A few modules stamp rows with the real clock (`created_at`, report files, the day an order is
checked against); those do not change row counts or values.

## Invented data

Every name is in `names.js` and is made up: people are a first name and a last name combined at
random from two short lists, companies are invented combinations, and there is no real firm, client,
broker, custodian, bank, fund house, exchange or index. Identifiers use shapes that cannot be real:
ISINs are `INE`/`INF` followed by a body starting with `Z`, tax ids start with `ZZZ`, phone numbers
start with `00000`, and every e-mail address is at `example.com`. If you add names, keep to that.

## How it is built

Masters are inserted directly (many rows per statement; prices and benchmark values go in with
`unnest`). Everything that has rules goes through the module that owns the rules:

| What | Through |
|---|---|
| Transactions | `postTransaction` inside `withTx`, one database transaction per account and stretch of days |
| Corporate actions | `POST /api/corporate-actions` as `ops`, `/approve` as `checker`, then `applyCorporateAction` |
| Fees | `saveTemplate` → `decideTemplate` → `assignTemplate`, then `createFeeRun` → `approveFeeRun` (checker) → `postFeeRun` each quarter end; the performance fee is its own run for the financial year on 31 March |
| Accruals, valuations, returns | `accrueInterest`, `accrueFees`, `runPerformanceBatch` for the history, then `runRange` for the last three weeks so the processing calendar and step history are real |
| Drawdowns | `generateDrawdownPayments`, `receiveDrawdownPayment` |
| Funds | `POST /api/funds` and `/fund-classes`; `POST /funds/drawdown-payments/:id/subscribe` after each receipt, `/funds/:id/subscribe`, `/redeem`, `/transfer`, `/distributions` as `ops`, `/distributions/:id/pay` asked for by `ops` and approved by `checker` (`POST /action-requests/:id/approve`); each NAV `…/nav/compute` as `ops` (or `fm`), `/funds/navs/:id/publish` as `checker` (or `fm`, never the user who computed it), then `/allot-pending` |
| Imports, reconciliation | CSV files built in memory → `createBatch` / `submitBatch` / `approveBatch` / `rejectBatch` / `postBatch`, `runRecon`, `setBreakStatus` |
| Alerts | `POST /api/alert-rules`, `evaluateAlerts` on two earlier dates and the as-of date, `/alerts/acknowledge`, `/alerts/:id/close` |
| Reports | `savePack`, `POST /api/report-schedules`, `generateRun`, `generatePackRuns` |
| Compliance | `POST /api/complaints`, `/regulatory/complaints/:id/resolve`, `/related-parties`; `POST /regulatory/filings` as `compliance`, `/review` as `compliance2`, `/file` as `compliance` |
| Composites, credit note, reversal | `POST /api/composites`, `/composite-members` as `fm`; `POST /fees/invoices/:id/credit-notes` asked for by `ops` and approved by `checker`; `POST /corporate-actions/:id/reverse` |
| Failed sign-ins | `POST /api/auth/login` with a wrong password (three for `viewer`, one for a login that does not exist), then a correct sign-in, which clears the count: nobody is locked out |
| Models, constraints, orders, plans | Their routes (`trading.js`). Each of the three modules is found with a guarded dynamic `import()`; a missing module or function is skipped with a line in the log |

For the routes the seeder serves the real application on a local port for the length of the run
(`startApi` in `util.js`) and calls it as the demo users.

The history is produced in date order (`story.js`). The account simulation (`activity.js`) keeps
cash and quantities in memory, so it never sells what an account does not hold, and runs up to the
next event; the event (a dividend, bonus, split, merger, demerger, bond redemption or a quarter-end
fee run) is applied by its module; cash and holdings are read back from the books; the simulation
carries on. Prices are a geometric random walk per security with a shared market factor
(`masters.js`), adjusted for the bonus, split and demerger so that values are continuous.

## The funds (`funds.js`)

A fund's assets are one fund account, which the simulation runs like any other portfolio except that
it has no capital flows of its own: money arrives and leaves through unit transactions, which are
events of the story like the corporate actions. The investors are `fund_investor` accounts that hold
units only (no transactions, no ledger, value zero in the valuation; their worth is in the unit
holder register).

- **Northfield Special Situations Fund I** (strategy `NSSF`, account `NSSF-FA`), launched about 14
  months before the as-of date. Eight investors (six at the first close, two at a second close four
  months later; five from existing families, three from the two new ones) with commitments of 29
  crore, called in four drawdowns of 25%, 20%, 15% and 15%. Each receipt is subscribed on the day it
  arrives and gets units at the next NAV. NAVs: one at the first close (the face value, 10), then one
  for every month end that is at least four business days old, each computed by `ops` or `fm` and
  published by `checker` or `fm`. Also: a transfer of units from a family head to the family trust, a
  partial redemption with a 1% exit load, an income distribution declared and paid (tax deducted),
  another declared and not yet paid, a part payment of the last drawdown still outstanding, the
  balance of an older one received three business days before the as-of date (subscribed, waiting
  for the next NAV), a drawdown for expenses that is not due yet, and a draft NAV for the as-of date
  waiting for its checker. The portfolio is listed shares plus two unlisted holdings (one carried at
  cost, one at the manager's quarterly valuation) and cash.
- **Northfield Income Opportunities Fund** (`NIOF`, `NIOF-FA`), launched two or three weeks before
  the last NAV date: two investors, two unit classes (A and B, with different fees and an entry load
  on B), one NAV per class, a portfolio of debt funds, deposits, a treasury bill and one bond.

Two things are arranged so that a published NAV never disagrees with the books afterwards (the test
recomputes every published NAV of the first fund from the final books and expects the same figure):
the management fee of a fund account is accrued to each month end before the quarter is billed and
before the NAV is struck, and the fee template applies to a fund account only from the day after its
first NAV. Nothing later in the run posts into a fund account on or before its last NAV date: the
reversed corporate action nets to zero, and imports, orders and plans leave the fund accounts alone.

Left on purpose so the work queues are not empty: three securities, two distributors, two accounts,
a fee template and a constraint rule awaiting approval; a draft corporate action and an approved one
due next week; two held securities whose prices stop eight days before the as-of date and one that
has never had a price; one account a little overdrawn; a fee run in draft and one approved but not
posted (the fee module's statuses are draft → approved → posted, so "awaiting approval" is the
draft); a draft rebalance run; a draft NAV, a pending subscription and an unpaid distribution.

Every list with states has each of them:

| Screen | What is there |
|---|---|
| Orders | draft with an error (a name on the restricted list), clean drafts, verified, blocked, sent, part filled (a block of two), filled, cancelled |
| Imports | validated (one row in error), awaiting approval, posted, rejected; and the two statements used by reconciliation |
| Reconciliation | a holdings run and a cash run; breaks open, explained and resolved |
| Constraint breaches | open, one approved as an exception, resolved |
| Alerts | open, acknowledged and closed, over three evaluation dates |
| Corporate actions | applied, approved (due next week), draft, and one applied and reversed (a dividend keyed with the wrong rate) |
| Fees | posted runs with invoices, one invoice with a credit note, one run approved, one in draft |
| Report library | eleven stored runs (ten different reports and a pack) as PDF, Excel and CSV by four users, and one failed run; one pack, three schedules |
| Performance | two composites (Core Equity, Emerging Opportunities) whose members join at their first full month; the closed account has an exit date |
| Complaints | seven over the two years: five resolved in 4 to 21 days with their resolution, two open, one of them for more than 30 days |
| Related parties | an issuer (a fund house) and two securities (a listed share and the fund's unlisted holding), all held |
| Filings | portfolio manager: the last financial half-year filed, the last quarter reviewed, the current quarter in draft; alternative fund: the last quarter filed |
| Security log | four failed sign-ins |
| Exchange rates | four currencies against the base currency at the last month ends |

An optional part that fails does not stop the run: it is listed under "problems" in the summary.

## Files

`index.js` (entry point, `runSeed`, profiles, password check, reset, summary), `rng.js`, `names.js`,
`masters.js` (firm, users, securities, prices), `clients.js`, `funds.js` (fund accounts, investors,
commitments, unit transactions, NAVs), `activity.js` (the simulation), `story.js` (events, fees,
corporate actions), `operations.js` (imports, processing, alerts, reconciliation, reports),
`trading.js`, `regulatory.js` (complaints, related parties, filings), `extras.js` (composites,
exchange rates, credit note, failed sign-ins), `util.js`, `seed.test.js`, `safety.test.js`.

Exported from `index.js`: `runSeed({ reset, profile, asOf, password, seed, log })` → `{ as_of,
hist_start, profile, elapsed_ms, counts, major, aum, logins, password, problems,
negative_cash_account_id }`; `SeedRefused`; `checkSeedSafety`; `demoPasswordProblem(password)`;
`DEMO_PASSWORD`; `resetDatabase(db)`; `rowCounts(db)`; `totalAum(asOf, db)`; `resolveAsOf(value)`;
`stopApi()`; `PROFILES`.

## Test

```
WC_TEST_DB=wealthcortex_test_seed npx vitest run src/seed
```

Runs the tiny profile end to end with every module and migration loaded and checks: it completes
with no problems, every account's trial balance balances, no holding is negative, cash is not
negative except in the account overdrawn on purpose, every e-mail address is at example.com, a
second run without `--reset` refuses and changes nothing, and a run with `--reset` gives the same
row counts in every table and the same total AUM.

The fund path: every published NAV was published by a checker or fund manager other than its maker
and is still what the books give for its date; the value of all investors' units at the last NAV
equals the fund account's net assets after that day's dealing, within half of the NAV's last decimal
on every unit; money received on drawdowns equals money subscribed; one subscription is pending and
dated after the last NAV; there is a redemption, a transfer, a paid and an unpaid distribution, and
a second fund with two classes and one NAV. Also: every status listed in the table above is present,
filings are reviewed by a second compliance user, each related party is held, and the four failed
sign-ins left nobody locked. `safety.test.js` covers the production refusal and the password check.
