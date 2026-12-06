# WealthCortex functional spec

This document describes what WealthCortex needs to do. It is written in our own terms and
uses invented examples only. It is the reference for scoping, not a commitment to build
everything at once: each capability is tagged with a phase.

- **P1** core loop: masters, transactions, holdings, valuation, performance, core reports
- **P2** operations: corporate actions, fees and billing, imports, maker-checker, alerts
- **P3** advanced: models and rebalancing, orders, constraints, fund/AIF, regulatory packs

## 1. Who uses it

| Role | What they do |
|---|---|
| Operations user | Sets up masters, enters and imports transactions, runs daily processing |
| Checker | Approves or rejects records created by another user |
| Fund manager / dealer | Maintains models, rebalances, raises and tracks orders |
| Relationship manager / advisor | Views their clients' portfolios and reports |
| Compliance | Reviews constraints, limits and regulatory reports |
| Administrator | Manages users, parameters, schedules and housekeeping |
| Investor (later) | Read-only portal access to their own reports |

Access is role based, and every user is scoped to the clients they are allowed to see.

## 2. Concepts that run through everything

**Coverage and consolidation.** Almost every screen and report takes a *coverage* (what to
include) and a *consolidate-by* (how to group it). Both are chosen from the same hierarchy:
account, owner, family group, custom list, advisor, relationship manager, strategy,
fund manager, pool, or the whole firm. This is one shared component, not something each
report re-implements.

**As-of dates.** The system has a processing date (the last day fully processed). Reports
default to it and can be run for any earlier date.

**Cash-affecting vs capital-affecting.** Every transaction type states whether it moves the
account's cash (a normal buy or sell) or its contributed capital (securities or money
brought in or taken out by the investor). Performance and capital registers depend on this.

**Maker-checker.** Master changes, imports and sensitive transactions are saved as pending
and take effect only when a different user approves them. Rejections carry a reason.

**Output formats.** Reports render on screen and export to PDF, CSV and XLSX from one
definition. Bulk runs can produce one file per client or a single merged file.

**Custom dimensions.** Securities carry a set of user-defined classification dimensions
(for example market-cap bucket, sector, listing status) that any report can group by.

**Reference codes.** Most masters carry a few free-form external reference codes so that
records can be matched to custodian, broker and registrar identifiers.

## 3. Modules

### 3.1 Dashboard (P1)
- Firm or advisor level snapshot: assets under management, top clients, top holdings,
  best and worst positions, recent activity, new accounts and capital flows.
- Personal work area: today's alerts, notes, a task calendar.
- Saved client lists that can be reused as report coverage.

### 3.2 Firm and reference masters (P1)
- Firm profile, branches, staff (fund managers, relationship managers, advisors).
- Distributors / intermediaries with their commission arrangements.
- Exchanges, brokers (with per-exchange registration details), custodians and
  depositories, banks and bank accounts, counterparties.
- Strategies (the investment products offered), each with a fund manager, minimum
  investment and redemption amounts, investment approach and start/close dates.
- Pools (omnibus accounts used for block trading).
- Holiday and settlement calendars.
- Tax masters: states, service locations, fee types, GST rates.

### 3.3 Client masters (P1)
- Three levels: **family group → owner → account**. One owner can hold several accounts.
- Account holds KYC and identity details, holding mode, joint holders, nominees,
  addresses, contact preferences, tax status, risk and investor classification.
- Account links: strategy, operating bank account, custody/demat account, broker account,
  fee template, benchmark(s), tax-lot method, relationship manager and distributor.
- Account service type: discretionary, non-discretionary, advisory, execution-only,
  held-away, fund account, fund investor, co-investment.
- Account lifecycle: pending approval, active, suspended, closed, with a status history.
- Document and signature storage per account.
- Committed capital and drawdowns: commitment amount, drawdown notices (for investment,
  fees or penalty), payments received, ageing.
- Held-away assets: balances held elsewhere, recorded for a whole-wealth view.

