# orders: order book, blocks, deals, allocation and systematic plans

Orders are intentions. Nothing here changes positions or cash until a deal is posted, and that goes
through `postTransaction` (source `'order'`).

Files: `service.js` (orders, blocks, deals), `plans.js` (systematic plans), `engine.js` (pure: deal
allocation and plan dates), `ticket.js` (deal ticket PDF), `index.js` (routes, the `systematic-plans`
resource, reports; re-exports the others), `factories.js` (test helpers). Migration `041_orders.sql`.

```js
import { createOrders, verifyOrders, blockOrders, enterDeal, postDeal } from '../orders/service.js';
import { generatePlanOrders } from '../orders/plans.js';
```

## Life of an order

`draft → verified → blocked → sent → part_filled → filled`, or `cancelled`. (`rejected` exists in the
schema and is not used yet.)

Tables: `order_reason` (reference: REBALANCE, CLIENT, MODEL_CHANGE, CASH_RAISE, DEPLOY, REDEEM, OTHER),
`trade_order`, `order_block`, `deal`, `deal_allocation`, `systematic_plan`. An order is for a `quantity`
or, for funds only, an `amount`; `basis` on a block says which.

## Service API (`service.js`)

Write functions take a transaction client (`withTx`).

### `createOrders(db, orders, user, { asOf = today, batchId } = {}) → [order]`

```js
orders: [{ account_id, security_id, side: 'buy' | 'sell', quantity | amount, order_type?: 'market' | 'limit',
           limit_price?, reason_id? | reason?: 'REBALANCE' | …, note?, source?: 'manual' | 'rebalance' | 'plan',
           source_ref?, batch_id? }]
```

Validates every row first (400 with paths `orders.N.field`, or plain field names for one order; nothing is
written): known account and security, security family one of equity, fund, debt, discounted, other, a
quantity or an amount but not both, whole units unless it is a fund, amount only for funds, a limit price on
limit orders, a known reason.

Each order then gets pre-trade checks, stored in `check_result`
`{ checked_at, as_of, price, est_value, est_quantity, est_charges, errors: [{ code, message, overridable?, rule_id? }], warnings: [...], overridden? }`:

| Code | Meaning | Can be overridden |
|---|---|---|
| `account_inactive`, `security_inactive` | the account is not active, or the security is not active and approved | no |
| `no_price` | no price on or before `asOf` and no limit price | no |
| `insufficient_cash` | a buy needs more than cash less other open buys, even with open sell proceeds | no |
| `cash_depends_on_sells` (warning) | cash covers the buy only once open sell orders are executed | n/a |
| `insufficient_quantity` | a sell is larger than held − open sell orders − frozen quantity | no |
| `constraint` | a constraint rule would be broken with this order applied on top of the other open orders. Rules of severity `warning` give a warning instead | yes |

- Values use the limit price, else the latest price on or before `asOf`. Charges are estimated with the
  parameter `order_est_charges_pct` (default 0.25, percent of value).
- "Other open orders" are the account's orders that are not filled or cancelled, **leaving out drafts that
  still have errors** (an order that cannot be verified reserves nothing).
- Within one call sells are checked before buys, so a batch that sells to fund its buys passes with a warning.
- Every order is created as `draft`. More than one order in a call share a new `batch_id`.

Returns the rows in input order, each with `account_code/name`, `security_code/name`, `security_family`,
`reason_code/name`, `basis`, `has_errors`, `error_count`, `warning_count`.

### Other order functions

```js
previewOrders(db, orders, { asOf })            // -> [{ est_price, est_value, check_result }], nothing saved
verifyOrders(db, ids, user, { asOf })          // -> { verified: [order], failed: [{ id, message, errors }] }
                                               // drafts only (422 otherwise); each is re-checked first
recheckOrders(db, ids, user, { asOf })         // draft or verified; a verified order that now fails returns to draft
overrideOrder(db, id, reason, user)            // draft whose errors are all `constraint`; records an approved
                                               // pre_trade constraint_breach per rule; 422 if any other error
updateOrder(db, id, patch, user, { asOf })     // draft only: quantity, amount, order_type, limit_price, reason_id, note
cancelOrders(db, ids, reason, user)            // draft, verified or blocked; reason required; all or nothing
getOrder(db, id) / getOrders(db, ids)
listOrders(db, accountIds, filters)            // { rows, total, page, pageSize, counts: { status: n } }
blockingErrors(order)                          // errors that still stop the order
```

### Blocks and deals

