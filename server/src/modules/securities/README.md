# securities

Security master, classification, ratings, prices, exchange rates and benchmarks.

Files: `resources.js` (CRUD definitions and their rules), `prices.js` (price and benchmark
services), `index.js` (routes; re-exports everything in `prices.js`).

## CRUD resources

All follow the standard list / get / create / update / delete conventions in
`docs/architecture.md`. Children are filtered with the parent field, e.g.
`GET /api/prices?security_id=12`.

| Resource | Table | Notes |
|---|---|---|
| `asset-classes` | `asset_class` | seeded reference data |
| `security-types` | `security_type` | `family` drives the rules below |
| `security-subtypes` | `security_subtype` | `holding_period_class` says when a gain on these securities is long term (see `transactions/README.md`, "Holding period"); empty falls back to `equity_oriented`. A security with an `exchange_id` counts as listed for that rule |
| `issuers`, `registrars` | `issuer`, `registrar` | |
| `securities` | `security` | maker-checker (`/approve`, `/reject`) |
| `debt-schedules` | `debt_schedule` | coupon / call / put / principal dates |
| `dimensions`, `dimension-values` | `dimension`, `dimension_value` | a parent value must be in the same dimension |
| `security-dimension-values` | `security_dimension_value` | the value must belong to the dimension |
| `rating-agencies`, `rating-grades`, `security-ratings` | | |
| `prices` | `price` | `close` (and `settle`, if given) must be > 0; unique per security, date, source |
| `fx-rates` | `fx_rate` | currencies upper-cased, `rate` > 0 |
| `benchmarks` | `benchmark` | `kind`: `index` or `blend` |
| `benchmark-components` | `benchmark_component` | only on a blend; not itself; `weight` > 0 |
| `benchmark-values` | `benchmark_value` | `value` > 0 |

Rules on `securities` (400 `validation` with a `details` entry per field; checked on create
and against the stored row on update):

- `security_subtype_id` must belong to `security_type_id`.
- family `debt` / `deposit`: `maturity_date`, `coupon_rate` (0 to 100) and `coupon_frequency`
  (0 = at maturity, 1, 2, 4, 12) are required; `day_count` defaults to `ACT/365`.
- family `discounted`: `maturity_date` is required.
- `maturity_date` must be after `issue_date` when both are given.
- family `future` / `option`: `underlying_id` (an existing, different security), `expiry_date`
  and `derivative_kind` are required. A future must be `future`; an option must be `call` or
  `put` and needs `strike` > 0.
- family `fund`: `fund_option` (`growth`, `payout`, `reinvest`) is required.
- `lot_size`, `face_value` and `multiplier` must be > 0 when given. `isin` is trimmed and upper-cased.

## Other routes

| Route | Roles | Description |
|---|---|---|
| `GET /api/securities/search?q=&family=&all=1&limit=&as_of=` | any | Matches code, name or ISIN. Returns up to `limit` (1 to 200, default 25; 400 outside that) of `{ id, code, name, isin, family, price, price_date }`. The price is the latest of any date, or the latest on or before `as_of` when given. `family` is one family or a comma-separated list (`debt,deposit`). Active securities only unless `all=1`. Exact code first, then codes starting with `q`, then by name. |
| `GET /api/securities/price-grid?date=&family=&q=&page=&pageSize=&all=1` | any | For the price-entry screen: `{ date, rows, total, page, pageSize }`, the same matching and order as the search but paged over every match (`pageSize` up to 200, default 50). Each row is `{ id, code, name, isin, family, price, price_date, price_source }` with the last price on or before `date` (default today), so `price_date === date` means the day is already priced. |
| `GET /api/securities/:id/full?as_of=` | any | The security row plus `security_type_code/name`, `family`, `security_subtype_code/name`, `equity_oriented`, `asset_class_id/code/name`, `issuer_name`, `registrar_name`, `exchange_name`, `underlying_code/name`, `dimensions` (value in force per dimension), `ratings` (latest per agency), `latest_rating`, `latest_price` (`{ date, close, settle, source }` or null) and `debt_schedule`. `as_of` defaults to today. |
| `POST /api/prices/bulk` | admin, operations | Body: an array (or `{ rows: [...] }`) of `{ security_id \| security_code \| isin, date, close, source?, settle? }`, at most 10,000. Upserts on (security, date, source). Always 200 with `{ received, inserted, updated, failed, errors: [{ index, message, details? }] }`; bad rows are skipped, good rows are saved. |
| `GET /api/prices/missing?date=` | any | `{ date, stale_after_days: 5, rows }` from `findStalePrices`. `date` defaults to today. |

## Service functions

Import from `modules/securities/prices.js` (or `modules/securities/index.js`). `db` is the pool
or a transaction client. Dates are `'YYYY-MM-DD'`, numbers are decimal strings.