### 3.4 Security master (P1)
- Asset class → security type → detailed type hierarchy, all user maintainable.
- Instruments: equities, mutual funds, bonds and debentures, fixed deposits, money-market
  discounted paper, market-linked debentures, futures, options, cash, other assets.
- Identifiers: ISIN plus exchange and vendor codes. Issuer and registrar links.
- Type-specific terms: coupon, maturity, day count, call/put schedule for debt;
  expiry, strike, lot size, underlying for derivatives; plan/option for funds.
- Classification dimensions, credit ratings by agency, lock-in periods.
- Indices and benchmarks, including blended benchmarks.
- Prices and NAVs by date and source, with manual entry, import and a verification report
  that flags missing or stale prices.

### 3.5 Transactions (P1)
Entry screens share one shape: account, settlement accounts, security, type, trade and
settlement dates, quantity, rate, charges, amount, notes. Specific families:

- **Cash**: deposits, withdrawals, bank transfers, expenses, other assets and liabilities.
- **Equity and mutual fund**: buy, sell, security in/out, switch, buyback, dividend reinvest.
- **Fixed income**: buy and sell with accrued interest, deposits placed and matured,
  discounted instruments, put/call exercise.
- **Derivatives**: open and close long or short futures and options, exercise, expiry,
  initial margin and mark-to-market margin.
- **IPO / rights**: application, allotment, refund.
- **Income**: manual dividend and interest entries, tax deducted at source.

Supporting functions: transaction search and amendment, reversal with audit trail, trade
log, and a "trace" view showing how a holding was built up lot by lot.

### 3.6 Holdings, lots and accounting (P1)
- Positions are derived from transactions, never edited directly.
- Tax lots with selectable method per account (FIFO by default), at account or owner level.
- Daily valuation at market price; unrealized and realized gain/loss, split short-term and
  long-term according to configurable tax rules.
- Income accruals: interest accrued daily, dividends from ex-date, expense accruals.
- Amortization of premium/discount for debt.
- A double-entry ledger behind every transaction, giving a bank book, security ledger,
  capital register, trial balance, profit and loss and balance sheet per account.
- Saleable vs total holding (unsettled, pledged and frozen quantities are not saleable).

### 3.7 Corporate actions (P2)
- Types: cash dividend, bonus, split, merger, spin-off / demerger, rights and IPO
  allotment, name change, dividend reinvestment / payout for funds, capital gain
  distribution, cost reduction, cost-basis adjustment, redemption / call, coupon and
  maturity for debt.
- Defined once per security with ratio and dates (ex, record, payment/effective), then
  applied to every account holding it on the record date. Fractions can be cashed out.
- Each application is previewable, approvable and reversible.
- Entitlement report before application; bulk import from a data vendor file.

### 3.8 Performance (P1)
- Methods: simple return, Dietz, modified Dietz, time-weighted with daily valuation,
  money-weighted (XIRR), and NAV/unit based.
- Levels: portfolio, asset class, security type, sector, security.
- Options: before or after expenses, since inception or since a reporting date,
  annualization rules for periods under and over a year, exclusion of marked securities.
- Benchmark comparison, contribution and attribution analysis, risk-adjusted measures.
- Composite performance across accounts in a strategy.
- Computed by a batch process and stored, with an audit report of daily valuations.

### 3.9 Fees and billing (P2)
- Reusable fee templates assigned to accounts, effective-dated:
  - Management fee: flat or slab based (stepped or flat slabs) on a chosen valuation
    basis, at portfolio, asset class or security type level, with billing frequency and
    advance/arrears choice.
  - Performance fee: slabs over a hurdle rate or benchmark, high-water mark with reset
    rules, chosen return method, charge frequency, treatment of partial withdrawals.
  - Entry and exit loads by holding period; custody and other fixed charges; minimums.
- Distributor incentive sharing as a percentage of each fee slab.
- Bill run: calculate, review, approve, post to the ledger, print invoices with tax.
- Accrued-fee statement, bill register, credit notes and adjustments, reconciliation
  against a fund accountant's figures, fees-due ageing.

### 3.10 Imports and reconciliation (P2)
- One import framework: upload a file, map it to a template, validate, show errors per
  row, hold as pending, approve to post, and allow a posted batch to be deleted.
