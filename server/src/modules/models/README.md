# models: model portfolios, allocation preferences and rebalancing

Target weights, who follows them, and the arithmetic that turns the gap between an account and its model
into proposed trades. Proposals become orders through `createOrders` in the orders module.

Files: `engine.js` (pure: `rebalance`, `raiseCashPlan`, `validateLines`), `service.js` (models, versions,
assignments, allocation preferences), `rebalance.js` (runs, proposals, drift, tools), `index.js` (routes,
resources, reports; re-exports the others). Migration `042_models.sql`.

```js
import { previewRebalance, createOrdersFromRun, driftReport, raiseCash, swapSecurity, deployCash } from '../models/rebalance.js';
import { modelsForAccounts } from '../models/service.js';
import { rebalance } from '../models/engine.js';
```

## Tables

- `model` (`code`, `name`, `strategy_id`, `kind` `static | dynamic`, `benchmark_id`, `notes`, `active`,
  maker-checker), `model_version` (`model_id`, `effective_date`, `note`), `model_line`
  (`line_kind` `security | asset_class | sector | cash`, `security_id`, `asset_class_id`, `sector`,
  `weight_pct`, `min_pct`, `max_pct`, `substitute_security_id`). A version's weights total exactly 100 including its cash line.
  A security line may name a substitute: another security, not itself a line of that version, bought instead
  when an account may not buy the line's security (migration 109).
  A static model has security lines and a cash line; a dynamic one may also have asset class and sector lines.
- `model_assignment` (`model_id`, `scope_kind` `account | strategy | family_group`, `scope_id`, `valid_from`).
- `allocation_preference` + `allocation_preference_line` (asset class target / min / max) +
  `allocation_preference_assignment`.
- `rebalance_run` (`kind` `rebalance | raise_cash | swap | deploy_cash`, `params`, `scope_kind`, `scope_id`,
  `as_of`, `status` `draft | orders_created | discarded`, `summary`, `batch_id`) and `rebalance_proposal`
  (one row per account and security: current quantity, value and %, target % and value, drift, price,
  `trade_side`, `trade_qty`, `trade_value`, `post_pct`, `note`, `skipped_reason`, `order_id`, `est_gain_short`,
  `est_gain_long`).

Only models that are `active` and `approved` are used. An account follows the model assigned to it
directly, else to its family group, else to its strategy (the latest assignment on or before the date);
the version is the latest effective on or before the date.

## Engine (`engine.js`, pure)

```js
rebalance(portfolio, model, prices, options) // -> { lines, cash, totals }
// portfolio: { cash, positions: [{ security_id, security_name, quantity, price?, security_family, lot_size?, sector, asset_class_id, ... }] }
// model:     { lines: [{ line_kind, security_id?, asset_class_id?, sector?, weight_pct, min_pct?, max_pct?, ...classification }] }
// prices:    Map or object security_id -> price (a position's own price is the fallback)
```

| Option | Default | Meaning |
|---|---|---|
| `cash` | `to_model` | `to_model`: the model's cash weight. `keep_current`: today's cash %. `fully_invest`: 0. `specified_pct`: `cash_pct`. Security weights are scaled so securities + target cash = 100% |
| `drift_threshold` | 0 | Lines whose drift is smaller (in percentage points) are skipped |
| `drift_threshold_rel` | 0 | Lines whose drift is smaller than this percent of their own target weight are skipped (10 leaves a 20% target alone between 18% and 22%) |
| `min_trade_value`, `min_trade_pct` | 0 | Smaller trades (in money, or as % of the portfolio) are skipped |
| `min_trade_units` | 0 | Trades of fewer units are skipped. Not applied to funds, nor to the sale of a whole holding |
| `min_cash_amount` | 0 | A floor under the cash target. The account's own `min_cash_amount` and `min_cash_pct` rules are floors too, so the plan never proposes buys the pre-trade check would refuse. `totals.cash_floor` says when a floor raised the target |
| `restricted_weight` | `cash` | Model weight on the account's no-buy list with no usable substitute: `cash` keeps it in cash; `spread` shares it over the other buyable model securities in proportion to their targets |
| `not_in_model` | `sell` | Holdings the model does not name: `sell` them or `hold` them (they keep their weight) |
| `charges_pct` | 0 | Estimated charges on both sides |
| `sides` | `both` | `buys_only` or `sells_only` |
| `rules` | `[]` | The account's constraint rules: `no_buy`, `no_sell` and `freeze_quantity` are respected |
| `avoid_short_term_gains` | false | Each sale is cut to what realises no net short-term gain (needs the positions' `lots`) |
| `lot_method` | `fifo` | The account's lot method (`fifo`, `lifo`, `highest_cost`, `average`): which lots a sale closes. Set by the service from the account, never from the request |

Rules of the arithmetic:

- Portfolio value = cash + positions at the given prices. All percentages are of that value.
- With `not_in_model: 'hold'` the kept holdings take up room: the model shares what is left after them and cash.
- Substitutes: when a model security is on the account's no-buy list, what the account already holds of it stays and
  the part it would have to buy goes to the line's substitute (with a `note` on the substitute's line), provided
  the substitute is not on the no-buy list itself. The service offers a substitute only while it is an active,
  approved security.
