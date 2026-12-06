# corporate-actions

A corporate action is defined once per security, approved by a checker, then applied to every
account that held the security on the entitlement date. Positions and cash change only through
`postTransaction` / `reverseTransaction` of the transactions module.

Files: `plan.js` (pure rules: one plan per kind, no database), `lots.js` (read-only lot queries),
`service.js` (validation, entitlement preview, apply, reverse, lists), `index.js` (CRUD resource,
routes, reports, bulk create; re-exports `service.js` and `plan.js`), `testing.js` (test factories).

```js
import { applyCorporateAction, entitlements, dueCorporateActions } from '../corporate-actions/service.js';
```

## Tables (migration 010)

- `corporate_action`: `security_id`, `kind`, `ex_date`, `record_date`, `effective_date`,
  `payment_date`, `ratio_old`, `ratio_new`, `rate`, `rate_is_percent` (rate is a percent of face
  value), `new_security_id`, `cost_split_pct`, `taxable`, `tds_rate`, `fraction_handling`
  (`drop` | `cash`), `fraction_rate`, `payout_option` (`payout` | `reinvest`), `reinvest_price`,
  `redemption_pct`, `include_accrued`, `payload` (name change), `notes`, `status`
  (`draft` | `approved` | `applied` | `reversed`), `system_generated`, `result`, applied / reversed
  stamps, plus the maker-checker columns.
- `corporate_action_application`: one row per action + account: `entitled_quantity`, `result`
  (the plan summary and `txns: [{ id, role, type }]`), `txn_ids`, `status`
  (`applied` | `reversed` | `skipped` | `failed`), `error`. `skipped` = held the security but
  nothing was due (for example a bonus fraction that rounds to nothing). `failed` was added to the
  three statuses in the brief so a failure is distinguishable from "nothing due".
- A new transaction type, **`CA_RETURN`** ("Corporate action: capital returned": quantity −, cash +,
  closes lots, family `corporate_action`, not for manual entry). A capital or cost reduction must
  credit the cash against the cost of the lot and book only the excess as a gain. `CA_CASH` cannot
  do that: it always credits OTHER_INCOME, which would overstate income and leave CA_CLEARING
  unbalanced. `CA_RETURN` needs no engine change; the engine works from the type's flags.

## Dates

- **Entitlement date** (`holdingDate(ca)`): the close of the day before `ex_date`; with no ex-date,
  the close of `record_date`. Holders and their lots are read as of that date.
- **Posting date** (`postingDate(ca)`): `payment_date` for dividend, fund dividend, coupon and
  redemption (falling back to `effective_date`); `effective_date` for everything else; then
  `ex_date`, `record_date`, `payment_date`. This is also the date an action falls due.
- A capital or cost reduction posts on the effective / ex-date with `settle_date` = payment date.

## What each kind does

Quantities for anything but a fund are whole units: the entitlement is worked out on the account's
total holding and rounded down; each lot gets its rounded-down share and spare whole units go to
the lots with the largest remainders. The fraction left is dropped, or paid as `CA_CASH` at
`fraction_rate` per whole unit. Funds keep fractional units (six places).

