# clients

Client hierarchy (family group → owner → account), everything attached to an account,
client lists, commitments and drawdowns, held-away assets and account documents.

Files: `resources.js` (CRUD definitions and their rules), `accounts.js` (account services and
lifecycle), `drawdowns.js` (commitment and drawdown services), `index.js` (routes; re-exports
everything in `accounts.js` and `drawdowns.js`).

## CRUD resources

Standard conventions from `docs/architecture.md`. Child resources are filtered with the parent
field, e.g. `GET /api/account-banks?account_id=7`.

| Resource | Table | Notes |
|---|---|---|
| `family-groups` | `family_group` | maker-checker |
| `owners` | `owner` | maker-checker |
| `accounts` | `account` | maker-checker; see below |
| `account-holders` | `account_holder` | joint holders |
| `account-nominees` | `account_nominee` | shares of one account cannot total more than 100% (422) |
| `account-banks` | `account_bank` | saving a row with `is_default: true` clears the flag on the account's other rows |
| `account-custody` | `account_custody` | same single-default rule |
| `account-brokers`, `account-benchmarks` | | |
| `client-lists` | `client_list` | `owner_user_id` is set to the creator; also writable by relationship and fund managers |
| `client-list-members` | `client_list_member` | one row per (list, account) |
| `commitments` | `commitment` | `amount` > 0 |
| `drawdowns` | `drawdown` | reads carry `scope_label` (the strategy's name, or the account's code and name); `pct` in (0, 100]; `scope_kind` `account` or `strategy` with an existing `scope_id`; `pct` and scope are frozen once amounts are generated; cannot be deleted once money is received |
| `drawdown-payments` | `drawdown_payment` | `amount_paid` cannot exceed `amount_due`; cannot be deleted once money is received |
| `held-away-assets` | `held_away_asset` | per owner |

Accounts:

- `status` and `closed_date` are read-only in the CRUD API. A new account is always `pending`.
- `fee_template_id` is a `ref` to the fees module's `fee-templates` resource, so reads carry
  `fee_template_id_label`. The fees module keeps the column in step with its assignments.
- Approving an account (`POST /api/accounts/:id/approve`) that is `pending` and has an
  `inception_date` makes it `active` on that date and writes an `account_status_history` row.
  Without an inception date it stays `pending` until `/activate` is called.
- A `joint` account needs at least one `account-holders` row before it can become active. This
  is checked when it is activated (on approval or by `/activate`), not when it is created; an
  approval that would activate such an account fails with 422 and the account stays unapproved.
- Editing an account sets `approval_status` back to `pending` (engine behaviour) but does not
  change `status`.

## Other routes

| Route | Roles | Description |
|---|---|---|
| `POST /api/accounts/:id/activate` | admin, operations | `pending → active` (must be approved; sets `inception_date` to the effective date if empty) or `suspended → active` |
| `POST /api/accounts/:id/suspend` | admin, operations | `active → suspended` |
| `POST /api/accounts/:id/close` | admin, operations | `active \| suspended → closed`; runs `closeChecks`; sets `closed_date` |
| `POST /api/accounts/:id/reopen` | admin, operations | `closed → active`; clears `closed_date` |
| `GET /api/accounts/:id/full` | any | Account row plus `owner_code/name`, `family_group_id/code/name`, `strategy_code/name`, `distributor_code/name`, `pool_name`, and arrays `holders`, `nominees`, `banks` (with `bank_code/name`), `custody` (with `custodian_code/name`), `brokers` (with `broker_code/name`), `benchmarks` (with `benchmark_code/name`, `asset_class_name`), `status_history` |
| `GET /api/clients/tree?q=` | any | `{ groups: [{ id, code, name, owners: [{ id, code, name, accounts: [{ id, code, name, status }] }] }], account_count, truncated }`. `q` matches code or name at any level. At most 200 accounts. |
| `GET /api/clients/search?q=` | any | Up to 30 of `{ kind, id, code, name, status }`, `kind` being `family_group`, `owner` or `account` (the coverage scope kinds). `status` is the account's lifecycle status (`pending`, `active`, `suspended`, `closed`) and null for the other kinds |
| `POST /api/drawdowns/:id/generate` | admin, operations | `{ created, skipped_existing, skipped_no_commitment, payments }` |
| `POST /api/drawdown-payments/:id/receive` | admin, operations | Body `{ amount, paid_date }`. Adds to `amount_paid`; 422 if it would exceed `amount_due`. Returns the row. |
| `GET /api/drawdowns/ageing?as_of=&scope_kind=&scope_id=` | any | `{ as_of, rows, totals }`; see `drawdownAgeing`. Takes the usual coverage parameters. |
| `POST /api/accounts/:id/documents` | admin, operations | `multipart/form-data` with `file` (at most 5 MB) and optional `kind` (default `other`). 201 with the metadata. |
| `GET /api/accounts/:id/documents` | any | `[{ id, account_id, kind, file_name, content_type, size, created_at, created_by }]` |
| `GET /api/account-documents/:id/download` | any | The stored bytes as an attachment |
| `DELETE /api/account-documents/:id` | admin, operations | 204 |

Lifecycle bodies are `{ effective_date, reason? }`. A transition that is not allowed, or an
effective date before the inception date, is a 422 `business_rule`. Each change writes
`account_status_history` and an `audit_log` row whose action is the route name.

The tree and the search only show what a user with `user_scope` rows is allowed to see.

## Service functions