- Templates for: clients, bank and custody accounts, securities and their dimensions,
  prices and NAVs, trades (per client and pooled), corporate actions, dividends and
  interest, mutual fund statements, systematic plans, holdings, bank balances, fees,
  constraints, models, capital flows.
- Reconciliations: holdings vs custodian, cash vs bank, transactions vs custodian,
  trial balance / P&L / balance sheet vs fund accountant.
- Straight-through file exchange with custodians (send and receive, with a match report).
- **Feeds** (built): files in the layouts they are published in — NSE and BSE equity bhavcopies,
  the NSE futures and options bhavcopy, the AMFI NAV file and scheme master, exchange security lists,
  registrar transaction reports, NSE corporate actions — plus layout profiles a firm defines for its
  custodian and bank files. A feed parses and matches a file, shows a preview with what could not be
  matched, and on commit hands the matched rows to the import framework as a batch, so validation,
  approval, posting and undo are the same as for any import. Download from the publisher is optional
  and off by default. See `server/src/modules/feeds/README.md`.
- **Parallel run** (built): for moving from another system. A book exported from that system and the
  results it reported are loaded into an isolated workspace (a database schema of its own, invisible to
  every other screen and to firm totals), recomputed with the production code, and compared figure by
  figure: holdings, cost, realised gains, valuation, accrued income, returns, fees. Each difference gets
  a likely cause (cost with or without charges, lot method, holding-period rule, price date, ...), and a
  run is signed off by a second person. See `server/src/modules/parallel-run/README.md`.

### 3.11 Model portfolios and rebalancing (P3)
- Asset allocation preferences and model portfolios (weights by security, or by a
  classification with securities chosen at rebalance time), versioned by date.
- Assign models to accounts, strategies or groups.
- Rebalance run: compare actual to model, respect constraints and minimum trade sizes,
  choose how to treat cash, preview a what-if result, then generate orders.
- Tools: raise a target amount by suggesting sale candidates, swap one security for
  another across many accounts, revise allocation of several securities at once.
- Subscription and redemption workflow that marks accounts for deployment or liquidation.

### 3.12 Orders and dealing (P3)
- Order book with views by detail, block and summary; orders carry a reason code.
- Pre-trade checks (cash, saleable quantity, constraints) producing errors and warnings.
- Block orders across accounts by broker, security and side; export to broker.
- Deal entry against a block, then allocation back to accounts and posting as
  transactions. Deal tickets and confirmations.
- Systematic plans for mutual funds: SIP, SWP, STP, switch.

### 3.13 Constraints and compliance (P3)
- Constraints at account, group, strategy or firm level: no-buy and no-sell lists,
  maximum holding per security or sector, maximum number of positions, minimum cash,
  freezes, pledges, rating limits, broker and counterparty limits, regulatory lists.
- Checked before trade and reviewed in a batch after the day's processing, with an
  approval workflow for exceptions.
- Regulatory reporting packs for portfolio managers and alternative funds, turnover,
  limit monitoring, client master listing, periodic investor report.
- **Regulatory formats** (built): output that reproduces the layout of a regulator's annexure or
  published template (portfolio manager monthly and quarterly reports, disclosure document figures,
  alternative fund quarterly report, investment adviser periodic report, complaints tables), with
  validation, cross-checks and a filing register. Each format states how far its layout was verified;
  the firm's compliance officer reviews every output before filing. See
  `server/src/modules/regulatory/README.md`.

### 3.14 Alerts and monitoring (P2)
- Portfolio alerts on value, cash level, gain/loss, return, constraint breach or change
  over a period; market alerts on price moves; account monitors on attributes and dates
  (for example maturity or anniversary).
- Each alert has coverage, frequency, tolerance, and optional e-mail delivery.

### 3.15 Reports (P1 core set, rest later)
Grouped by purpose. P1 covers the bold ones.

- **Appraisal**: **holdings statement**, **portfolio appraisal** (by asset class, type,
  dimension or market cap), current portfolio, diversification, fact sheet,
  what-if simulation, whole-wealth overview.
