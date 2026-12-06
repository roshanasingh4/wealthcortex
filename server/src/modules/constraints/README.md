# constraints: investment rules, checks and breaches

Rules that limit what an account may hold or trade, a pure evaluator, a per-account check and a
batch review that keeps a breach register. Orders and rebalancing call into this module.

Files: `evaluator.js` (pure: no database), `service.js` (loading, `checkAccount`, `reviewAll`,
breaches; re-exports the evaluator), `index.js` (routes, the `constraint-rules` resource, reports;
re-exports `service.js`), `factories.js` (test factory `makeRule`). Migration `040_constraints.sql`.

```js
import { checkAccount, reviewAll, accountContexts } from '../constraints/service.js';
import { evaluate, applicableRules, simulate, restriction, frozenQuantity } from '../constraints/evaluator.js';
```

## Tables

- `constraint_rule`: `scope_kind` (`account | family_group | strategy | firm`), `scope_id`, `kind`,
  `target_kind` (`security | sector | asset_class | security_type | issuer | none`), `target_id` or
  `target_text` (sector name), `limit_value`, `limit_unit` (`pct | amount | count`, set from the kind),
  `severity` (`error | warning`), `cure_days` (days a breach may run before it is overdue; null = no period;
  refused on rules that only stop trades), `valid_from`, `valid_to`, `note`, `active`, maker-checker columns.
- `constraint_breach`: `rule_id`, `account_id`, `date`, `context` (`pre_trade | post_trade`), `actual`,
  `limit_value`, `detail` jsonb (`message`, `messages`, `subject_name`, `security_id`), `status`
  (`open | approved | resolved`), `approved_by`, `approved_at`, `resolved_at`, `note`. One live
  (open or approved) post-trade breach per rule and account (partial unique index). Since migration 109 also
  `first_date` (first seen), `cause` (`trade` when the account traded since the previous review, else `market`:
  an active versus a passive breach), `cure_by` (`first_date + cure_days`), `worst_actual`, `approved_actual` and
  `approved_until` (what an exception covers), `reason_code` (a key of `BREACH_REASONS`).
- `constraint_breach_event`: the history of a breach, one row per step (`opened`, `measured`, `worsened`,
  `reopened`, `approved`, `resolved`, `cleared`) with the figure and limit of the day. A review writes at most one
  measurement per breach and day, so rerunning a day does not duplicate it.

## Rule kinds

| Kind | Target | Limit | Breached when |
|---|---|---|---|
| `no_buy`, `no_sell` | security, sector, asset class, security type or issuer | none | a trade on that side matches the target |
| `max_security_pct` | none (any one security) or a security | % | a security's value ÷ net value is above it |
| `max_sector_pct` | none (any one sector) or a sector | % | a sector's total is above it (securities without a sector are left out) |
| `max_issuer_pct` | none or an issuer | % | an issuer's total is above it |
| `max_asset_class_pct`, `min_asset_class_pct` | asset class | % | the class total is above / below it (cash counts towards the CASH class) |
| `max_positions` | none | count | more securities are held |
| `min_cash_pct`, `min_cash_amount` | none | % / amount | cash is below it |
| `freeze_quantity` | security | count | a sale would leave fewer units than the frozen quantity |
| `max_order_value` | none | amount | one proposed trade is worth more |
| `max_order_pct` | none | % | one proposed trade is worth more than this share of the portfolio |
| `max_security_type_pct` | security type | % | the type's total is above it |
| `min_security_pct` | security | % | the holding is below it (not held counts as 0) |
| `min_positions` | none | count | fewer securities are held |
| `max_cash_pct` | none | % | cash is above it |

Only rules that are `active`, `approval_status = 'approved'` and inside `valid_from`..`valid_to` are used.
Firm, strategy and family-group rules reach every account under them. When several rules have the same
kind and target, only the most specific level applies: account, then family group, then strategy, then
firm (rules at the same level all apply). Percentages are of the account's net value
(`valuationAsOf`); percentage rules say nothing when the net value is not positive.

## Evaluator (`evaluator.js`, pure)

