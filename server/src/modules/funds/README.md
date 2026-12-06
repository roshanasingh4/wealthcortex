# funds: unitized pooled vehicles

A fund is a strategy of kind `aif` (or any strategy with `ext_refs.unitized = true`) whose assets sit in **one**
fund account (`account.service_type = 'fund_account'`), valued by the valuation module like any other account.
Investors are accounts with `service_type = 'fund_investor'`; they hold units, not securities, and have no
transactions of their own. This module adds the unit layer: NAV per unit, subscriptions, redemptions, transfers,
the unit holder register, the investor capital account and distributions.

Files: `calc.js` (pure decimal.js arithmetic), `service.js` (everything that reads or writes), `expenses.js` (fund
expenses accrued into the NAV and their payments), `reports.js` (report registrations), `index.js` (routes and the two CRUD resources; re-exports `service.js`, and `calc.js` as
`calc`). Migration `070_funds.sql`: `fund`, `fund_class`, `fund_nav`, `fund_unit_txn`, `fund_distribution`,
`fund_distribution_payout`, and the parameter `funds_nav_maker_checker` (boolean, default true).

```js
import { computeNav, publishNav, subscribe, allotPending, unitRegister } from '../funds/service.js';
```

## What other modules need to know

- **Cash moves only through `postTransaction`** in the fund account, `source: 'system'`:
  a subscription posts a `DEPOSIT` on its date (`source_ref = 'fund_unit_txn:<id>'`), an allotted redemption a
  `WITHDRAWAL` on the NAV date (same reference), a paid distribution one `WITHDRAWAL` for the net paid to
  investors and one for the tax deducted (`source_ref = 'fund_distribution:<id>'`). Cancelling a pending
  subscription reverses its deposit. All are capital flows, so the fund account's own time-weighted return is the
  return of a unit before distributions.
- **Forward pricing.** A transaction dated `d` is dealt at the NAV published for the first NAV date on or after
  `d` (`fund_unit_txn.nav_date`). The NAV of a date is worked out for the units that existed *before* that
  date's dealing:

  ```
  net assets(d) = accountValue(fund account, d).net_value
                  - subscription money received (dated <= d) whose units are not yet in the units outstanding
                  + redemption money already paid for units redeemed at the NAV of d
                  - fund expenses accrued up to d and not paid on or before d (see "Fund expenses")
  units(d)      = units of allotted transactions with nav_date < d
  NAV(d)        = net assets(d) / units(d), rounded half up to 4 places; the unit face value while units(d) = 0
  ```

  `accountValue` already includes accrued income and deducts payables (accrued fees), so those are in the NAV.
- **Loads stay in the fund.** Units = (amount - entry load) / NAV; redemption proceeds = units x NAV - exit load.
  The load is not paid out to anyone, so it lifts the NAV for the remaining holders from the next NAV.
- **Published NAVs never change.** There is no update route. `computeNav` refuses a date that has a published
  NAV (409). A correction is a new row published through `supersedeNav` with a reason; the old row is kept with
  status `superseded`. Nothing is re-priced: transactions already allotted keep their NAV and units.
- **Maker-checker on publish.** Publishing and superseding need the `checker` or `fund_manager` role (or admin).
  While `funds_nav_maker_checker` is true the user who last computed the draft (`fund_nav.created_by`) cannot
  publish it, whatever their role.
- **Distributions** are paid by units held on the record date (dealt at NAV dates up to it). Nothing is booked
  between declaring and paying, so the NAV falls by the amount per unit on the payment date, when the cash
  leaves. Paying is refused once a NAV is published on or after the payment date (it would not show the payout).
- **Unit classes** (`fund.classes_enabled`): every unit transaction names a class, each class has its own
  `fund_nav` row per date. The fund's net assets are split in proportion to each class's base (its last
  published NAV x its units); a class with `expense_treatment = 'class_fee'` is then charged the difference
  between its own fee (`base x management_fee_pct x days / 365`) and the average of such classes, so class NAVs
  drift apart by the fee difference and still add up to the fund's net assets. `shared` classes take no
  adjustment. This is a NAV allocation only; no fee transaction is posted by it.
