# alerts: rules, evaluation and events

A rule watches a coverage for one condition. Evaluating the rules on a business date writes
`alert_event` rows that people acknowledge and close. Tables are in migration
`050_alerts_notes_tasks.sql`.

Files: `conditions.js` (condition definitions, validation and the pure evaluators),
`calendar.js` (business days and frequency), `evaluate.js` (gathers figures, stores events),
`index.js` (routes and the report; re-exports the other three).

**E-mail is not sent.** There is no mail dependency. A rule stores `notify_email`; each event it
raises stores that address with the `email_subject` and `email_body` that would have gone out,
ready for a delivery job to pick up later.

## Calling it from daily processing

```js
import { evaluateAlerts } from '../alerts/evaluate.js';

evaluateAlerts(db, date, user = null, { ruleIds = null, force = false } = {})
// -> { job_run_id, date, rules_evaluated, rules_skipped, rules_failed, events_created, events_existing,
//      rules: [{ id, name, due, fired, created, existing, error? }] }
```

- `db` is the pool or a transaction client. `date` is the business date (`'YYYY-MM-DD'`); null
  means the firm's processing date, then today. `user` is stored on the job and the events.
- Runs active rules that are due: **daily** on every run; **weekly** on Monday, or the first
  business day of the week when Monday is a holiday; **monthly** on the first business day of the
  month. A business day is a weekday with no row in `holiday` (any exchange). `ruleIds` limits the
  run to those rules; `force` runs them whatever their frequency.
- Rules are evaluated over their whole coverage, whoever starts the run.
- Records a `job_run` named `alerts_evaluate` (`done` with the summary, or `failed`).
- A rule whose stored condition is invalid is counted in `rules_failed` with its message and the
  rest still run. A database error stops the run.
- Safe to run twice for a date: see duplicates below.

## Events

- One event per rule + account + security per day (a unique index; a second run adds nothing).
  Portfolio events carry `account_id`, and `security_id` for per-holding conditions; market events
  carry only `security_id`; a portfolio rule measured on the coverage as a whole carries neither.
- `keep_open` on the rule: while an event for the same account and security is still `open`,
  later runs update its `last_seen_on` and `value` and raise nothing new. Once it is acknowledged
  or closed the next run raises a fresh one. Without `keep_open` a rule raises an event on every
  due date the condition holds.
- Status: `open` → `acknowledged` → `closed`, or `open` → `closed` (which also records who saw it).
  Each step may carry a `note` and writes an `audit_log` row.
- Only accounts that are `active` or `suspended` and whose inception date is on or before the
  date are evaluated.

## Conditions

`condition` is `{ type, ...parameters }`. Amounts, percentages and prices are decimal strings,
`days` is 1 to 3660. Portfolio conditions take `level`: `account` (default, each account on its
own) or `coverage` (the coverage as one portfolio).

| Kind | Type | Parameters | Fires when |
|---|---|---|---|
| portfolio | `value_below` / `value_above` | `amount` | net value is below / above the amount |
| | `cash_pct_above` / `cash_pct_below` | `pct` | cash ÷ net value × 100 is above / below (never when net value ≤ 0) |
| | `cash_negative` | | cash is below zero |
| | `unrealized_gain_pct_below` / `_above` | `pct` (may be negative), `security_id?` | unrealized gain ÷ cost × 100 of the priced holdings, or of that one security |
| | `position_weight_above` | `pct` | any holding's (market value + accrued) ÷ net value × 100 is above; one event per holding |
| | `value_change_pct` | `days`, `pct`, `direction` down (default) / up / either | (value now − net capital flow in the period − value `days` ago) ÷ value `days` ago moves more than `pct` |
| | `net_flow_above` | `days`, `amount`, `direction` in / out / either (default) | net capital flow over the last `days` days exceeds the amount |
| market | `price_change_pct` | `days`, `pct`, `direction` (default either), `security_id?` | latest price against the latest price `days` ago; without a security, every security the coverage holds |
| | `price_above` / `price_below` | `security_id`, `price` | latest price is above / below |
| account | `maturity_within_days` | `days` | a held debt, deposit or discounted security matures in 0 to `days` days |
| | `inception_anniversary_within_days` | `days` | the next anniversary of the inception date is within `days` days (29 February counts as the 28th) |
| | `kyc_status_is` | `status` pending / verified / expired | the account's KYC status equals it |
| | `no_activity_days` | `days` | an active account's last posted transaction (or its inception, if none) is more than `days` days ago |
| | `lots_turning_long_term_within_days` | `days` | open long lots reach `acquired_date` + long-term threshold + 1 within `days` days; one event per security |

Every evaluator returns a plain-language `message`, for example
`Account B (ACB): Beta Mills is 21.05% of the portfolio, above 10.00%.`

`lots_turning_long_term_within_days` reads `tax_lot.quantity_remaining`, so it is exact for
today and approximate for a past date. `value_change_pct` values the coverage a second time
(as of `days` ago); valuations are cached per coverage and date within one run.

## Routes

Writers are every role except `viewer`. See "Security" at the end for what a user limited by
`user_scope` may see and change.