- A line by asset class or sector is spread over the securities already held in it, in proportion to their
  value. If nothing is held there the line is reported with a reason and its weight stays in cash.
- A line is skipped with a plain-words `skipped_reason` when: the drift is below the threshold, it is inside
  its own `min_pct`..`max_pct` band, the trade is too small, there is no price, or a no-buy / no-sell rule
  applies. A freeze limits a sale to the unfrozen quantity (with a `note`).
- Quantities: whole lots (`lot_size`, at least 1) for everything but funds; funds to 3 decimals. Sells round
  to the nearest unit and never exceed the holding; a zero target sells the whole holding. Buys round down.
- Sells first. Buys may spend cash + sale proceeds after charges − target cash. If they need more, every
  buy is scaled by the same factor and rounded down again.
- Gains: when a position carries `lots` (`acquired_date`, `quantity`, `cost`, `term` on the trade date,
  `long_term_on`), every sale line has `est_gain_short` and `est_gain_long`: Σ quantity × (price − lot cost per
  unit) over the lots `selectLots` (transactions engine) closes with the lot method, before charges; the totals
  add them up. `shortGainFreeQuantity(lots, unit, method)` is the most that can be sold with no net short-term
  gain: lots are walked in closing order, long-term lots and short-term losses pass, and a short-term loss makes
  room for a later short-term gain of the same size. With `average` every sale takes a share of every lot, so it
  is all or nothing. With `avoid_short_term_gains` a sale above that quantity is cut (with a `note` naming the
  lot that stops it and the date it turns long term) or skipped.
- `totals.turnover_pct` = (buys + sells) ÷ portfolio value. `totals.total_abs_drift_pct` = Σ |current − target|
  over every security and cash.

`raiseCashPlan(portfolio, amount, prices, { method, targets, rules, charges_pct })`: sells that raise an
amount after charges. `pro_rata` by value; `overweight_first` sells holdings above their target value first
(down to the target), then pro-rata. Rounds up to the unit, respects no-sell and frozen quantity, reports
`shortfall`.

`validateLines(lines, kind, path)`: `[{ path, message }]`; the total message reads
"Weights total 99.5%; they must total 100%".

## Service API

`db` is a transaction client for anything that writes.

