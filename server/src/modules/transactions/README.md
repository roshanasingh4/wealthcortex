# transactions: the posting service

Everything that changes a portfolio goes through this module. It is the only code that writes
`txn`, `ledger_entry`, `tax_lot`, `lot_closure` and `capital_flow`. Other modules call the
functions below and read those tables; they never insert, update or delete rows in them.

```js
import { withTx } from '../../db.js';
import { postTransaction } from '../transactions/service.js';

const { txn, lots, closures } = await withTx((tx) => postTransaction(tx, {
  account_id: 12, type: 'BUY', security_id: 40, trade_date: '2025-01-15',
  quantity: '100', price: '251.40', brokerage: '25.14', taxes: '30.20',
}, req.user));
```

Files: `service.js` (database work, the API below), `engine.js` (pure rules: amounts, lot
selection, ledger mapping), `index.js` (routes; also re-exports `service.js`).

## Rules every caller must know

- **Pass a transaction client.** Every write function takes `db` = the client from `withTx`.
  Passing the pool throws. Each call runs inside a savepoint, so a call that throws leaves
  nothing behind and the caller's transaction stays usable (an import can catch the error for
  one row and carry on).
- **Decimals are strings** in and out (`'100'`, `'251.40'`). Numbers are accepted on input.
  Dates are `'YYYY-MM-DD'`.
- **`status = 'posted'` is the whole truth.** When a transaction is reversed, both the original
  and its mirror get `status = 'reversed'`. Any query that sums `txn` rows needs only
  `where status = 'posted'`. `ledger_entry` and `capital_flow` need no filter at all: a reversed
  pair nets to zero on the same date.
- **`net_amount` is the cash that moved through the account's bank**, signed (+ in, − out).
  Cash balance = sum of `net_amount` of posted rows.
- **Lots are derived.** A lot belongs to the transaction that opened it (`open_txn_id`) and
  keeps its id for life. `lot_closure` and `ledger_entry` ids change whenever the account +
  security is rebuilt, so do not store them.
- **Order within an account + security is `(trade_date, id)`.** A sell is matched against the
  lots open at that point in that order.
- Postings lock the account row, so concurrent postings to one account queue up.

## Service API (`service.js`)

### `postTransaction(db, input, user) → { txn, lots, closures, ledger }`

Validates, computes amounts, inserts the `txn`, writes balanced ledger entries, opens or closes
lots, records the capital flow.

Input (only `account_id`, `type`, `trade_date` are always required):

| Field | Notes |
|---|---|
| `account_id` | Must be approved, `active`, and `trade_date` ≥ its `inception_date` |
| `type` | `txn_type.code`, see the table below |
| `security_id` | Required when the type needs a security; must be approved, active and of a family the type allows |
| `trade_date`, `settle_date` | `settle_date` ≥ `trade_date` |
| `quantity` | > 0 for types that move quantity; informational otherwise |
| `price` | Per unit. For futures and options gross = quantity × price × `security.multiplier` |
| `gross_amount` | Optional. If omitted: quantity × price (× multiplier), or derived from `net_amount` |
| `brokerage`, `taxes`, `other_charges` | ≥ 0. Not allowed on types that do not move cash |
| `accrued_interest` | Only on buys and sells of debt, deposit and discounted securities |
| `net_amount` | Optional check: must agree with the computed net within 0.01 (sign is ignored), else 422 |
| `broker_id`, `account_bank_id`, `account_custody_id`, `exchange_id`, `counterparty_id` | Stored as given |
| `external_ref` | Unique per account among posted transactions (409 on a duplicate) |
| `narration`, `source_ref`, `batch_id` | Stored as given |
| `source` | `manual` (default), `import`, `corporate_action`, `order`, `fee`, `system` |
| `capital_treatment` | `'capital'` on a cash-moving type whose own treatment is `cash`: the investor paid or received the money directly. No bank movement (`net_amount` = 0), the cash leg goes to CAPITAL and a capital flow is recorded. Defaults to `account.default_capital_treatment` for such types. Types that are always capital cannot be set to `cash` |
| `cost_override` | Total cost of the lot. Only `SEC_IN`, `CA_IN`, `IPO_ALLOT`. Default quantity × price |
| `acquired_date` | Original acquisition date for holding period. Only `SEC_IN`, `CA_IN`; ≤ `trade_date` |

