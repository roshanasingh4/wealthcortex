# fees: fee templates, bill runs, invoices

Fee templates (management slabs, performance terms, loads, tax) assigned to accounts from a date;
a bill run that calculates, is approved by a second person, and posts to the ledger; invoices with
PDF; credit notes; daily accruals; fees due; distributor shares; six reports.

Files: `calc.js` (pure calculators, no database), `templates.js` (templates and assignments),
`service.js` (calculation, runs, posting, credit notes, accruals, due, shares), `example.js`
(worked example for the editor), `pdf.js`, `reports.js`, `index.js` (routes; re-exports the rest).
Migration `020_fees.sql`.

```js
import { calculateFees, createFeeRun, accruedFees } from '../fees/service.js';
```

## What other modules need to know

- **Everything is posted through `postTransaction`** with `source: 'fee'` and
  `source_ref = <invoice id>`. Per invoice: one `MGMT_FEE`, `PERF_FEE`, `ENTRY_LOAD`, `EXIT_LOAD`
  transaction for each component present (fee before tax) and one `FEE_TAX` transaction for the
  GST. A credit note posts one `FEE_CREDIT`.
- **New transaction types** (migration 020, all family `fee`, not for manual entry):
  `FEE_TAX`, `ENTRY_LOAD`, `EXIT_LOAD` (cash out, expense kind `other`, ledger OTHER_EXPENSE) and
  `FEE_CREDIT` (cash in, income kind `other`, ledger OTHER_INCOME). The core set had no type for
  tax on fees, loads or a fee refund; the posting engine maps them by their kinds, so no engine
  change was needed. GST is therefore a separate transaction, not `taxes` on the fee transaction.
- **New parameters**: `fees_block_on_insufficient_cash` (boolean, default false) and
  `fees_accrual_in_valuation` (boolean, default true).
- **`account.fee_template_id`** is kept on the template of the account's latest assignment
  (largest `valid_from`). Billing itself uses `templatesInEffect`: the assignment in effect on the
  **last day of the period** (an account with no assignment rows falls back to
  `account.fee_template_id`). A template change inside a period does not split the period.
  Migration 020 adds the foreign key `account.fee_template_id → fee_template`.
- **Fee basis** is `account_value_daily.net_value + payables`, i.e. the value before expenses
  payable, so running accruals never changes a fee. `calculateFees` and `accrueFees` call
  valuation's `rebuildDaily` for the dates they read (the period and its opening day; the whole
  life of the account when a performance fee needs the unit value). After posting, cancelling or
  crediting, the cache is rebuilt from the earliest posting date to the last day it holds.
- **Accruals** live in `fee_accrual`. With `fees_accrual_in_valuation` on, each row is mirrored
  into `income_accrual` (kind `expense`, no security) so valuations show it under payables; the
  mirror row is linked by `fee_accrual.income_accrual_id` and settled (`settled_txn_id`) by the
  management-fee transaction when the invoice is posted. A day that already has an expense accrual
  from another module is left alone.
- A template must be **approved and active** to bill. Runs have their own maker-checker: the user
  who created a run cannot approve it, whatever their role.

## Calculation rules (`calc.js`)

All amounts are decimal.js; each line is rounded half up to 2 decimals; tax is rounded once on the
invoice subtotal. Every rule has hand-checked tests in `calc.test.js`.

**Management fee** `managementFee(input)`

- Days charged: `max(period_from, inception_date)` to `min(period_to, closed_date)`, both included.
- Basis by `valuation_basis`: `average_daily` (mean of the days charged), `period_end`,
  `period_start` (close of the day before the period, or the first day's value for an account that
  joined inside it), `average_month_end` (each month end in the period, plus the last day if it is
  not one). `charge_at = 'begin'` (advance) always uses `period_start` and is posted on the first
  day charged.
- Slabs: `stepped` charges each tranche at its slab's rate; `flat` charges the whole basis at the
  rate of the slab it falls in (from included, to excluded). `rate_level = 'asset_class'` applies
  the slabs of each asset class to that class's basis (cash, margin and application money count as
  the CASH class); slabs without an asset class are the default for classes that have none.