- **Dealing cut-off** (`fund.dealing_cutoff_time`, empty: none). A subscription or redemption may carry the time of
  day it was received (`received_time`, `HH:MM`). Received later than the cut-off it gets
  `fund_unit_txn.dealing_date = date + 1` and `allotPending` deals it only at a NAV dated on or after that, so it
  takes the next NAV instead of its own day's; at the cut-off time or earlier, or with no time recorded, it is dealt
  from its own date as before (`dealingDate(fund, date, receivedTime)`). The subscription money is still posted on
  its own date and stays out of net assets until the units exist.
- **Minimum amounts.** A first subscription of an investor must be at least the strategy's `min_investment`, a
  further one `min_additional`; money subscribed from a drawdown payment is exempt (the commitment was sized when it
  was made). A partial redemption must be worth at least `min_redemption` and must not leave less than
  `fund.min_holding`, both at the latest NAV published on or before its date; redeeming everything is always
  allowed and the 422 says how many units that is. Empty or zero minimums are not checked.
- **Fund expenses** (`fund_expense`, `fund_expense_payment`, migration 112). Expenses the fund bears (audit,
  trustee, administration, ...) accrue every calendar day from `accrue_from` to `accrue_to` (both included; open
  when empty), a 365th of the year a day: `fixed` = `annual_amount` a year; `pct_net_assets` = `rate_pct` a year of
  the base of the day, the base being NAV per unit x the units outstanding after the dealing of the latest
  published NAV dated before that day (summed over classes; a day before any published NAV carries nothing and is
  counted in `days_without_base`). The accrual is worked out exactly when a NAV is computed
  (`calc.expenseAccrued`, rounded half up to 2 places once, per expense) and nothing is stored per day. What is
  owed = accrued to `d` - paid on or before `d`; it is deducted from net assets and shown in `fund_nav.detail`
  (`expenses_accrued`, `expenses_paid`, `expenses_payable`, `expense_lines`) and as a liability in the net asset
  statement. A payment posts an `EXPENSE` transaction on the fund account (`source_ref =
  'fund_expense_payment:<id>'`): cash and the amount owed fall together, so paying does not move the NAV; paying
  ahead of the accrual makes the amount owed negative (a prepayment, which adds to net assets). Cancelling a
  payment reverses its transaction. A published NAV already includes an expense up to its date, so once one is
  published on or after an expense's first day only its name, notes and an end date on or after that NAV may
  change, and a new expense must start after the latest published NAV. Hand-checked in `expenses.test.js`;
  `test/reference/funds.diff.test.js` compares the segment sum with a day-by-day exact sum over 300 scenarios.
  These are separate from the management fee the fees module accrues into payables (already in `accountValue`):
  do not record the same fee in both.
- **Investors of a fund** are the `fund_investor` accounts whose `strategy_id` is the fund's strategy, plus any
  account holding or awaiting units. Commitments and drawdowns are read from the clients module's tables.

## Calculators (`calc.js`, all hand-checked in `calc.test.js`)

```js
navPerUnit(netAssets, units, { precision = 4, faceValue = 10 })        // -> '10.8790'
unitsAllotted(amount, entryLoad, nav, { precision = 4, rounding })     // -> '50000.0000'; rounding 'half_up' | 'down'
unitsForAmount(amount, nav, opts)                                      // units an amount buys or redeems, no load
redemptionProceeds(units, nav, { exitLoad?, exitLoadPct? })            // -> { gross, exit_load, proceeds } (2 dp)
holdingValue(units, nav)                                               // units x NAV, 2 dp
unitRollForward(openingUnits, txns, { precision })                     // -> { opening, subscribed, reinvested, transferred_in, redeemed, transferred_out, closing }
positions(txns)                                                        // Map 'investor:class' -> { units, cost } (average cost)
costOfUnits(heldUnits, heldCost, units)                                // cost leaving with `units`
distributionPayout(units, amountPerUnit, tdsRatePct)                   // -> { gross, tds, net }
allocateClasses(netAssets, [{ id, base, fee_pct, expense_treatment }], days)   // -> [{ id, net_assets }]
investorXirr(flows, endDate, endValue)                                 // -> { rate, rate_pct }; uses xirr from performance/returns.js
roundUnits(units, opts)   UNIT_KINDS   UNITS_IN   NAV_PRECISION   UNIT_PRECISION
```

