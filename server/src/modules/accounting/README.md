# accounting: books and statements

Read-only views over what the transactions module wrote. Nothing here writes to the database.

Every function takes `(db, accountIds, …dates)`; resolve coverage first with
`resolveAccounts(db, user, scope_kind, scope_id)`. Each returns
`{ columns, rows, totals }` (some add `groups` or `memo`), decimals as strings, with
`columns: [{ key, label, type? }]` describing a sensible table (`type` is `money`, `quantity`,
`price`, `date`, `integer` or absent for text).

```js
import { bankBook, realizedGains } from '../accounting/books.js';
```

| Function | Route (`GET /api/accounting/…`) | What it gives |
|---|---|---|
| `bankBook(db, ids, from, to)` | `bank-book?from&to` | Cash movements with `receipt`, `payment` and running `balance` per account. `groups`: one per account with `opening`, `receipts`, `payments`, `closing`. `totals`: the same four summed |
| `securityLedger(db, ids, securityId \| null, from, to)` | `security-ledger?security_id&from&to` | Quantity and cost movements with `quantity_balance`, `cost_balance`, `realized_gain`. `groups`: one per account + security with opening and closing quantity and cost |
| `capitalRegister(db, ids, from, to)` | `capital-register?from&to` | `capital_in`, `capital_out` and running contributed capital (`balance`) per account; `totals { opening, capital_in, capital_out, closing }` |
| `openLots(db, ids, asOf, { securityId }?)` | `open-lots?as_of&security_id` | Open tax lots as of the date with quantity, cost, price, market value, unrealized gain, `holding_days`, `term`; totals split short/long term |
| `realizedGains(db, ids, from, to, { securityId }?)` | `realized-gains?from&to&security_id` | One row per lot closure: `buy_date` (acquisition), `sell_date`, quantity, cost, proceeds, gain, `holding_days`, `term`, `type_code`; `totals { cost, proceeds, gain, short_term_gain, long_term_gain }` |
| `trialBalance(db, ids, asOf)` | `trial-balance?as_of` | Net debit or credit per ledger account; `totals { debit, credit, difference }` (difference is always 0) |
| `profitLoss(db, ids, from, to)` | `profit-loss?from&to` | Income and expense ledger accounts; `totals { income, expenses, net_profit }` |
| `balanceSheet(db, ids, asOf)` | `balance-sheet?as_of` | Assets, liabilities, capital and accumulated surplus, investments at cost; `memo { investments_at_cost, investments_market_value, unrealized_gain }` |
| `income(db, ids, from, to, kind \| null)` | `income?from&to&kind=dividend\|interest\|other` | Income transactions with `gross`, `tds`, `charges`, `net`; `totals.by_kind` |
| `expenses(db, ids, from, to)` | `expenses?from&to` | Fee and expense transactions with `amount`, `taxes`, `total`; `totals.by_kind` |

All routes take coverage as `scope_kind` and `scope_id` (default: whole firm). `security_id` on
`security-ledger`, `open-lots` and `realized-gains` limits rows and totals to one security (400
when it is not a record id). `from` and `to`
are required on ranged routes (400 otherwise). `as_of` defaults to the firm's processing date,
then today. The response repeats `from`/`to` or `as_of`.

Notes

- Past dates are exact: lots and closures are filtered by date, never read from
  `quantity_remaining`.
- Reversed transactions do not appear in any book, and their ledger entries cancel.
- The bank book and cash balance come from `txn.net_amount`; the trial balance, profit and
  loss and balance sheet come from `ledger_entry`. The two always agree on BANK.
- `income` reports the gross received. For a bond coupon, part of it may repay accrued interest
  bought with the bond; the income recognised in the ledger (`profitLoss`) is net of that.
- CAPITAL in the ledger carries transferred-in securities at cost, while the capital register
  uses the transfer value (what performance treats as a flow). They differ when a `SEC_IN`
  has a `cost_override`.
- Tax deducted at source is an asset (TDS_RECEIVABLE) in the ledger and also listed by
  `expenses` under kind `tax` when posted as a `TDS` transaction.

## Security

Every route is a `GET`, open to any signed-in user, and nothing here changes state. Each book is
computed from the accounts the coverage (`scope_kind`, `scope_id`) resolves to for the caller, so a
user limited to some clients never gets another client's rows or totals, whatever scope is asked
for. Dates, `security_id` and `kind` are checked; all values travel as bound parameters.

Known limit: the period of a book is not capped (a statement "since inception" is a normal
request), so a very long period over the whole firm is bounded only by the database statement
timeout (`PG_STATEMENT_TIMEOUT_MS`).