- fee = slabs(basis) × days ÷ day basis. `365`: days/365. `actual`: days in a leap year/366 plus
  the others/365.
- Minimum: `min_annual` pro-rated; if the slab fee is lower a "top-up" line makes up the difference.
  Fixed: `fixed_annual` pro-rated, its own line. GST: `tax_rate_pct` on the subtotal.
- Maximum: `max_annual` (empty or 0: none) pro-rated like the minimum and compared with the slab fee only; a
  higher slab fee gets a negative line "Reduction to the maximum fee" (`detail.kind = 'cap'`), with the
  distributor share reduced in the same proportion. The fixed charge is added after it. A template cannot
  have a maximum below its minimum (400).
- Values left out of the basis (`basisValues`): with `basis_excludes_cash` the template charges on investments
  only: cash, margin and application money come off each day's value whatever their sign (an overdrawn balance
  is added back). Each holding excluded for the account (`fee_basis_exclusion`, optional from/until dates) comes
  off at its market value plus accrued income of the day, from the portfolio value and from its asset class. The
  adjustment is made to the daily values before any valuation basis is taken, so it holds for all four bases and
  for daily accruals. The performance fee is not affected: it still measures the whole portfolio.
- Fee holiday (`fee_holiday`, `holidays: [{ from, to }]`): days inside one are not charged. They are left out of
  the days, of the year fraction (each remaining day in its own year on the `actual` basis) and of an average of
  daily values; `period_end`, `period_start` and `average_month_end` are values on fixed dates and are read as
  without the holiday. Minimum, maximum and fixed charge are pro-rated on the days charged. The line says
  "(fee holiday: N days not charged)" and carries `detail.holiday_days`.
- Slabs on family assets (`aggregate_family`, portfolio rate level only; `familyManagementFees`): the accounts of
  one family group on the same template **in the same run** are charged as one holding. B = sum of their own
  bases (a negative basis counts as 0), A = slabs(B) for a year, stepped or flat; account i pays
  `A x basis_i / B x its own year fraction`, rounded to 2 decimals. The rounded fees are made to add up to
  `round(sum of the unrounded fees)`: the difference (a paisa or two) goes on the account with the largest basis,
  the first when several are equal (`detail.family.rounding_adjustment`). Minimum, maximum and fixed charge are
  then applied account by account. The invoice notes say how many accounts were combined and how many other
  accounts of the family on the template were outside the run (their assets are not counted: bill a family in
  one run).

**Performance fee** `performanceFee(input)`, on a time-weighted unit value

`unitValueSeries` turns daily values and flows into a unit value starting at 100: a day's return is
`value / (previous value + flow) − 1` when money came in (it is there from the start of the day)
and `(value − flow) / previous value − 1` when money went out (it leaves at the end of the day).
The unit value moves only with investment return and `units = value / unit value` only with
capital flows, so "adjusted for capital flows" is simply units × a unit-value level.

```
U             = closing value / closing unit value
HWM base      = high-water mark per unit × U
hurdle base   = opening unit value × (1 + hurdle for the period) × U
                fixed: annual rate × days / day basis; benchmark: benchmarkReturn over the period;
                none: no hurdle base (the mark alone) or, without a mark, the opening unit value
fee           = slabs(excess return %) applied to max(0, closing value − max(HWM base, hurdle base))
```

With one open slab at rate r this is exactly `r × max(0, period-end value − max(HWM-adjusted base,
hurdle-adjusted base))`. Performance slabs are over the excess return in percent
(`(unit value − threshold) / threshold`), stepped or flat like the template's `slab_mode`.

- Management fee, loads and their tax from the same calculation are taken off the closing value
  first unless `before_expenses` (then the unit value adds expenses back and nothing is deducted).
- `hwm_reset = 'on_charge'`: when a fee is charged the mark moves to the unit value after the fee
  and its tax have left (the closing unit value with `before_expenses`). No fee, no change, so a
  drawdown has to be recovered first. The first mark is 100 (the unit value at inception).