## Service functions (`service.js`)

`db` is the pool or a transaction client; functions that write open their own transaction when given the pool.

```js
getFund(db, id)                                     // fund + strategy_code/name, fund_account_code/name; 404
listFunds(db)                                       // one line per fund with headline figures
listClasses(db, fundId)
fundSummary(db, fundId)
// -> { fund, classes, nav_date, nav_per_unit (null for a class fund), navs: [...], net_assets (units x latest NAV),
//      units_outstanding, investor_count, pending_transactions, draft_navs, commitments: { committed, called, received, undrawn, outstanding, overdue, pct_drawn } }

fundNetAssets(db, fund, date, { afterDealing = false })   // the NAV basis above, with its parts and the holdings
computeNav(db, fundId, date, user)                  // -> { fund_id, date, navs: [fund_nav row] } as drafts (one per class); 409 if published
publishNav(db, navId, user)                         // draft -> published; 403 for the maker or a wrong role; 409 if not a draft
supersedeNav(db, navId, { reason, nav_per_unit? }, user)   // -> the new published row; without nav_per_unit it is recomputed from the books.
                                                            // Does not ask for a second approver: see "Second approver" below.
checkSupersede({ reason, nav_per_unit? })           // the input checks alone -> corrected NAV or null; 400
listNavs(db, fundId, { status, from, to, class_id })
navSeries(db, fundId, { from, to })                 // published NAVs in date order
navOn(db, fundId, classId, date)                    // the published NAV in force on a date | null

subscribe(db, { fund_id, investor_account_id, date, amount, class?, entry_load?, entry_load_pct?, drawdown_payment_id?, narration? }, user)
// -> the pending unit transaction, with cash_txn_id of the DEPOSIT just posted
redeem(db, { fund_id, investor_account_id, date, units? | amount?, class?, exit_load?, exit_load_pct?, narration? }, user)
// -> pending. 422 when the units held, less units already waiting in pending redemptions, do not cover it. `amount` is the gross value to redeem.
allotPending(db, fundId, date, user)
// Everything pending and dated <= date is dealt at the NAV published for `date`: subscriptions first, then redemptions.
// -> { date, allotted: [unit txn], skipped: [{ id, reason }] }; 422 when no NAV is published for the date
cancelUnitTxn(db, id, { reason }, user)             // pending only
transferUnits(db, { fund_id, from_account_id, to_account_id, date, units, class?, narration? }, user)   // -> { out, in }; no cash, cost moves at average
subscribeFromDrawdownPayment(db, paymentId, user, { class? })
// Subscribes what has been received on a drawdown payment (purpose 'investment') and not yet subscribed, dated its paid_date.
// Call it after receiveDrawdownPayment; 422 when there is nothing new. The clients module is not changed.
fundOfInvestor(db, accountId)                       // the fund of a fund_investor account's strategy | null
listUnitTxns(db, fundId, { status, kind, investor_account_id, from, to })   getUnitTxn(db, id)

fundInvestors(db, fund)                             // [{ id, code, name, residency, owner_kind, owner_name }]
unitRegister(db, fundId, asOf)                      // -> { as_of, nav_date, rows: [{ investor_*, class_code, units, cost, nav_per_unit, value, gain, pct_of_fund,
                                                    //      committed, called, received, undrawn }], totals, has_commitments, commitment_totals, unit_precision }
// Units dealt at NAV dates up to asOf (a later dealing is ignored even if it was asked for earlier), valued at the NAV in force on asOf.
// Commitment figures are as of the same date, on the investor's first line; null for an investor without a commitment.
commitmentStatus(db, fundId, asOf?)                 // -> { rows: [{ account_*, committed, called, received, undrawn, pct_drawn, outstanding, overdue }], totals }
investorStatement(db, fundId, accountId, from, to)
// -> { fund, account, from, to, opening: { date, units, value }, closing, units (roll-forward), transactions, distributions, fees, totals, xirr, xirr_pct,
//      costs: { opening, closing, unrealised_gain }, commitment: { committed, called, received, undrawn, outstanding, overdue, pct_drawn } | null }
// opening units + subscribed + reinvested + transferred in - redeemed - transferred out = closing units; value = units x the NAV in force.
// A redemption row carries `cost` (average cost of the units) and `gain` = paid out (after the exit load) - cost; totals.realised_gain adds them up.
investorHoldings(db, accountId)                     // what one investor account holds, per fund
netAssetStatement(db, fundId, asOf)                 // assets by asset class and security type, liabilities (incl. expenses_payable), net assets, units and NAV

declareDistribution(db, { fund_id, record_date, payment_date, kind: 'income' | 'capital', amount_per_unit, tds_rate?, class?, notes? }, user)
getDistribution(db, id)                             // with payouts: a preview from the record-date register until paid, the stored rows after
payDistribution(db, id, user)   // does not ask for a second approver: see below
payablePayouts(db, fund, dist)  // the payouts a declared distribution would make now; 422 when it cannot be paid
cancelDistribution(db, id, user)   listDistributions(db, fundId)
fundAccountIds(db, fund)        // the fund account and every investor account
checkFund(db, data, { existing })                   // CRUD hook
```