- **Accounting**: **transaction statement**, **bank book**, security ledger, open lots,
  **capital register**, P&L and balance sheet, trial balance, broker ledger and brokerage
  summary, corporate benefits.
- **Income and gains**: **capital gains statement**, **dividend statement**, interest
  statement, expense statement, outstanding income, tax-deducted summary, transaction
  tax statement, lots moving from short to long term.
- **Performance**: **portfolio performance**, performance with benchmark, history by
  period, by security, contribution, attribution, risk-adjusted, dashboard.
- **Fixed income**: portfolio, cash-flow projection, maturity ladder, accrual statement,
  rating summary.
- **Allocation**: allocation summary and history, subscription and redemption lists.
- **Management information**: assets under management, top clients, business volumes,
  composite performance, revenue by client and distributor.
- **Fund / AIF**: investor ledger, account statement, NAV summary, drawdown statement
  and ageing, income statement.
- **Report operations**: templates, merged report packs per client, scheduled runs,
  e-mail delivery, password-protected output, a library of generated reports.

### 3.16 Daily processing (P1 basic, P2 full)
- **Start of day**: generate saleable holdings, accrue interest, pick up debt cash flows
  and maturities, apply scheduled corporate actions.
- **End of day**: verify prices, value portfolios, compute performance, build P&L and
  balance sheet, accrue expenses, review constraints, publish NAV for unitized funds.
- A checklist shows each step's status; steps are rerunnable for a date range.

### 3.17 Administration (P1 basic)
- Users, roles, client scoping, password policy, lockout and session controls.
- **Sign-in** (built): every sign-in is a session that the user or an administrator can end per
  device, with an idle limit; two-step sign-in with an authenticator app and single-use recovery
  codes, required for the roles the firm names in a parameter; single sign-on through OpenID Connect,
  with password sign-in optionally limited to administrators. See `docs/security.md`.
- **Second approver** (built): fee credit notes, cancelling a posted fee run, superseding a published
  NAV, deleting a posted import batch and paying a fund distribution are asked for by one person and
  done only when a different checker or administrator approves. A firm setting, on by default; turning
  it off is confirmed and audited.
- **Encryption of sensitive fields** (built): tax ids, KYC references, bank account numbers, custody
  client ids and two-step sign-in secrets are encrypted with a key held outside the database.
- A read-only security posture for administrators: second approver, roles that must use two-step
  sign-in, single sign-on, password sign-in, whether a data key is set, users without two-step sign-in.
- System parameters grouped by area (account opening, performance, billing, processing,
  reports, trading, security), each with a default.
- Audit trail of who changed what and when, for masters and transactions.
- Job scheduler, upload-batch housekeeping, data retention.

## 4. Non-functional requirements
- Money and quantity use fixed-precision decimals, never floating point.
- All derived numbers (holdings, valuations, returns) are reproducible from transactions
  and prices for any past date.
- Every write is attributable to a user; nothing is hard-deleted from financial tables.
- Imports are idempotent: re-uploading the same file cannot double-post.
- Batch jobs are resumable and safe to rerun.
- Multi-currency ready (an exchange rate on every transaction) even though P1 is
  single-currency.
- Deployable by a firm on its own server: a production image, a compose stack with a private
  database, a separate migration step, backups and restores, upgrade and rollback (`docs/deploy.md`).
- Calculations are checked against independent reference implementations and worked examples
  (`docs/calculation-review.md`), which also lists what is not implemented and what needs a
  professional's confirmation.

## 5. Suggested build order
1. Masters (firm, client hierarchy, securities, prices) with maker-checker.
2. Transaction entry and the ledger; holdings and tax lots derived from it.
3. Valuation and the first four reports: holdings, transactions, capital gains, bank book.
4. Performance engine and performance reports.
5. Import framework with trade, price and holdings templates; reconciliation.
6. Corporate actions.
7. Fees and billing.
8. Models, rebalancing, orders, constraints.
9. Regulatory packs, fund/AIF features, investor portal.