```js
blockOrders(db, orderIds, { broker_id, exchange_id }, user) // -> [block]; verified orders only; one block per
                                               // security + side + order type + limit price + basis
sendBlock(db, blockId, user)                   // open -> sent; orders become `sent`
cancelBlock(db, blockId, reason, user)         // nothing filled: block cancelled, orders back to `verified`.
                                               // Part filled: block closed at what was filled, part-filled orders
                                               // closed as `filled`, untouched orders back to `verified`
blockExport(db, blockId)                       // { filename, columns, row } for the broker CSV
getBlock(db, id) / listBlocks(db, filters)     // block with orders and deals (each deal with allocations)

enterDeal(db, blockId, deal, user)             // deal: { trade_date, settle_date?, quantity, price, brokerage?, taxes?,
                                               //         other_charges?, deal_ref? }
                                               // block must be sent; quantity <= open quantity (amount blocks:
                                               // quantity x price <= open amount); one unposted deal per block
previewAllocation(db, dealId)                  // { deal, allocations, totals }, nothing saved
allocateDeal(db, dealId, user)                 // stores deal_allocation rows; repeatable until posted
postDeal(db, dealId, user)                     // -> { deal, allocations, totals, block }
cancelDeal(db, dealId, reason, user)           // posted: reverseTransaction on each txn and fills taken back
getDeal(db, dealId)                            // deal + block + allocations (for the ticket)
```

**Allocation rule** (`allocate` in `engine.js`, pure and deterministic): pro-rata to each order's remaining
quantity (remaining amount for amount blocks), rounded down to the unit (1 for everything but funds,
0.000001 for funds); leftover units go one at a time to the orders with the largest remaining, lowest order
id first, never above what an order needs. Each charge is split by quantity to 4 places and the largest
allocation takes the rounding difference, so allocations always add up to the deal exactly. Every
allocation carries the deal price.

**Posting**: one `BUY` or `SELL` per allocation with `source: 'order'`,
`source_ref: 'deal_allocation:<id>'`, the deal's dates and the block's broker and exchange; the transaction
id is stored in `deal_allocation.txn_id`. Fills are then recomputed from posted allocations:
`filled_quantity`, `filled_amount`, `avg_price` (value-weighted) and status on each order and on the block.
An amount order counts as filled when less than 1.00 of its amount is left. All or nothing: if one account's
transaction is rejected the whole post rolls back.

## Systematic plans (`plans.js`)

`systematic_plan`: `account_id`, `kind` (`sip | swp | stp`), `security_id`, `target_security_id` (stp),
`amount`, `frequency` (`monthly | quarterly | weekly`), `day_of_month`, `start_date`, `end_date`, `status`
(`active | paused | completed`), `next_run_date`, `last_run_date`. CRUD is the resource `systematic-plans`;
saving works out `next_run_date`. Both securities must be funds. Wherever a plan is referred to by
name (lookups, the audit trail) it reads `SIP, <account code>, <fund name>`, not a stored code and a row number.

```js
generatePlanOrders(db, date, user = null)
// -> { job_run_id, date, plans, orders, completed, failed: [{ plan_id, message }], order_ids }
// For every active plan with next_run_date <= date: SIP = a buy for the amount, SWP = a sell, STP = a sell of the
// source and a buy of the target. Amount-based draft orders, source 'plan', source_ref = plan id. The plan then
// moves to its next date after `date` (a plan that missed several dates gets one set of orders) or becomes
// `completed` past its end date. Records job_run 'plan_orders'. Run inside withTx.

nextRunDate(plan, after, holidays = new Set())   // engine.js, pure
// Monthly and quarterly: `day_of_month` (the last day of a shorter month) counted from the month of start_date;
// weekly: every 7 days from start_date. A weekend or holiday (any row of `holiday`) moves forward to the next
// business day; the following date is still counted from the schedule. null once past end_date.
```

## Routes (all under `/api/orders`)