```js
previewRebalance(db, { coverage: { scope_kind, scope_id }, as_of, modelId?, options? }, user)
// -> run: { id, kind: 'rebalance', status: 'draft', as_of, params, summary: { totals, skipped_accounts: [{ account_id,
//      account_code, account_name, reason }] }, accounts: [{ account_id, account_code, account_name, model_id, model_name,
//      effective_date, cash, totals, lines: [rebalance_proposal rows + security_code/name] }] }
// Every active account of the coverage the user may see, each against its assigned model (or `modelId`, which must be
// approved and active). Holdings, cash and prices as of `as_of`; the account's constraint rules and the
// `order_est_charges_pct` parameter are applied. Accounts with no model, and (unless
// options.include_accounts_with_open_orders) accounts with open orders, are listed in skipped_accounts.
// options: cash, cash_pct, drift_threshold, drift_threshold_rel, min_trade_value, min_trade_pct, min_trade_units,
// min_cash_amount, restricted_weight, not_in_model, include_accounts_with_open_orders (400 on bad values).
// With include_accounts_with_open_orders the account's open orders are counted as dealt (`simulate` from the
// constraints evaluator) before the plan is made, so only what is still missing is proposed; totals.open_orders
// says how many were counted. Open long lots as of `as_of` (`lotsForEngine`; derivatives left out) and the
// account's lot method go to the engine, so each sale carries its estimated gains (stored on the proposal as
// est_gain_short / est_gain_long, migration 113) and avoid_short_term_gains can hold sales back. A position with
// open orders counted in is passed without lots.

createOrdersFromRun(db, runId, user, { proposalIds = null } = {})
// -> { run, orders, batch_id }. Draft runs only. The proposals with a trade (limited to proposalIds when given) go
// to createOrders in one batch: source 'rebalance', source_ref = run id, reason REBALANCE (CASH_RAISE, MODEL_CHANGE or
// DEPLOY for the tools). Orders are drafts with their own pre-trade checks. The run becomes 'orders_created'.

discardRun(db, runId, user) / getRun(db, id) / listRuns(db, { status, kind })

driftReport(db, accountIds, asOf)
// -> [{ account_id, account_code, account_name, model_id, model_name, effective_date, net_value, total_abs_drift_pct,
//      max_drift_pct, max_drift_name, cash_pct, target_cash_pct, cash_drift_pct, lines }] furthest first; accounts
//      without a model last with model_id null.

raiseCash(db, accountId, amount, { method: 'pro_rata' | 'overweight_first', as_of }, user)   // run of kind 'raise_cash'
swapSecurity(db, { coverage, from_security_id, to_security_id, pct = 100, as_of }, user)       // run of kind 'swap'
deployCash(db, { coverage, as_of, threshold_amount = 0, threshold_pct = 0, min_trade_value = 0 }, user) // 'deploy_cash'
allocationVsPreference(db, accountIds, asOf)   // rows per account and asset class: actual, target, min, max, state

modelsForAccounts(db, accountIds, asOf, forceModelId = null)
// -> Map(account_id -> { model_id, model_code, model_name, kind, version_id, effective_date, assigned_via, lines })
saveModel(db, id | null, payload, user)        // header + versions + lines in one payload; sets approval to pending
cloneVersion(db, modelId, versionId, { effective_date, note }, user)
decideModel(db, id, 'approved' | 'rejected', reason, user)
getModel(db, id) / listModels(db, filters) / deleteModel(db, id, user)
listAssignments(db, filters) / preferencesForAccounts(db, accountIds, asOf)
savePreference(db, id | null, { name, notes, active, lines: [{ asset_class_id, target_pct, min_pct, max_pct }] }, user)
```

The swap tool sells `pct` of the holding and buys the other security with the proceeds after charges on
both legs; a no-buy rule on the new security stops both legs for that account. Deploy cash is a
buys-only rebalance (`not_in_model: 'hold'`) for accounts whose cash above the model weight exceeds both
thresholds.

## Routes

| Route | Roles | Result |
|---|---|---|
| `GET /api/models?q&kind&active&approval_status&strategy_id` (`lookup=1` for pickers) | any | `{ rows, total }` |
| `POST /api/models`, `PUT /api/models/:id` | fund_manager, operations | 201 / 200: the model with `versions` (each with `lines`, `total_pct`) and `assignments`. 400 names the total when a version is not 100. On update `versions` replaces all versions |
| `GET /api/models/:id`, `DELETE /api/models/:id` | any / model roles | 422 on delete while assigned |
| `POST /api/models/:id/versions/:versionId/clone` `{ effective_date, note? }` | model roles | 201 the model |
| `POST /api/models/:id/approve`, `…/reject` `{ reason }` | checker (not the maker) | The model |
| `GET /api/models/assignments?model_id&scope_kind&scope_id` | any | `{ rows }` with `model_name`, `scope_label` |
| CRUD `/api/model-assignments`, `/api/allocation-preference-assignments` | model roles | `{ model_id \| allocation_preference_id, scope_kind, scope_id, valid_from }` |
| CRUD `/api/model-headers` | model roles | The model header as a maker-checker resource, so pending models appear in the approvals inbox |
| `GET /api/models/for-account/:accountId?as_of` | any | The account's row of `driftReport` plus `as_of`, `assigned_via` |
| `GET/POST /api/models/preferences`, `GET/PUT/DELETE /api/models/preferences/:id` | write: fund_manager, operations, relationship_manager | Preference with `lines` and `assignments` |
| `GET /api/models/preferences/allocation` + coverage, `as_of` | any | `{ as_of, rows }` from `allocationVsPreference` |
| `POST /api/rebalance/preview` `{ scope_kind, scope_id, as_of?, model_id?, options? }` | fund_manager, operations, dealer, relationship_manager | 201 the run |
| `GET /api/rebalance/runs?status&kind`, `GET /api/rebalance/runs/:id` | any | List; run |
| `POST /api/rebalance/runs/:id/create-orders` `{ proposal_ids? }` | rebalance roles | 201 `{ run, orders, batch_id }` |
| `POST /api/rebalance/runs/:id/discard` | rebalance roles | The run |
| `GET /api/rebalance/drift` + coverage, `as_of`, `lines=1` | any | `{ as_of, rows, total }` |
| `POST /api/rebalance/tools/raise-cash` `{ account_id, amount, method?, as_of? }` | rebalance roles | 201 the run |
| `POST /api/rebalance/tools/swap` `{ scope…, from_security_id, to_security_id, pct?, as_of? }` | rebalance roles | 201 the run |
| `POST /api/rebalance/tools/deploy-cash` `{ scope…, threshold_amount?, threshold_pct?, min_trade_value?, as_of? }` | rebalance roles | 201 the run |