```js
getPrice(db, securityId, date)
// -> price row { id, security_id, date, source, close, settle, ... } | null
// Latest row on or before `date`, any source. Several sources on that day: the highest id wins.

getPrices(db, securityIds, date)
// -> Map(securityId -> { close, date }), one query. Securities without a price are absent.

setPrice(db, { security_id, date, close, source = 'manual', settle? }, user)
// -> stored row plus `inserted` (true = new, false = replaced). Upsert on (security, date, source).
// Throws 400 when close <= 0 or a field is malformed. An unknown security surfaces as the
// database's foreign-key error (409 through the HTTP layer).

findStalePrices(db, date, securityIds?)
// -> [{ id, code, name, isin, family, last_price_date, last_close, days_stale }]
// Active securities whose latest price on or before `date` is missing or more than 5 calendar
// days old (exactly 5 days old is fine). Cash-family securities and instruments whose
// expiry/maturity date is before `date` are left out. Pass `securityIds` (e.g. held securities)
// to restrict it; an empty array returns nothing.

getBenchmarkValue(db, benchmarkId, date)
// -> benchmark_value row { benchmark_id, date, value, ... } | null (latest on or before `date`)

benchmarkReturn(db, benchmarkId, from, to)
// -> decimal string with 8 decimals ('0.04000000' = 4%) | null when a needed value is missing.
// Index: value(to) / value(from) - 1, each the latest value on or before the date.
// Blend: sum(weight x component return) / sum(weight). Weights are normalised, so 60/40 and
// 0.6/0.4 are the same. Components sharing a `valid_from` form one composition, in force until
// the next `valid_from`; a period spanning a change is split there and chain-linked. There is
// no other rebalancing: call it per month and chain the results for a monthly-rebalanced blend.
// Blends may contain blends (5 levels; a loop throws 422). A blend with no components falls
// back to its own stored values. Throws 400 if from > to and 404 for an unknown benchmark.

normalizePrice(input)            // validate one price, returns the cleaned object or throws 400
STALE_AFTER_DAYS                 // 5
```

From `modules/securities/index.js`:

```js
bulkSetPrices(db, rows, user)    // the logic behind POST /prices/bulk; run it inside withTx (uses savepoints)
getSecurityFull(db, id, asOf?)   // the object behind GET /securities/:id/full; throws 404
searchSecurities(db, q, { all = false, family = null, limit = 25, asOf = null })   // family: one, a comma list or an array
priceGrid(db, date, { q, family, all, page, pageSize })   // the object behind GET /securities/price-grid
```

From `modules/securities/resources.js`: `validateSecurity(db, data, { existing })` applies the
security rules above to a plain object (useful for imports).

## Tests

```
WC_TEST_DB=wealthcortex_test_masters npx vitest run src/modules/securities
```

`asset_class`, `security_type` and `security_subtype` are reference tables that `resetDb()`
keeps, so tests that add rows to them must use fresh codes and delete what they create.

## Security

- Every resource of this module is declared `scope: false`: securities, prices, ratings, benchmarks and
  exchange rates are reference data, the same for every client, and readable by every signed-in user.
  Writing them takes admin or operations (the CRUD default); securities are maker-checker.
- `POST /prices/bulk` (admin, operations): at most 10,000 rows (and the 5 MB body limit) in one
  transaction. Only `security_id` / `security_code` / `isin`, `date`, `close`, `settle` and `source` are
  read from a row; figures are bounded (14 digits before the point), `source` is at most 40 characters,
  and anything that is not text or a number is a row error, never a server error. One `bulk_upsert` audit
  row with the counts is written in the same transaction; each price row carries who last changed it.
- `GET /securities/search`, `/securities/price-grid`: the search text is one value of at most 200
  characters, matched with `%`, `_` and `\` taken literally (in the ranking as well); `limit` is 1 to 200,
  `pageSize` is capped at 200, at most 20 families. Nothing from the request reaches SQL text.

## Listing status, former identifiers, price sources and price checks (migrations 103, 104)

- **ISIN.** Must be twelve characters: two letters, nine letters or digits, a final digit (`ISIN_SHAPE`).
  The check digit is not verified, and two securities may share an ISIN (the bulk price route already asks
  for the code in that case).
- **`listing_status`** (`listed`, `unlisted`, `suspended`, `delisted`) and `listing_status_date`. Changing the
  status without a date dates it today. A suspended or delisted security cannot be bought (transactions
  module); a delisted one is left out of `findStalePrices`.
- **`settlement_days`** on `security_type` (business days from trade to settlement) and, as an override, on
  `security`. Used by `settlementDate` in the transactions module.
- **Former identifiers** (`security_identifier_history`: `kind` `code` | `isin` | `name`, `value`,
  `valid_until`, `note`; CRUD resource `security-identifier-history`). Editing a security's code, ISIN or name
  records the old value (valid until yesterday); a name-change corporate action records it valid until the
  day before it took effect and removes it again on reversal. `recordIdentifierChange(db, securityId,
  previous, changes, { user, validUntil, note })` is the function behind both. The search, the price grid
  and `POST /prices/bulk` find a security by a whole former code or ISIN when nothing carries it today (a
  former code that two securities used is refused, not guessed). `GET /securities/:id/full` returns
  `former_identifiers`.
- **Price source priority.** The parameter `price_source_priority` (Prices; sources separated by commas)
  decides which of a day's prices is "the" price: the first source listed wins, sources not listed come
  after, then the row entered last. Empty (the default) = the row entered last, as before. The latest date
  always wins over an earlier date from a preferred source. `getPrice`, `getPrices`, the search, the price
  grid and `priceChanges` all use it (`latestPriceSql`, `sourceRank` in `prices.js`); the latest date is
  found on the index first, so the cost does not grow with the length of the history.
- **Price change check.** `priceChanges(db, [{ security_id, date, close }])` compares each price with the
  one before it and flags a move of more than the parameter `price_change_alert_pct` (Prices, default 20;
  0 switches it off; exactly the limit is not flagged). `POST /prices/bulk` returns the flagged rows in
  `warnings: [{ index, security_id, security_code, date, close, previous_date, previous_close, change_pct, held }]`.
  They are saved unless the body is `{ rows, hold_outliers: true }`, in which case they are kept back and
  counted in `held`. The price before is read once before saving, so rows of one upload are not compared
  with each other.
