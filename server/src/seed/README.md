# seed: demo data

Makes a fresh install look like a small working firm, "Northfield Capital Advisors", so that every
screen has something realistic on it: about 34 accounts in 14 families, 70-odd securities with two
years of daily prices, some 4,000 transactions with their lots and ledger, corporate actions, fee
runs, daily valuations and returns, and non-empty work queues.

```
npm run db:setup                      # migrations (the seeder also runs them)
npm run db:seed                       # refuses if the database already has data
npm run db:seed -- --reset            # empties every non-reference table, then seeds
```

From `server/`: `npm run db:seed -w server -- --reset`, or `node src/seed/index.js --reset`.
The database is the one the server uses (`PGDATABASE`, default `wealthcortex`). The full profile
takes about 20 seconds on a laptop.

| Variable | Default | Meaning |
|---|---|---|
| `SEED_AS_OF` | the last business day before today | The date the demo "is at": the firm's processing date, the last price date, the end of every history. Everything else is derived from it |
| `SEED_PROFILE` | `full` | `full`, or `tiny` (3 accounts, 8 listed equities plus one of each other instrument, 3 months; used by the test). `--profile=tiny` does the same |
| `SEED_PASSWORD` | `demo-password` | Password of every demo sign-in. The default is printed in the summary with a warning; a password you set is not printed. With `NODE_ENV=production` the seeder refuses to run unless `--allow-production` is passed and `SEED_PASSWORD` is set to a strong password of your own |
| `SEED_NUMBER` | `20240501` | Seed of the random number generator |

Sign-ins: `admin`, `ops` (operations), `checker`, `fm` (fund manager and dealer), `rm`
(relationship manager, limited to the first five families through `user_scope`), `compliance`,
`viewer`.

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
| Imports, reconciliation | CSV files built in memory → `createBatch` / `submitBatch` / `approveBatch` / `postBatch`, `runRecon` |
| Alerts | `POST /api/alert-rules`, `evaluateAlerts` |
| Reports | `savePack`, `POST /api/report-schedules`, `generateRun`, `generatePackRuns` |
| Models, constraints, orders, plans | Their routes (`trading.js`). Each of the three modules is found with a guarded dynamic `import()`; a missing module or function is skipped with a line in the log |

For the routes the seeder serves the real application on a local port for the length of the run
(`startApi` in `util.js`) and calls it as the demo users.

The history is produced in date order (`story.js`). The account simulation (`activity.js`) keeps
cash and quantities in memory, so it never sells what an account does not hold, and runs up to the
next event; the event (a dividend, bonus, split, merger, demerger, bond redemption or a quarter-end
fee run) is applied by its module; cash and holdings are read back from the books; the simulation
carries on. Prices are a geometric random walk per security with a shared market factor
(`masters.js`), adjusted for the bonus, split and demerger so that values are continuous.

Left on purpose so the work queues are not empty: three securities, two distributors, two accounts,
a fee template and a constraint rule awaiting approval; a draft corporate action and an approved one
due next week; two held securities whose prices stop eight days before the as-of date and one that
has never had a price; one account a little overdrawn; a validated import batch with a row error; a
holdings reconciliation with breaks; open alerts; a fee run in draft and one approved but not posted
(the fee module's statuses are draft → approved → posted, so "awaiting approval" is the draft);
open constraint breaches; a draft rebalance run; orders in several states with a part-filled block.

An optional part that fails does not stop the run: it is listed under "problems" in the summary.

## Files

`index.js` (entry point, `runSeed`, profiles, reset, summary), `rng.js`, `names.js`, `masters.js`
(firm, users, securities, prices), `clients.js`, `activity.js` (the simulation), `story.js` (events,
fees, corporate actions), `operations.js` (imports, processing, alerts, reconciliation, reports),
`trading.js`, `util.js`, `seed.test.js`.

Exported from `index.js`: `runSeed({ reset, profile, asOf, password, seed, log })` → `{ as_of,
hist_start, profile, elapsed_ms, counts, major, aum, logins, password, problems,
negative_cash_account_id }`; `SeedRefused`; `resetDatabase(db)`; `rowCounts(db)`;
`totalAum(asOf, db)`; `resolveAsOf(value)`; `stopApi()`; `PROFILES`.

## Test

```
WC_TEST_DB=wealthcortex_test_seed npx vitest run src/seed
```

Runs the tiny profile end to end with every module and migration loaded and checks: it completes
with no problems, every account's trial balance balances, no holding is negative, cash is not
negative except in the account overdrawn on purpose, every e-mail address is at example.com, a
second run without `--reset` refuses and changes nothing, and a run with `--reset` gives the same
row counts in every table and the same total AUM.