`as_of` defaults to the firm's processing date, then today.

## Reports (category "Allocation")

`model-drift` (model vs actual by account), `model-composition` (no coverage; lines of every active model in
force on the date), `allocation-vs-preference`.

## Known limits

- A dynamic model does not choose new securities: a classification line with nothing held is reported and left in cash.
- The engine values the portfolio as cash + positions; accrued income, margin and payables are not part of the base.
- Orders are created with today's pre-trade checks, not the run's `as_of`.
- Raise cash offers pro-rata and overweight-first; tax-aware selection (long-term lots with losses first) is not built
  there (the rebalance has `avoid_short_term_gains` and gain estimates).
- Gains are estimated on the preview's date, before charges and without the cost-inflation or grandfathering rules.
- The subscription and redemption workflow that marks accounts for deployment or liquidation is not built
  (deploy cash and raise cash cover the trades).
- Runs are not restricted by coverage when read by id.

## Access rules

- **Roles.** Model and preference writes: fund_manager, operations (preferences also relationship_manager; deleting
  one: fund_manager, operations). Approve and reject: checker. Rebalance preview, tools, `create-orders` and
  `discard`: fund_manager, operations, dealer, relationship_manager. Admin passes every check; a viewer changes nothing.
- **Models are firm-wide.** A user with access rules (`user_scope`) reads models but cannot create, change, clone,
  delete or approve one (403), through `/api/models` or the `model-headers` resource. Known gap: rejecting through
  `POST /api/model-headers/:id/reject` is not blocked for such a user, because the CRUD engine has no hook there.
- **Assignments** (of a model or an allocation preference) belong to the account or family group they name; an
  assignment to a strategy spans clients. A limited user sees, creates and changes only assignments inside their
  coverage (`assignmentScope`, the CRUD `scope.where` of both resources); `listAssignments`, `getModel`, `listModels`,
  `getPreference` and `listPreferences` take the user's `visibility()` and cut assignments and `assignment_count`
  down the same way.
- **Allocation preferences** are shared definitions. A limited user may change or delete one only when every
  assignment of it is inside their coverage, and an unassigned one only when they created it
  (`assertPreferenceWritable`, 403).
- **Rebalance runs.** Every preview and tool works on `resolveAccounts(db, user, ...)`, so a limited user never
  rebalances more than their clients. A stored run belongs to every account it names (proposals, the per-account
  summary and the skipped list): a limited user gets it by id, in the list, and for `create-orders` / `discard`
  only when all of those accounts are theirs; anything else is a 404 (`assertRunVisible`, `listRuns(db, filters, user)`).
  `proposal_ids` must all be lines of the run in the URL (400 otherwise), at most 5,000.
- **Maker-checker.** `decideModel` runs on the model row locked `for update` and refuses (403) every maker since
  the last approval: the last editor, the creator while the model has not been approved since, and everyone with a
  create, update or clone entry in the audit trail. A clone is audited as `update` so the generic
  `/api/model-headers/:id/approve` route applies the same rule.
- **What a caller may set.** Header: `code`, `name`, `strategy_id`, `kind`, `benchmark_id`, `notes`, `active`;
  per version `effective_date`, `note`, `lines`; per line `line_kind`, `security_id`, `asset_class_id`, `sector`,
  `weight_pct`, `min_pct`, `max_pct`. At most 200 versions per model and 1,000 lines per version (200 lines per
  preference). Rebalance options are read as own, named keys only (`normalizeOptions`); `rules`, `charges_pct` and
  `sides` are never taken from a request.
- **Audit.** `model`: `create`, `update`, `approve`, `reject`, `delete`. `allocation_preference`: `create`, `update`,
  `delete`. `rebalance_run`: `create`, `create_orders`, `discard`. Assignments are audited by the CRUD engine.