`expenses.js`:

```js
expensesPayable(db, fundId, date)   // -> { accrued, paid, payable, lines: [{ id, name, basis, accrued, paid, payable, days, days_without_base }] }
listExpenses(db, fundId, asOf)      // -> { as_of, accrued, paid, payable, rows: [fund_expense + accrued, paid, payable, days_without_base, payments] }
saveExpense(db, fund, input, user, existingId?)   // create or change; 400 bad input, 404, 422 when a published NAV already includes what would change
payExpense(db, fund, expense, { date, amount, narration? }, user)   // posts the EXPENSE transaction; run inside a transaction
cancelExpensePayment(db, paymentId, reason, user)  // reverses it; 400 without a reason, 422 when already cancelled
publishedBases(db, fundId, before)  // [{ date, net_assets }] the bases of a percentage expense
```

`calc.expenseAccrued(expense, upTo, bases)` -> `{ accrued, days, days_without_base }` is the pure accrual.

The investor's XIRR dates a subscription on its own date and everything else on the NAV or payment date; a
transfer counts as money out (in) at the NAV value of the units, and a distribution at its gross amount.

## CRUD resources (hidden from the rail; the web module has its own pages)

| Resource | Table | Notes |
|---|---|---|
| `funds` | `fund` | Fields added by migration 107: `dealing_cutoff_time` (`HH:MM`, 400 otherwise) and `min_holding`. Writes: admin, operations. 422 unless the strategy is unitized and the account is a fund account; one fund per strategy and per account (409). Cannot be deleted |
| `fund-classes` | `fund_class` | Filter with `?fund_id=`. Cannot be deleted once it has unit transactions |

## Routes (`/api/funds/...`)