Amounts:

- Buy-side (cash out): net = −(gross + brokerage + taxes + other_charges + accrued_interest).
- Sell-side (cash in): net = +(gross − brokerage − taxes − other_charges + accrued_interest).
- Cost of a bought lot = gross + brokerage + taxes + other_charges. Accrued interest paid is
  not cost: it sits in RECEIVABLE until a coupon (`INTEREST`) or a sale repays it.
- Sale proceeds for gain = gross − charges, split across the lots closed in proportion to
  quantity (the last lot takes the rounding remainder, so the parts always add up).

Returns `txn` (the row plus `type_code`, `type_name`, `type_family`, `account_code`,
`account_name`, `security_code`, `security_name`), `lots` (tax lots this transaction opened),
`closures` (lot closures it made, each with the lot's `open_date`, `acquired_date`,
`open_txn_id`, `side`) and `ledger` (its entries with `ledger_account` code).

Errors (`HttpError`): 400 `validation` for malformed input (unknown type, bad number or date,
missing required field) with `details: [{ path, message }]`; 422 `business_rule` for everything
in the validation list above, for selling more than is held on the trade date, and for a
back-dated posting that would leave a later sale short; 409 `conflict` for a duplicate
`external_ref`.

Back-dated postings are handled automatically: if later lot activity exists for the account +
security, its lots are rebuilt so the result equals posting everything in date order.

### `postTransactions(db, inputs, user) → [{ txn, lots, closures, ledger }]`

Posts a list as one unit, all or nothing. Lots are worked out once per account + security after
all rows are in, so rows may arrive in any date order (use this for imports). A failing row
throws the same error as `postTransaction` with the message prefixed `Row N:` and `row: N` in
each detail (there is always at least one detail). This holds for every kind of failure:
malformed input, business rules, database constraint errors (an unknown `broker_id`: 409) and
problems that only show when the lots are worked out. When the lot replay stops at a transaction
that was already in the books (a back-dated row left a later sale short), the row named is the
batch's row that reduces the holding in that account + security.

### `previewTransaction(db, input, user, { amends_txn_id }?) → { txn, lots, closures, ledger, preview: true }`

Same computation and validation as `postTransaction`, then rolled back. Ids in the result are
not real. With `amends_txn_id` it previews an amendment: the result is what `amendTransaction`
would return (including `replaced` and `reversal`), computed as if the original were reversed
first, so changing a sale is not refused for selling what the original already sold.

### `reverseTransaction(db, txnId, user, reason) → { txn, reversal }`

Writes a mirror transaction on the same trade date (`reverses_txn_id` on the mirror,
`reversed_by_txn_id` on the original, `net_amount` negated), sets both to `reversed`, writes
opposite ledger entries and capital flow, rebuilds the lots of the account + security and adds
an `audit_log` row (`entity = 'txn'`, `action = 'reverse'`). Errors: 404 unknown id; 400 empty
reason; 422 if already reversed, if it is itself a mirror, or if a later sale would exceed the
holding without it.

### `reverseTransactions(db, txnIds, user, reason) → { reversed: [{ txn_id, reversal_id }], pairs }`