| Route | Roles | Result |
|---|---|---|
| `GET /` + coverage, `status` (comma list), `account_id`, `security_id`, `batch_id`, `block_id`, `side`, `source`, `from`, `to`, `q`, `page`, `pageSize` | any | `listOrders` result |
| `POST /` one order, or `{ orders: [...], as_of? }` | fund_manager, dealer, operations, relationship_manager | 201: the order, or `{ orders, batch_id }`. Source is always `manual` |
| `POST /check` (same body) | any | The checks without saving |
| `GET /:id`, `PUT /:id` | any / order roles | The order |
| `POST /verify` `{ ids, as_of? }` | fund_manager, operations, checker | `{ verified, failed }` |
| `POST /recheck` `{ ids, as_of? }`, `POST /cancel` `{ ids, reason }` | order roles | `{ orders }` |
| `POST /:id/override` `{ reason }` | compliance | The order |
| `GET /reasons` | any | `[{ id, code, name }]` |
| `POST /blocks` `{ order_ids, broker_id?, exchange_id? }` | dealer, operations | 201 `{ blocks }` |
| `GET /blocks?status&security_id&broker_id&side`, `GET /blocks/:id` | any | List; block with `orders` and `deals` |
| `POST /blocks/:id/send`, `POST /blocks/:id/cancel` `{ reason }` | dealer, operations | The block |
| `GET /blocks/:id/export.csv` | any | Broker file: header plus one line |
| `POST /blocks/:id/deals` | dealer, operations | 201 the deal |
| `GET /deals/:id`, `GET /deals/:id/allocation` | any | Deal; allocation preview |
| `POST /deals/:id/allocate`, `/post`, `/cancel` `{ reason }` | dealer, operations | Allocation; post or cancel result |
| `GET /deals/:id/ticket.pdf` | any | Deal ticket (pdfkit) |
| `GET /plans` + coverage, `status`, `kind` | any | Plans with account and fund names |
| `POST /plans/run-due` `{ date? }` | operations, fund_manager | `generatePlanOrders` summary |

`as_of` (on create, check, verify, recheck and `PUT /:id`) is the date the pre-trade checks use for prices and
holdings. When it is left out the routes use today, except that the firm's processing date is used when it is later
than today or when none of the securities concerned has a price on or before today (`checkDate` in `index.js`).

Admin passes every role check.

## Access rules

- **Roles.** Every route that changes anything is guarded by `requireRole` before any other work; a viewer changes
  nothing. `POST /check` writes nothing and is open to any signed-in user for the accounts they cover.
- **Per-client isolation.** A user with access rules (`user_scope`) sees and changes only their clients' records;
  anything else answers 404, the same as a record that does not exist. An order belongs to its account. A block,
  and every deal on it, belongs to every account with an order in the block or an allocation from it
  (`blockAccountIds`): a limited user gets the block or deal only when all of those accounts are theirs, and a
  block that touches no account (emptied by cancellation) is hidden from them. `listBlocks(db, filters, accountIds)`
  applies the same rule to the list. `POST /plans/run-due` works on the whole firm and is refused (403) for limited
  users. `systematic-plans` is isolated by its `account_id` by the CRUD engine.
- **What a caller may set.** On an order: `account_id`, `security_id`, `side`, `quantity`, `amount`, `order_type`,
  `limit_price`, `reason_id` / `reason`, `note`; on `PUT /:id`: `quantity`, `amount`, `order_type`, `limit_price`,
  `reason_id`, `note`. Status, batch, source, checks, estimates, fills and the people columns are the server's and
  are ignored if sent. At most 500 orders per request and 1,000 ids per bulk action; notes and reasons are text of
  at most 1,000 characters.
- **Override.** `overrideOrder` refuses (403) the user who created the order and every user who changed it
  (`mayDecideOn`, so only the administrator's `allow_self_approval` parameter lifts it), and refuses a second
  override of the same order. It runs on the order row locked `for update`.
- **Audit.** `trade_order`: `create`, `update`, `verify`, `unverify` (a re-check sent a verified order back to
  draft), `override`, `cancel`. `order_block`: `create`, `send`, `cancel`. `deal`: `create`, `allocate`, `post`,
  `cancel`. `job_run`: `plan_orders`. Each row is written in the transaction of the change, with the acting user.
- **Files.** The broker file passes its text through `safeRow` (a cell starting with `=`, `+`, `-` or `@` gets a
  leading apostrophe; numbers are untouched) and both downloads are sent with `downloadHeaders`.

## Reports (category "Operations")

`order-log` (from, to), `open-orders`, `trade-allocation-log` (from, to by trade date).

## Known limits

- Orders are for BUY and SELL in equity, fund, debt, discounted and other securities. Derivatives, switches
  and IPO applications are not ordered here.
- No four-eyes rule between the creator and the verifier of an order (the override of a constraint error does have one).
- The pre-trade date defaults to today; holdings and cash dated after it are not seen.
- Accrued interest on debt trades is not entered on deals.
- Cancelling a posted deal on a block that was closed short re-opens the fills of that block.
- Broker file is one generic CSV layout; there is no per-broker format or electronic routing.