| Route | Roles | Result |
|---|---|---|
| `GET /api/alert-rules?q=&kind=&active=` | any | `{ rows, total }`; each row has `scope_label`, `open_events`. `lookup=1` gives `[{ id, label }]` |
| `GET /api/alert-rules/condition-types` | any | `[{ type, kind, fields: [{ name, required, default }] }]` |
| `GET /api/alert-rules/:id` | any | the rule |
| `POST /api/alert-rules` | writers | 201. Body: `name`, `kind`, `scope_kind`, `scope_id`, `condition`, `frequency`, `active`, `notify_email`, `keep_open`. Condition errors come back as `details` with paths like `condition.amount` |
| `PUT /api/alert-rules/:id` | writers | partial update |
| `DELETE /api/alert-rules/:id` | writers | 204; the rule's events go with it |
| `POST /api/alert-rules/:id/test` `{ date? }` | any | `{ rule_id, date, count, would_fire: [{ account_id, security_id, value, threshold, message }] }`. Nothing is stored. Limited to what the caller may see |
| `POST /api/alert-rules/test` | writers | the same for an unsaved rule (a create body plus optional `date`) |
| `POST /api/alerts/evaluate` `{ date?, rule_ids?, force? }` | admin, operations; never a user limited to some clients (403) | the `evaluateAlerts` result. At most 1,000 rule ids. Writes an audit row (`job_run`, `alerts_evaluate`) |
| `GET /api/alerts?status=&kind=&rule_id=&account_id=&security_id=&from=&to=&page=&pageSize=` | any | `{ rows, total, page, pageSize }`, newest first. `status` may be a comma list. Rows carry `rule_name`, `rule_kind`, `account_code/name`, `security_code/name`, `acknowledged_by_name`, `closed_by_name` |
| `GET /api/alerts/summary` | any | `{ open, by_kind: { portfolio, market, account }, acknowledged }` (open counts by rule kind) |
| `POST /api/alerts/:id/acknowledge` `{ note? }` | writers | the event; 422 unless it is open |
| `POST /api/alerts/:id/close` `{ note? }` | writers | the event; 422 if already closed |
| `POST /api/alerts/acknowledge` `{ ids, note? }` | writers | `{ rows, acknowledged }`; all or nothing |

## Exported functions

```js
// evaluate.js
evaluateAlerts(db, date, user = null, { ruleIds = null, force = false } = {})   // above
evaluateRule(db, rule, date, { user = null, cache = newCache() } = {})
// -> [{ account_id, security_id, value, threshold, message }]; stores nothing. `rule` needs kind,
//    scope_kind, scope_id, condition. `user` limits the coverage to what that user may see.
emailFor(rule, date, message)          // { notify_email, email_subject, email_body }
newCache()                             // share between evaluateRule calls of one run

// conditions.js (pure)
CONDITION_TYPES                        // { [type]: { kind, fields } }
normalizeCondition(kind, raw)          // cleaned condition, or 400 with details
evaluateCondition(condition, subject, { date })   // [{ security_id, value, threshold, message }]
nextAnniversary(inception, date)       // { date, years } | null
inr(value), dmy(date)                  // '12,34,567.50', '1 Jun 2025'

// calendar.js
isBusinessDay(date, holidays), previousBusinessDay(date, holidays)
firstBusinessDayOfWeek(date, holidays), firstBusinessDayOfMonth(date, holidays)
isDue(frequency, date, holidays)       // holidays: Set of 'YYYY-MM-DD'
loadHolidays(db, from, to)             // Set

// index.js
listAlertEvents(db, filters, { page, pageSize })  // { rows, total, page, pageSize }
```

The subject shapes the evaluators expect are documented at the top of `conditions.js`.

## Report (category "Operations")

`alert-events`: params `from`, `to`, `status`. Events on the coverage's accounts plus events
without an account.

## Tests

```
WC_TEST_DB=wealthcortex_test_alerts WC_ONLY_MODULES=org,admin,clients,securities,transactions,accounting,valuation,dashboard,alerts,notes WC_MIGRATION_PREFIXES=00,05 npx vitest run src/modules/alerts
```

`conditions.test.js` needs no database rows; `alerts.test.js` uses the scenario in
`../dashboard/scenario.js`.

## Security

**Per-client isolation.** For a user limited by `user_scope` (see `lib/access.js`):

- A rule is theirs to read and change only when its coverage is one of their accounts, owners or
  family groups and every account it resolves to is visible to them. Firm-level market rules (kind
  `market` over the firm: prices, not client data) can be read but not changed (403). Every other
  rule is left out of the list and answers 404 by id, on `GET`, `PUT`, `DELETE` and `/test`.
- Saving a rule over a client outside their coverage is a 404 (the same answer whether or not the
  record exists); coverage that spans clients (the firm, a strategy, a list...) is a 403.
- Events: those on their accounts, and events without an account (a coverage as a whole, a market
  price) only when the rule itself is visible to them. The same applies to acknowledge and close
  (404 otherwise, and a bulk acknowledge is all or nothing) and to the `alert-events` report.

**Rule JSON.** A condition is data, never code. `normalizeCondition` looks the type up as an own
property of `CONDITION_TYPES` (so `constructor`, `__proto__` and the like are not types), reads
only that type's own fields, and returns a new flat object of text and numbers: anything else in
the body, however deeply nested, is dropped before it is stored. Figures are bounded (amounts and
prices at most 15 digits and 6 decimals, percentages 7 digits and 6 decimals, days 1 to 3660) so a
stored event always fits its columns. `evaluateCondition` calls one of the functions in the fixed
`EVALUATORS` table and nothing else; there is no expression language and no property path. Stored
rules are normalized again on every evaluation, so a row that could not have been created through
the API is reported as failed and the run carries on.

**Other limits.** Rule name 200 characters, e-mail 254, note 2,000; a bulk acknowledge takes at
most 500 ids; `page` and `pageSize` are clamped; list filters (`kind`, `status`, ids, dates) are
checked and search text is matched literally. `PUT` starts from the stored rule's own fields and a
body can replace those only: ids, authors, timestamps and `last_evaluated_on` never come from a
request. Rule changes, the evaluation job, and every acknowledge and close are audited.