Reverses many transactions as one unit, all or nothing. Each ends up exactly as
`reverseTransaction` leaves it (mirror, opposite ledger entries and capital flow, its own
`audit_log` row), but the mirrors are written set-wise and the lots of each affected account +
security are rebuilt **once** (`pairs` = how many), not once per transaction: 5,000 purchases
across 50 accounts take 0.4 s instead of 28 s. Holdings are checked on the final state only, so
a purchase and the sale that depends on it can be reversed together. Use it to undo anything
posted in bulk (the imports module's batch delete does). Errors: 400 empty reason or a bad id;
404 `Transaction N not found`; 422 naming the transaction that is already reversed or is a
mirror; 422 when a later transaction depends on some of them, with one detail per account +
security that could not be rebuilt: `{ path: 'txn_ids', message, account_id, security_id, txn_ids }`.

### `amendTransaction(db, txnId, input, user, reason = 'Amended') → { txn, lots, closures, ledger, replaced, reversal }`

Reverse + repost in one step. `input` is a complete `postTransaction` input (it replaces the
old values, it is not a patch); `account_id`, `type`, `source`, `source_ref` and `batch_id`
default to the original's. Holdings are checked on the final state only. The replacement gets a
new id. Same errors as post and reverse.

### `rebuildLots(db, accountId, securityId, user?) → { txns, lots, closures }`

Deletes the closures of the pair, replays every posted transaction in `(trade_date, id)` order,
updates/inserts/deletes lots to match, and rewrites the ledger entries and capital flows of
those transactions. Idempotent. Called automatically by the functions above; call it yourself
only after changing something they cannot see (for example `account.lot_method` or a
long-term-days parameter). Throws 422 if the replay finds a close larger than the open quantity.

### Read helpers

- `getTransaction(db, id) → txn + { ledger_entries, lots, closures, created_by_name,
  updated_by_name, reversal_reason, reversed_at, reversed_by_name }` or `null`. The last three are
  set on a reversed (or amended) transaction and on its mirror, from the `audit_log` row.
- `listTransactions(db, accountIds, filters, { all }) → { rows, total, page, pageSize, totals }` (`all: true`: every matching row in one statement, for reports);
  `totals: { cash_in, cash_out, net }` sums `net_amount` over every row the filters match (not
  only the page) that still stands (`status = 'posted'`; reversed pairs cancel). Filters
  `account_id, security_id, type, family, from, to, status, source, batch_id, q, page, pageSize,
  sort (trade_date|id|net_amount|quantity|created_at|settle_date), dir`.
- `listTxnTypes(db)`: all types with flags.
- `termThresholds(db) → { equity, listed, other, specifiedFundFrom, unlistedDebtAlwaysShort }`: the
  holding-period settings from `parameter` (`equity_long_term_days` 365, `listed_long_term_days` 365,
  `debt_long_term_days` 730, `specified_fund_short_term_from` 2023-04-01,
  `unlisted_debt_always_short_term` true).
- `HOLDING_COLS`: the columns `holdingRule` needs, for a query with security `s` and its subtype
  left-joined as `ss` (`holding_period_class`, `equity_oriented`, `listed`).
- `INPUT_FIELDS`: the input field names.

From `engine.js` (pure): `computeAmounts(type, input, security)`, `considerationOf(txnRow)`,
`selectLots(lots, quantity, method)`, `applyTxn(state, txnRow, ctx)`, `replay(txns, ctx)`,
`allowedSecurityFamilies(type)`, `contraAccount(txnRow)`.

## Tax lots

- Method per account (`account.lot_method`): `fifo` (default) and `lifo` order lots by
  `acquired_date`, then `open_date`, then opening transaction; `highest_cost` takes the highest
  remaining cost per unit first; `average` consumes every open lot in proportion to its
  remaining quantity, so the cost of a sale is the average cost of the holding while each lot
  keeps its own holding period.
- `lot_closure.holding_days` = close date − `tax_lot.acquired_date`. `term` is `long` when the lot
  was held for **more than** the period of its kind of security. See "Holding period" below.

## Holding period

Which period applies is data, not code. Each detailed security type has a
`security_subtype.holding_period_class` (Reference data), and the periods are parameters (category
Accounting). The defaults follow the Income-tax Act, 2025 s.2(101) and s.76 (the 1961 Act as amended
in 2024); `docs/calculation-review.md` section 2 has the rule set, the sources and what is open.

| Class | Long term after | Shipped for |
|---|---|---|
| `equity` | `equity_long_term_days` (365) | listed equity, equity ETF, equity funds |
| `by_listing` | `listed_long_term_days` (365) when the security has an exchange, else `debt_long_term_days` (730) | preference shares, gold ETF, sovereign gold bonds, treasury bills, commercial paper, certificates of deposit |
| `debt` | `listed_long_term_days` when listed; never when unlisted (unless `unlisted_debt_always_short_term` is off, then `debt_long_term_days`) | corporate bonds, government securities, tax-free bonds |
| `specified_fund` | never when acquired on or after `specified_fund_short_term_from` (2023-04-01); older units as `by_listing` | debt and liquid funds |
| `always_short` | never | market linked debentures |
| `other` | `debt_long_term_days` (730) | unlisted equity, hybrid funds, alternative fund units, everything else |

A type without a class is `equity` when `equity_oriented`, else `other`. A period that is a whole
number of years (365, 730, 1095) is counted in calendar months, as tax law does: bought 15 Jan 2024,
long term from 16 Jan 2025 whether or not a 29 February falls in between. Any other period is a plain
day count. Only the classification is modelled: no rates, indexation or grandfathering.

`engine.js` exports `holdingRule(security, thresholds) → { days, shortIfAcquiredFrom }`,
`longTermOn(acquired, rule)` (the first long-term date, or null when there is none) and
`termOf(acquired, date, rule)`; `applyTxn` takes the rule as `ctx.holdingRule` (or a plain
`ctx.longTermDays`). **Use these wherever a term or a "long term on" date is needed**; do not add days
to a threshold. `isLongTerm` and `longTermFrom` remain for a plain threshold. The term of a closure is
stored when the sale is posted: after changing a class or a parameter, `rebuildLots` the pairs
affected.
- Short lots (`side = 'short'`, derivatives only): `cost_total` holds the proceeds received at
  open. On a closure `proceeds` = that share of the open proceeds, `cost` = cost of buying
  back, `gain` = proceeds − cost.
- A long and a short position in the same security cannot be open together.

## Transaction types

Qty / Cash: effect on quantity and bank (+ in, − out, 0 none). Securities: allowed
`security_type.family` values.

| Code | Name | Qty | Cash | Treatment | Lots | Securities |
|---|---|---|---|---|---|---|
| DEPOSIT | Capital deposit | 0 | + | capital | | optional, any |
| WITHDRAWAL | Capital withdrawal | 0 | − | capital | | optional, any |
| EXPENSE | Expense paid | 0 | − | cash | | optional, any |
| OTHER_INCOME | Other income received | 0 | + | cash | | optional, any |
| TDS | Tax deducted at source | 0 | − | cash | | optional, any |
| MGMT_FEE / PERF_FEE / CUSTODY_FEE | Fees | 0 | − | cash | | optional, any |
| BUY | Buy | + | − | cash | open | equity, fund, debt, discounted, other |
| SELL | Sell | − | + | cash | close | same as BUY |
| SEC_IN | Security transferred in | + | 0 | capital | open | same as BUY |
| SEC_OUT | Security transferred out | − | 0 | capital | close | same as BUY |
| BUYBACK | Buyback or tender | − | + | cash | close | equity, other |
| SWITCH_IN / SWITCH_OUT | Fund switch | + / − | − / + | cash | open / close | fund |
| DIV_REINVEST | Dividend reinvested | + | 0 | cash | open | fund |
| DIVIDEND | Dividend received | 0 | + | cash | | equity, fund, other |
| INTEREST | Interest received | 0 | + | cash | | debt, deposit, discounted, fund, other |
| BANK_INTEREST | Bank interest received | 0 | + | cash | | none needed |
| DEPOSIT_PLACE / DEPOSIT_MATURE | Fixed deposit | + / − | − / + | cash | open / close | deposit |
| REDEMPTION | Redemption or maturity | − | + | cash | close | debt, discounted, fund, other |
| BUY_OPEN / SELL_CLOSE | Long derivative | + / − | − / + | cash | open / close | future, option |
| SELL_OPEN / BUY_CLOSE | Short derivative | − / + | + / − | cash | open_short / close_short | future, option |
| MARGIN_PAID / MARGIN_RECEIVED | Margin | 0 | − / + | cash | | optional: future, option |
| IPO_APPLY | IPO or rights application | 0 | − | cash | | equity, fund, debt, other |
| IPO_REFUND | IPO or rights refund | 0 | + | cash | | same |
| IPO_ALLOT | IPO or rights allotment | + | 0 | cash | open | same |
| CA_IN | Corporate action: securities in | + | 0 | cash | open | any but cash |
| CA_OUT | Corporate action: securities out | − | 0 | cash | close | any but cash |
| CA_CASH | Corporate action: cash received | 0 | + | cash | | any but cash |

`GET /api/txn-types` returns the same flags. Migration 008 sets `income_kind = 'other'` on
`CA_CASH`.

## Ledger mapping

Every transaction's entries sum to debit = credit; the code throws if they would not.
`charges` = brokerage + taxes + other_charges. With `capital_treatment = 'capital'` on a
cash-treatment type, read CAPITAL wherever BANK appears.

| Transaction | Debit | Credit |
|---|---|---|
| BUY, SWITCH_IN, DEPOSIT_PLACE, BUY_OPEN | INVESTMENTS (gross + charges); RECEIVABLE (accrued interest paid) | BANK |
| SELL, BUYBACK, SWITCH_OUT, DEPOSIT_MATURE, REDEMPTION, SELL_CLOSE | BANK (gross − charges + accrued) | INVESTMENTS (cost of lots closed); REALIZED_GAIN (gain; a loss is a debit); RECEIVABLE (accrued interest received, up to the share of the receivable belonging to the quantity sold); INTEREST_INCOME (the rest of the accrued interest) |
| SELL_OPEN | BANK (gross − charges) | SHORT_POSITIONS |
| BUY_CLOSE | SHORT_POSITIONS (open proceeds of lots closed) | BANK (gross + charges); REALIZED_GAIN (gain; a loss is a debit) |
| DEPOSIT | BANK (net); BROKERAGE (charges) | CAPITAL (gross) |
| WITHDRAWAL | CAPITAL (gross); BROKERAGE (charges) | BANK |
| SEC_IN | INVESTMENTS (`cost_override`, else quantity × price) | CAPITAL |
| SEC_OUT | CAPITAL (quantity × price; at cost when no price is given) | INVESTMENTS (cost); REALIZED_GAIN (difference) |
| DIVIDEND, BANK_INTEREST, OTHER_INCOME, CA_CASH | BANK (net); TDS_RECEIVABLE (`taxes`); BROKERAGE (brokerage + other_charges) | DIVIDEND_INCOME / INTEREST_INCOME / OTHER_INCOME (gross) |
| INTEREST (on a security) | BANK (net); TDS_RECEIVABLE (`taxes`); BROKERAGE (other charges) | RECEIVABLE (up to the accrued interest still outstanding for that security); INTEREST_INCOME (the rest) |
| DIV_REINVEST | INVESTMENTS (gross) | DIVIDEND_INCOME |
| EXPENSE | OTHER_EXPENSE (gross + charges) | BANK |
| MGMT_FEE / PERF_FEE / CUSTODY_FEE | MGMT_FEE / PERF_FEE / CUSTODY_FEE (gross + charges, i.e. fee including tax) | BANK |
| TDS | TDS_RECEIVABLE | BANK |
| MARGIN_PAID | MARGIN; BROKERAGE (charges) | BANK |
| MARGIN_RECEIVED | BANK; BROKERAGE (charges) | MARGIN |
| IPO_APPLY | APPLICATION; BROKERAGE (charges) | BANK |
| IPO_ALLOT | INVESTMENTS (`cost_override`, else quantity × price) | APPLICATION |
| IPO_REFUND | BANK; BROKERAGE (charges) | APPLICATION |
| CA_IN | INVESTMENTS (`cost_override`, else quantity × price, else 0) | CA_CLEARING |
| CA_OUT | CA_CLEARING (cost of lots closed; quantity × price if a price is given) | INVESTMENTS (cost); REALIZED_GAIN (only when a price is given) |

Brokerage and taxes on trades are part of cost or reduce proceeds; they never reach the
BROKERAGE account. PAYABLE is not used by this module. CA_CLEARING (added in migration 008)
should net to zero once both legs of a corporate action are posted.

`capital_flow` (+ capital in, − out): DEPOSIT and WITHDRAWAL at net cash; SEC_IN at quantity ×
price (the value brought in, even when `cost_override` differs; cost when no price is given);
SEC_OUT at minus its transfer value; any capital-treated cash type at the amount the investor
paid in (+) or received (−).

## How other modules should post

- **Corporate actions**: `source: 'corporate_action'`, `source_ref: <your action id>`.
  - Bonus or split: `CA_IN` with the extra quantity, `cost_override: '0'`, and `acquired_date`
    if the new units should inherit a holding period (split units do; bonus units are held from allotment).
  - Merger, demerger, conversion, or anything that must keep each lot's cost and date: read the
    open lots (`openLots` in the accounting module, or `tax_lot` where `quantity_remaining > 0`),
    post one `CA_OUT` for the quantity leaving (no price: lots close at cost with zero gain),
    then one `CA_IN` per original lot with its `cost_override` and `acquired_date`.
  - Cash dividends and interest: `DIVIDEND` / `INTEREST` with `taxes` = tax deducted. Other
    cash (fractions, capital returned as income): `CA_CASH`.
  - A security written off: `SELL` at price 0.
- **Fees**: `MGMT_FEE` / `PERF_FEE` / `CUSTODY_FEE` with `gross_amount` = fee, `taxes` = GST,
  `source: 'fee'`, `source_ref: <invoice id>`.
- **Imports**: `postTransactions` with `source: 'import'`, `batch_id`, and `external_ref` per
  row so a re-import is rejected with 409.
- **Orders**: `source: 'order'`, `source_ref: <order or fill id>`.
- To undo anything, call `reverseTransaction`; to undo many at once, `reverseTransactions`. To find what you posted, query
  `txn where source = … and source_ref = … and status = 'posted'`.

## Routes

| Route | Roles | Result |
|---|---|---|
| `POST /api/transactions` | admin, operations | 201 `{ txn, lots, closures, ledger }` |
| `POST /api/transactions/preview` | admin, operations | 200, same shape plus `preview: true`, nothing saved. Add `amends_txn_id` to the body to preview an amendment of that transaction |
| `POST /api/transactions/batch` `{ transactions: [...] }` | admin, operations | 201 `{ rows: [...] }`; any failure is `Row N: ...` with `row` in every detail |
| `GET /api/transactions` | any | `{ rows, total, page, pageSize, totals: { cash_in, cash_out, net } }`; coverage `scope_kind`, `scope_id` plus the `listTransactions` filters |
| `GET /api/transactions/:id` | any | the transaction with `ledger_entries`, `lots`, `closures`, `created_by_name`, `updated_by_name` and, when reversed, `reversal_reason`, `reversed_at`, `reversed_by_name` |
| `POST /api/transactions/:id/reverse` `{ reason }` | admin, operations | `{ txn, reversal }` |
| `PUT /api/transactions/:id` (full input, optional `reason`) | admin, operations | amend result |
| `GET /api/txn-types` | any | list of types with flags |

Reads and writes outside the user's coverage return 404, the same answer as a transaction or an
account that does not exist. See "Security" at the end.

## Known limits

- One currency: `fx_rate` is stored as 1 and not applied.
- Futures are booked like any purchase at full notional (quantity × price × multiplier); margin
  is tracked separately with `MARGIN_PAID` / `MARGIN_RECEIVED`. There is no daily
  mark-to-market settlement.
- Types that do not move cash (`SEC_IN`, `IPO_ALLOT`, `CA_IN`, `DIV_REINVEST`, …) cannot carry
  charges.
- An amended transaction gets a new id, so on its trade date it sorts after transactions that
  were entered earlier for the same day. Amending a buy that a same-day sell depends on is
  rejected for that reason; reverse and re-enter both.
- `SEC_OUT` with a price records a realized gain (transfer value − cost). Whether that is
  taxable is for the report to decide; `realizedGains` rows carry `type_code`.
- If a position bought with accrued interest is sold in full without accrued interest on the
  sale, the unrecovered part stays in RECEIVABLE.
- No maker-checker on transactions yet: a posted transaction takes effect immediately.

## Security

| Route | Roles | Coverage rule |
|---|---|---|
| `GET /api/txn-types` | any signed-in user | reference data |
| `GET /api/transactions` | any signed-in user | limited to the accounts the coverage resolves to for the caller; every filter is an extra AND |
| `GET /api/transactions/:id` | any signed-in user | 404 outside coverage |
| `POST /api/transactions`, `/preview`, `/batch` | admin, operations | every account written to must be visible, else 404 (the whole batch is refused) |
| `POST /api/transactions/:id/reverse`, `PUT /api/transactions/:id` | admin, operations | 404 outside coverage; an amendment cannot move a transaction to an account outside it |

- **What a body may set.** The routes pass on the transaction's own fields only (`INPUT_FIELDS`
  without `source`, `source_ref` and `batch_id`). Where a transaction came from is set by the
  server: a posting through the API is always `manual`, and an amendment keeps the original's
  origin. `status`, ids, authors, `reverses_txn_id` and timestamps are worked out by `prepare()` and
  never read from input. Other modules post through the service functions, which do take `source`,
  `source_ref` and `batch_id`.
