# Building a module

Read this with `docs/architecture.md`. It covers what you can build on and the working
rules when several people build modules at the same time.

## What already exists (read the READMEs, not the source, unless you need to)
- `server/src/lib/`: `crud.js` (declared master resources, maker-checker), `coverage.js`
  (`resolveAccounts`, `accountsFromRequest`, `scopeLabel`, `consolidation`), `money.js`
  (decimal.js helpers), `dates.js`, `audit.js`, `params.js` (`getParam`, `ensureParam`),
  `reports.js` (`registerReport`: any module can add reports; see the comment at the top).
- `server/src/modules/org` and `admin`: firm structure, users, parameters, audit log,
  approvals inbox, `job_run` listing at `/api/admin/jobs`.
- `server/src/modules/clients/README.md`: family group → owner → account, lifecycle,
  `getAccount`, `assertAccountActive`, `closeChecks`, drawdowns.
- `server/src/modules/securities/README.md`: security master, `getPrice(s)`, `setPrice`,
  `findStalePrices`, `benchmarkReturn`.
- `server/src/modules/transactions/README.md`: **the only way to change positions or cash
  is `postTransaction` / `reverseTransaction`.** Nobody else writes `txn`, `tax_lot`,
  `lot_closure`, `ledger_entry` or `capital_flow`. Read the "how other modules should post
  transactions" section.
- `server/src/modules/accounting/README.md`: bank book, ledgers, realized gains, trial
  balance, P&L, balance sheet as reusable query functions.
- `server/src/modules/valuation/README.md`: `holdingsAsOf`, `accountValue`,
  `valuationAsOf`, `rebuildDaily`, `valueSeries`.
- `web/README.md`: shell, design system components, generic master screens, coverage and
  firm context hooks, formatting. `web/src/modules/clients/accountTabs.js` (if present)
  lets a module add a tab to the account page with `registerAccountTab`.

## Long-running work
Anything that processes many accounts records a `job_run` row (`job`, `business_date`,
`params`, `status`, `summary`, `error`) so it shows on the Jobs screen.

## Working rules
- Stay inside the folders you were given. Never edit another module's files, the
  foundation (`server/src/*.js`, `server/src/lib`, `server/test/helpers.js`, `web/src/ui`,
  `web/src/lib`, `web/src/shell`, `web/src/crud`) or existing migrations. If you find a
  foundation bug that blocks you, make the smallest fix and report exactly what changed.
  Put test factories in your own module folder.
- New tables go in new migration files inside your number range (see architecture.md).
  You may use the `/*id*/`, `/*audit*/`, `/*approval*/` macros. Seeded lookup tables get
  `comment on table x is 'reference';` so tests keep their rows.
- Server tests: from `server/`, run with your own database and only the modules and
  migrations you need, for example
  `WC_TEST_DB=wealthcortex_test_fees WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,fees WC_MIGRATION_PREFIXES=00,02 npx vitest run src/modules/fees`.
  Other people's modules may be half written; these variables keep them out of your run.
  If you change your own migration after it was applied, `dropdb <your test db>` and rerun.
- Web tests: from `web/`, `npx vitest run src/modules/<yours>`. Before finishing, also run
  `npm run build -w web` from the repo root; if it fails only because of a file in someone
  else's folder, say so in your report instead of fixing their file.
- Calculations need unit tests with hand-checked numbers. Use decimal.js for all money.
- No new dependencies. Installed on the server: express, pg, zod, bcryptjs, jsonwebtoken,
  decimal.js, multer, csv-parse, csv-stringify, pdfkit, exceljs, dayjs. On the web: react,
  react-router-dom, @tanstack/react-query, recharts.
- Sample and test data is invented and generic. Do not read anything under `research/`.
- Do not run git commands that write (add, commit, push, stash, checkout, reset).
- Do not add authorship or tool-attribution lines to code, docs or metadata.
- Do not leave servers or watchers running when you finish.
- Finish with a `README.md` in each server module folder: routes, exported functions with
  signatures, and behaviour others need to know.

## Final report
List files created or changed outside your folders, routes added, exported functions,
migrations, the exact test and build results (counts), and known limitations.