```js
evaluate(rules, portfolio, proposedTrades = [])
// -> [{ rule_id, kind, severity, actual, limit, limit_unit, message, subject_key, subject_name, security_id, rule }]
// portfolio: { net_value, cash, cash_asset_class_id?, positions: [{ security_id, security_name, quantity, price,
//   market_value, sector, asset_class_id, asset_class, security_type_id, issuer_id, issuer_name, multiplier }] }
// trade:     { security_id, side: 'buy' | 'sell', quantity?, price?, value?, ...classification if not held }
```

- Without trades: every limit the portfolio is outside today.
- With trades: the portfolio after them is simulated at current prices (a buy moves its value from cash
  to the position; charges are ignored, so net value does not change). A portfolio limit is reported only
  if it is broken after the trades **and** further out than before them, so a sale that reduces an
  existing excess is not a violation. `no_buy`, `no_sell`, `freeze_quantity` and `max_order_value` only
  ever fire on trades.
- `message` is plain words: "Alpha Industries would be 14.2% of the portfolio; the limit is 10%".

Also exported: `applicableRules(rules, { id, family_group_id, strategy_id }, asOf)`,
`simulate(portfolio, trades)`, `utilisation(rules, portfolio)` (every rule with its closest measurement:
`actual`, `limit`, `utilisation_pct`, `breached`), `restriction(rules, security, 'buy' | 'sell')` (the no-buy
or no-sell rule that applies, or null), `frozenQuantity(rules, securityId)` (Decimal),
`matchesTarget(rule, security)`, `ruleSentence(rule)` ("Accounts in Core Equity may hold at most 10% in any
one security"; reads `scope_label` and `target_label`), `RULE_KINDS`, `plain(n, dp)`, `grouped(n, dp)`.

## Service (`service.js`)

`db` is the pool or a transaction client unless stated.

```js
checkAccount(db, accountId, asOf, proposedTrades = [])
// -> { account_id, account_code, account_name, as_of, net_value, cash, rules, violations: [...], limits: [...] }
// Trades need only { security_id, side, quantity | value, price? }; classification and the latest price are added.
// Throws 404 for an unknown account, 400 for an unknown security, 422 when a trade cannot be valued.

reviewAll(db, date, user = null)
// -> { job_run_id, date, accounts, rules, violations, opened, updated, resolved, reopened, overdue }
// Evaluates every active, approved account on `date`. A new violation opens a breach (first_date, cause, cure_by),
// a continuing one has its figures and date refreshed and its worst figure kept. An approved exception stays
// approved unless its approved_until has passed or the figure is now further out than the one approved: then it
// is open again ('reopened'). A live breach that no longer applies is resolved with a note ('cleared'). Every
// step goes to constraint_breach_event. Records job_run 'constraint_review'. Idempotent. Run it inside withTx.
// The daily processing module can call this after the day is processed.

accountContexts(db, accountIds, asOf)
// -> Map(account_id -> { account: { id, code, name, status, strategy_id, family_group_id }, portfolio, rules })
// One set of queries for many accounts. `rules` are already the ones that apply to that account.

loadRules(db, asOf)                    // rules in force on a date, with scope_label, target_label, sentence
listRules(db, filters)                 // every rule, same extra fields; filters kind, scope_kind, scope_id, active, approval_status, severity
securityMeta(db, securityIds)          // Map(id -> classification incl. security_family, issuer, multiplier, lot_size, active)
enrichTrades(db, trades, asOf)         // adds classification and price to proposed trades
recordPreTradeException(db, { rule_id, account_id, date, actual, limit, detail, note }, user)  // an approved pre_trade breach row
listBreaches(db, accountIds, filters)  // { rows, total, page, pageSize }; filters status, context, account_id, rule_id, from, to,
                                       // cause, overdue; each row with limit_unit, cure_days, overdue, days_open
decideBreach(db, breachId, 'approve' | 'resolve', note, user, { reason_code?, approved_until? })
                                       // note required; approve only from open; records approved_actual and an event
breachHistory(db, breachId)            // { breach, events } oldest first
breachAgeing(db, accountIds)           // { open, approved, overdue, due_soon, by_cause: { trade, market }, by_age: { '0-7', '8-30', '31-90', '90+' } }
normalizeRule(db, data, existing)      // the validation behind the CRUD resource
businessDate(db, value, path = 'as_of') // a request date, else firm.processing_date, else today
```

## Routes

| Route | Roles | Result |
|---|---|---|
| `GET/POST/PUT/DELETE /api/constraint-rules[/:id]`, `POST …/:id/approve`, `…/reject` | write: admin, compliance; decide: checker | Standard CRUD with maker-checker. A saved rule is `pending` and unused until approved. 400 with field details when the kind, target and limit do not fit together |
| `GET /api/constraints/rules?kind&scope_kind&scope_id&active&approval_status` | any | `{ rows, total }`, each rule with `scope_label`, `target_label`, `sentence` |
| `GET /api/constraints/kinds` | any | `[{ kind, label, targets, unit }]` |
| `GET /api/constraints/check?account_id&as_of` | any | `checkAccount` result (404 outside the user's coverage) |
| `POST /api/constraints/check` `{ account_id, as_of?, trades: [...] }` | any | The same with proposed trades |
| `POST /api/constraints/review` `{ date? }` | compliance, operations | `reviewAll` summary |
| `GET /api/constraints/breaches?status&context&account_id&rule_id&from&to` + coverage | any | `{ rows, total, page, pageSize }` with `account_code`, `kind`, `sentence`, `message` |
| `GET /api/constraints/breaches/summary` + coverage | any | `{ open, approved, resolved }` |
| `POST /api/constraints/breaches/:id/approve`, `…/resolve` `{ note, reason_code?, approved_until? }` | compliance | The breach row. 400 without a note, with an unknown reason, or with an end date before the breach date; 422 from the wrong status |
| `GET /api/constraints/breaches/reasons` | any | `[{ code, name }]` |
| `GET /api/constraints/breaches/ageing` + coverage | any | `breachAgeing` |
| `GET /api/constraints/breaches/:id/history` | any | `breachHistory`; 404 outside the user's coverage |

`as_of` and `date` default to the firm's processing date, then today.

## Reports (category "Compliance")

`constraint-open-breaches` (param `include_approved`), `constraint-limit-monitoring` (param `as_of`: every
rule per account with actual, limit and used %), `constraint-restricted-list` (no coverage; no-buy, no-sell
and frozen quantities in force).

## Known limits

- Trade simulation ignores charges and uses the price as of the check date; unpriced holdings are carried at cost.
- Rating, broker and counterparty limits from the specification are not implemented.
- Short and derivative positions are measured at their signed market value.
- The family group level outranks the strategy level when both have a rule of the same kind and target.

## Access rules

- **Roles.** Rules are written by compliance and approved by a checker (CRUD maker-checker: never by anyone who
  created or edited the rule since its last approval). `POST /review`: compliance, operations. Breach `approve` /
  `resolve`: compliance. `GET` and `POST /check` write nothing and are open to any signed-in user for an account
  they cover.
- **Per-client isolation.** A rule for an account or a family group belongs to that client; firm and strategy rules
  belong to no one client and stay readable. A user with access rules (`user_scope`) does not see other clients'
  rules (`ruleScope`: the CRUD `scope.where`, `listRules(db, filters, vis)`, and the restricted-list report), and
  may write rules only for their own clients: creating, changing or deleting a firm or strategy rule, or pointing a
  rule at another client, is a 403 (`assertRuleWritable`). They may still approve or reject a firm or strategy
  rule as a checker. A breach belongs to its account: deciding on another client's breach is a 404, and lists and
  counts go through the coverage. The review covers the whole firm and is refused (403) for limited users.
- **The evaluator** has no expression language: a rule is a row of typed columns, and kinds, scopes and targets are
  matched with `switch` statements and own-key lookups in fixed tables. A kind, scope or target that is not on the
  list (including names such as `constructor` or `__proto__`) is refused by `normalizeRule` and ignored by
  `evaluate`. `limit_value` must be a plain decimal.
- **What-if trades.** `enrichTrades` reads only `security_id`, `side`, `quantity`, `price` and `value` from a
  proposed trade (plain non-negative decimals, at most 200 trades); name, sector, asset class, issuer, type and
  multiplier always come from the security master.
- **Audit.** `constraint_rule` by the CRUD engine; `constraint_breach`: `approve`, `resolve` (the note is text of at
  most 2,000 characters, on the row locked `for update`); `job_run`: `constraint_review` with the summary.