- **Bank and custody records.** `account_bank_id` and `account_custody_id` must belong to the
  account of the transaction (422 otherwise).
- **Audit.** `postTransaction`, `postTransactions` and the replacement written by
  `amendTransaction` write one `audit_log` row per transaction (`txn`, `post`) naming the user, in
  the caller's database transaction; reversals and amendments write `reverse` / `amend` as before.
  A posting that is refused, rolled back or only previewed leaves none.
- **Limits.** A batch takes at most 500 rows. Text is capped (`narration` 2,000, `external_ref` and
  `source_ref` 200, a reversal or amendment reason 500). List filters are checked (`status`,
  `source`, ids and dates give a 400 when malformed), search text is matched literally, `page` and
  `pageSize` are clamped, and the sort column and direction come from fixed lists looked up as own
  properties. A repeated query parameter counts once (the last value).

Exported for this: `SOURCES`, `STATUSES`, `REASON_MAX`.

## Levies, closed periods, transfers and settlement (migration 103)

### Parts of `taxes` and the treatment of transaction tax

`stt`, `stamp_duty` and `gst` break `taxes` down on a purchase or sale (any type that moves both quantity
and cash). They are optional. With `taxes` left out it is their sum; with `taxes` given it is the total and
must be at least their sum (422 otherwise), the rest being other levies. On any other type they are refused
(422). The database enforces `stt + stamp_duty + gst <= taxes`.