| Kind | Transactions posted |
|---|---|
| `dividend` | `DIVIDEND` = holding × rate (2 dp); `TDS` for `tds_rate` percent as a separate transaction |
| `fund_dividend` | payout: as a dividend. reinvest (`payout_option`, else the fund's own `fund_option`): `DIV_REINVEST` of (dividend − tax) ÷ `reinvest_price` units, rounded down to 3 places |
| `bonus` (`ratio_new` for every `ratio_old`) | one `CA_IN` per lot, `cost_override` 0, `acquired_date` = the allotment (posting) date; the lot's own date when the parameter `bonus_units_inherit_acquisition_date` is true |
| `split` (`ratio_old` become `ratio_new`; also consolidation) | one `CA_OUT` of the whole holding at cost, then one `CA_IN` per lot with the lot's cost and `acquired_date` |
| `merger` | as a split, with the `CA_IN`s in `new_security_id` |
| `demerger` | `CA_OUT` of the holding at cost; one `CA_IN` per lot back in the old security with cost × (1 − `cost_split_pct`); one `CA_IN` per lot in the new security with the moved cost. All keep `acquired_date` |
| `rights` | nothing: the application row records `entitled_quantity`. The subscription is an ordinary `IPO_APPLY` / `IPO_ALLOT` |
| `name_change` | nothing: sets `name` / `code` / `isin` on the security from `payload`; previous values are kept in `result` for the reversal |
| `capital_reduction`, `cost_reduction` (the same rule) | cash = holding × rate, shared across lots by quantity. `CA_OUT` at cost; per lot a `CA_IN` carrying the cost being repaid (min(cash, cost)) and a `CA_RETURN` for the cash, so only cash above the lot's cost is a gain; then one `CA_IN` per lot with the reduced cost |
| `redemption` | `REDEMPTION` (`DEPOSIT_MATURE` for a deposit) of `redemption_pct` of the holding (all of it by default) at `rate`, else the security's `redemption_value`, else `face_value`, else at cost. With `include_accrued` the unsettled accrued interest is received on the same transaction |
| `coupon` | `INTEREST` = holding × face value × coupon rate ÷ frequency (or holding × `rate`), `TDS` separately; accruals up to the payment date are settled |

Details worth knowing:

- A single `CA_OUT` closes every lot at cost whatever the account's lot method is, so it is used
  instead of one `CA_OUT` per lot; each lot still gets its own `CA_IN` with its exact cost and date.
  Lots re-opened this way have a new id and `open_date` = posting date; `acquired_date` is unchanged.
- A lot too small to receive a whole unit hands its cost to the first lot that does (split,
  merger) or keeps all of its cost (demerger). A holding too small for any unit is closed with
  `CA_RETURN` for the fraction cash (or for nothing).
- Every transaction carries `source: 'corporate_action'`, `source_ref: <action id>`.
- CA_CLEARING nets to zero after every kind.

## Service functions

`db` is the pool for the functions marked *pool*: they open one transaction per account.

```js
entitlements(db, caId, { accountIds? })
// -> { corporate_action, holding_date, posting_date,
//      rows: [{ account_id, account_code, account_name, account_status, holding, entitled_quantity, cash, tds,
//               net_cash, fraction, fraction_cash, transactions, application_status, error }],
//      totals: { accounts, applied, to_apply, holding, entitled_quantity, cash, tds, net_cash, fraction_cash } }
// Preview only; writes nothing.

applyCorporateAction(db, caId, user, { accountIds? } = {})      // pool
// -> { corporate_action_id, status, applied, skipped, failed, already_applied,
//      results: [{ account_id, status, error? }] }
// Only an approved action (422 otherwise). Idempotent per account. One database transaction per account:
// a failure is written to that account's application row (status 'failed', error) and the others go on.
// The action becomes 'applied' when every eligible account is applied or skipped.

reverseCorporateAction(db, caId, user, reason)                  // pool
// -> { corporate_action_id, status, reversed, failed, results }
// Reverses each account's transactions newest first through reverseTransaction. 400 without a reason.
// The action becomes 'reversed' when no account failed. A reversed action is not applied again.

dueCorporateActions(db, date)        // approved, posting date <= date, not applied; oldest first
listApplications(db, caId)           // application rows with account_code / account_name
getCorporateAction(db, id)           // row or 404
getCorporateActionFull(db, id)       // + security names, holding_date, posting_date, kind_label, counts
searchCorporateActions(db, filters)  // kind, status, security_id, from, to, q, page, pageSize
validateCorporateAction(db, data, { existing })   // the save rules (CRUD beforeSave)
bulkCreateCorporateActions(db, rows, user)        // from index.js
```

From `plan.js` (pure): `planCorporateAction(ca, lots, { security, newSecurity, accrued })` →
`{ kind, date, holding, entitled_quantity, cash, tds, net_cash, fraction, fraction_cash, steps, lots, notes }`
where `steps` are `postTransaction` inputs in posting order; `allocate(quantities, num, den, whole)`;
`holdingDate(ca)`; `postingDate(ca)`; `KINDS`; `KIND_LABELS`.
From `lots.js`: `lotsAsOf(db, securityId, asOf, accountIds?)` → `Map(account_id → lots)`.

## Routes

| Route | Roles | Result |
|---|---|---|
| CRUD `corporate-actions` (`GET`, `POST`, `PUT /:id`, `DELETE /:id`, `/:id/approve`, `/:id/reject`) | write: admin, operations; approve: checker | Maker-checker. A new or edited action is `draft` / `pending`; approval makes it `approved`. Applied or reversed actions cannot be edited; only actions never applied can be deleted |
| `GET /api/corporate-actions/search?kind&status&security_id&from&to&q&page&pageSize` | any | List with security names, `posting_date`, `kind_label`, `accounts_applied`, `accounts_failed`. Dates filter on the ex-date (else record, effective, payment) |
| `GET /api/corporate-actions/:id/full` | any | `getCorporateActionFull` |
| `GET /api/corporate-actions/:id/entitlements` | any | `entitlements` |
| `POST /api/corporate-actions/:id/apply` `{ account_ids? }` | admin, operations | `applyCorporateAction` |
| `POST /api/corporate-actions/:id/reverse` `{ reason }` | admin, operations | `reverseCorporateAction` |
| `GET /api/corporate-actions/:id/applications` | any | `{ rows }` |
| `POST /api/corporate-actions/bulk` (array or `{ rows }`, at most 2,000) | admin, operations | `{ received, created, failed, ids, errors: [{ index, message, details }] }`. Rows may name securities by `security_code` / `isin` and `new_security_code`. Good rows are saved as drafts |

Reports (`registerReport`): `corporate-action-entitlements` (Operations; parameter
`corporate_action_id`) and `corporate-actions-applied` (Accounting; `from`, `to`).

## Tests

```
WC_TEST_DB=wealthcortex_test_ca WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,corporate-actions,processing WC_MIGRATION_PREFIXES=00,01 npx vitest run src/modules/corporate-actions
```

## Known limits

- Lots are read as of the entitlement date and the transactions are dated the posting date. If the
  holding was traded in between, a split, merger, demerger or cost reduction fails for that account
  with the engine's "exceeds the quantity held" message; set the effective date to the ex-date (the
  default) so there is no gap.
