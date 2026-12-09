# WealthCortex

A source-available, self-hostable back office for portfolio managers, alternative funds, advisors
and family offices: client records, accounting, valuation, performance, compliance and reports in
one place, with every calculation open to review. It is built first for Indian portfolio
management services, alternative investment funds and investment advisers: it reads exchange
bhavcopies, the AMFI NAV file and registrar reports as published, and produces regulatory output
in the regulators' layouts.

## Why WealthCortex exists

Every investment firm needs back-office software for accounting, valuation, performance and
regulatory reporting, and there are few vendors to choose from. I have seen small firms pay large
amounts for it because there is no comparable alternative, and those firms still cannot inspect how
the figures in their own books are calculated.

WealthCortex starts from a different premise: a firm should be able to run its own back office,
read how every figure is calculated, and check the results independently, including against the
system it uses today.

## Screenshots

All data shown is the invented demo firm created by `npm run db:seed`.

| | |
|---|---|
| ![Home: assets, gains, cash and the day's operations for the firm](docs/images/home.png) | ![A sale being entered, with the lots it closes, the realised gain and the ledger entries shown before it is saved](docs/images/transaction-entry.png) |
| **Home**: the firm's position and the day's work queues | **Transaction entry**: lots closed, gains and ledger entries previewed before saving |
| ![Performance: time-weighted returns by period against a benchmark](docs/images/performance.png) | ![Parallel run: figures recomputed and compared with another system, each difference with a likely cause](docs/images/parallel-run.png) |
| **Performance**: returns by period against a benchmark | **Parallel run**: another system's figures recomputed and compared, with a likely cause for each difference |

## What it does

- **Clients**: family group → owner → account, with KYC details, holders, nominees, bank and
  custody links, commitments and drawdowns, and an account lifecycle.
- **Securities**: equities, mutual funds, bonds, deposits, discounted paper, futures and
  options, with prices, ratings, custom classification and benchmarks.
- **Transactions**: fast entry with a live preview of cash, tax lots and ledger entries;
  batch entry; reversal and amendment.
- **Accounting**: double-entry ledger, tax lots (FIFO, LIFO, average, highest cost),
  realized gains split short and long term by kind of security, bank book, trial balance, P&L,
  balance sheet.
- **Valuation and performance**: holdings for any past date, time-weighted and
  money-weighted returns, benchmark comparison, contribution, attribution, risk, composites.
- **Corporate actions**: dividends, bonus, split, merger, demerger, rights, redemption and
  more, applied across every holder with preview and reversal.
- **Fees**: management and performance fee templates, fee runs, invoices, credit notes.
- **Imports and reconciliation**: file uploads with column mapping, validation and
  approval; holdings, cash and transaction reconciliation against custodian files.
- **Feeds**: exchange bhavcopies, the AMFI NAV file, registrar transaction reports and the
  firm's own custodian and bank layouts, read as published with nothing to map; every load is
  an import batch that can be undone.
- **Parallel run**: load a book and the results another system reported for it, recompute
  here in an isolated workspace, compare figure by figure with a likely cause for each
  difference, and sign off.
- **Trading**: model portfolios, rebalancing, order book with pre-trade checks, block
  deals and allocation, systematic plans.
- **Compliance**: investment constraints, breach review, regulatory working reports, output
  in regulators' layouts with a filing register, complaints.
- **Funds**: unitized funds with NAV, unit holder register and investor statements.
- **Reports**: a catalogue of reports with PDF, Excel and CSV output, packs and schedules.
- **Operations**: start-of-day and end-of-day processing, alerts, maker-checker approvals,
  a second approver for sensitive actions, audit trail.
- **Access and sign-in**: role-based access limited to a user's own clients, sessions that
  can be ended per device, two-step sign-in with an authenticator app, single sign-on
  (OpenID Connect), encryption of tax ids and bank account numbers.

## Checking the numbers independently

Financial software should not ask to be trusted. WealthCortex gives a firm two ways to check it.

**Parallel run against the system you use today.** Export a book from your current system along
with the results it reported (holdings, realised gains, cash, returns, fees, NAV). WealthCortex
loads the book into an isolated workspace, recomputes everything with the production code, and
compares figure by figure, suggesting a likely cause for each difference. You review the
differences and sign off. Nothing from the run reaches live data, and the exports can be anonymised
on your own machine before they leave it ([docs/anonymising-exports.md](docs/anonymising-exports.md)).
This is useful even to a firm with no plan to switch: it is an independent recomputation of
its own books. Details: [server/src/modules/parallel-run/README.md](server/src/modules/parallel-run/README.md).

**Independent reference implementations.** Each core calculation (tax lots, returns, valuation,
accruals, corporate actions, fees, fund NAV, levies) has a second implementation in
`server/test/reference`. Each one is written differently on purpose: exact rational arithmetic
instead of decimal division, day-by-day loops instead of closed forms, brute-force root search
instead of Newton's method. Seeded random tests require the two to agree.
[docs/calculation-review.md](docs/calculation-review.md) records what each calculation does, the
rule it follows, what was found and fixed, and what still needs a domain expert.

See [docs/spec.md](docs/spec.md) for the functional spec, [docs/data-model.md](docs/data-model.md)
for the original data model sketch, [docs/architecture.md](docs/architecture.md) for
how the code is organised, [docs/calculation-review.md](docs/calculation-review.md) for what
each calculation does and how it was checked, and [docs/deploy.md](docs/deploy.md) for
running it on a server.

## Run it locally

You need Node.js 20 or later and PostgreSQL 14 or later.

```bash
npm install
```

Create the database and tables. With a local PostgreSQL where your OS user can create
databases, the defaults work; otherwise copy `.env.example` to `.env` and export the
values, or start the bundled database with `docker compose up -d db`.

```bash
npm run db:setup
```

Load the demo firm (invented clients, securities, two years of prices and activity):

```bash
npm run db:seed
```

Start the API (port 4000) and the web app (port 5173):

```bash
npm run dev
```

Open http://localhost:5173 and sign in with one of the demo users printed by the seed
command.

## Run it for a firm

`npm run dev` is for your own machine. To run WealthCortex on a server, follow
[docs/deploy.md](docs/deploy.md): a production Docker image that serves the API and the web app,
`docker-compose.prod.yml` (application, PostgreSQL 16 on a private network, optional TLS proxy), a
separate migration step, a command that creates the first administrator, backups and restores,
upgrades and rollback.

```bash
./scripts/init-env.sh --domain wealth.example.com   # writes .env.production with generated secrets
./scripts/compose.sh build
./scripts/compose.sh up -d --wait db
./scripts/compose.sh run --rm migrate
./scripts/compose.sh run --rm app node src/cli/create-admin.js --login asha --name "Asha Rao"
./scripts/compose.sh --profile tls up -d --wait
```

## Tests

The backend tests need PostgreSQL; they create and migrate their own database
(`wealthcortex_test` by default).

```bash
npm test
```

## Project layout

```
server/   Node + Express API, PostgreSQL migrations, one folder per module
          (src/modules: feeds, parallel-run, regulatory, fees, ... each with a README;
          src/lib: sessions, two-step sign-in, single sign-on, field encryption, second approver;
          test/reference: independent reference implementations of the calculations)
web/      React app (Vite), one folder per module, shared design system in src/ui
docs/     spec, data model, architecture and module guide, security, deployment guide
          (deploy.md), calculation review, anonymising exports for a parallel run
scripts/  production stack helpers: secrets, compose, backup, restore
Dockerfile, docker-compose.prod.yml   the production image and stack (docs/deploy.md)
.github/workflows/ci.yml              tests, build, dependency audit and image check
```

## Status

Early and moving fast. Do not use it for real client money without your own review and
testing. All sample data in this repository is invented.

What is not built yet is listed by area in [docs/roadmap.md](docs/roadmap.md), and what still needs
confirmation in each calculation is listed in [docs/calculation-review.md](docs/calculation-review.md).

## Security

Read [docs/security.md](docs/security.md) before putting real data in WealthCortex: the security model,
the deployment checklist (a strong `JWT_SECRET`, TLS, a least-privilege database role, backups) and the known
limitations. `.env.example` lists every security-relevant setting. The demo sign-ins created by `npm run db:seed`
share a well-known password and are for your own machine only; the seeder refuses to run with
`NODE_ENV=production`.

## Licence

WealthCortex is source-available under the [PolyForm Shield License 1.0.0](LICENSE.md).
You may read, run, modify and self-host it for your own firm at no charge. You may not use
it to offer a product or service that competes with WealthCortex, which includes reselling
it or offering it to others as a hosted service.

Required Notice: Copyright Roshan Singh (https://github.com/roshanasingh4/wealthcortex)