| Route | Roles | Result |
|---|---|---|
| `GET overview` | any | `{ rows }`: `listFunds` |
| `GET :id/summary` | any | `fundSummary` |
| `GET :id/classes`, `GET :id/investors` | any | `{ rows }` |
| `GET :id/commitments?as_of` | any | `commitmentStatus` |
| `GET :id/net-assets?as_of` | any | `netAssetStatement` |
| `POST :id/nav/compute` `{ date }` | admin, operations, fund_manager | 201 `computeNav` |
| `GET :id/nav?status&from&to` | any | `{ rows }` newest first, with `created_by_name`, `published_by_name` |
| `GET :id/nav-series?from&to` | any | `{ rows }` published, oldest first |
| `POST navs/:navId/publish` | admin, checker, fund_manager | the published row |
| `POST navs/:navId/supersede` `{ reason, nav_per_unit? }` | admin, checker, fund_manager | 202 `{ pending_approval: true, action_request }`; the correction is published when a second person approves |
| `GET :id/unit-transactions?status&kind&investor_account_id&from&to` | any | `{ rows }` |
| `POST :id/subscribe`, `:id/redeem`, `:id/transfer` | admin, operations | 201. Subscribe and redeem take an optional `received_time` (`HH:MM`); 422 for an amount under a minimum |
| `POST :id/allot-pending` `{ date }` | admin, operations | `{ date, allotted, skipped }` |
| `POST unit-transactions/:txnId/cancel` `{ reason }` | admin, operations | the cancelled row |
| `POST drawdown-payments/:paymentId/subscribe` `{ class? }` | admin, operations | 201 the pending subscription |
| `GET :id/register?as_of` | any | `unitRegister` (default: the processing date) |
| `GET :id/investors/:accountId/statement?from&to` | any | `investorStatement` (default: launch date to the processing date) |
| `GET investor-holdings/:accountId` | any | `{ rows }` |
| `GET :id/expenses?as_of` | any | `listExpenses` (default: the processing date) |
| `POST :id/expenses`, `PUT :id/expenses/:expenseId` `{ name, basis, annual_amount \| rate_pct, accrue_from, accrue_to?, notes? }` | admin, operations, fund_manager | 201 / the row |
| `POST :id/expenses/:expenseId/payments` `{ date, amount, narration? }` | admin, operations | 201 the payment with `txn_id` |
| `POST :id/expense-payments/:paymentId/cancel` `{ reason }` | admin, operations | the cancelled payment |
| `GET :id/distributions`, `POST :id/distributions` | any / admin, operations | list / 201 declared with its payout preview |
| `GET distributions/:distId` | any | the distribution with payouts (`preview: true` until paid) |
| `POST distributions/:distId/pay` `{ reason }` | admin, operations | 202 `{ pending_approval: true, action_request }`; paid when a second person approves |
| `POST distributions/:distId/cancel` | admin, operations | the distribution |

## Reports (category "Fund", none uses coverage; each takes `fund_id`)

`fund-nav-history` (`from`, `to`), `fund-unit-holder-register` (`as_of`), `fund-investor-statement`
(`account_id`, `from`, `to`), `fund-investor-ledger` (`from`, `to`, `status`), `fund-commitment-status`
(`as_of`), `fund-distribution-statement` (`from`, `to`), `fund-net-asset-statement` (`as_of`).

## Tests

```
WC_TEST_DB=wealthcortex_test_funds WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,performance,fees,reports,funds,regulatory WC_MIGRATION_PREFIXES=00,02,06,07 npx vitest run src/modules/funds
```

## Known limits

- An allotted unit transaction cannot be cancelled or reversed, and a paid distribution cannot be undone here.
- NAVs should be published in date order. Computing a NAV for a date earlier than dealings already allotted
  gives the figures of that date, but nothing checks that later NAVs still agree.
- `nav_frequency` is recorded only; any date can have a NAV, and dealing waits for the next published one.
- `distribution_reinvest` is a unit transaction kind the arithmetic understands, but no route creates it:
  distributions are paid in cash.
- Immutability of published NAVs is enforced by the service and by having no update route, not by a database
  trigger.
- Fund routes do not apply `user_scope` limits: any signed-in user can read a fund's register.
- `fundSummary.net_assets` is units x latest published NAV, so it lags the fund account's value until the next
  NAV. `fund_nav.net_assets` and `units_outstanding` are those before that date's dealing.
- Entry and exit loads stay in the fund; there is no posting of a load to the manager.
- One currency.
- The dealing cut-off moves an instruction to the next calendar day; there is no calendar of dealing days, so a late
  instruction on a Friday is dealt at the first NAV published on or after Saturday. The time received is typed in,
  as the firm's local time; it is not taken from a clock.