- `hwm_reset = 'never'`: the mark stays; each charge is the fee on the whole gain above it less the
  performance fee already charged against it. What was already charged is kept **per unit**
  (`high_water_mark.fees_charged_per_unit`, migration 100) for the same reason the mark is: it then
  follows deposits and withdrawals. `fee = max(0, fee per unit on the whole gain − fee per unit already
  charged) × units`, and afterwards the per-unit figure is the larger of the two. Units added by a
  deposit come in at the level already charged (they are not billed for a gain that was billed before
  they arrived); units withdrawn take their share of the fees paid with them. `fees_charged` remains as
  a running total in money, for display. A mark stored before the per-unit figure existed has it null:
  the fee run divides `fees_charged` by the units held on the date of the mark.
- Crystallization with `hwm_reset = 'never'`: the line is `(fee accrued per unit on the withdrawal day −
  fee per unit already charged) × units withdrawn`; it does not change the per-unit figure of the units
  that stay.
- Fees pending on the same invoice that take up the whole closing value: no period-end performance
  fee, with a note (and no `NaN` in the detail).
- `catch_up`: once the hurdle is passed the fee is on the whole gain above the larger of the mark
  and the opening unit value.
- `first_charge_after_months`: nothing before that many months after inception.
- `charge_frequency`: a performance fee is calculated only when the period ends on a charge date
  (`annual` 31 March, `quarterly` a quarter end, `on_anniversary` the day before the anniversary of
  inception); otherwise the account gets a note and no performance line.
  The fee is measured over the whole performance period that ends on that date (the financial year
  for `annual`, the quarter for `quarterly`, the year to the anniversary for `on_anniversary`;
  `performancePeriodStart` in `calc.js`), or from inception for an account that started during it.
  A run that starts later than that, for example a January to March run for a template charged
  `annual`, does not measure the hurdle over its own shorter period: the account gets a note ("No
  performance fee: it is charged once for the whole financial year ... Bill it in a run of its own
  for that period") and no performance line. Bill an annual performance fee as its own run for the
  whole year with `components: ['performance']`.
- `partial_withdrawal = 'crystallize_proportionally'`: on a day with a net withdrawal W the fee
  accrued to that day is charged on the units leaving (`W / unit value`), hurdle pro-rated to that
  day; the period-end fee is on the remaining units. It is billed in the period's invoice.

**Loads** `entryLoad`, `exitLoad`: entry load = each deposit × the rate of the slab its amount falls
in. Exit load matches withdrawals to capital contributions first in, first out and charges each part
at the rate for the days it was held (`from_value`/`to_value` in days); money beyond everything
contributed counts as held since the first contribution.

**Distributor share** = fee × share percent, tranche by tranche: the slab's
`distributor_share_pct`, else `account.distributor_share_pct`, else `distributor.default_share_pct`.

Also exported: `basisValues`, `chargedSegments`, `familyManagementFees`, `dayFraction`, `applySlabs`, `valuationBasis`, `sharePct`, `distributorShare`,
`taxOn`, `invoiceTotals`, `isChargeDate`, `slabFor`, `financialYear`, `numberInWords`,
`amountInWords` (Indian numbering), `COMPONENTS`, `UNIT_BASE`.

## Service functions

`db` is the pool or a transaction client; functions that write open their own transaction when
given the pool and join yours when given a `withTx` client.

```js
calculateFees(db, { accountIds, from, to, components? })
// -> { from, to, components, accounts: [{ account_id, account_code, account_name, fee_template_id, fee_template_name, lines,
//      subtotal, tax_rate_pct, tax, total, distributor_id, distributor_share, invoice_date, posting_dates, hwm, cash, notes, skipped }],
//      totals: { accounts, billed, subtotal, tax, total, distributor_share }, warnings: [{ kind: 'skipped' | 'insufficient_cash', ... }] }
// Writes nothing to the fee tables. A line: { component, description, basis_amount, rate_pct, days, amount, distributor_share, detail }.

createFeeRun(db, { accountIds, from, to, components?, scope_kind?, scope_id?, scope_label? }, user)   // -> run (as getFeeRun)
// Draft invoices and lines; numbers INV/<FY>/<seq> from fee_number_sequence (per financial year of the invoice date).
// 422 when an account already has a POSTED invoice with the same component over an overlapping period, or nothing is billable.

approveFeeRun(db, runId, user)                 // draft -> approved; 403 for the user who created the run
postFeeRun(db, runId, user)                    // approved -> posted; see "What other modules need to know"
// Insufficient cash: still posted and listed in run.warnings (kind 'insufficient_cash'), unless the parameter
// fees_block_on_insufficient_cash is true: then 422 and nothing is posted.
cancelFeeRun(db, runId, { reason }, user, { unpostedOnly? })   // draft/approved: marked cancelled. posted: every transaction reversed,
// high-water marks of the run removed, accruals reopened. 422 if its invoices have credit notes or a later posted
// performance fee depends on its high-water mark (assertPostedRunCancellable(db, run)). unpostedOnly: 409 for a posted run.
// Does not ask for a second approver: see "Second approver" below.
getFeeRun(db, runId, user?)                    // run + invoices (each with lines); 404, also when `user` does not cover every account billed
listFeeRuns(db, { status?, page?, pageSize?, accountIds? })   // accountIds: only runs whose every account is in the list

getInvoice(db, id)                             // invoice + lines + credit_notes + open_to_credit; 404
listInvoices(db, accountIds, { status?, q?, from?, to?, account_id?, fee_run_id?, page?, pageSize? })  // + totals
issueCreditNote(db, invoiceId, { amount, reason, date? }, user)   // -> credit_note row. Does not ask for a second approver: see below.
checkCreditNote(invoice, { amount, reason, date? })                // the checks alone -> { credit, tax } (Decimals); 400 / 422
// amount = fee before tax, at most the uncredited fee; tax = amount x the invoice's tax rate; posts FEE_CREDIT for both.
// Numbers CN/<FY>/<seq>. date defaults to the firm's processing date, then today, never before the invoice date.
listCreditNotes(db, accountIds, { from?, to?, invoice_id? })

accrueFees(db, accountIds, from, to, user?)    // -> { accounts, days, rows, total }; idempotent
// Per day: (slabs(value that day) + fixed_annual) / days in the year, 4 dp. Arrears templates only; minimums are not accrued.
// The value is the fee basis of the day (cash and excluded holdings left out as for billing); a day in a fee holiday
// accrues nothing (a row made earlier is cleared); the slab amount of a day is capped at max_annual; with
// aggregate_family the slab is found on the combined value of the family's accounts in the accrual run that day.
accruedFees(db, accountIds, asOf)              // accrued and not yet billed in a posted invoice, per account
listAccruals(db, accountIds, from, to)         // daily rows with a `billed` flag

feesDue(db, asOf, accountIds?)                 // -> { as_of, rows, totals: { '0-30', '31-60', '61-90', '90+', total } }
// Posting takes the money at once, so an invoice is due only as far as it left the account overdrawn: the cash
// shortfall as of the date is set against the account's posted invoices, newest first, aged from the posting day.
distributorShares(db, from, to, accountIds?)   // -> { rows (by distributor), invoices, totals }
accountFeeSummary(db, accountId, asOf)         // template in effect, assignments, accrued, recent invoices, high-water mark
nextNumber(db, kind, date)                     // 'INV/2025-26/0001'
```

`templates.js`: `getTemplate(db, id)` (with `slabs`, `performance_terms`), `listTemplates`,
`loadTemplates(db, ids)`, `saveTemplate(db, id | null, body, user)` (slabs and terms in one
payload; back to pending), `cloneTemplate(db, id, { name?, valid_from? }, user)`,
`decideTemplate(db, id, 'approved' | 'rejected', reason, user)`, `slabProblems(slabs)`,
`assignTemplate(db, { account_ids, fee_template_id, valid_from }, user)`, `removeAssignment`,
`listAssignments`, `templatesInEffect(db, accountIds, asOf)`, `syncAccountTemplate`.

`exceptions.js`: `listHolidays(db, accountIds, { account_id? })`, `addHoliday(db, { account_id, date_from, date_to, reason? }, user)`
(422 when it overlaps another holiday of the account), `removeHoliday(db, id, user)`, `holidaysBetween(db, accountIds, from, to)`,
`listExclusions`, `addExclusion(db, { account_id, security_id, valid_from?, valid_to?, reason? }, user)` (422 when the
security is already excluded over overlapping dates), `removeExclusion`, `excludedValues(db, accountIds, from, to)`.
Both change future calculations only; invoices already made keep their figures. Each change writes an `audit_log` row.

`pdf.js`: `invoicePdf(db, invoiceId) → { buffer, filename }`. `example.js`: `workedExample(body)`.

## Routes (all under `/api`)

| Route | Roles | Result |
|---|---|---|
| `GET /fees/templates?q&approval_status&active` | any | `{ rows }` with slab count, rate range, account count |
| `GET /fees/templates/:id` | any | template with `slabs`, `performance_terms`, `account_count` |
| `POST /fees/templates`, `PUT /fees/templates/:id` | admin, operations | body: template fields + `slabs: [{ component, asset_class_id, from_value, to_value, rate_pct, distributor_share_pct }]` + `performance_terms: {…} \| null`; 400 with `slabs.N.field` paths for overlapping slabs |
| `POST /fees/templates/:id/clone` `{ name?, valid_from? }` | admin, operations | 201, a pending copy (new version when only `valid_from` changes) |
| `POST /fees/templates/:id/approve`, `/reject` `{ reason }` | checker | never the maker of the change |
| `POST /fees/example` `{ basis, days, slab_mode, min_annual, fixed_annual, tax_rate_pct, slabs }` | any | `{ lines, subtotal, tax, total }` for a level value; nothing stored |
| `GET /fees/assignments?account_id&fee_template_id&strategy_id&as_of&current_only` + coverage | any | assignment rows with `current` |
| `GET /fees/assignments/accounts?q&strategy_id&unassigned` + coverage | any | each open account with the template it is on |
| `POST /fees/assignments` `{ fee_template_id, valid_from, account_ids? \| strategy_id? \| scope_kind+scope_id }` | admin, operations | 201 `{ assigned, rows }`; bulk forms skip closed accounts |
| `DELETE /fees/assignments/:id` | admin, operations | 204 |
| `GET /fees/holidays?account_id` + coverage | any | `{ rows }` fee holidays |
| `POST /fees/holidays` `{ account_id, date_from, date_to, reason? }`, `DELETE /fees/holidays/:id` | admin, operations | 201 the row / 204; 422 when it overlaps another |
| `GET /fees/basis-exclusions?account_id` + coverage | any | `{ rows }` holdings left out of the fee basis |
| `POST /fees/basis-exclusions` `{ account_id, security_id, valid_from?, valid_to?, reason? }`, `DELETE /fees/basis-exclusions/:id` | admin, operations | 201 the row / 204 |
| `POST /fees/calculate` `{ scope_kind, scope_id, from, to, components? }` | any | `calculateFees` result |
| `GET /fees/runs?status`, `GET /fees/runs/:id` | any | list; run with invoices and lines |
| `POST /fees/runs` `{ scope_kind, scope_id, from, to, components? }` | admin, operations | 201 draft run |
| `POST /fees/runs/:id/approve` | checker | not the creator (403) |
| `POST /fees/runs/:id/post` | admin, operations | posted run with `warnings` |
| `POST /fees/runs/:id/cancel` `{ reason }` | admin, operations | draft or approved: the cancelled run. Posted: `reason` is required, 202 `{ pending_approval: true, action_request }`; the run is cancelled when a second person approves |
| `GET /fees/invoices?status&q&from&to&account_id&fee_run_id&page&pageSize` + coverage | any | `{ rows, total, page, pageSize, totals }` |
| `GET /fees/invoices/:id`, `GET /fees/invoices/:id/pdf` | any | invoice; PDF attachment |
| `POST /fees/invoices/:id/credit-notes` `{ amount, reason, date? }` | admin, operations | 202 `{ pending_approval: true, action_request }`; the note is issued when a second person approves |
| `GET /fees/credit-notes?from&to&invoice_id` + coverage | any | `{ rows }` |
| `POST /fees/accruals/run` `{ scope_kind, scope_id, from, to }` | admin, operations | `accrueFees` summary |
| `GET /fees/accruals?as_of` or `?from&to` + coverage | any | accrued per account, or daily rows |
| `GET /fees/due?as_of` + coverage | any | `feesDue` |
| `GET /fees/distributor-shares?from&to` + coverage | any | `distributorShares` |
| `GET /fees/accounts/:id/summary?as_of` | any | `accountFeeSummary` |

CRUD resources (hidden from the navigation; the screens above replace them): `fee-templates`
(maker-checker; used for lookups and `/api/fee-templates/:id/approve`) and `fee-assignments`
(keeps `account.fee_template_id` in sync).

Reports (category "Fees"): `fee-register`, `accrued-fees`, `fees-due`, `annual-billing-summary`,
`distributor-share`, `fee-calculation-detail`, `fee-tax-register`. Runs and accrual runs record a `job_run` row
(`fee_run`, `fee_accrual`).

`fee-tax-register` (`from`, `to`) is the register for a tax return: every document that changes the tax owed, in
the month it does so. A posted invoice counts in the month of its date (drafts are left out), a credit note in the
month of its own date (negative), and an invoice whose run was cancelled after posting once more, negative, on the
day of the cancellation (`fee_run.cancelled_at`, the database server's date). Sections: the documents with a heading
and subtotal per month, and a summary by month; both add up to the period's totals (`taxRegister`, pure, tested in
`taxRegister.test.js`). The `fee-register` lists invoices by invoice date with what was credited against them,
whenever it was credited, so it is not the figure to file.

## Tables (migration 020)

`fee_template`, `fee_slab`, `performance_fee_terms`, `account_fee_assignment`, `fee_run`,
`fee_number_sequence`, `invoice`, `invoice_line`, `credit_note`, `fee_accrual`, `high_water_mark`.
`invoice.detail` keeps `posting_dates`, the high-water mark before and after, and notes;
`invoice_line.detail` keeps the working (tranches, formula) that the review screen prints.

Migration 107 adds `fee_template.max_annual`, `basis_excludes_cash`, `aggregate_family` (all off by default) and the
tables `fee_basis_exclusion` and `fee_holiday`. Template fields are sent in the template payload and go through the
template's maker-checker; holidays and exclusions are per account, written by operations like assignments.

Invoice numbers: `nextNumber` takes the next number of the series inside the run's transaction, under the row lock
of `fee_number_sequence`, so two runs created at the same moment cannot share a number and a run that fails gives
its numbers back. A cancelled draft keeps its numbers (the invoices stay on record as cancelled), so the series
has no reuse; `depth.test.js` covers both.

## Known limits

- One template per account per period (the one in effect on the last day); no split when the
  template changes mid-period.
- Crystallized performance fees are billed in the period's invoice, not posted on the withdrawal day.
  With a benchmark hurdle, the hurdle on a withdrawal day is the period's benchmark return spread
  evenly over the days.
- A deposit made during a performance period is charged at the period end for the whole rise of the
  unit value over the period, in both reset modes: the fee is on the units held at the end, and a unit
  bought mid-period counts like one held from the start (`docs/calculation-review.md`, section 7).
- With `hwm_reset = 'never'` and a hurdle, the fee already charged was measured against earlier
  periods' hurdles; the difference is floored at zero, never refunded.
- Exit load uses amounts, not units: FIFO over contributions, gains treated as the oldest money.
- A credit note credits OTHER_INCOME rather than reducing the fee expense account, and does not
  change a high-water mark. A posted run with credit notes cannot be cancelled.
- Cancelling a posted run deletes the `high_water_mark` rows it wrote (they are derived markers;
  the invoice keeps the values in `detail`).
- Fees due are derived from the cash shortfall; there is no `fee_payment` table.
- Minimum fees are not accrued daily; accruals are skipped for templates billed in advance.
- The daily accrual applies the maximum to each day's annual amount, the invoice to the period's fee: with a value
  that moves across the cap during a period the two differ slightly until the invoice settles the accruals.
- Family slabs combine only the accounts in the run (or accrual run). Excluded holdings are per account, not per
  template. A fee holiday does not touch the performance fee, loads, or an advance invoice already posted.
- GST is one rate on the invoice. There is no split by place of supply (the firm and client records carry no
  state master or tax registration by state).
- Single currency; invoice PDFs print the currency code (the built-in PDF font has no rupee sign).

## Tests

```
WC_TEST_DB=wealthcortex_test_fees WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,fees WC_MIGRATION_PREFIXES=00,02 npx vitest run src/modules/fees
```

## Access rules

Roles (admin always passes; `viewer` can change nothing):

| Route | Roles |
| --- | --- |
| `POST/PUT /fees/templates`, `POST /fees/templates/:id/clone`, `POST/DELETE /fees/assignments`, `POST /fees/runs`, `POST /fees/runs/:id/post`, `POST /fees/runs/:id/cancel`, `POST /fees/invoices/:id/credit-notes`, `POST /fees/accruals/run` | operations |
| `POST /fees/templates/:id/approve`, `/reject`, `POST /fees/runs/:id/approve` | checker |
| `POST /fees/calculate` and the report `fee-calculation-detail` | operations, checker, fund_manager, relationship_manager, compliance |
| every `GET`, `POST /fees/example` | any signed-in user |

Per-client isolation (users with access rules, see `lib/access.js`):

- Invoices, invoice PDFs, credit notes, assignments, accruals and the account summary follow the account: outside the
  user's coverage they answer 404, and lists hold the user's own accounts only.
- A fee run is one record over several accounts. `getFeeRun(db, id, user)`, `listFeeRuns(db, { accountIds })`,
  `approveFeeRun`, `postFeeRun` and `cancelFeeRun` give a user limited to some clients only the runs whose every
  invoice is for an account they cover; any other run is a 404.
- Calculations, runs and accruals started by such a user cover their own accounts, whatever coverage is asked for.
- Fee templates are firm reference data (`scope: false`).

Maker-checker: a run cannot be approved by the user who created it, and a template cannot be approved or rejected by
anyone who created or edited it since it was last approved (through either `/fees/templates` or the generic
`/fee-templates` routes), whatever roles they hold. Both honour the admin-only parameter `allow_self_approval`.
Approvals lock the row and check its status, so two requests cannot both approve.

Second approver (`lib/secondApproval.js`, registered in `actions.js`): a credit note (`fee_credit_note`, target
`invoice`) and cancelling a posted run (`fee_run_cancel`, target `fee_run`) are asked for by one user with a reason
and done when a different checker or administrator approves at `POST /api/action-requests/:id/approve`; the note or
the cancelled run comes back as `result`, created by the approver. The person who asked can withdraw
(`.../withdraw`) and can never approve. One open request per invoice or run (409). A request is refused when it is
made if the action is not possible then (422), and closed as `stale` if that becomes true before approval. The
invoice's account, or every account billed in the run, must be inside the coverage of whoever asks, sees or decides.
While the admin-only parameter `second_approval_required` is `false` both routes act at once (201 with the credit
note; the cancelled run). `issueCreditNote` and `cancelFeeRun` themselves do not ask: call `submitAction` from new
routes or jobs, not these functions.

Fee holidays and holdings left out of the fee follow the account: writes need `operations`, an account outside the
user's coverage answers 404 (400 "Choose an account" for an id that does not exist), and lists hold the user's own
accounts only.

Request bodies: only the named fields are read (templates through a zod schema; a credit note takes `amount`,
`reason`, `date`). Rates above 100% and numbers that do not fit the columns are a 400. Accrual runs, like every other
change, write an `audit_log` row with the acting user.