Import from `modules/clients/accounts.js` and `modules/clients/drawdowns.js` (or from
`modules/clients/index.js`). `db` is the pool or a transaction client.

```js
getAccount(db, id)
// -> account row. Throws 404 not_found.

assertAccountActive(db, id, onDate?)
// -> account row. Throws 404 if missing, 422 business_rule if status is not 'active' or
// onDate is before inception_date. Approval status is not looked at.

defaultBank(db, accountId)
// -> account_bank row + { bank_code, bank_name } | null.
// The row flagged is_default; if none is flagged and the account has exactly one bank, that one.

defaultCustody(db, accountId)
// -> account_custody row + { custodian_code, custodian_name } | null. Same fallback.

closeChecks
// Array of async (db, account) => void. Push a function that throws (use rule() from http.js
// for a 422) to stop an account from being closed, e.g. while it still has holdings. They run
// inside the closing transaction, before anything is written. The valuation module registers one
// that refuses while the account has holdings, cash, open orders or unposted fee invoices.

changeAccountStatus(db, id, action, { effective_date, reason }, user)
// action: 'activate' | 'suspend' | 'close' | 'reopen'. The logic behind the lifecycle routes;
// call it inside withTx. Returns the updated account row.

getAccountFull(db, id)           // the object behind GET /accounts/:id/full; throws 404
LIFECYCLE_ACTIONS                // ['activate', 'suspend', 'close', 'reopen']
```

```js
totalCommitment(db, accountId, asOf?)
// -> decimal string: commitments dated on or before asOf (all of them when omitted)

generateDrawdownPayments(db, drawdownId, user)
// Creates drawdown_payment rows: for each covered account that is not closed,
// amount_due = (commitments dated on or before the drawdown date) x pct / 100, rounded to 4 dp.
// Accounts that already have a row, or have nothing committed, are skipped. Call inside withTx.

receiveDrawdownPayment(db, paymentId, { amount, paid_date }, user)
// -> updated row. 400 if amount <= 0, 422 if the total would exceed amount_due.

drawdownAgeing(db, asOf, accountIds?)
// -> { as_of, rows: [{ drawdown_payment_id, drawdown_id, drawdown_date, purpose, account_id,
//      account_code, account_name, amount_due, amount_paid, balance, days_past, bucket }],
//      totals: { '0-30', '31-60', '61-90', '90+', total } }
// Unpaid balances by days from the drawdown date to asOf. Drawdowns dated after asOf are left
// out. Balances are current: receipts are not rolled back to asOf.

ageingBucket(days)               // '0-30' | '31-60' | '61-90' | '90+'
```

From `modules/clients/index.js`: `clientTree(db, q, accountIds?)` and
`clientSearch(db, q, accountIds?)`, the queries behind the two `/clients` routes.

## Tests

```
WC_TEST_DB=wealthcortex_test_masters npx vitest run src/modules/clients
```

## Identifier checks, KYC validity, nominees and bank details (migrations 103, 104)

- **Owner tax ID.** Trimmed and upper-cased on save. Two owners cannot carry the same tax ID (409 naming the
  other owner) unless the parameter `allow_duplicate_tax_id` is true. The match is made on the blind index
  (`searchKeys('owner', 'tax_id', value)` against `tax_id_bidx`), never by decrypting. With the parameter
  `validate_tax_id_format` true (default false) the value must be five letters, four digits and a letter
  (`TAX_ID_SHAPE`).
- **Joint holders.** The same format rule; a tax ID is used once per account, and cannot be the tax ID of the
  account's owner (422). A date of birth cannot be in the future.
- **Nominees.** New fields `date_of_birth` (hidden like other dates of birth) and `guardian_relationship`.
  A nominee under 18 today needs `guardian_name` (`isMinorOn(dateOfBirth, date)`).
- **Account banks.** New fields `ifsc` (upper-cased; four letters, a zero, six letters or digits),
  `holder_name` and `active`. A bank account that is not in use cannot be the default, and `defaultBank`
  ignores it.
- **Accounts.** `kyc_verified_on` (not in the future), `kyc_valid_until` (not before the verification date;
  when the KYC fields are being changed, `verified` with a validity date already passed is refused), and
  `stt_treatment` (`cost` | `expense`, see the transactions README).

```js
kycReview(db, { asOf = today, withinDays = parameter kyc_review_days (30), accountIds = null })
// -> { as_of, within_days, rows: [{ account_id, code, name, owner_code, owner_name, status, kyc_status,
//      kyc_verified_on, kyc_valid_until, days_left, review }], totals: { pending, expired, lapsed, due } }
// review: 'pending' (not verified), 'expired', 'lapsed' (verified, validity date before asOf) or
// 'due' (validity date within the window; the last valid day itself is 'due', days_left 0). No closed accounts.

expireLapsedKyc(db, asOf = today, user, accountIds = null)
// Sets kyc_status = 'expired' where it is 'verified' and kyc_valid_until < asOf. Does not send the account
// back for approval. One audit row per account (action 'kyc_expire'). Call inside withTx.
```

| Route | Roles | Description |
|---|---|---|
| `GET /api/clients/kyc-review?as_of=&within_days=` | any | `kycReview` for the accounts the user may see. `within_days` 0 to 366 |
| `POST /api/clients/kyc-expire` | admin, operations | `expireLapsedKyc` as of today, for the accounts the user may see |

Nothing expires KYC on its own yet: the review screen has the action, and daily processing can call
`expireLapsedKyc`.