- Transactions entered earlier on the posting date for the same security sort before the action.
- Fraction cash is booked as other income (`CA_CASH`) and does not reduce cost.
- A reinvested fund dividend is reinvested net of tax; the tax is noted on the result, not posted.
- Tax is not deducted on a capital or cost reduction. `taxable` is stored and not otherwise used.
- A partial redemption reduces quantity; redemption by reducing face value is not modelled.
- Bonus units are held from the day they are allotted (Income-tax Act s.2(42A), Explanation 1(i)(f)), so they
  sort after earlier purchases in first-in-first-out order and start their own holding period. Set the
  parameter `bonus_units_inherit_acquisition_date` (Accounting, boolean, default false) to true to date them
  from the lot they were issued on instead. See `docs/calculation-review.md`, fix 2.
- Whole units left over go to the lots with the largest exact remainders, the earliest lot on a tie.
- A name change writes straight to the `security` row (with an audit entry) and does not send the
  security back for approval.
- The bulk route takes JSON rows; reading a vendor file format is left to the imports module.

## Access rules

- **Roles.** Define, bulk load, apply and reverse: admin, operations. Approve and reject: checker, never anyone who
  created or edited the action since its last approval (CRUD maker-checker). Editing an approved action sends it
  back to `draft` / `pending`, and only an approved action can be applied.
- **A corporate action is firm-wide**: it is about a security and reaches every holder. A user with access rules
  (`user_scope`) cannot create, change, delete, bulk load, apply or reverse one (403). They read the definition,
  and get per-account figures for their own clients only: `entitlements` rows and totals, `applications`, and the
  `accounts_applied` / `accounts_failed` counts on `/full` and `/search`
  (`getCorporateActionFull(db, id, accountIds)`, `listApplications(db, id, accountIds)`,
  `searchCorporateActions(db, filters, accountIds)`).
- **What a caller may set.** The declared, writable fields of the resource; `status`, `system_generated`, `result`
  and the approval, application and people columns are the server's, on the single and the bulk route alike.
  `payload` is kept only for a name change and only as `{ name?, code?, isin? }` (trimmed text, at most 200
  characters each); every other key is dropped before it is stored. `account_ids` on apply: at most 5,000 ids. A
  reversal reason is text of at most 1,000 characters.
- **Audit.** `corporate_action`: `create`, `update`, `approve`, `reject`, `delete`, `apply` (once every eligible
  account is done), `reverse`. `corporate_action_application`: `apply` and `reverse`, one row per account, written
  in the transaction that posted or reversed that account's transactions. `security`:
  `corporate_action_name_change` and `..._reversed`.
- **Races.** Applying takes a row lock per account, so two requests cannot post twice. Reversing a name change
  locks the action row and marks it reversed in the same transaction that restores the security.

## Tax deducted by residency and threshold (migration 105)

Two optional fields on `dividend`, `fund_dividend` and `coupon` (refused on other kinds):

- `tds_rate_non_resident`: the rate for accounts whose `residency` is not `resident`, applied whatever the
  amount. Empty = non-residents are treated like everyone else.
- `tds_threshold`: a resident account whose gross amount on this action is **at or below** it has nothing
  deducted; above it, `tds_rate` applies to the whole amount. It needs `tds_rate`. The threshold is per
  action, not per financial year.

`tdsRateFor(ca, account, gross)` in `plan.js` is the rule; `planCorporateAction` takes `ctx.account`
(`{ residency }`, a resident when absent). A plan spared by the threshold says so in `notes`. The entitlement
preview and the application use the same rule, account by account.

Example: 12.50 a share, 10%, threshold 5,000, non-residents 20%. 400 shares: 5,000.00, no tax. 401 shares:
5,012.50, tax 501.25. A non-resident with 10 shares: 125.00, tax 25.00.

A name change now also records the replaced code, ISIN and name as former identifiers of the security (see
the securities README), and its reversal removes them.