`stt_treatment` (`cost` | `expense`, default: the account's own `account.stt_treatment`, itself `cost`)
says how the transaction tax is booked. Cash is the same either way.

| Treatment | Purchase | Sale |
|---|---|---|
| `cost` | part of the lot's cost, like every other charge | reduces the proceeds a gain is measured on |
| `expense` | Dr STT (expense), left out of cost: cost = gross + charges − stt | Dr STT, added back to proceeds: proceeds for gain = gross − charges + stt |

Short positions follow the same rule (`SELL_OPEN` proceeds, `BUY_CLOSE` cost). The ledger account `STT`
("Securities transaction tax", expense) is used only by the `expense` treatment. A reversal mirror copies
the parts and the treatment, and a rebuild replays them. `engine.js` exports `TAX_PARTS` and `isCashTrade(type)`.

Worked example (`expense`): buy 100 at 200 with brokerage 20, stt 20, stamp duty 3, GST 3.60: cash out
20,046.60, cost 20,026.60, STT 20. Sell 40 at 250 with brokerage 10, stt 10, GST 1.80: cash in 9,978.20,
proceeds for gain 9,988.20, cost 8,010.64, gain 1,977.56.

### Closed periods

The parameter `books_locked_through` (Accounting, a date, empty = no lock) closes the books up to and
including that date. `postTransaction` / `postTransactions` refuse a `trade_date` on or before it, and
`reverseTransaction`, `reverseTransactions` and `amendTransaction` refuse to touch a transaction dated
on or before it (422 `business_rule`, detail path `trade_date`). This applies to every caller: imports,
fees, corporate actions and orders included. `booksLockedThrough(db)` returns the date or null.
It is separate from the processing date: a day can be reprocessed after late entries, a closed period cannot
take any.

### What cannot be opened

- A position cannot be opened (`lot_action` `open` / `open_short`, corporate actions excepted) on a
  `trade_date` after the security's `expiry_date` or `maturity_date` (422). Closing after the date is fine.
- A security whose `listing_status` is `suspended` or `delisted` cannot be bought (a type that opens a lot
  and moves cash). It can still be received (`SEC_IN`, `IPO_ALLOT`, corporate actions) and sold.

### Transfers between accounts

`transferSecurities(db, { from_account_id, to_account_id, security_id, trade_date, quantity, price, narration? }, user)`
→ `{ transfer_ref, out: { txn, closures }, in: [{ txn, lots }], quantity, cost, value }`.

- The source account gets one `SEC_OUT` with `carry_cost: true`: lots leave by the account's tax-lot
  method **at cost, with no gain** (Dr CAPITAL / Cr INVESTMENTS at cost), while the capital flow is the
  transfer value (quantity × price). Without `carry_cost` a `SEC_OUT` with a price books a gain, as before.
  `carry_cost` is accepted only on `SEC_OUT`.
- The receiving account gets one `SEC_IN` per lot that left, with that lot's `cost_override` and
  `acquired_date`, so cost and holding period carry on. Its capital flow is quantity × price per lot.
- All legs share `source_ref = 'transfer:<uuid>'` (`TRANSFER_PREFIX`). All or nothing: when the receiving
  account refuses (not active, before inception, closed period) the transfer out is undone too.
- A leg cannot be reversed or amended on its own (422). `reverseTransfer(db, transfer_ref, user, reason)`
  reverses both sides together and fails as a whole when a later sale in the receiving account depends on it.
  `transferLegs(db, ref)` lists the legs.
- Per-lot values are rounded to 4 places, so the flows in can differ from the flow out by a fraction of a paisa.

### Settlement

- `settlementDate(db, { trade_date, security_id?, exchange_id? })` → `{ settle_date, days, basis }`.
  A `settlement_calendar` row for the exchange and trade date wins (`basis: 'calendar'`). Otherwise business
  days are counted (`basis: 'cycle'`): `security.settlement_days`, else `security_type.settlement_days`
  (0 for deposits and cash, 2 for funds, 1 for the rest), else the parameter `default_settlement_days` (1).
  Saturdays, Sundays and `holiday` rows (the exchange's and those for every exchange) are skipped.
  Posting does **not** fill `settle_date` in by itself: the entry screen offers the date and the user accepts it.
- `unsettledTrades(db, accountIds, asOf)` → `{ as_of, rows, totals: { cash_to_receive, cash_to_pay, net, trades } }`:
  posted transactions with `trade_date <= asOf < settle_date` (at most 2,000).

### Routes

| Route | Roles | Result |
|---|---|---|
| `GET /api/transactions/settlement-date?trade_date&security_id&exchange_id` | any | `settlementDate` |
| `GET /api/transactions/books-lock` | any | `{ locked_through }` |
| `GET /api/transactions/unsettled?as_of&scope_kind&scope_id` | any | `unsettledTrades`, limited to the caller's coverage |
| `POST /api/transactions/transfer` | admin, operations | 201 with the `transferSecurities` result. Both accounts must be inside the caller's coverage (404 otherwise) |
| `POST /api/transactions/transfer/reverse` `{ transfer_ref, reason }` | admin, operations | `{ transfer_ref, reversed }`; 404 when any leg is outside the caller's coverage |

`POST /api/transactions` (and preview, batch, amend) also read `stt`, `stamp_duty`, `gst`, `stt_treatment`
and `carry_cost` from the body. An audit row `txn` / `transfer` is written on the transfer out.