- Minimums are checked when the instruction is recorded, at the latest published NAV, not again at allotment.
- Fund expenses accrue on a 365-day year (a leap year carries 366/365) and a percentage expense works from the
  latest published NAV before each day, not from the day's own net assets; a fund that publishes NAVs rarely
  accrues on an older base. Expenses are fund-wide: they are not charged to one unit class (the class split takes
  them in proportion like any other part of net assets). An expense payment does not ask for a second approver.
  No distribution waterfall, carry or equalisation.
- Reports and exports print units through the shared quantity format (up to 4 decimals); figures are stored and
  worked out to the fund's `unit_precision`, and the fund screens show that many decimals.

## Access rules

Roles (admin always passes; `viewer` can change nothing):

| Route | Roles |
| --- | --- |
| CRUD writes on `/funds`, `/fund-classes`; `subscribe`, `redeem`, `transfer`, `allot-pending`, unit transaction `cancel`, drawdown payment `subscribe`, distributions (declare, pay, cancel) | operations |
| `POST /funds/:id/nav/compute` | operations, fund_manager |
| `POST /funds/navs/:navId/publish`, `/supersede` | checker, fund_manager |
| every `GET` | any signed-in user |

Per-client isolation (users with access rules, see `lib/access.js`):

- A fund is a record over several accounts: its fund account and every investor. `fundVisible(db, user, fund)` /
  `assertFundVisible(db, user, fund, what)` pass for a user without access rules, and for a user whose rules cover all
  of those accounts (for example a fund manager limited to the fund's strategy). Everything about the fund as a whole
  uses this rule and answers 404 otherwise: overview, summary, classes, commitments, net assets, NAV list and series,
  register, distributions, computing, publishing and superseding a NAV, allotment, and the fund reports. The CRUD
  resources `funds` and `fund-classes` are scoped the same way.
  (The report runner refuses every report without coverage to a user limited to some clients before the report's
  own check is reached, so through `/api/reports` such a user gets no fund report at all.)
- What belongs to one investor follows that account: the investor statement, investor holdings and cancelling a unit
  transaction answer 404 outside the user's coverage; `/funds/:id/investors` and `/funds/:id/unit-transactions` list
  the user's own clients only; subscribing, redeeming and transferring for an account outside coverage answer exactly
  like an account that does not exist.

Maker-checker: while `funds_nav_maker_checker` is on, the user who computed a draft NAV last cannot publish it,
whatever roles they hold (the admin-only parameter `allow_self_approval` lifts this).

Second approver (`lib/secondApproval.js`, registered in `actions.js`): superseding a published NAV (`nav_supersede`,
target `fund_nav`) and paying a declared distribution (`distribution_pay`, target `fund_distribution`) are asked for
by one user with a reason and done when a different checker or administrator approves at
`POST /api/action-requests/:id/approve`; the new NAV row or the paid distribution comes back as `result`, published
or paid by the approver. The person who asked can withdraw and can never approve (a fund manager may ask to
supersede, but approving needs the checker or admin role). One open request per NAV or distribution (409). A request
that the books have overtaken (the NAV was superseded, the distribution cancelled, a NAV published on or after the
payment date) is closed as `stale` on approval with the service's 422. Both are about the fund as a whole, so asking,
seeing and deciding follow `fundVisible`. While the admin-only parameter `second_approval_required` is `false` the
routes act at once (201 the new row; the paid distribution). `supersedeNav` and `payDistribution` themselves do not
ask: call `submitAction` from new routes or jobs.

Request bodies: routes pass only the named fields to the services, so `status`, `units`, `nav_per_unit`,
`drawdown_payment_id`, `created_by` and the like cannot be supplied. Amounts and units must fit the columns and load
percentages cannot exceed 100. A redemption whose exit load exceeds its value is skipped at allotment.

Transfers, redemption requests, allotment, NAV computation and distribution payment take a row lock on the fund, so
two requests cannot both spend the same units. Every change (subscribe, redeem, allot, transfer, cancel, compute,
publish, supersede, declare, pay, cancel a distribution) writes an `audit_log` row with the acting user.
